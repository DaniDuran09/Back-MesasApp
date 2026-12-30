import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { requireAuth, requireRole } from "../../shared/middlewares/auth.middleware.js";
import { recordInventoryAdjustment } from "../inventory/inventory.service.js";
import { calculateAndSaveQuoteInTx } from "../pricing/pricing.service.js";
import {
  assignOrder,
  closeOrderWithDamages,
  confirmOrder,
  createPreReservation,
  transitionOrderStatus,
} from "./orders.service.js";

const itemSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive(),
});

const quoteBodySchema = z.object({
  items: z.array(itemSchema).min(1),
  eventStart: z.coerce.date(),
  eventEnd: z.coerce.date(),
  postalCode: z.string().optional(),
  neighborhood: z.string().optional(),
  extraKm: z.number().min(0).optional(),
  hasComplexManeuver: z.boolean().optional(),
  nightDelivery: z.boolean().optional(),
});

const preReserveBodySchema = quoteBodySchema.extend({
  waId: z.string().min(8),
  customerName: z.string().min(2).optional(),
  eventAddress: z.string().min(5),
  lat: z.number().optional(),
  lng: z.number().optional(),
  deliveryNotes: z.string().optional(),
  quoteId: z.string().uuid().optional(),
  idempotencyKey: z.string().min(8),
});

export async function ordersRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/orders", { preHandler: [requireAuth] }, async (request) => {
    const auth = request.authUser!;
    const query = z
      .object({
        status: z.string().optional(),
        assignedToMe: z.enum(["true", "false"]).optional(),
      })
      .parse(request.query);

    const filterAssignedToMe = auth.role === "employee" || query.assignedToMe === "true";

    const orders = await withTenantTx(auth.tenantId, (tx) =>
      tx.order.findMany({
        where: {
          ...(query.status ? { status: query.status as never } : {}),
          ...(filterAssignedToMe
            ? { fulfillments: { some: { employeeId: auth.userId } } }
            : {}),
        },
        include: {
          customer: { select: { id: true, name: true, waId: true } },
          items: { include: { product: { select: { id: true, name: true } } } },
          fulfillments: {
            orderBy: { createdAt: "desc" },
            include: {
              employee: { select: { id: true, name: true, phone: true, email: true, role: true } },
              vehicle: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
    );

    return { orders };
  });

  app.get("/api/v1/orders/:id", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);

    const order = await withTenantTx(tenantId, (tx) =>
      tx.order.findUnique({
        where: { id },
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
      }),
    );
    if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Pedido no encontrado");
    return { order };
  });

  app.post("/api/v1/orders/quote", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const body = quoteBodySchema.parse(request.body);
    const quote = await withTenantTx(tenantId, (tx) =>
      calculateAndSaveQuoteInTx(tx, tenantId, {
        items: body.items,
        eventStart: body.eventStart,
        eventEnd: body.eventEnd,
        ...(body.postalCode ? { postalCode: body.postalCode } : {}),
        ...(body.neighborhood ? { neighborhood: body.neighborhood } : {}),
        ...(body.extraKm !== undefined ? { extraKm: body.extraKm } : {}),
        ...(body.hasComplexManeuver !== undefined
          ? { hasComplexManeuver: body.hasComplexManeuver }
          : {}),
        ...(body.nightDelivery !== undefined ? { nightDelivery: body.nightDelivery } : {}),
      }),
    );
    return { quote };
  });

  app.post(
    "/api/v1/orders/pre-reserve",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request, reply) => {
      const { tenantId } = request.authUser!;
      const body = preReserveBodySchema.parse(request.body);
      const res = await createPreReservation({
        tenantId,
        waId: body.waId,
        items: body.items,
        eventStart: body.eventStart,
        eventEnd: body.eventEnd,
        eventAddress: body.eventAddress,
        idempotencyKey: body.idempotencyKey,
        ...(body.customerName ? { customerName: body.customerName } : {}),
        ...(body.lat !== undefined ? { lat: body.lat } : {}),
        ...(body.lng !== undefined ? { lng: body.lng } : {}),
        ...(body.deliveryNotes ? { deliveryNotes: body.deliveryNotes } : {}),
        ...(body.postalCode ? { postalCode: body.postalCode } : {}),
        ...(body.neighborhood ? { neighborhood: body.neighborhood } : {}),
        ...(body.quoteId ? { quoteId: body.quoteId } : {}),
      });
      return reply.code(res.deduplicated ? 200 : 201).send(res);
    },
  );

  app.post(
    "/api/v1/orders/:id/confirm",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const auth = request.authUser!;
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const order = await confirmOrder(auth.tenantId, id, auth.userId);
      return { order };
    },
  );

  app.post(
    "/api/v1/orders/:id/assign",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const auth = request.authUser!;
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = z
        .object({
          employeeId: z.string().uuid(),
          vehicleId: z.string().uuid(),
          scheduledAt: z.coerce.date(),
        })
        .parse(request.body);
      return assignOrder(auth.tenantId, id, auth.userId, body);
    },
  );

  app.post("/api/v1/orders/:id/status", { preHandler: [requireAuth] }, async (request) => {
    const auth = request.authUser!;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        status: z.enum(["loading", "in_route", "delivered", "in_pickup", "cancelled"]),
        clientMutationId: z.string().uuid().optional(),
        checklistData: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(request.body);

    if (body.status === "cancelled" && auth.role === "employee") {
      throw new AppError(403, "FORBIDDEN", "Solo un administrador puede cancelar pedidos");
    }

    return transitionOrderStatus(auth.tenantId, id, auth.userId, body.status, {
      ...(body.clientMutationId ? { clientMutationId: body.clientMutationId } : {}),
      ...(body.checklistData ? { checklistData: body.checklistData } : {}),
    });
  });

  app.post(
    "/api/v1/orders/:id/close",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const auth = request.authUser!;
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = z
        .object({
          damages: z
            .array(
              z.object({
                productId: z.string().uuid(),
                type: z.enum(["broken", "lost"]),
                quantity: z.number().int().positive(),
                evidenceFileKey: z.string().optional(),
                notes: z.string().optional(),
              }),
            )
            .default([]),
        })
        .parse(request.body);
      const order = await closeOrderWithDamages(
        auth.tenantId,
        id,
        auth.userId,
        body.damages.map((d) => ({
          productId: d.productId,
          type: d.type,
          quantity: d.quantity,
          ...(d.evidenceFileKey ? { evidenceFileKey: d.evidenceFileKey } : {}),
          ...(d.notes ? { notes: d.notes } : {}),
        })),
      );
      return { order };
    },
  );

  app.post("/api/v1/orders/:id/evidences", { preHandler: [requireAuth] }, async (request, reply) => {
    const auth = request.authUser!;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        fulfillmentId: z.string().uuid(),
        type: z.enum(["delivery", "pickup", "damage"]),
        fileKey: z.string().min(5),
        damageNotes: z.string().optional(),
        clientMutationId: z.string().uuid().optional(),
      })
      .parse(request.body);

    const result = await withTenantTx(auth.tenantId, async (tx) => {
      if (body.clientMutationId) {
        const existing = await tx.evidence.findUnique({
          where: {
            tenantId_clientMutationId: {
              tenantId: auth.tenantId,
              clientMutationId: body.clientMutationId,
            },
          },
        });
        if (existing) return { evidence: existing, deduplicated: true };
      }

      const fulfillment = await tx.fulfillment.findFirst({
        where: { id: body.fulfillmentId, orderId: id },
      });
      if (!fulfillment) throw new AppError(404, "FULFILLMENT_NOT_FOUND", "Despacho no encontrado");

      const evidence = await tx.evidence.create({
        data: {
          tenantId: auth.tenantId,
          fulfillmentId: body.fulfillmentId,
          type: body.type,
          fileKey: body.fileKey,
          damageNotes: body.damageNotes ?? null,
          clientMutationId: body.clientMutationId ?? null,
        },
      });
      return { evidence, deduplicated: false };
    });

    return reply.code(result.deduplicated ? 200 : 201).send(result);
  });

  app.post(
    "/api/v1/inventory/adjust",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const auth = request.authUser!;
      const body = z
        .object({
          productId: z.string().uuid(),
          type: z.enum(["broken", "lost", "restocked", "repaired"]),
          quantity: z.number().int().positive(),
          evidenceFileKey: z.string().optional(),
          notes: z.string().optional(),
        })
        .parse(request.body);
      return recordInventoryAdjustment(auth.tenantId, auth.userId, {
        productId: body.productId,
        type: body.type,
        quantity: body.quantity,
        ...(body.evidenceFileKey ? { evidenceFileKey: body.evidenceFileKey } : {}),
        ...(body.notes ? { notes: body.notes } : {}),
      });
    },
  );

  // Derechos ARCO (LFPDPPP): Anonimización de cliente final sin perder integridad histórica
  app.post(
    "/api/v1/customers/:id/anonymize",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const auth = request.authUser!;
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const customer = await withTenantTx(auth.tenantId, async (tx) => {
        const existing = await tx.customer.findUnique({ where: { id } });
        if (!existing) throw new AppError(404, "CUSTOMER_NOT_FOUND", "Cliente no encontrado");

        const updated = await tx.customer.update({
          where: { id },
          data: {
            name: "Cliente Anonimizado (ARCO)",
            waId: `anon_${id.slice(0, 8)}`,
            secondaryPhone: null,
            defaultAddress: null,
            behaviorNotes: null,
            isAnonymized: true,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId,
            userId: auth.userId,
            action: "CUSTOMER_ARCO_ANONYMIZED",
            entityType: "customer",
            entityId: id,
          },
        });
        return updated;
      });
      return { customer };
    },
  );
}
