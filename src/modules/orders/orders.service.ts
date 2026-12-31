import { env } from "../../config/env.js";
import type { OrderStatus } from "../../generated/prisma/client.js";
import { withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { schedulePreReserveJobs } from "../../shared/queue/boss.js";
import {
  checkAvailabilityInTx,
  computeBlockRange,
  type RequestedItem,
} from "../inventory/inventory.service.js";
import { sendPushToTenantRole } from "../notifications/notifications.service.js";
import {
  calculateAndSaveQuoteInTx,
  computeDaysBilled,
  expandAndValidatePackagesInTx,
  type QuotePackageLine,
  type RequestedPackage,
} from "../pricing/pricing.service.js";
import {
  isWithin24hWindow,
  sendWhatsappText,
  sendWhatsappUtilityTemplate,
} from "../whatsapp/whatsapp.service.js";
import {
  buildGoogleMapsUrl,
  normalizeOrderLocation,
  resolveMapsUrlCoords,
  type LocationSource,
} from "./location.utils.js";

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  draft: ["pre_reserved", "cancelled"],
  pre_reserved: ["confirmed", "expired", "cancelled"],
  confirmed: ["assigned", "cancelled"],
  assigned: ["loading", "cancelled"],
  loading: ["in_route"],
  in_route: ["delivered"],
  delivered: ["in_pickup"],
  in_pickup: ["closed"],
  closed: [],
  expired: [],
  cancelled: [],
};

export interface CreatePreReservationInput {
  tenantId: string;
  waId: string;
  customerName?: string | undefined;
  items?: RequestedItem[] | undefined;
  packages?: RequestedPackage[] | undefined;
  eventStart: Date;
  eventEnd: Date;
  eventAddress: string;
  lat?: number | undefined;
  lng?: number | undefined;
  mapsUrl?: string | undefined;
  locationSource?: LocationSource | undefined;
  deliveryNotes?: string | undefined;
  postalCode?: string | undefined;
  neighborhood?: string | undefined;
  extraKm?: number | undefined;
  hasComplexManeuver?: boolean | undefined;
  nightDelivery?: boolean | undefined;
  shippingFeeOverride?: number | undefined;
  maneuverFeeOverride?: number | undefined;
  quoteId?: string | undefined;
  idempotencyKey: string;
  preReserveHours?: number | undefined;
}

/**
 * Crea una pre-reserva con bloqueo pesimista FOR UPDATE, idempotencia estricta
 * y cálculo de precios 100% determinista en backend (nunca acepta precios del cliente/LLM).
 */
export async function createPreReservation(input: CreatePreReservationInput) {
  const standaloneItems = input.items ?? [];
  const requestedPackages = input.packages ?? [];
  if (standaloneItems.length === 0 && requestedPackages.length === 0) {
    throw new AppError(400, "EMPTY_ITEMS", "Se requiere al menos un producto o paquete");
  }

  // Resolver/normalizar ubicación fuera de la transacción de BD para no retener locks si hay redirect HTTP
  const normalizedLocation = await normalizeOrderLocation({
    lat: input.lat,
    lng: input.lng,
    mapsUrl: input.mapsUrl,
    locationSource: input.locationSource,
  });

  const result = await withTenantTx(input.tenantId, async (tx) => {
    // 1. Verificar idempotencia primero (TC-06)
    const existing = await tx.order.findUnique({
      where: {
        tenantId_idempotencyKey: {
          tenantId: input.tenantId,
          idempotencyKey: input.idempotencyKey,
        },
      },
      include: { items: true, customer: true },
    });
    if (existing) {
      return { order: existing, deduplicated: true };
    }

    // 2. Upsert del cliente por wa_id
    const customer = await tx.customer.upsert({
      where: {
        tenantId_waId: { tenantId: input.tenantId, waId: input.waId },
      },
      update: {
        ...(input.customerName ? { name: input.customerName } : {}),
        defaultAddress: input.eventAddress,
      },
      create: {
        tenantId: input.tenantId,
        waId: input.waId,
        name: input.customerName ?? null,
        defaultAddress: input.eventAddress,
      },
    });

    // 3. Expandir paquetes y adquirir bloqueo pesimista FOR UPDATE sobre todos los productos físicos (TC-01)
    const daysBilled = computeDaysBilled(input.eventStart, input.eventEnd);
    const { expandedItems } = await expandAndValidatePackagesInTx(tx, requestedPackages);
    const combinedPhysicalItems: RequestedItem[] = [...standaloneItems, ...expandedItems];

    const provisionalRange = computeBlockRange(input.eventStart, input.eventEnd, 4);
    let availability = await checkAvailabilityInTx(
      tx,
      input.tenantId,
      combinedPhysicalItems,
      provisionalRange.blockedFrom,
      provisionalRange.blockedUntil,
      { lockRows: true },
    );

    if (availability.maxBufferHours > 4) {
      const expandedRange = computeBlockRange(
        input.eventStart,
        input.eventEnd,
        availability.maxBufferHours,
      );
      availability = await checkAvailabilityInTx(
        tx,
        input.tenantId,
        combinedPhysicalItems,
        expandedRange.blockedFrom,
        expandedRange.blockedUntil,
        { lockRows: true },
      );
    }

    if (!availability.allAvailable) {
      const shortage = availability.results
        .filter((r) => !r.isAvailable)
        .map((r) => `${r.productName}: solicitados ${r.requestedQty}, disponibles ${r.availableQty}`);
      throw new AppError(
        409,
        "INSUFFICIENT_STOCK",
        `Inventario insuficiente para las fechas solicitadas: ${shortage.join("; ")}`,
        availability.results,
      );
    }

    // 4. Recalcular precios desde cero en backend (cobrando paquetes a package.dailyPrice)
    const quote = await calculateAndSaveQuoteInTx(
      tx,
      input.tenantId,
      {
        waId: input.waId,
        items: standaloneItems,
        packages: requestedPackages,
        eventStart: input.eventStart,
        eventEnd: input.eventEnd,
        ...(input.postalCode ? { postalCode: input.postalCode } : {}),
        ...(input.neighborhood ? { neighborhood: input.neighborhood } : {}),
        ...(input.extraKm !== undefined ? { extraKm: input.extraKm } : {}),
        ...(input.hasComplexManeuver !== undefined
          ? { hasComplexManeuver: input.hasComplexManeuver }
          : {}),
        ...(input.nightDelivery !== undefined ? { nightDelivery: input.nightDelivery } : {}),
        ...(input.shippingFeeOverride !== undefined
          ? { shippingFeeOverride: input.shippingFeeOverride }
          : {}),
        ...(input.maneuverFeeOverride !== undefined
          ? { maneuverFeeOverride: input.maneuverFeeOverride }
          : {}),
      },
      { precomputedAvailability: availability },
    );

    const hours = input.preReserveHours ?? 2;
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000);

    // 5. Insertar pedido en estado pre_reserved con desglose físico en order_items + snapshot de paquetes
    const order = await tx.order.create({
      data: {
        tenantId: input.tenantId,
        customerId: customer.id,
        status: "pre_reserved",
        eventStart: input.eventStart,
        eventEnd: input.eventEnd,
        blockedFrom: quote.blockedFrom,
        blockedUntil: quote.blockedUntil,
        expiresAt,
        eventAddress: input.eventAddress,
        lat: normalizedLocation.lat,
        lng: normalizedLocation.lng,
        mapsUrl: normalizedLocation.mapsUrl,
        locationSource: normalizedLocation.locationSource,
        locationConfirmed: false,
        deliveryNotes: input.deliveryNotes ?? null,
        packagesSnapshot: quote.packages as unknown as object,
        subtotalAmount: quote.subtotalAmount.toFixed(2),
        shippingFee: quote.shippingFee.toFixed(2),
        maneuverFee: quote.maneuverFee.toFixed(2),
        totalAmount: quote.totalAmount.toFixed(2),
        balanceDue: quote.totalAmount.toFixed(2),
        idempotencyKey: input.idempotencyKey,
        items: {
          create: quote.physicalItems.map((it) => ({
            tenantId: input.tenantId,
            productId: it.productId,
            quantity: it.requestedQty,
            unitPrice: it.dailyPrice.toFixed(2),
            daysBilled,
          })),
        },
      },
      include: { items: true, customer: true },
    });

    await tx.auditLog.create({
      data: {
        tenantId: input.tenantId,
        action: "ORDER_PRE_RESERVED",
        entityType: "order",
        entityId: order.id,
        metadata: {
          folio: order.folio,
          totalAmount: quote.totalAmount,
          packagesCount: quote.packages.length,
          locationSource: normalizedLocation.locationSource,
          expiresAt: expiresAt.toISOString(),
        },
      },
    });

    return { order, deduplicated: false };
  });

  if (!result.deduplicated && result.order.expiresAt) {
    await schedulePreReserveJobs(
      input.tenantId,
      result.order.id,
      result.order.folio,
      result.order.expiresAt,
    );
    await sendPushToTenantRole(input.tenantId, "admin", {
      title: `Nueva pre-reserva #${result.order.folio}`,
      body: `Total $${result.order.totalAmount} MXN. Expira a las ${result.order.expiresAt.toISOString()}.`,
      data: { orderId: result.order.id, type: "pre_reserved" },
    });
  }

  return result;
}

export async function confirmOrder(tenantId: string, orderId: string, adminUserId: string) {
  return withTenantTx(tenantId, async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");
    if (order.status !== "pre_reserved") {
      throw new AppError(409, "INVALID_STATUS", `No se puede confirmar un pedido en estado ${order.status}`);
    }
    if (order.expiresAt && order.expiresAt.getTime() <= Date.now()) {
      throw new AppError(409, "ORDER_EXPIRED", "La pre-reserva ya venció");
    }

    const updated = await tx.order.update({
      where: { id: orderId },
      data: { status: "confirmed", expiresAt: null },
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        userId: adminUserId,
        action: "ORDER_CONFIRMED",
        entityType: "order",
        entityId: orderId,
        metadata: { previousStatus: order.status },
      },
    });

    return updated;
  });
}

export async function assignOrder(
  tenantId: string,
  orderId: string,
  adminUserId: string,
  input: { employeeId: string; vehicleId: string; scheduledAt: Date },
) {
  const result = await withTenantTx(tenantId, async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");
    if (order.status !== "confirmed" && order.status !== "assigned") {
      throw new AppError(409, "INVALID_STATUS", `Solo pedidos confirmados pueden asignarse`);
    }

    // Permite asignar a cualquier usuario activo del tenant (employee, admin o superadmin)
    const assignee = await tx.user.findFirst({
      where: { id: input.employeeId, active: true },
      select: { id: true, name: true, phone: true, email: true, role: true },
    });
    if (!assignee) {
      throw new AppError(404, "USER_NOT_FOUND", "Usuario asignado no encontrado o inactivo");
    }

    const vehicle = await tx.vehicle.findFirst({
      where: { id: input.vehicleId, active: true },
      select: { id: true },
    });
    if (!vehicle) {
      throw new AppError(404, "VEHICLE_NOT_FOUND", "Vehículo no encontrado o inactivo");
    }

    const fulfillment = await tx.fulfillment.create({
      data: {
        tenantId,
        orderId,
        employeeId: assignee.id,
        vehicleId: vehicle.id,
        type: "delivery",
        scheduledAt: input.scheduledAt,
        checklistStatus: "pending",
      },
      include: {
        employee: { select: { id: true, name: true, phone: true, email: true, role: true } },
        vehicle: true,
      },
    });

    const updated = await tx.order.update({
      where: { id: orderId },
      data: { status: "assigned" },
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        userId: adminUserId,
        action: "ORDER_ASSIGNED",
        entityType: "order",
        entityId: orderId,
        metadata: {
          employeeId: assignee.id,
          assigneeRole: assignee.role,
          selfAssigned: assignee.id === adminUserId,
          vehicleId: vehicle.id,
        },
      },
    });

    return { order: updated, fulfillment, assignee };
  });

  await sendPushToTenantRole(
    tenantId,
    result.assignee.role === "employee" ? "employee" : "admin",
    {
      title: `Nueva ruta asignada — Pedido #${result.order.folio}`,
      body: `Entrega programada en ${result.order.eventAddress}`,
      data: { orderId, type: "assigned" },
    },
    result.assignee.id,
  );

  return { order: result.order, fulfillment: result.fulfillment };
}

export async function transitionOrderStatus(
  tenantId: string,
  orderId: string,
  userId: string,
  nextStatus: OrderStatus,
  options: { clientMutationId?: string; checklistData?: Record<string, unknown> } = {},
) {
  return withTenantTx(tenantId, async (tx) => {
    // Idempotencia para Outbox offline del chofer (TC-07)
    if (options.clientMutationId) {
      const existingMutation = await tx.fulfillment.findUnique({
        where: {
          tenantId_clientMutationId: { tenantId, clientMutationId: options.clientMutationId },
        },
        include: { order: true },
      });
      if (existingMutation) {
        return { order: existingMutation.order, deduplicated: true };
      }
    }

    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");

    const allowed = ALLOWED_TRANSITIONS[order.status];
    if (!allowed.includes(nextStatus)) {
      throw new AppError(
        409,
        "INVALID_TRANSITION",
        `Transición no permitida: ${order.status} -> ${nextStatus}`,
      );
    }

    const updated = await tx.order.update({
      where: { id: orderId },
      data: { status: nextStatus },
    });

    if (options.checklistData || options.clientMutationId) {
      const latestFulfillment = await tx.fulfillment.findFirst({
        where: { orderId },
        orderBy: { createdAt: "desc" },
      });
      if (latestFulfillment) {
        await tx.fulfillment.update({
          where: { id: latestFulfillment.id },
          data: {
            ...(options.checklistData ? { checklistData: options.checklistData as object } : {}),
            ...(options.clientMutationId ? { clientMutationId: options.clientMutationId } : {}),
            checklistStatus: nextStatus === "delivered" || nextStatus === "closed" ? "completed" : "in_progress",
          },
        });
      }
    }

    await tx.auditLog.create({
      data: {
        tenantId,
        userId,
        action: `ORDER_STATUS_${nextStatus.toUpperCase()}`,
        entityType: "order",
        entityId: orderId,
        metadata: { from: order.status, to: nextStatus },
      },
    });

    return { order: updated, deduplicated: false };
  });
}

export async function closeOrderWithDamages(
  tenantId: string,
  orderId: string,
  userId: string,
  damages: Array<{
    productId: string;
    type: "broken" | "lost";
    quantity: number;
    evidenceFileKey?: string;
    notes?: string;
  }>,
) {
  return withTenantTx(tenantId, async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");
    if (order.status !== "in_pickup") {
      throw new AppError(409, "INVALID_STATUS", "Solo se pueden cerrar pedidos en recolección (in_pickup)");
    }

    for (const d of damages) {
      await tx.product.update({
        where: { id: d.productId },
        data:
          d.type === "broken"
            ? { damagedQty: { increment: d.quantity } }
            : { missingQty: { increment: d.quantity } },
      });
      await tx.inventoryLog.create({
        data: {
          tenantId,
          productId: d.productId,
          type: d.type,
          quantity: d.quantity,
          responsibleUserId: userId,
          evidenceFileKey: d.evidenceFileKey ?? null,
          notes: d.notes ?? `Merma registrada en cierre de pedido #${order.folio}`,
        },
      });
    }

    const closed = await tx.order.update({
      where: { id: orderId },
      data: { status: "closed" },
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        userId,
        action: "ORDER_CLOSED",
        entityType: "order",
        entityId: orderId,
        metadata: { damagesCount: damages.length },
      },
    });

    return closed;
  });
}

export async function expirePreReservation(tenantId: string, orderId: string): Promise<boolean> {
  return withTenantTx(tenantId, async (tx) => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order || order.status !== "pre_reserved") {
      return false;
    }

    await tx.order.update({
      where: { id: orderId },
      data: { status: "expired" },
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        action: "ORDER_EXPIRED_AUTO",
        entityType: "order",
        entityId: orderId,
        metadata: { folio: order.folio },
      },
    });
    return true;
  });
}

const EDITABLE_LOCATION_STATUSES: OrderStatus[] = ["pre_reserved", "confirmed", "assigned"];

export interface UpdateOrderLocationInput {
  eventAddress?: string | undefined;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  mapsUrl?: string | null | undefined;
  deliveryNotes?: string | null | undefined;
  locationConfirmed?: boolean | undefined;
  locationSource?: LocationSource | undefined;
}

export async function updateOrderLocation(
  tenantId: string,
  orderId: string,
  adminUserId: string,
  input: UpdateOrderLocationInput,
) {
  // Si viene mapsUrl sin coordenadas nuevas, resolver fuera de la transacción de BD
  let resolvedFromUrl: { lat: number; lng: number } | null = null;
  const trimmedMapsUrl =
    input.mapsUrl !== undefined ? (input.mapsUrl?.trim() ? input.mapsUrl.trim() : null) : undefined;

  if (trimmedMapsUrl && input.lat === undefined && input.lng === undefined) {
    resolvedFromUrl = await resolveMapsUrlCoords(trimmedMapsUrl);
  }

  return withTenantTx(tenantId, async (tx) => {
    const existing = await tx.order.findUnique({ where: { id: orderId } });
    if (!existing) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");
    }
    if (!EDITABLE_LOCATION_STATUSES.includes(existing.status)) {
      throw new AppError(
        409,
        "INVALID_STATUS",
        `No se puede editar la ubicación de un pedido en estado ${existing.status}`,
      );
    }

    let nextLat = input.lat !== undefined ? input.lat : existing.lat;
    let nextLng = input.lng !== undefined ? input.lng : existing.lng;
    let nextMapsUrl = trimmedMapsUrl !== undefined ? trimmedMapsUrl : existing.mapsUrl;

    if (resolvedFromUrl) {
      nextLat = resolvedFromUrl.lat;
      nextLng = resolvedFromUrl.lng;
    } else if (
      (input.lat !== undefined || input.lng !== undefined) &&
      trimmedMapsUrl === undefined &&
      nextLat !== null &&
      nextLng !== null
    ) {
      nextMapsUrl = buildGoogleMapsUrl(nextLat, nextLng);
    }

    let nextLocationSource: string = existing.locationSource;
    if (input.locationSource !== undefined) {
      nextLocationSource = input.locationSource;
    } else if (trimmedMapsUrl) {
      nextLocationSource = "maps_link";
    } else if (
      (input.lat !== undefined || input.lng !== undefined) &&
      nextLat !== null &&
      nextLng !== null
    ) {
      nextLocationSource = "pin_manual";
    }

    const confirmationPatch =
      input.locationConfirmed === true
        ? { locationConfirmed: true, locationConfirmedAt: new Date() }
        : input.locationConfirmed === false
          ? { locationConfirmed: false, locationConfirmedAt: null }
          : {};

    const updated = await tx.order.update({
      where: { id: orderId },
      data: {
        ...(input.eventAddress !== undefined ? { eventAddress: input.eventAddress } : {}),
        ...(input.deliveryNotes !== undefined ? { deliveryNotes: input.deliveryNotes } : {}),
        lat: nextLat,
        lng: nextLng,
        mapsUrl: nextMapsUrl,
        locationSource: nextLocationSource,
        ...confirmationPatch,
      },
      include: {
        customer: true,
        items: { include: { product: true } },
        fulfillments: {
          orderBy: { createdAt: "desc" },
          include: {
            evidences: true,
            vehicle: true,
            employee: { select: { id: true, name: true, phone: true, email: true, role: true } },
          },
        },
      },
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        userId: adminUserId,
        action: "ORDER_LOCATION_UPDATED",
        entityType: "order",
        entityId: orderId,
        metadata: {
          eventAddress: updated.eventAddress,
          lat: updated.lat,
          lng: updated.lng,
          mapsUrl: updated.mapsUrl,
          locationSource: updated.locationSource,
          locationConfirmed: updated.locationConfirmed,
        },
      },
    });

    return updated;
  });
}

function formatEventDateMx(date: Date): string {
  return new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export async function sendOrderConfirmation(
  tenantId: string,
  orderId: string,
  adminUserId: string,
): Promise<{
  sent: boolean;
  channel: "whatsapp";
  mode: "mock" | "live";
  messagePreview: string;
}> {
  const order = await withTenantTx(tenantId, async (tx) => {
    const found = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        customer: true,
        items: { include: { product: { select: { id: true, name: true } } } },
      },
    });
    if (!found) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");
    }
    return found;
  });

  const packages = Array.isArray(order.packagesSnapshot)
    ? (order.packagesSnapshot as unknown as QuotePackageLine[])
    : [];

  const lines: string[] = [
    `Hola${order.customer.name ? ` ${order.customer.name}` : ""}, te compartimos el resumen de tu Pedido #${order.folio}:`,
    `• Evento: ${formatEventDateMx(order.eventStart)} a ${formatEventDateMx(order.eventEnd)}`,
  ];

  if (packages.length > 0) {
    const pkgSummary = packages
      .map((p) => `${p.quantity}x ${p.packageName} ($${p.lineTotal.toFixed(2)})`)
      .join(", ");
    lines.push(`• Paquetes: ${pkgSummary}`);
  }

  if (order.items.length > 0) {
    const itemsSummary = order.items
      .map((it) => `${it.quantity}x ${it.product.name}`)
      .join(", ");
    lines.push(`• Artículos a entregar: ${itemsSummary}`);
  }

  lines.push(`• Total estimado: $${order.totalAmount} MXN`);
  lines.push(`• Dirección: ${order.eventAddress}`);
  if (order.deliveryNotes) {
    lines.push(`• Referencias: ${order.deliveryNotes}`);
  }
  if (order.mapsUrl) {
    lines.push(`• Mapa: ${order.mapsUrl}`);
  }
  lines.push(
    "Por favor respóndenos si los datos y la ubicación son correctos, o envíanos cualquier corrección o tu ubicación por WhatsApp.",
  );

  const messagePreview = lines.join("\n");

  const windowOpen = await isWithin24hWindow(tenantId, order.customer.waId);
  if (windowOpen) {
    await sendWhatsappText(tenantId, order.customer.waId, messagePreview);
  } else {
    await sendWhatsappUtilityTemplate(
      tenantId,
      order.customer.waId,
      "order_location_confirmation",
      "es_MX",
      [
        String(order.folio),
        order.eventAddress,
        order.mapsUrl ?? "Sin enlace de mapa",
        `$${order.totalAmount} MXN`,
      ],
    );
  }

  await withTenantTx(tenantId, (tx) =>
    tx.auditLog.create({
      data: {
        tenantId,
        userId: adminUserId,
        action: "ORDER_CONFIRMATION_SENT",
        entityType: "order",
        entityId: orderId,
        metadata: {
          waId: order.customer.waId,
          channel: "whatsapp",
          mode: env.WHATSAPP_MODE,
          usedTemplate: !windowOpen,
        },
      },
    }),
  );

  return {
    sent: true,
    channel: "whatsapp",
    mode: env.WHATSAPP_MODE,
    messagePreview,
  };
}

export async function applyWhatsappLocationToActiveOrder(
  tenantId: string,
  waId: string,
  location: {
    latitude: number;
    longitude: number;
    name?: string | undefined;
    address?: string | undefined;
  },
): Promise<{ updated: boolean; orderId?: string; folio?: number }> {
  const mapsUrl = buildGoogleMapsUrl(location.latitude, location.longitude);

  const updatedOrder = await withTenantTx(tenantId, async (tx) => {
    const activeOrder = await tx.order.findFirst({
      where: {
        customer: { waId },
        status: { in: ["pre_reserved", "confirmed"] },
      },
      orderBy: { createdAt: "desc" },
    });

    if (!activeOrder) return null;

    const updated = await tx.order.update({
      where: { id: activeOrder.id },
      data: {
        lat: location.latitude,
        lng: location.longitude,
        mapsUrl,
        locationSource: "whatsapp_location",
        locationConfirmed: true,
        locationConfirmedAt: new Date(),
      },
    });

    await tx.auditLog.create({
      data: {
        tenantId,
        action: "ORDER_LOCATION_CONFIRMED_WHATSAPP",
        entityType: "order",
        entityId: activeOrder.id,
        metadata: {
          waId,
          lat: location.latitude,
          lng: location.longitude,
          mapsUrl,
          locationName: location.name ?? null,
          locationAddress: location.address ?? null,
        },
      },
    });

    return updated;
  });

  if (!updatedOrder) {
    return { updated: false };
  }

  await sendPushToTenantRole(tenantId, "admin", {
    title: `Ubicación confirmada — Pedido #${updatedOrder.folio}`,
    body: `El cliente envió su ubicación por WhatsApp (${location.name ?? location.address ?? `${location.latitude}, ${location.longitude}`}).`,
    data: { orderId: updatedOrder.id, type: "location_confirmed" },
  });

  return { updated: true, orderId: updatedOrder.id, folio: updatedOrder.folio };
}
