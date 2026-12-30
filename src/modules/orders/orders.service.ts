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
import { calculateAndSaveQuoteInTx, computeDaysBilled } from "../pricing/pricing.service.js";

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
  customerName?: string;
  items: RequestedItem[];
  eventStart: Date;
  eventEnd: Date;
  eventAddress: string;
  lat?: number;
  lng?: number;
  deliveryNotes?: string;
  postalCode?: string;
  neighborhood?: string;
  quoteId?: string;
  idempotencyKey: string;
  preReserveHours?: number;
}

/**
 * Crea una pre-reserva con bloqueo pesimista FOR UPDATE, idempotencia estricta
 * y cálculo de precios 100% determinista en backend (nunca acepta precios del cliente/LLM).
 */
export async function createPreReservation(input: CreatePreReservationInput) {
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

    // 3. Calcular rango de bloqueo y adquirir bloqueo pesimista FOR UPDATE (TC-01)
    const daysBilled = computeDaysBilled(input.eventStart, input.eventEnd);
    const provisionalRange = computeBlockRange(input.eventStart, input.eventEnd, 4);
    const availability = await checkAvailabilityInTx(
      tx,
      input.tenantId,
      input.items,
      provisionalRange.blockedFrom,
      provisionalRange.blockedUntil,
      { lockRows: true },
    );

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

    // 4. Recalcular precios desde cero en backend (o validar quote vigente)
    const quote = await calculateAndSaveQuoteInTx(tx, input.tenantId, {
      waId: input.waId,
      items: input.items,
      eventStart: input.eventStart,
      eventEnd: input.eventEnd,
      ...(input.postalCode ? { postalCode: input.postalCode } : {}),
      ...(input.neighborhood ? { neighborhood: input.neighborhood } : {}),
    });

    const hours = input.preReserveHours ?? 2;
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000);

    // 5. Insertar pedido en estado pre_reserved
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
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        deliveryNotes: input.deliveryNotes ?? null,
        subtotalAmount: quote.subtotalAmount.toFixed(2),
        shippingFee: quote.shippingFee.toFixed(2),
        maneuverFee: quote.maneuverFee.toFixed(2),
        totalAmount: quote.totalAmount.toFixed(2),
        balanceDue: quote.totalAmount.toFixed(2),
        idempotencyKey: input.idempotencyKey,
        items: {
          create: quote.items.map((it) => ({
            tenantId: input.tenantId,
            productId: it.productId,
            quantity: it.quantity,
            unitPrice: it.unitPrice.toFixed(2),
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
