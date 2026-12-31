import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { UserRole } from "../../generated/prisma/client.js";
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../../shared/auth/jwt.js";
import { hashPassword, verifyPassword } from "../../shared/crypto/crypto.js";
import { prismaAdmin, prismaApp, withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { requireAuth, requireRole } from "../../shared/middlewares/auth.middleware.js";

/**
 * Normaliza un número telefónico a formato E.164.
 * - 10 dígitos locales (México) -> +52XXXXXXXXXX
 * - 12 dígitos iniciando en 52 -> +52XXXXXXXXXX
 * - Con prefijo + -> conserva dígitos (10 a 15)
 */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) {
    return `+52${digits}`;
  }
  if (digits.length === 12 && digits.startsWith("52")) {
    return `+${digits}`;
  }
  if (digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  throw new AppError(
    400,
    "INVALID_PHONE",
    "Ingresa un número de teléfono válido (10 dígitos o formato internacional +52...).",
  );
}

function slugifyBusinessName(name: string): string {
  const base = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${base || "negocio"}-${suffix}`;
}

const registerSchema = z.object({
  businessName: z.string().trim().min(2, "Ingresa el nombre de tu negocio").max(120),
  officialPhone: z.string().min(10, "Ingresa el teléfono oficial del negocio"),
  ownerName: z.string().trim().min(2, "Ingresa tu nombre completo").max(120),
  ownerPhone: z.string().min(10).optional(),
  password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres"),
  email: z.string().trim().email("Correo inválido").optional().or(z.literal("")),
});

const loginSchema = z.object({
  phone: z.string().min(10, "Ingresa tu número de teléfono"),
  password: z.string().min(6),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10),
});

const fcmSchema = z.object({
  fcmToken: z.string().min(1),
});

const createUserSchema = z.object({
  name: z.string().trim().min(2, "Ingresa el nombre completo").max(120),
  phone: z.string().min(10, "Ingresa un número de teléfono válido"),
  password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres"),
  role: z.enum(["employee", "admin"]).default("employee"),
  email: z.string().trim().email("Correo inválido").optional().or(z.literal("")),
});

const updateTenantSettingsSchema = z.object({
  defaultShippingFee: z.number().min(0).optional(),
  defaultManeuverFee: z.number().min(0).optional(),
  defaultNightDeliveryFee: z.number().min(0).optional(),
  preReserveHours: z.number().int().min(1).max(72).optional(),
  originAddress: z.string().max(500).nullable().optional(),
});

const TENANT_SETTINGS_SELECT = {
  defaultShippingFee: true,
  defaultManeuverFee: true,
  defaultNightDeliveryFee: true,
  preReserveHours: true,
  currency: true,
  originAddress: true,
} as const;

interface AuthLookupRow {
  id: string;
  tenant_id: string;
  name: string;
  phone: string;
  email: string | null;
  password_hash: string;
  role: UserRole;
  active: boolean;
  tenant_name: string;
  tenant_slug: string;
  tenant_official_phone: string;
  subscription_status: string;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Registro de nuevo negocio + cuenta administrador vinculada al teléfono único
  app.post("/api/v1/auth/register", async (request, reply) => {
    const body = registerSchema.parse(request.body);
    const normalizedOfficialPhone = normalizePhone(body.officialPhone);
    const normalizedOwnerPhone = normalizePhone(body.ownerPhone ?? body.officialPhone);
    const normalizedEmail = body.email && body.email.trim() ? body.email.trim().toLowerCase() : null;

    const existingTenant = await prismaAdmin.tenant.findUnique({
      where: { officialPhone: normalizedOfficialPhone },
      select: { id: true },
    });
    if (existingTenant) {
      throw new AppError(
        409,
        "PHONE_ALREADY_REGISTERED",
        "Ya existe un negocio registrado con ese número de teléfono.",
      );
    }

    const existingUser = await prismaAdmin.user.findUnique({
      where: { phone: normalizedOwnerPhone },
      select: { id: true },
    });
    if (existingUser) {
      throw new AppError(
        409,
        "PHONE_ALREADY_REGISTERED",
        "Ya existe una cuenta registrada con ese número de teléfono.",
      );
    }

    if (normalizedEmail) {
      const existingEmail = await prismaAdmin.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true },
      });
      if (existingEmail) {
        throw new AppError(
          409,
          "EMAIL_ALREADY_REGISTERED",
          "Ese correo electrónico ya está asociado a otra cuenta.",
        );
      }
    }

    const passwordHash = await hashPassword(body.password);
    const slug = slugifyBusinessName(body.businessName);

    const { tenant, user } = await prismaAdmin.$transaction(async (tx) => {
      const createdTenant = await tx.tenant.create({
        data: {
          slug,
          name: body.businessName,
          officialPhone: normalizedOfficialPhone,
          subscriptionStatus: "trial",
        },
        select: {
          id: true,
          name: true,
          slug: true,
          officialPhone: true,
          subscriptionStatus: true,
          defaultShippingFee: true,
          defaultManeuverFee: true,
          defaultNightDeliveryFee: true,
        },
      });

      const createdUser = await tx.user.create({
        data: {
          tenantId: createdTenant.id,
          name: body.ownerName,
          phone: normalizedOwnerPhone,
          email: normalizedEmail,
          passwordHash,
          role: "admin",
          active: true,
        },
        select: {
          id: true,
          tenantId: true,
          name: true,
          phone: true,
          email: true,
          role: true,
        },
      });

      return { tenant: createdTenant, user: createdUser };
    });

    const tokenPayload = {
      sub: user.id,
      tenantId: user.tenantId,
      role: user.role,
      phone: user.phone,
    };

    const [accessToken, refreshToken] = await Promise.all([
      signAccessToken(tokenPayload),
      signRefreshToken(tokenPayload),
    ]);

    return reply.code(201).send({
      accessToken,
      refreshToken,
      user: {
        ...user,
        tenant,
      },
    });
  });

  app.post("/api/v1/auth/login", async (request) => {
    const body = loginSchema.parse(request.body);
    const normalizedPhone = normalizePhone(body.phone);

    const rows = await prismaApp.$queryRaw<AuthLookupRow[]>`
      SELECT
        id,
        tenant_id,
        name,
        phone,
        email,
        password_hash,
        role,
        active,
        tenant_name,
        tenant_slug,
        tenant_official_phone,
        subscription_status
      FROM auth_lookup_user(${normalizedPhone})
    `;
    const user = rows[0];
    if (!user || !user.active) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Teléfono o contraseña incorrectos");
    }

    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Teléfono o contraseña incorrectos");
    }

    const tokenPayload = {
      sub: user.id,
      tenantId: user.tenant_id,
      role: user.role,
      phone: user.phone,
    };

    const [accessToken, refreshToken, tenantFees] = await Promise.all([
      signAccessToken(tokenPayload),
      signRefreshToken(tokenPayload),
      prismaAdmin.tenant.findUnique({
        where: { id: user.tenant_id },
        select: {
          defaultShippingFee: true,
          defaultManeuverFee: true,
          defaultNightDeliveryFee: true,
        },
      }),
    ]);

    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        tenantId: user.tenant_id,
        name: user.name,
        phone: user.phone,
        email: user.email,
        role: user.role,
        tenant: {
          id: user.tenant_id,
          name: user.tenant_name,
          slug: user.tenant_slug,
          officialPhone: user.tenant_official_phone,
          subscriptionStatus: user.subscription_status,
          defaultShippingFee: tenantFees?.defaultShippingFee ?? "0.00",
          defaultManeuverFee: tenantFees?.defaultManeuverFee ?? "0.00",
          defaultNightDeliveryFee: tenantFees?.defaultNightDeliveryFee ?? "0.00",
        },
      },
    };
  });

  app.post("/api/v1/auth/refresh", async (request) => {
    const body = refreshSchema.parse(request.body);
    try {
      const payload = await verifyRefreshToken(body.refreshToken);
      if (payload.type !== "refresh") {
        throw new AppError(401, "INVALID_TOKEN", "Invalid refresh token");
      }
      const nextPayload = {
        sub: payload.sub,
        tenantId: payload.tenantId,
        role: payload.role,
        phone: payload.phone,
      };
      const [accessToken, refreshToken] = await Promise.all([
        signAccessToken(nextPayload),
        signRefreshToken(nextPayload),
      ]);
      return { accessToken, refreshToken };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(401, "INVALID_TOKEN", "Refresh token expirado o inválido");
    }
  });

  app.get("/api/v1/auth/me", { preHandler: [requireAuth] }, async (request) => {
    const auth = request.authUser!;
    const user = await withTenantTx(auth.tenantId, (tx) =>
      tx.user.findUnique({
        where: { id: auth.userId },
        select: {
          id: true,
          tenantId: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          fcmToken: true,
          tenant: {
            select: {
              id: true,
              name: true,
              slug: true,
              officialPhone: true,
              subscriptionStatus: true,
              defaultShippingFee: true,
              defaultManeuverFee: true,
              defaultNightDeliveryFee: true,
            },
          },
        },
      }),
    );
    if (!user) throw new AppError(404, "USER_NOT_FOUND", "Usuario no encontrado");
    return { user };
  });

  app.patch("/api/v1/auth/fcm-token", { preHandler: [requireAuth] }, async (request) => {
    const auth = request.authUser!;
    const body = fcmSchema.parse(request.body);
    await withTenantTx(auth.tenantId, (tx) =>
      tx.user.update({
        where: { id: auth.userId },
        data: { fcmToken: body.fcmToken },
      }),
    );
    return { ok: true };
  });

  // Listar usuarios operativos del inquilino (empleados y administradores para asignación de rutas)
  app.get(
    "/api/v1/users",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const { tenantId } = request.authUser!;
      const query = z
        .object({ role: z.enum(["admin", "employee", "superadmin"]).optional() })
        .parse(request.query);

      const users = await withTenantTx(tenantId, (tx) =>
        tx.user.findMany({
          where: {
            active: true,
            ...(query.role ? { role: query.role } : {}),
          },
          select: { id: true, tenantId: true, name: true, phone: true, email: true, role: true, active: true },
          orderBy: { name: "asc" },
        }),
      );
      return { users };
    },
  );

  // Alta de repartidores / empleados por el administrador del negocio
  app.post(
    "/api/v1/users",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request, reply) => {
      const { tenantId, userId } = request.authUser!;
      const body = createUserSchema.parse(request.body);
      const normalizedPhone = normalizePhone(body.phone);
      const normalizedEmail = body.email && body.email.trim() ? body.email.trim().toLowerCase() : null;

      const existingPhone = await prismaAdmin.user.findUnique({
        where: { phone: normalizedPhone },
        select: { id: true },
      });
      if (existingPhone) {
        throw new AppError(
          409,
          "PHONE_ALREADY_REGISTERED",
          "Ese número de teléfono ya está registrado en el sistema.",
        );
      }

      if (normalizedEmail) {
        const existingEmail = await prismaAdmin.user.findUnique({
          where: { email: normalizedEmail },
          select: { id: true },
        });
        if (existingEmail) {
          throw new AppError(
            409,
            "EMAIL_ALREADY_REGISTERED",
            "Ese correo electrónico ya está registrado en el sistema.",
          );
        }
      }

      const passwordHash = await hashPassword(body.password);

      const user = await withTenantTx(tenantId, async (tx) => {
        const created = await tx.user.create({
          data: {
            tenantId,
            name: body.name,
            phone: normalizedPhone,
            email: normalizedEmail,
            passwordHash,
            role: body.role,
            active: true,
          },
          select: {
            id: true,
            tenantId: true,
            name: true,
            phone: true,
            email: true,
            role: true,
            active: true,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            userId,
            action: "USER_CREATED",
            entityType: "user",
            entityId: created.id,
            metadata: { role: created.role, phone: created.phone },
          },
        });

        return created;
      });

      return reply.code(201).send({ user });
    },
  );

  // Configuración de tarifas por defecto y operación del negocio (Tenant)
  app.get(
    "/api/v1/tenant/settings",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const { tenantId } = request.authUser!;
      const settings = await withTenantTx(tenantId, (tx) =>
        tx.tenant.findUnique({
          where: { id: tenantId },
          select: TENANT_SETTINGS_SELECT,
        }),
      );
      if (!settings) {
        throw new AppError(404, "TENANT_NOT_FOUND", "Negocio no encontrado");
      }
      return { settings };
    },
  );

  app.patch(
    "/api/v1/tenant/settings",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const { tenantId, userId } = request.authUser!;
      const body = updateTenantSettingsSchema.parse(request.body);

      const settings = await withTenantTx(tenantId, async (tx) => {
        const updated = await tx.tenant.update({
          where: { id: tenantId },
          data: {
            ...(body.defaultShippingFee !== undefined
              ? { defaultShippingFee: body.defaultShippingFee.toFixed(2) }
              : {}),
            ...(body.defaultManeuverFee !== undefined
              ? { defaultManeuverFee: body.defaultManeuverFee.toFixed(2) }
              : {}),
            ...(body.defaultNightDeliveryFee !== undefined
              ? { defaultNightDeliveryFee: body.defaultNightDeliveryFee.toFixed(2) }
              : {}),
            ...(body.preReserveHours !== undefined
              ? { preReserveHours: body.preReserveHours }
              : {}),
            ...(body.originAddress !== undefined ? { originAddress: body.originAddress } : {}),
          },
          select: TENANT_SETTINGS_SELECT,
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            userId,
            action: "TENANT_SETTINGS_UPDATED",
            entityType: "tenant",
            entityId: tenantId,
            metadata: {
              defaultShippingFee: Number(updated.defaultShippingFee),
              defaultManeuverFee: Number(updated.defaultManeuverFee),
              defaultNightDeliveryFee: Number(updated.defaultNightDeliveryFee),
              preReserveHours: updated.preReserveHours,
              originAddress: updated.originAddress,
            },
          },
        });

        return updated;
      });

      return { settings };
    },
  );
}
