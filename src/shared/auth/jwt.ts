import { SignJWT, jwtVerify } from "jose";
import { env } from "../../config/env.js";
import type { UserRole } from "../../generated/prisma/client.js";

export interface AuthTokenPayload {
  sub: string;
  tenantId: string;
  role: UserRole;
  email: string;
  type: "access" | "refresh";
}

const accessSecret = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const refreshSecret = new TextEncoder().encode(env.JWT_REFRESH_SECRET);

export async function signAccessToken(payload: Omit<AuthTokenPayload, "type">): Promise<string> {
  return new SignJWT({ ...payload, type: "access" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(env.JWT_ACCESS_TTL)
    .sign(accessSecret);
}

export async function signRefreshToken(payload: Omit<AuthTokenPayload, "type">): Promise<string> {
  return new SignJWT({ ...payload, type: "refresh" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(env.JWT_REFRESH_TTL)
    .sign(refreshSecret);
}

export async function verifyAccessToken(token: string): Promise<AuthTokenPayload> {
  const { payload } = await jwtVerify(token, accessSecret);
  return payload as unknown as AuthTokenPayload;
}

export async function verifyRefreshToken(token: string): Promise<AuthTokenPayload> {
  const { payload } = await jwtVerify(token, refreshSecret);
  return payload as unknown as AuthTokenPayload;
}
