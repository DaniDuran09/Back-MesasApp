import { PgBoss } from "pg-boss";
import { env } from "../../config/env.js";

export const QUEUE_NAMES = {
  WHATSAPP_DEBOUNCE: "whatsapp.process-turn",
  ORDER_PRE_RESERVE_WARNING: "orders.pre-reserve-warning",
  ORDER_EXPIRE_PRE_RESERVE: "orders.expire-pre-reserve",
} as const;

let boss: PgBoss | null = null;

export async function startQueue(): Promise<PgBoss> {
  if (boss) return boss;
  boss = new PgBoss({
    connectionString: env.DATABASE_URL,
  });
  boss.on("error", (err) => {
    console.error("[pg-boss] Error:", err);
  });
  await boss.start();

  // Crear colas explícitamente (requerido en pg-boss v10+/v12)
  for (const queue of Object.values(QUEUE_NAMES)) {
    await boss.createQueue(queue);
  }
  return boss;
}

export function getQueue(): PgBoss | null {
  return boss;
}

export async function stopQueue(): Promise<void> {
  if (!boss) return;
  await boss.stop({ graceful: true, timeout: 5000 });
  boss = null;
}

export async function schedulePreReserveJobs(
  tenantId: string,
  orderId: string,
  folio: number,
  expiresAt: Date,
): Promise<void> {
  if (!boss) return;

  const warningAt = new Date(expiresAt.getTime() - 30 * 60 * 1000);
  if (warningAt.getTime() > Date.now()) {
    await boss.send(
      QUEUE_NAMES.ORDER_PRE_RESERVE_WARNING,
      { tenantId, orderId, folio },
      {
        startAfter: warningAt,
        singletonKey: `warn:${orderId}`,
      },
    );
  }

  await boss.send(
    QUEUE_NAMES.ORDER_EXPIRE_PRE_RESERVE,
    { tenantId, orderId, folio },
    {
      startAfter: expiresAt,
      singletonKey: `expire:${orderId}`,
    },
  );
}

export async function enqueueWhatsappDebounce(tenantId: string, waId: string): Promise<void> {
  if (!boss) return;
  const singletonKey = `debounce:${tenantId}:${waId}`;
  // Reprogramar ventana de debounce: enviar con startAfter = N segundos
  await boss.send(
    QUEUE_NAMES.WHATSAPP_DEBOUNCE,
    { tenantId, waId },
    {
      startAfter: env.WHATSAPP_DEBOUNCE_SECONDS,
      singletonKey,
      retryLimit: 3,
      retryBackoff: true,
    },
  );
}
