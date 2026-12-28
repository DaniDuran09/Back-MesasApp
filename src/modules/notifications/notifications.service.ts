import { importPKCS8, SignJWT } from "jose";
import { env } from "../../config/env.js";
import { withTenantTx } from "../../shared/db/prisma.js";

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface SentPushRecord {
  tenantId: string;
  role: "admin" | "employee";
  userId?: string;
  payload: PushPayload;
  mode: "mock" | "fcm";
  sentAt: Date;
}

// Registro en memoria útil para pruebas automatizadas en entorno cerrado
export const recentPushLog: SentPushRecord[] = [];

async function getFcmAccessToken(): Promise<string> {
  const privateKey = await importPKCS8(
    env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    "RS256",
  );
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({
    scope: "https://www.googleapis.com/auth/firebase.messaging",
  })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(env.FIREBASE_CLIENT_EMAIL)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(privateKey);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) {
    throw new Error(`FCM OAuth token exchange failed: ${res.status}`);
  }
  const json = (await res.json()) as { access_token: string };
  return json.access_token;
}

export async function sendPushToTenantRole(
  tenantId: string,
  role: "admin" | "employee",
  payload: PushPayload,
  targetUserId?: string,
): Promise<void> {
  recentPushLog.push({
    tenantId,
    role,
    ...(targetUserId ? { userId: targetUserId } : {}),
    payload,
    mode: env.PUSH_MODE,
    sentAt: new Date(),
  });

  if (env.PUSH_MODE === "mock" || !env.FIREBASE_PROJECT_ID || !env.FIREBASE_PRIVATE_KEY) {
    console.log(
      `[PUSH:mock] tenant=${tenantId} role=${role}${targetUserId ? ` user=${targetUserId}` : ""} | ${payload.title} — ${payload.body}`,
    );
    return;
  }

  const users = await withTenantTx(tenantId, (tx) =>
    tx.user.findMany({
      where: {
        role,
        active: true,
        fcmToken: { not: null },
        ...(targetUserId ? { id: targetUserId } : {}),
      },
      select: { fcmToken: true },
    }),
  );

  const tokens = users.map((u) => u.fcmToken).filter((t): t is string => Boolean(t));
  if (tokens.length === 0) return;

  const accessToken = await getFcmAccessToken();
  const url = `https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`;

  await Promise.allSettled(
    tokens.map((token) =>
      fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title: payload.title, body: payload.body },
            data: payload.data ?? {},
          },
        }),
      }),
    ),
  );
}
