import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../../config/env.js";
import { verifyMetaSignature } from "../../shared/crypto/crypto.js";
import { prismaAdmin } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { enqueueWhatsappDebounce } from "../../shared/queue/boss.js";
import { processConsolidatedWhatsappTurn } from "../ai-assistant/llm.adapter.js";
import { applyWhatsappLocationToActiveOrder } from "../orders/orders.service.js";

interface MetaWebhookPayload {
  entry?: Array<{
    changes?: Array<{
      value?: {
        metadata?: { phone_number_id?: string };
        messages?: Array<{
          id?: string;
          from?: string;
          type?: string;
          text?: { body?: string };
          location?: {
            latitude?: number;
            longitude?: number;
            name?: string;
            address?: string;
          };
        }>;
      };
    }>;
  }>;
}

export async function whatsappRoutes(app: FastifyInstance): Promise<void> {
  const handleVerifyWebhook = async (request: FastifyRequest, reply: FastifyReply) => {
    const query = z
      .object({
        "hub.mode": z.string().optional(),
        "hub.verify_token": z.string().optional(),
        "hub.challenge": z.string().optional(),
      })
      .parse(request.query);

    if (
      query["hub.mode"] === "subscribe" &&
      query["hub.verify_token"] === env.META_WEBHOOK_VERIFY_TOKEN &&
      query["hub.challenge"]
    ) {
      return reply.code(200).type("text/plain").send(query["hub.challenge"]);
    }
    throw new AppError(403, "WEBHOOK_VERIFY_FAILED", "Token de verificación de Meta inválido");
  };

  const handleIncomingWebhook = async (request: FastifyRequest, reply: FastifyReply) => {
    const rawBody = (request as unknown as { rawBody?: Buffer }).rawBody;
    const signature = request.headers["x-hub-signature-256"] as string | undefined;

    if (!rawBody || !verifyMetaSignature(rawBody, signature)) {
      throw new AppError(401, "INVALID_SIGNATURE", "Firma X-Hub-Signature-256 inválida");
    }

    const payload = request.body as MetaWebhookPayload;
    const entries = payload.entry ?? [];

    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        const phoneNumberId = change.value?.metadata?.phone_number_id;
        const messages = change.value?.messages ?? [];
        if (!phoneNumberId || messages.length === 0) continue;

        const tenant = await prismaAdmin.tenant.findUnique({
          where: { phoneNumberId },
          select: { id: true },
        });
        if (!tenant) continue;

        for (const msg of messages) {
          if (!msg.id || !msg.from) continue;

          const isLocationMsg =
            msg.type === "location" &&
            typeof msg.location?.latitude === "number" &&
            typeof msg.location?.longitude === "number";

          const bodyText = isLocationMsg
            ? `[Ubicación GPS: ${msg.location!.latitude}, ${msg.location!.longitude}${msg.location!.name ? ` (${msg.location!.name})` : ""}${msg.location!.address ? ` - ${msg.location!.address}` : ""}]`
            : (msg.text?.body ?? "");

          if (!bodyText) continue;

          // Deduplicación estricta por wamid (UNIQUE) — TC-05
          try {
            await prismaAdmin.webhookMessage.create({
              data: {
                wamid: msg.id,
                tenantId: tenant.id,
                waId: msg.from,
                body: bodyText,
              },
            });
          } catch {
            // Colisión de UNIQUE: mensaje duplicado de Meta -> ignorar limpiamente
            continue;
          }

          if (isLocationMsg) {
            await applyWhatsappLocationToActiveOrder(tenant.id, msg.from, {
              latitude: msg.location!.latitude!,
              longitude: msg.location!.longitude!,
              ...(msg.location!.name ? { name: msg.location!.name } : {}),
              ...(msg.location!.address ? { address: msg.location!.address } : {}),
            });
          }

          await enqueueWhatsappDebounce(tenant.id, msg.from);
        }
      }
    }

    // Responder HTTP 200 OK en < 500 ms
    return reply.code(200).send({ ok: true });
  };

  // 1. Verificación inicial de Meta (hub.challenge) — disponible en ambas rutas
  app.get("/webhooks/whatsapp", handleVerifyWebhook);
  app.get("/api/v1/webhooks/whatsapp", handleVerifyWebhook);

  // 2. Recepción de eventos de Meta (raw body + HMAC SHA-256 + deduplicación wamid + debounce pg-boss)
  app.post("/webhooks/whatsapp", handleIncomingWebhook);
  app.post("/api/v1/webhooks/whatsapp", handleIncomingWebhook);

  // 3. Simulador local para pruebas cerradas ($0, deshabilitado en producción)
  if (env.NODE_ENV !== "production") {
    app.post("/api/v1/dev/whatsapp/simulate", async (request) => {
      const body = z
        .object({
          tenantSlug: z.string().default("eventos-la-estrella"),
          waId: z.string().default("+5215511112222"),
          message: z.string().min(1),
          immediate: z.boolean().default(true),
        })
        .parse(request.body);

      const tenant = await prismaAdmin.tenant.findUnique({
        where: { slug: body.tenantSlug },
        select: { id: true },
      });
      if (!tenant) throw new AppError(404, "TENANT_NOT_FOUND", "Inquilino de prueba no encontrado");

      const wamid = `sim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await prismaAdmin.webhookMessage.create({
        data: {
          wamid,
          tenantId: tenant.id,
          waId: body.waId,
          body: body.message,
        },
      });

      if (body.immediate) {
        const res = await processConsolidatedWhatsappTurn(tenant.id, body.waId);
        return { wamid, mode: "immediate", ...res };
      }

      await enqueueWhatsappDebounce(tenant.id, body.waId);
      return { wamid, mode: "debounced", delaySeconds: env.WHATSAPP_DEBOUNCE_SECONDS };
    });
  }
}
