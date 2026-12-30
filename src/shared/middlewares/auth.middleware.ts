import type { FastifyReply, FastifyRequest } from "fastify";
import type { UserRole } from "../../generated/prisma/client.js";
import { verifyAccessToken } from "../auth/jwt.js";
import { AppError } from "../errors/app-error.js";

export interface AuthenticatedUser {
  userId: string;
  tenantId: string;
  role: UserRole;
  phone: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

export async function requireAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const header = request.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    throw new AppError(401, "UNAUTHORIZED", "Missing or invalid Authorization header");
  }
  const token = header.slice("Bearer ".length).trim();
  try {
    const payload = await verifyAccessToken(token);
    if (payload.type !== "access") {
      throw new AppError(401, "INVALID_TOKEN", "Invalid token type");
    }
    request.authUser = {
      userId: payload.sub,
      tenantId: payload.tenantId,
      role: payload.role,
      phone: payload.phone,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, "INVALID_TOKEN", "Invalid or expired access token");
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await requireAuth(request, reply);
    if (!request.authUser || !allowedRoles.includes(request.authUser.role)) {
      throw new AppError(403, "FORBIDDEN", "Insufficient permissions for this resource");
    }
  };
}
