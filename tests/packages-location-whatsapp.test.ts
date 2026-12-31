import { createHmac, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { recentPushLog } from "../src/modules/notifications/notifications.service.js";
import {
  buildGoogleMapsUrl,
  extractCoordsFromMapsUrl,
} from "../src/modules/orders/location.utils.js";
import { outboundWhatsappLog } from "../src/modules/whatsapp/whatsapp.service.js";
import { closeDbPools, prismaAdmin, withTenantTx } from "../src/shared/db/prisma.js";

let app: FastifyInstance;
let tokenAdminA: string;
let tenantAId: string;
let tenantAPhoneNumberId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const suffix = String(Date.now()).slice(-8);
  const officialPhone = `+52155${suffix}`;
  tenantAPhoneNumberId = `test-phone-id-${suffix}`;

  const regRes = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: {
      businessName: `Test Paquetes ${suffix}`,
      officialPhone,
      ownerName: "Admin Test",
      password: "Password123!",
    },
  });
  expect(regRes.statusCode).toBe(201);
  const regBody = regRes.json();
  tokenAdminA = regBody.accessToken;
  tenantAId = regBody.user.tenantId;

  await prismaAdmin.tenant.update({
    where: { id: tenantAId },
    data: { phoneNumberId: tenantAPhoneNumberId },
  });
});

afterAll(async () => {
  await app.close();
  await closeDbPools();
});

describe("Paquetes en Cotización/Pre-reserva, Ubicaciones Google Maps y Confirmación WhatsApp", () => {
  it("extractCoordsFromMapsUrl y buildGoogleMapsUrl parsean y generan enlaces correctamente", () => {
    expect(
      extractCoordsFromMapsUrl(
        "https://www.google.com/maps/place/Zocalo/@19.4326077,-99.133208,17z",
      ),
    ).toEqual({ lat: 19.4326077, lng: -99.133208 });

    expect(
      extractCoordsFromMapsUrl("https://www.google.com/maps/search/?api=1&query=20.6736,-103.344"),
    ).toEqual({ lat: 20.6736, lng: -103.344 });

    expect(buildGoogleMapsUrl(19.4326, -99.1332)).toBe(
      "https://www.google.com/maps/search/?api=1&query=19.4326,-99.1332",
    );
  });

  it("Cotiza y pre-reserva paquetes usando dailyPrice del paquete y descuenta stock real de productos internos", async () => {
    const suffix = Date.now();
    // Crear 2 productos con stock limitado
    const [mesa, silla] = await withTenantTx(tenantAId, async (tx) => {
      const p1 = await tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Mesa Paquete Test ${suffix}`,
          category: "Mesas",
          totalQty: 5,
          dailyPrice: "200.00",
        },
      });
      const p2 = await tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Silla Paquete Test ${suffix}`,
          category: "Sillas",
          totalQty: 40,
          dailyPrice: "25.00",
        },
      });
      return [p1, p2];
    });

    // Precio individual de 2 mesas + 20 sillas = 2*200 + 20*25 = 900.
    // Precio promocional del paquete = 700.
    const pkgRes = await app.inject({
      method: "POST",
      url: "/api/v1/catalog/packages",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: `Paquete Fiesta 20p ${suffix}`,
        description: "2 mesas + 20 sillas",
        dailyPrice: 700,
        items: [
          { productId: mesa.id, quantity: 2 },
          { productId: silla.id, quantity: 20 },
        ],
      },
    });
    expect(pkgRes.statusCode).toBe(201);
    const pkgId = pkgRes.json().package.id as string;

    const eventStart = "2028-05-10T14:00:00.000Z";
    const eventEnd = "2028-05-10T22:00:00.000Z";

    // 1. Cotizar 2 paquetes (4 mesas + 40 sillas) -> subtotal debe ser 2 * 700 = 1400 (NO 1800)
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/quote",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        packages: [{ packageId: pkgId, quantity: 2 }],
        eventStart,
        eventEnd,
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    const quote = quoteRes.json().quote;
    expect(quote.allAvailable).toBe(true);
    expect(quote.subtotalAmount).toBe(1400);
    expect(quote.items).toHaveLength(0);
    expect(quote.packages).toHaveLength(1);
    expect(quote.packages[0].packageId).toBe(pkgId);
    expect(quote.packages[0].unitPrice).toBe(700);
    expect(quote.packages[0].lineTotal).toBe(1400);
    expect(quote.packages[0].items).toHaveLength(2);

    // 2. Pre-reservar 2 paquetes + 1 mesa extra -> total 5 mesas + 40 sillas (exacto al stock)
    // Subtotal = 1400 (paquetes) + 200 (1 mesa extra) = 1600
    const preRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/pre-reserve",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        waId: `+52155${String(suffix).slice(-8)}`,
        customerName: "Cliente Paquete",
        items: [{ productId: mesa.id, quantity: 1 }],
        packages: [{ packageId: pkgId, quantity: 2 }],
        eventStart,
        eventEnd,
        eventAddress: "Calle Reforma 123, Centro",
        lat: 19.4326,
        lng: -99.1332,
        idempotencyKey: `pkg-idem-${randomUUID()}`,
      },
    });
    expect(preRes.statusCode).toBe(201);
    const order = preRes.json().order;
    expect(Number(order.subtotalAmount)).toBe(1600);
    expect(order.mapsUrl).toBe("https://www.google.com/maps/search/?api=1&query=19.4326,-99.1332");
    expect(order.locationSource).toBe("pin_manual");
    expect(order.locationConfirmed).toBe(false);
    expect(order.packagesSnapshot).toHaveLength(1);

    // Verificar desglose físico guardado en order_items (5 mesas y 40 sillas)
    const detailRes = await app.inject({
      method: "GET",
      url: `/api/v1/orders/${order.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const detailOrder = detailRes.json().order;
    const mesaItem = detailOrder.items.find((i: { productId: string }) => i.productId === mesa.id);
    const sillaItem = detailOrder.items.find((i: { productId: string }) => i.productId === silla.id);
    expect(mesaItem.quantity).toBe(5);
    expect(sillaItem.quantity).toBe(40);
    expect(detailOrder.packagesSnapshot).toHaveLength(1);

    // 3. Intentar reservar 1 paquete adicional en las mismas fechas -> debe fallar con 409 INSUFFICIENT_STOCK
    const conflictRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/pre-reserve",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        waId: `+52155${String(suffix + 1).slice(-8)}`,
        packages: [{ packageId: pkgId, quantity: 1 }],
        eventStart,
        eventEnd,
        eventAddress: "Otra dirección 456",
        idempotencyKey: `pkg-conflict-${randomUUID()}`,
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error).toBe("INSUFFICIENT_STOCK");
  });

  it("PATCH /orders/:id/location actualiza ubicación, extrae coords de mapsUrl y respeta estados", async () => {
    const suffix = Date.now();
    const product = await withTenantTx(tenantAId, (tx) =>
      tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Silla Ubicacion ${suffix}`,
          category: "Sillas",
          totalQty: 50,
          dailyPrice: "20.00",
        },
      }),
    );

    const preRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/pre-reserve",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        waId: `+52156${String(suffix).slice(-8)}`,
        customerName: "Doña Rosa",
        items: [{ productId: product.id, quantity: 10 }],
        eventStart: "2028-06-01T15:00:00.000Z",
        eventEnd: "2028-06-01T23:00:00.000Z",
        eventAddress: "Calle Hidalgo 45, esquina con Juárez",
        idempotencyKey: `loc-idem-${randomUUID()}`,
      },
    });
    expect(preRes.statusCode).toBe(201);
    const orderId = preRes.json().order.id as string;
    expect(preRes.json().order.locationSource).toBe("text_only");

    // Editar con mapsUrl que contiene coordenadas -> debe extraer lat/lng y confirmar ubicación
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/v1/orders/${orderId}/location`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        mapsUrl: "https://www.google.com/maps/place/Salon/@20.6736,-103.344,17z",
        deliveryNotes: "Portón blanco junto a la tienda",
        locationConfirmed: true,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const updated = patchRes.json().order;
    expect(updated.lat).toBeCloseTo(20.6736, 4);
    expect(updated.lng).toBeCloseTo(-103.344, 4);
    expect(updated.locationSource).toBe("maps_link");
    expect(updated.locationConfirmed).toBe(true);
    expect(updated.locationConfirmedAt).toBeTruthy();
    expect(updated.deliveryNotes).toBe("Portón blanco junto a la tienda");

    // Cancelar el pedido y verificar que ya no permite editar ubicación (409 INVALID_STATUS)
    await app.inject({
      method: "POST",
      url: `/api/v1/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { status: "cancelled" },
    });

    const blockedPatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/orders/${orderId}/location`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { eventAddress: "Nueva dirección bloqueada" },
    });
    expect(blockedPatch.statusCode).toBe(409);
    expect(blockedPatch.json().error).toBe("INVALID_STATUS");
  });

  it("POST /orders/:id/send-confirmation envía resumen por WhatsApp y webhook location confirma ubicación", async () => {
    const suffix = Date.now();
    const customerWaId = `+52157${String(suffix).slice(-8)}`;
    const product = await withTenantTx(tenantAId, (tx) =>
      tx.product.create({
        data: {
          tenantId: tenantAId,
          name: `Carpa WA ${suffix}`,
          category: "Carpas",
          totalQty: 10,
          dailyPrice: "500.00",
        },
      }),
    );

    const preRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/pre-reserve",
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        waId: customerWaId,
        customerName: "Señor José",
        items: [{ productId: product.id, quantity: 1 }],
        eventStart: "2028-07-01T15:00:00.000Z",
        eventEnd: "2028-07-01T23:00:00.000Z",
        eventAddress: "Av. Insurgentes 890, Col. del Valle",
        deliveryNotes: "Casa azul",
        idempotencyKey: `wa-idem-${randomUUID()}`,
      },
    });
    expect(preRes.statusCode).toBe(201);
    const order = preRes.json().order;

    // 1. Enviar confirmación por WhatsApp (fuera de ventana 24h -> usa plantilla utility en modo mock)
    const beforeLogCount = outboundWhatsappLog.length;
    const sendRes = await app.inject({
      method: "POST",
      url: `/api/v1/orders/${order.id}/send-confirmation`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    expect(sendRes.statusCode).toBe(200);
    const sendBody = sendRes.json();
    expect(sendBody.sent).toBe(true);
    expect(sendBody.channel).toBe("whatsapp");
    expect(sendBody.mode).toBe(env.WHATSAPP_MODE);
    expect(sendBody.messagePreview).toContain(`Pedido #${order.folio}`);
    expect(sendBody.messagePreview).toContain("Av. Insurgentes 890, Col. del Valle");
    expect(outboundWhatsappLog.length).toBeGreaterThan(beforeLogCount);

    // 2. Cliente responde con un mensaje tipo location por el webhook /api/v1/webhooks/whatsapp
    const pushCountBefore = recentPushLog.length;
    const webhookPayload = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: tenantAPhoneNumberId },
                messages: [
                  {
                    id: `wamid_loc_${randomUUID()}`,
                    from: customerWaId,
                    type: "location",
                    location: {
                      latitude: 19.3891,
                      longitude: -99.1755,
                      name: "Salón Jardín del Valle",
                      address: "Av. Insurgentes 890",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const sig =
      "sha256=" +
      createHmac("sha256", env.META_APP_SECRET).update(webhookPayload).digest("hex");

    const whRes = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/whatsapp",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
      },
      payload: webhookPayload,
    });
    expect(whRes.statusCode).toBe(200);

    // Verificar que el pedido se actualizó automáticamente con la ubicación de WhatsApp
    const detailRes = await app.inject({
      method: "GET",
      url: `/api/v1/orders/${order.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const updatedOrder = detailRes.json().order;
    expect(updatedOrder.lat).toBeCloseTo(19.3891, 4);
    expect(updatedOrder.lng).toBeCloseTo(-99.1755, 4);
    expect(updatedOrder.mapsUrl).toBe(
      "https://www.google.com/maps/search/?api=1&query=19.3891,-99.1755",
    );
    expect(updatedOrder.locationSource).toBe("whatsapp_location");
    expect(updatedOrder.locationConfirmed).toBe(true);
    expect(updatedOrder.locationConfirmedAt).toBeTruthy();

    // Verificar notificación push enviada al admin
    expect(recentPushLog.length).toBeGreaterThan(pushCountBefore);
  });
});
