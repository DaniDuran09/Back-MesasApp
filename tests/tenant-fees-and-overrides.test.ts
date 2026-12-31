import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { closeDbPools, withTenantTx } from "../src/shared/db/prisma.js";

let app: FastifyInstance;
let adminToken: string;
let employeeToken: string;
let tenantId: string;
let adminPhone: string;
let productId: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const suffix = String(Date.now()).slice(-8);
  adminPhone = `+52158${suffix}`;

  const regRes = await app.inject({
    method: "POST",
    url: "/api/v1/auth/register",
    payload: {
      businessName: `Negocio Tarifas ${suffix}`,
      officialPhone: adminPhone,
      ownerName: "Admin Tarifas",
      password: "Password123!",
    },
  });
  expect(regRes.statusCode).toBe(201);
  const regBody = regRes.json();
  adminToken = regBody.accessToken;
  tenantId = regBody.user.tenantId;

  // Crear un empleado para validar que no puede usar overrides
  const empPhone = `+52159${suffix}`;
  const empCreate = await app.inject({
    method: "POST",
    url: "/api/v1/users",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: {
      name: "Chofer Tarifas",
      phone: empPhone,
      password: "Password123!",
      role: "employee",
    },
  });
  expect(empCreate.statusCode).toBe(201);

  const empLogin = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { phone: empPhone, password: "Password123!" },
  });
  expect(empLogin.statusCode).toBe(200);
  employeeToken = empLogin.json().accessToken;

  const product = await withTenantTx(tenantId, (tx) =>
    tx.product.create({
      data: {
        tenantId,
        name: `Mesa Tarifas ${suffix}`,
        category: "Mesas",
        totalQty: 50,
        dailyPrice: "100.00",
      },
    }),
  );
  productId = product.id;
});

afterAll(async () => {
  await app.close();
  await closeDbPools();
});

describe("Tarifas configurables del Tenant y overrides en cotización/pre-reserva", () => {
  it("Negocio recién creado tiene defaultShippingFee=0 y defaultNightDeliveryFee=0 y cotiza con $0 de flete/nocturno", async () => {
    const settingsRes = await app.inject({
      method: "GET",
      url: "/api/v1/tenant/settings",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(settingsRes.statusCode).toBe(200);
    const { settings } = settingsRes.json();
    expect(Number(settings.defaultShippingFee)).toBe(0);
    expect(Number(settings.defaultManeuverFee)).toBe(0);
    expect(Number(settings.defaultNightDeliveryFee)).toBe(0);

    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/quote",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        items: [{ productId, quantity: 3 }],
        eventStart: "2028-08-01T15:00:00.000Z",
        eventEnd: "2028-08-01T23:00:00.000Z",
        hasComplexManeuver: true,
        nightDelivery: true,
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    const { quote } = quoteRes.json();
    expect(quote.subtotalAmount).toBe(300);
    expect(quote.shippingFee).toBe(0);
    expect(quote.maneuverFee).toBe(0);
    expect(quote.totalAmount).toBe(300);
  });

  it("PATCH /tenant/settings actualiza tarifas por defecto, se reflejan en /auth/me y /auth/login, y se aplican al cotizar", async () => {
    const patchRes = await app.inject({
      method: "PATCH",
      url: "/api/v1/tenant/settings",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        defaultShippingFee: 250,
        defaultManeuverFee: 120,
        defaultNightDeliveryFee: 180,
        preReserveHours: 4,
        originAddress: "Bodega Central #10",
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const { settings } = patchRes.json();
    expect(Number(settings.defaultShippingFee)).toBe(250);
    expect(Number(settings.defaultManeuverFee)).toBe(120);
    expect(Number(settings.defaultNightDeliveryFee)).toBe(180);
    expect(settings.preReserveHours).toBe(4);
    expect(settings.originAddress).toBe("Bodega Central #10");

    // Verificar en /auth/me y /auth/login
    const meRes = await app.inject({
      method: "GET",
      url: "/api/v1/auth/me",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(Number(meRes.json().user.tenant.defaultShippingFee)).toBe(250);
    expect(Number(meRes.json().user.tenant.defaultNightDeliveryFee)).toBe(180);

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { phone: adminPhone, password: "Password123!" },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(Number(loginRes.json().user.tenant.defaultShippingFee)).toBe(250);
    expect(Number(loginRes.json().user.tenant.defaultManeuverFee)).toBe(120);

    // Cotizar sin overrides -> debe usar 250 de flete + (120 + 180) de maniobra/nocturno
    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/quote",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        items: [{ productId, quantity: 2 }],
        eventStart: "2028-08-05T15:00:00.000Z",
        eventEnd: "2028-08-05T23:00:00.000Z",
        hasComplexManeuver: true,
        nightDelivery: true,
      },
    });
    expect(quoteRes.statusCode).toBe(200);
    const { quote } = quoteRes.json();
    expect(quote.subtotalAmount).toBe(200);
    expect(quote.shippingFee).toBe(250);
    expect(quote.maneuverFee).toBe(300);
    expect(quote.totalAmount).toBe(750);
  });

  it("shippingFeeOverride y maneuverFeeOverride funcionan para admin en /quote y /pre-reserve, y se ignoran para employee", async () => {
    const eventStart = "2028-08-10T15:00:00.000Z";
    const eventEnd = "2028-08-10T23:00:00.000Z";

    // 1. Admin cotiza con flete cortesía ($0) y maniobra personalizada ($75)
    const quoteZeroRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/quote",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        items: [{ productId, quantity: 2 }],
        eventStart,
        eventEnd,
        nightDelivery: true,
        shippingFeeOverride: 0,
        maneuverFeeOverride: 75,
      },
    });
    expect(quoteZeroRes.statusCode).toBe(200);
    const qZero = quoteZeroRes.json().quote;
    expect(qZero.subtotalAmount).toBe(200);
    expect(qZero.shippingFee).toBe(0);
    expect(qZero.maneuverFee).toBe(75);
    expect(qZero.totalAmount).toBe(275);

    // 2. Admin pre-reserva con shippingFeeOverride: 0 y maneuverFeeOverride: 50
    const preRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/pre-reserve",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        waId: `+52155${String(Date.now()).slice(-8)}`,
        customerName: "Cliente Cortesía",
        items: [{ productId, quantity: 2 }],
        eventStart,
        eventEnd,
        eventAddress: "Calle Sin Flete 100",
        shippingFeeOverride: 0,
        maneuverFeeOverride: 50,
        idempotencyKey: `override-idem-${randomUUID()}`,
      },
    });
    expect(preRes.statusCode).toBe(201);
    const { order } = preRes.json();
    expect(Number(order.subtotalAmount)).toBe(200);
    expect(Number(order.shippingFee)).toBe(0);
    expect(Number(order.maneuverFee)).toBe(50);
    expect(Number(order.totalAmount)).toBe(250);

    // 3. Employee intenta enviar shippingFeeOverride: 0 en /quote -> debe ignorarse y aplicar default (250)
    const empQuoteRes = await app.inject({
      method: "POST",
      url: "/api/v1/orders/quote",
      headers: { authorization: `Bearer ${employeeToken}` },
      payload: {
        items: [{ productId, quantity: 1 }],
        eventStart,
        eventEnd,
        shippingFeeOverride: 0,
        maneuverFeeOverride: 0,
        nightDelivery: true,
      },
    });
    expect(empQuoteRes.statusCode).toBe(200);
    const empQuote = empQuoteRes.json().quote;
    expect(empQuote.shippingFee).toBe(250);
    expect(empQuote.maneuverFee).toBe(180);
  });
});
