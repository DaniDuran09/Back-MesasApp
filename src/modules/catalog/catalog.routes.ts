import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { requireAuth, requireRole } from "../../shared/middlewares/auth.middleware.js";
import {
  createPackage,
  getPackageById,
  listPackages,
  updatePackage,
} from "./packages.service.js";

const createProductSchema = z.object({
  sku: z.string().max(64).optional(),
  name: z.string().min(2).max(160),
  model: z.string().max(120).optional(),
  category: z.string().min(2).max(80),
  description: z.string().max(500).optional(),
  totalQty: z.number().int().min(0),
  dailyPrice: z.number().positive(),
  extraDayRate: z.number().min(0).max(2).default(0.5),
  bufferHours: z.number().int().min(0).max(72).default(4),
});

const updateProductSchema = createProductSchema.partial().extend({
  active: z.boolean().optional(),
});

const createZoneSchema = z.object({
  name: z.string().min(2).max(120),
  postalCodes: z.array(z.string().min(3)).default([]),
  neighborhoods: z.array(z.string().min(2)).default([]),
  flatFee: z.number().min(0),
  extraKmFee: z.number().min(0).default(0),
  maneuverFee: z.number().min(0).default(0),
});

const createVehicleSchema = z.object({
  plates: z.string().min(3).max(32),
  model: z.string().min(2).max(120),
  capacityNotes: z.string().max(300).optional(),
  defaultDriverId: z.string().uuid().optional(),
});

const packageItemSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive(),
});

const createPackageSchema = z.object({
  name: z.string().min(2).max(160),
  description: z.string().max(500).optional(),
  dailyPrice: z.number().positive(),
  items: z.array(packageItemSchema).min(1),
});

const updatePackageSchema = z.object({
  name: z.string().min(2).max(160).optional(),
  description: z.string().max(500).nullable().optional(),
  dailyPrice: z.number().positive().optional(),
  active: z.boolean().optional(),
  items: z.array(packageItemSchema).min(1).optional(),
});

export async function catalogRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/catalog/products", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const query = z
      .object({
        category: z.string().optional(),
        search: z.string().optional(),
        includeInactive: z.string().optional(),
      })
      .parse(request.query);

    const products = await withTenantTx(tenantId, (tx) =>
      tx.product.findMany({
        where: {
          ...(query.includeInactive === "true" ? {} : { active: true }),
          ...(query.category ? { category: { equals: query.category, mode: "insensitive" } } : {}),
          ...(query.search
            ? {
                OR: [
                  { name: { contains: query.search, mode: "insensitive" } },
                  { description: { contains: query.search, mode: "insensitive" } },
                  { sku: { contains: query.search, mode: "insensitive" } },
                ],
              }
            : {}),
        },
        orderBy: { name: "asc" },
      }),
    );

    return { products };
  });

  app.post(
    "/api/v1/catalog/products",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request, reply) => {
      const { tenantId } = request.authUser!;
      const body = createProductSchema.parse(request.body);
      const product = await withTenantTx(tenantId, (tx) =>
        tx.product.create({
          data: {
            tenantId,
            sku: body.sku ?? null,
            name: body.name,
            model: body.model ?? null,
            category: body.category,
            description: body.description ?? null,
            totalQty: body.totalQty,
            dailyPrice: body.dailyPrice.toFixed(2),
            extraDayRate: body.extraDayRate.toFixed(2),
            bufferHours: body.bufferHours,
          },
        }),
      );
      return reply.code(201).send({ product });
    },
  );

  app.patch(
    "/api/v1/catalog/products/:id",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const { tenantId } = request.authUser!;
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = updateProductSchema.parse(request.body);

      const product = await withTenantTx(tenantId, async (tx) => {
        const existing = await tx.product.findUnique({ where: { id } });
        if (!existing) throw new AppError(404, "PRODUCT_NOT_FOUND", "Producto no encontrado");
        return tx.product.update({
          where: { id },
          data: {
            ...(body.sku !== undefined ? { sku: body.sku } : {}),
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.model !== undefined ? { model: body.model } : {}),
            ...(body.category !== undefined ? { category: body.category } : {}),
            ...(body.description !== undefined ? { description: body.description } : {}),
            ...(body.totalQty !== undefined ? { totalQty: body.totalQty } : {}),
            ...(body.dailyPrice !== undefined ? { dailyPrice: body.dailyPrice.toFixed(2) } : {}),
            ...(body.extraDayRate !== undefined
              ? { extraDayRate: body.extraDayRate.toFixed(2) }
              : {}),
            ...(body.bufferHours !== undefined ? { bufferHours: body.bufferHours } : {}),
            ...(body.active !== undefined ? { active: body.active } : {}),
          },
        });
      });

      return { product };
    },
  );

  app.get("/api/v1/catalog/shipping-zones", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const zones = await withTenantTx(tenantId, (tx) =>
      tx.shippingZone.findMany({ where: { active: true }, orderBy: { name: "asc" } }),
    );
    return { zones };
  });

  app.post(
    "/api/v1/catalog/shipping-zones",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request, reply) => {
      const { tenantId } = request.authUser!;
      const body = createZoneSchema.parse(request.body);
      const zone = await withTenantTx(tenantId, (tx) =>
        tx.shippingZone.create({
          data: {
            tenantId,
            name: body.name,
            postalCodes: body.postalCodes,
            neighborhoods: body.neighborhoods,
            flatFee: body.flatFee.toFixed(2),
            extraKmFee: body.extraKmFee.toFixed(2),
            maneuverFee: body.maneuverFee.toFixed(2),
          },
        }),
      );
      return reply.code(201).send({ zone });
    },
  );

  app.get("/api/v1/catalog/vehicles", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const vehicles = await withTenantTx(tenantId, (tx) =>
      tx.vehicle.findMany({ where: { active: true }, orderBy: { model: "asc" } }),
    );
    return { vehicles };
  });

  app.post(
    "/api/v1/catalog/vehicles",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request, reply) => {
      const { tenantId } = request.authUser!;
      const body = createVehicleSchema.parse(request.body);
      const vehicle = await withTenantTx(tenantId, (tx) =>
        tx.vehicle.create({
          data: {
            tenantId,
            plates: body.plates,
            model: body.model,
            capacityNotes: body.capacityNotes ?? null,
            defaultDriverId: body.defaultDriverId ?? null,
          },
        }),
      );
      return reply.code(201).send({ vehicle });
    },
  );

  app.get("/api/v1/catalog/packages", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const query = z
      .object({
        search: z.string().optional(),
        includeInactive: z.string().optional(),
      })
      .parse(request.query);

    const packages = await listPackages(tenantId, {
      ...(query.search ? { search: query.search } : {}),
      includeInactive: query.includeInactive === "true",
    });

    return { packages };
  });

  app.get("/api/v1/catalog/packages/:id", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const pkg = await getPackageById(tenantId, id);
    return { package: pkg };
  });

  app.post(
    "/api/v1/catalog/packages",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request, reply) => {
      const { tenantId } = request.authUser!;
      const body = createPackageSchema.parse(request.body);
      const pkg = await createPackage(tenantId, body);
      return reply.code(201).send({ package: pkg });
    },
  );

  app.patch(
    "/api/v1/catalog/packages/:id",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const { tenantId } = request.authUser!;
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = updatePackageSchema.parse(request.body);
      const pkg = await updatePackage(tenantId, id, body);
      return { package: pkg };
    },
  );
}
