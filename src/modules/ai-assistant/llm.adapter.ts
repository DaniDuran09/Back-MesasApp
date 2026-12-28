import { env } from "../../config/env.js";
import { prismaAdmin, withTenantTx } from "../../shared/db/prisma.js";
import { sendPushToTenantRole } from "../notifications/notifications.service.js";
import { sendWhatsappText } from "../whatsapp/whatsapp.service.js";
import { AI_TOOL_DEFINITIONS, executeAiTool } from "./tools.js";

interface LlmTurnResult {
  replyText: string;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
}

const MAX_TURNS_WITHOUT_QUOTE = 15;

function buildSystemPrompt(tenantName: string, currency: string, catalogSummary: string): string {
  const nowIso = new Date().toISOString();
  return [
    `Eres el asistente virtual de ${tenantName} para renta de mobiliario para eventos.`,
    `Fecha/hora actual del sistema (UTC): ${nowIso}. Convierte fechas relativas ("próximo sábado") a YYYY-MM-DD y pide confirmación.`,
    `Principio estricto: NUNCA inventes precios, descuentos ni confirmes pedidos definitivos. Usa las herramientas del backend.`,
    `Si el cliente pregunta si eres IA, identifícate como asistente automatizado y ofrece atención humana.`,
    `Moneda local: ${currency}.`,
    `Catálogo activo condensado:\n${catalogSummary}`,
  ].join("\n\n");
}

async function runMockProvider(
  tenantId: string,
  waId: string,
  userMessage: string,
  preReserveHours: number,
): Promise<LlmTurnResult> {
  const lower = userMessage.toLowerCase();

  if (lower.includes("humano") || lower.includes("persona") || lower.includes("descuento")) {
    await executeAiTool({ tenantId, waId, preReserveHours }, "escalar_a_humano", {
      motivo: "Solicitud de atención humana o descuento especial",
      resumen_caso: userMessage,
    });
    return {
      replyText:
        "Con gusto te comunico con un asesor humano de nuestro equipo. En breve te atenderán por este mismo chat.",
      promptTokens: 120,
      completionTokens: 30,
      estimatedCostUsd: 0,
    };
  }

  const products = (await executeAiTool(
    { tenantId, waId, preReserveHours },
    "buscar_catalogo",
    {},
  )) as Array<{ name: string; dailyPrice: string; category: string }>;

  const list = products
    .slice(0, 5)
    .map((p) => `• ${p.name} ($${p.dailyPrice} MXN / jornada)`)
    .join("\n");

  return {
    replyText: `¡Hola! Soy el asistente automatizado de SillitasApp (modo pruebas). Recibí tu mensaje: "${userMessage}".\n\nAlgunos artículos disponibles:\n${list}\n\nCompárteme fecha de tu evento, cantidades y colonia/código postal para cotizarte.`,
    promptTokens: 150,
    completionTokens: 55,
    estimatedCostUsd: 0,
  };
}

async function runGeminiProvider(
  systemPrompt: string,
  history: Array<{ role: string; content: string }>,
): Promise<LlmTurnResult> {
  const model = env.LLM_MODEL || "gemini-2.0-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: history.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      })),
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API error (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };

  const replyText =
    data.candidates?.[0]?.content?.parts?.[0]?.text ??
    "Disculpa, no pude procesar tu solicitud en este momento.";
  const promptTokens = data.usageMetadata?.promptTokenCount ?? 0;
  const completionTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
  const estimatedCostUsd = Number(((promptTokens * 0.1 + completionTokens * 0.4) / 1_000_000).toFixed(6));

  return { replyText, promptTokens, completionTokens, estimatedCostUsd };
}

async function runOpenAiProvider(
  systemPrompt: string,
  history: Array<{ role: string; content: string }>,
): Promise<LlmTurnResult> {
  const model = env.LLM_MODEL || "gpt-4o-mini";
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        ...history.map((m) => ({ role: m.role, content: m.content })),
      ],
      tools: AI_TOOL_DEFINITIONS.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
    }),
  });
  if (!res.ok) throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const promptTokens = data.usage?.prompt_tokens ?? 0;
  const completionTokens = data.usage?.completion_tokens ?? 0;
  return {
    replyText: data.choices?.[0]?.message?.content ?? "Enseguida te ayudo con tu cotización.",
    promptTokens,
    completionTokens,
    estimatedCostUsd: Number(((promptTokens * 0.15 + completionTokens * 0.6) / 1_000_000).toFixed(6)),
  };
}

async function runAnthropicProvider(
  systemPrompt: string,
  history: Array<{ role: string; content: string }>,
): Promise<LlmTurnResult> {
  const model = env.LLM_MODEL || "claude-3-5-haiku-latest";
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      system: systemPrompt,
      messages: history.map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content,
      })),
    }),
  });
  if (!res.ok) throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as {
    content?: Array<{ text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const promptTokens = data.usage?.input_tokens ?? 0;
  const completionTokens = data.usage?.output_tokens ?? 0;
  return {
    replyText: data.content?.[0]?.text ?? "Enseguida te ayudo con tu cotización.",
    promptTokens,
    completionTokens,
    estimatedCostUsd: Number(((promptTokens * 0.8 + completionTokens * 4.0) / 1_000_000).toFixed(6)),
  };
}

/**
 * Procesa un turno consolidado de WhatsApp (después de la ventana de debounce de pg-boss).
 */
export async function processConsolidatedWhatsappTurn(
  tenantId: string,
  waId: string,
): Promise<{ skipped: boolean; replyText?: string }> {
  const pending = await prismaAdmin.webhookMessage.findMany({
    where: { tenantId, waId, processed: false },
    orderBy: { receivedAt: "asc" },
  });

  if (pending.length === 0) {
    return { skipped: true };
  }

  const consolidatedText = pending.map((m) => m.body).join("\n");
  await prismaAdmin.webhookMessage.updateMany({
    where: { id: { in: pending.map((m) => m.id) } },
    data: { processed: true },
  });

  const tenant = await prismaAdmin.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) return { skipped: true };

  // Cargar / crear conversación y guardar mensaje entrante
  const { conversation, history, catalogSummary, totalTenantTokens } = await withTenantTx(
    tenantId,
    async (tx) => {
      const conv = await tx.aiConversation.upsert({
        where: { tenantId_waId: { tenantId, waId } },
        update: {
          lastCustomerMessageAt: new Date(),
          turnsWithoutQuote: { increment: 1 },
        },
        create: {
          tenantId,
          waId,
          lastCustomerMessageAt: new Date(),
          turnsWithoutQuote: 1,
        },
      });

      await tx.aiMessage.create({
        data: { tenantId, conversationId: conv.id, role: "user", content: consolidatedText },
      });

      const recentMsgs = await tx.aiMessage.findMany({
        where: { conversationId: conv.id },
        orderBy: { createdAt: "desc" },
        take: 10,
      });

      const products = await tx.product.findMany({
        where: { active: true },
        select: { name: true, sku: true, category: true, dailyPrice: true },
        take: 30,
      });

      const agg = await tx.aiConversation.aggregate({
        _sum: { promptTokens: true, completionTokens: true },
      });

      return {
        conversation: conv,
        history: recentMsgs.reverse().map((m) => ({ role: m.role, content: m.content })),
        catalogSummary: products
          .map((p) => `- ${p.name} [${p.category}] ($${p.dailyPrice})`)
          .join("\n"),
        totalTenantTokens: (agg._sum.promptTokens ?? 0) + (agg._sum.completionTokens ?? 0),
      };
    },
  );

  // Si ya está escalado a humano, la IA no interviene
  if (conversation.humanHandoff) {
    return { skipped: true };
  }

  // Verificar tope mensual de tokens o límite de 15 turnos
  if (
    totalTenantTokens >= tenant.monthlyTokenLimit ||
    conversation.turnsWithoutQuote > MAX_TURNS_WITHOUT_QUOTE
  ) {
    await executeAiTool(
      { tenantId, waId, preReserveHours: tenant.preReserveHours },
      "escalar_a_humano",
      {
        motivo:
          totalTenantTokens >= tenant.monthlyTokenLimit
            ? "Tope mensual de tokens LLM alcanzado"
            : "Límite de 15 intercambios sin cotización",
      },
    );
    const msg = "Te estoy transfiriendo con un asesor humano para darte atención personalizada.";
    await sendWhatsappText(tenantId, waId, msg);
    return { skipped: false, replyText: msg };
  }

  const systemPrompt = buildSystemPrompt(tenant.name, tenant.currency, catalogSummary);
  let turn: LlmTurnResult;

  if (env.LLM_PROVIDER === "google" && env.GEMINI_API_KEY) {
    turn = await runGeminiProvider(systemPrompt, history);
  } else if (env.LLM_PROVIDER === "openai" && env.OPENAI_API_KEY) {
    turn = await runOpenAiProvider(systemPrompt, history);
  } else if (env.LLM_PROVIDER === "anthropic" && env.ANTHROPIC_API_KEY) {
    turn = await runAnthropicProvider(systemPrompt, history);
  } else {
    turn = await runMockProvider(tenantId, waId, consolidatedText, tenant.preReserveHours);
  }

  await withTenantTx(tenantId, async (tx) => {
    await tx.aiMessage.create({
      data: { tenantId, conversationId: conversation.id, role: "assistant", content: turn.replyText },
    });
    await tx.aiConversation.update({
      where: { id: conversation.id },
      data: {
        promptTokens: { increment: turn.promptTokens },
        completionTokens: { increment: turn.completionTokens },
        estimatedCostUsd: { increment: turn.estimatedCostUsd },
      },
    });
  });

  await sendWhatsappText(tenantId, waId, turn.replyText);

  if (turn.estimatedCostUsd > 0 && totalTenantTokens + turn.promptTokens > tenant.monthlyTokenLimit * 0.9) {
    await sendPushToTenantRole(tenantId, "admin", {
      title: "Consumo de IA cercano al límite",
      body: "Tu negocio ha superado el 90% del tope mensual de tokens.",
    });
  }

  return { skipped: false, replyText: turn.replyText };
}
