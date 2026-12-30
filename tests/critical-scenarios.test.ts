import { createHmac, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  closeOrderWithDamages,
  confirmOrder,
  createPreReservation,
  expirePreReservation,
} from "../src/modules/orders/orders.service.js";
import {
  sendWhatsappText,
  sendWhatsappUtilityTemplate,
} from "../src/modules/whatsapp/whatsapp.service.js";
import { closeDbPools, prismaAdmin, withTenantTx } from "../src/shared/db/prisma.js";

let app: FastifyInstance;
let tokenAdminA: string;
let tokenAdminB: string;
let tenantAId: string;
let tenantBId: string;
let adminAId: string;
let driverAId: string;
let vehicleAId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const loginA = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email: "admin@laestrella.test", password: "Admin123!" },
  });
  expect(loginA.statusCode).toBe(200);
  const bodyA = loginA.json();
  tokenAdminA = bodyA.accessToken;
  tenantAId = bodyA.user.tenantId;
  adminAId = bodyA.user.id;

  const loginB = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email: "admin@rentaexpress.test", password: "Admin123!" },
  });
  expect(loginB.statusCode).toBe(200);
  const bodyB = loginB.json();
  tokenAdminB = bodyB.accessToken;
  tenantBId = bodyB.user.tenantId;

  const driver = await prismaAdmin.user.findUniqueOrThrow({
    where: { email: "chofer@laestrella.test" },
  });
  driverAId = driver.id;

  const vehicle = await prismaAdmin.vehicle.findFirstOrThrow({ where: { tenantId: tenantAId } });
  vehicleAId = vehicle.id;
});

afterAll(async () => {
  await app.close();
  await closeDbPools();
});

describe("SillitasApp Backend — Escenarios Críticos", () => {
  it("Healthcheck responde OK con modos $0 activos", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("ok");
  });

  it("TC-10: PostgreSQL RLS bloquea fugas cross-tenant", async () => {
    const prodA = await app.inject({
      method: "GET",
      url: "/api/v1/catalog/products",
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    const prodB = await app.inject({
      method: "GET",
      url: "/api/v1/catalog/products",
      headers: { authorization: `Bearer ${tokenAdminB}` },
    });

    expect(prodA.statusCode).toBe(200);
    expect(prodB.statusCode).toBe(200);

    const namesA = prodA.json().products.map((p: { name: string }) => p.name);
    const namesB = prodB.json().products.map((p: { name: string }) => p.name);
    expect(namesA).not.toContain("Carpa 6x6 Blanca");
    expect(namesB).toContain("Carpa 6x6 Blanca");
    expect(namesB).not.toContain("Silla Tiffany Blanca");
  });

  it("TC-01: Concurrencia sobre stock crítico (FOR UPDATE) evita sobreventa", async () => {
    const product = await withTenantTx(tenantAId, (tx) =>
      tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Silla Concurrencia ${Date.now()}`,
          category: "Sillas",
          totalQty: 20,
          dailyPrice: "40.00",
          bufferHours: 4,
        },
      }),
    );

    const eventStart = new Date("2027-03-15T16:00:00.000Z");
    const eventEnd = new Date("2027-03-15T23:00:00.000Z");

    const [r1, r2] = await Promise.allSettled([
      createPreReservation({
        tenantId: tenantAId,
        waId: "+5215500000001",
        items: [{ productId: product.id, quantity: 20 }],
        eventStart,
        eventEnd,
        eventAddress: "Calle Uno 10, Centro",
        idempotencyKey: `conc-1-${randomUUID()}`,
      }),
      createPreReservation({
        tenantId: tenantAId,
        waId: "+5215500000002",
        items: [{ productId: product.id, quantity: 20 }],
        eventStart,
        eventEnd,
        eventAddress: "Calle Dos 20, Centro",
        idempotencyKey: `conc-2-${randomUUID()}`,
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  it("TC-06 y TC-02: Idempotencia en pre-reserva y expiración automática liberan stock", async () => {
    const product = await withTenantTx(tenantAId, (tx) =>
      tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Mesa Test ${Date.now()}`,
          category: "Mesas",
          totalQty: 10,
          dailyPrice: "100.00",
          bufferHours: 4,
        },
      }),
    );

    const key = `idem-${randomUUID()}`;
    const eventStart = new Date("2027-04-10T15:00:00.000Z");
    const eventEnd = new Date("2027-04-10T22:00:00.000Z");

    const first = await createPreReservation({
      tenantId: tenantAId,
      waId: "+5215500000003",
      items: [{ productId: product.id, quantity: 10 }],
      eventStart,
      eventEnd,
      eventAddress: "Av. Juárez 50",
      idempotencyKey: key,
    });
    const second = await createPreReservation({
      tenantId: tenantAId,
      waId: "+5215500000003",
      items: [{ productId: product.id, quantity: 10 }],
      eventStart,
      eventEnd,
      eventAddress: "Av. Juárez 50",
      idempotencyKey: key,
    });

    expect(second.deduplicated).toBe(true);
    expect(second.order.id).toBe(first.order.id);

    // TC-02: Expirar la pre-reserva libera las 10 mesas para otro cliente
    const expired = await expirePreReservation(tenantAId, first.order.id);
    expect(expired).toBe(true);

    const third = await createPreReservation({
      tenantId: tenantAId,
      waId: "+5215500000004",
      items: [{ productId: product.id, quantity: 10 }],
      eventStart,
      eventEnd,
      eventAddress: "Av. Insurgentes 120",
      idempotencyKey: `after-exp-${randomUUID()}`,
    });
    expect(third.order.status).toBe("pre_reserved");
  });

  it("TC-07 y TC-08: Flujo completo con Outbox idempotente y mermas al cierre", async () => {
    const product = await withTenantTx(tenantAId, (tx) =>
      tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Silla Mermas ${Date.now()}`,
          category: "Sillas",
          totalQty: 50,
          dailyPrice: "35.00",
          bufferHours: 4,
        },
      }),
    );

    const pre = await createPreReservation({
      tenantId: tenantAId,
      waId: "+5215500000005",
      items: [{ productId: product.id, quantity: 10 }],
      eventStart: new Date("2027-05-01T14:00:00.000Z"),
      eventEnd: new Date("2027-05-01T21:00:00.000Z"),
      eventAddress: "Col. Roma Norte 88",
      idempotencyKey: `flow-${randomUUID()}`,
    });

    await confirmOrder(tenantAId, pre.order.id, adminAId);

    const assignRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${pre.order.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        employeeId: driverAId,
        vehicleId: vehicleAId,
        scheduledAt: "2027-05-01T11:00:00.000Z",
      },
    });
    expect(assignRes.statusCode).toBe(200);

    // Transiciones con clientMutationId repetido (TC-07)
    const mutationId = randomUUID();
    const t1 = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${pre.order.id}/status`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { status: "loading", clientMutationId: mutationId },
    });
    const t1Retry = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${pre.order.id}/status`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { status: "loading", clientMutationId: mutationId },
    });
    expect(t1.statusCode).toBe(200);
    expect(t1Retry.statusCode).toBe(200);
    expect(t1Retry.json().deduplicated).toBe(true);

    for (const st of ["in_route", "delivered", "in_pickup"] as const) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/orders/${pre.order.id}/status`,
        headers: { authorization: `Bearer ${tokenAdminA}` },
        payload: { status: st },
      });
      expect(r.statusCode).toBe(200);
    }

    // TC-08: Cierre con 3 sillas rotas
    const closed = await closeOrderWithDamages(tenantAId, pre.order.id, adminAId, [
      { productId: product.id, type: "broken", quantity: 3, notes: "Pata rota en evento" },
    ]);
    expect(closed.status).toBe("closed");

    const updatedProd = await withTenantTx(tenantAId, (tx) =>
      tx.product.findUniqueOrThrow({ where: { id: product.id } }),
    );
    expect(updatedProd.damagedQty).toBe(3);
  });

  it("TC-05: Webhook firma X-Hub-Signature-256 y deduplicación por wamid", async () => {
    const wamid = `wamid.test.${randomUUID()}`;
    const payload = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: "TEST_PHONE_NUMBER_ID_A" },
                messages: [{ id: wamid, from: "+5215588887777", type: "text", text: { body: "Hola!" } }],
              },
            },
          ],
        },
      ],
    });

    // Firma inválida -> 401
    const badRes = await app.inject({
      method: "POST",
      url: "/webhooks/whatsapp",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=invalida",
      },
      payload,
    });
    expect(badRes.statusCode).toBe(401);

    // Firma válida dos veces con mismo wamid -> 200 OK y 1 solo registro
    const sig = `sha256=${createHmac("sha256", env.META_APP_SECRET).update(payload).digest("hex")}`;
    const ok1 = await app.inject({
      method: "POST",
      url: "/webhooks/whatsapp",
      headers: { "content-type": "application/json", "x-hub-signature-256": sig },
      payload,
    });
    const ok2 = await app.inject({
      method: "POST",
      url: "/webhooks/whatsapp",
      headers: { "content-type": "application/json", "x-hub-signature-256": sig },
      payload,
    });
    expect(ok1.statusCode).toBe(200);
    expect(ok2.statusCode).toBe(200);

    const count = await prismaAdmin.webhookMessage.count({ where: { wamid } });
    expect(count).toBe(1);
  });

  it("TC-09: Bloqueo de texto libre fuera de ventana de 24h y permiso de plantilla", async () => {
    const waId = `+52155777${Math.floor(1000 + Math.random() * 8999)}`;
    const thirtyHoursAgo = new Date(Date.now() - 30 * 3600 * 1000);

    await withTenantTx(tenantAId, (tx) =>
      tx.aiConversation.create({
        data: { tenantId: tenantAId, waId, lastCustomerMessageAt: thirtyHoursAgo },
      }),
    );

    await expect(sendWhatsappText(tenantAId, waId, "Texto libre prohibido")).rejects.toThrow(
      /Ventana de 24 horas cerrada/,
    );

    await expect(
      sendWhatsappUtilityTemplate(tenantAId, waId, "recordatorio_recoleccion", "es_MX", ["1042"]),
    ).resolves.toBeUndefined();
  });

  it("Storage local Presigned URL permite PUT y GET firmados", async () => {
    const presign = await app.inject({
      method: "POST",
      url: "/api/v1/storage/upload-url",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { mimeType: "image/jpeg" },
    });
    expect(presign.statusCode).toBe(200);
    const { fileKey, uploadUrl } = presign.json();
    const putPath = new URL(uploadUrl).pathname + new URL(uploadUrl).search;

    const putRes = await app.inject({
      method: "PUT",
      url: putPath,
      headers: { "content-type": "image/jpeg" },
      payload: Buffer.from("fake-jpeg-bytes"),
    });
    expect(putRes.statusCode).toBe(200);

    const dlSign = await app.inject({
      method: "GET",
      url: `/api/v1/storage/download-url?fileKey=${encodeURIComponent(fileKey)}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    expect(dlSign.statusCode).toBe(200);
    const { downloadUrl } = dlSign.json();
    const getPath = new URL(downloadUrl).pathname + new URL(downloadUrl).search;

    const getRes = await app.inject({ method: "GET", url: getPath });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toBe("fake-jpeg-bytes");
  });

  it("GET /api/v1/users?role=employee lista choferes para Admin", async () => {
    const usersRes = await app.inject({
      method: "GET",
      url: "/api/v1/users?role=employee",
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    expect(usersRes.statusCode).toBe(200);
    const users = usersRes.json().users;
    expect(users.some((u: { email: string }) => u.email === "chofer@laestrella.test")).toBe(true);
  });

  it("Admin puede auto-asignarse un pedido y ejecutar el flujo completo de entrega sin empleados", async () => {
    const product = await withTenantTx(tenantAId, (tx) =>
      tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Mesa AutoEntrega ${Date.now()}`,
          category: "Mesas",
          totalQty: 15,
          dailyPrice: "120.00",
          bufferHours: 4,
        },
      }),
    );

    const pre = await createPreReservation({
      tenantId: tenantAId,
      waId: "+5215500000099",
      items: [{ productId: product.id, quantity: 5 }],
      eventStart: new Date("2027-06-10T14:00:00.000Z"),
      eventEnd: new Date("2027-06-10T22:00:00.000Z"),
      eventAddress: "Av. Vallarta 1500, Americana",
      idempotencyKey: `admin-self-${randomUUID()}`,
    });

    await confirmOrder(tenantAId, pre.order.id, adminAId);

    // 1. Admin se auto-asigna la ruta
    const assignRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${pre.order.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        employeeId: adminAId,
        vehicleId: vehicleAId,
        scheduledAt: "2027-06-10T11:00:00.000Z",
      },
    });
    expect(assignRes.statusCode).toBe(200);
    expect(assignRes.json().fulfillment.employeeId).toBe(adminAId);

    // 2. GET /api/v1/orders?assignedToMe=true devuelve el pedido auto-asignado al Admin
    const mineRes = await app.inject({
      method: "GET",
      url: "/api/v1/orders?assignedToMe=true",
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    expect(mineRes.statusCode).toBe(200);
    const mineIds = mineRes.json().orders.map((o: { id: string }) => o.id);
    expect(mineIds).toContain(pre.order.id);

    // 3. Admin ejecuta carga -> en ruta -> entrega -> recolección -> cierre
    for (const nextStatus of ["loading", "in_route", "delivered", "in_pickup"] as const) {
      const stepRes = await app.inject({
        method: "POST",
        url: `/api/v1/orders/${pre.order.id}/status`,
        headers: { authorization: `Bearer ${tokenAdminA}` },
        payload: { status: nextStatus, clientMutationId: randomUUID() },
      });
      expect(stepRes.statusCode).toBe(200);
      expect(stepRes.json().order.status).toBe(nextStatus);
    }

    const closeRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${pre.order.id}/close`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { damages: [] },
    });
    expect(closeRes.statusCode).toBe(200);
    expect(closeRes.json().order.status).toBe("closed");
  });
});
