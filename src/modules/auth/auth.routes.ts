import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { UserRole } from "../../generated/prisma/client.js";
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../../shared/auth/jwt.js";
import { verifyPassword } from "../../shared/crypto/crypto.js";
import { prismaApp, withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { requireAuth, requireRole } from "../../shared/middlewares/auth.middleware.js";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10),
});

const fcmSchema = z.object({
  fcmToken: z.string().min(1),
});

interface AuthLookupRow {
  id: string;
  tenant_id: string;
  name: string;
  email: string;
  password_hash: string;
  role: UserRole;
  active: boolean;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/v1/auth/login", async (request) => {
    const body = loginSchema.parse(request.body);
    const rows = await prismaApp.$queryRaw<AuthLookupRow[]>`
      SELECT id, tenant_id, name, email, password_hash, role, active
      FROM auth_lookup_user(${body.email})
    `;
    const user = rows[0];
    if (!user || !user.active) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Credenciales inválidas");
    }

    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Credenciales inválidas");
    }

    const tokenPayload = {
      sub: user.id,
      tenantId: user.tenant_id,
      role: user.role,
      email: user.email,
    };

    const [accessToken, refreshToken] = await Promise.all([
      signAccessToken(tokenPayload),
      signRefreshToken(tokenPayload),
    ]);

    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        tenantId: user.tenant_id,
        name: user.name,
        email: user.email,
        role: user.role,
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
        email: payload.email,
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
        select: { id: true, tenantId: true, name: true, email: true, role: true, fcmToken: true },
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

  // Listar usuarios/choferes del inquilino (para asignación de rutas en Admin)
  app.get(
    "/api/v1/users",
    { preHandler: [requireRole("admin", "superadmin")] },
    async (request) => {
      const { tenantId } = request.authUser!;
      const query = z
        .object({ role: z.enum(["admin", "employee"]).optional() })
        .parse(request.query);

      const users = await withTenantTx(tenantId, (tx) =>
        tx.user.findMany({
          where: {
            active: true,
            ...(query.role ? { role: query.role } : {}),
          },
          select: { id: true, name: true, email: true, role: true, active: true },
          orderBy: { name: "asc" },
        }),
      );
      return { users };
    },
  );
}
