import { processConsolidatedWhatsappTurn } from "../../modules/ai-assistant/llm.adapter.js";
import { sendPushToTenantRole } from "../../modules/notifications/notifications.service.js";
import { expirePreReservation } from "../../modules/orders/orders.service.js";
import { withTenantTx } from "../db/prisma.js";
import { getQueue, QUEUE_NAMES } from "./boss.js";

export async function registerQueueWorkers(): Promise<void> {
  const boss = getQueue();
  if (!boss) return;

  await boss.work<{ tenantId: string; waId: string }>(
    QUEUE_NAMES.WHATSAPP_DEBOUNCE,
    async (jobs) => {
      for (const job of jobs) {
        await processConsolidatedWhatsappTurn(job.data.tenantId, job.data.waId);
      }
    },
  );

  await boss.work<{ tenantId: string; orderId: string; folio: number }>(
    QUEUE_NAMES.ORDER_PRE_RESERVE_WARNING,
    async (jobs) => {
      for (const job of jobs) {
        const { tenantId, orderId, folio } = job.data;
        const stillPending = await withTenantTx(tenantId, async (tx) => {
          const order = await tx.order.findUnique({
            where: { id: orderId },
            select: { status: true },
          });
          return order?.status === "pre_reserved";
        });
        if (stillPending) {
          await sendPushToTenantRole(tenantId, "admin", {
            title: `Pre-reserva #${folio} por vencer`,
            body: `Atención: la pre-reserva #${folio} vencerá en 30 minutos. Confirma el anticipo o el inventario será liberado automáticamente.`,
            data: { orderId, type: "pre_reserve_warning" },
          });
        }
      }
    },
  );

  await boss.work<{ tenantId: string; orderId: string }>(
    QUEUE_NAMES.ORDER_EXPIRE_PRE_RESERVE,
    async (jobs) => {
      for (const job of jobs) {
        await expirePreReservation(job.data.tenantId, job.data.orderId);
      }
    },
  );
}
