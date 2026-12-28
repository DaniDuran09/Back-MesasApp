import { env } from "../../config/env.js";
import { decryptSecret } from "../../shared/crypto/crypto.js";
import { prismaAdmin, withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";

export interface OutboundWhatsappRecord {
  tenantId: string;
  to: string;
  kind: "text" | "template";
  body?: string;
  templateName?: string;
  mode: "mock" | "live";
  sentAt: Date;
}

export const outboundWhatsappLog: OutboundWhatsappRecord[] = [];

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

export async function isWithin24hWindow(tenantId: string, waId: string): Promise<boolean> {
  const conv = await withTenantTx(tenantId, (tx) =>
    tx.aiConversation.findUnique({
      where: { tenantId_waId: { tenantId, waId } },
      select: { lastCustomerMessageAt: true },
    }),
  );
  if (!conv?.lastCustomerMessageAt) return false;
  return Date.now() - conv.lastCustomerMessageAt.getTime() <= WINDOW_24H_MS;
}

/**
 * Envía texto libre por WhatsApp SOLO si la ventana de 24 horas está activa (TC-09).
 */
export async function sendWhatsappText(
  tenantId: string,
  waId: string,
  text: string,
): Promise<void> {
  const windowOpen = await isWithin24hWindow(tenantId, waId);
  if (!windowOpen) {
    throw new AppError(
      403,
      "WHATSAPP_WINDOW_CLOSED",
      "Ventana de 24 horas cerrada. Debe utilizar una plantilla aprobada de categoría Utilidad.",
    );
  }

  outboundWhatsappLog.push({
    tenantId,
    to: waId,
    kind: "text",
    body: text,
    mode: env.WHATSAPP_MODE,
    sentAt: new Date(),
  });

  if (env.WHATSAPP_MODE === "mock") {
    console.log(`[WHATSAPP:mock -> ${waId}] ${text}`);
    return;
  }

  await dispatchToMetaGraphApi(tenantId, {
    messaging_product: "whatsapp",
    to: waId,
    type: "text",
    text: { body: text },
  });
}

/**
 * Envía una plantilla aprobada de categoría "Utilidad" (permitida fuera de la ventana de 24 h).
 */
export async function sendWhatsappUtilityTemplate(
  tenantId: string,
  waId: string,
  templateName: string,
  languageCode = "es_MX",
  bodyParams: string[] = [],
): Promise<void> {
  outboundWhatsappLog.push({
    tenantId,
    to: waId,
    kind: "template",
    templateName,
    mode: env.WHATSAPP_MODE,
    sentAt: new Date(),
  });

  if (env.WHATSAPP_MODE === "mock") {
    console.log(
      `[WHATSAPP:mock TEMPLATE -> ${waId}] template=${templateName} params=${JSON.stringify(bodyParams)}`,
    );
    return;
  }

  await dispatchToMetaGraphApi(tenantId, {
    messaging_product: "whatsapp",
    to: waId,
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode },
      ...(bodyParams.length > 0
        ? {
            components: [
              {
                type: "body",
                parameters: bodyParams.map((p) => ({ type: "text", text: p })),
              },
            ],
          }
        : {}),
    },
  });
}

async function dispatchToMetaGraphApi(
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const tenant = await prismaAdmin.tenant.findUnique({
    where: { id: tenantId },
    select: { phoneNumberId: true, whatsappAccessTokenEnc: true },
  });
  if (!tenant?.phoneNumberId || !tenant.whatsappAccessTokenEnc) {
    throw new AppError(
      500,
      "WHATSAPP_NOT_CONFIGURED",
      "El inquilino no tiene phoneNumberId o token cifrado de WhatsApp configurado",
    );
  }

  const accessToken = decryptSecret(tenant.whatsappAccessTokenEnc);
  const url = `https://graph.facebook.com/${env.META_GRAPH_API_VERSION}/${tenant.phoneNumberId}/messages`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Meta Graph API error (${res.status}): ${errText}`);
  }
}
