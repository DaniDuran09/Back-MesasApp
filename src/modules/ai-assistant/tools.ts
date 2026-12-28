import { z } from "zod";
import { computeIdempotencyKey } from "../../shared/crypto/crypto.js";
import { withTenantTx } from "../../shared/db/prisma.js";
import { checkAvailabilityInTx, computeBlockRange } from "../inventory/inventory.service.js";
import { sendPushToTenantRole } from "../notifications/notifications.service.js";
import { createPreReservation } from "../orders/orders.service.js";
import { calculateAndSaveQuoteInTx } from "../pricing/pricing.service.js";

export interface ToolExecutionContext {
  tenantId: string;
  waId: string;
  preReserveHours: number;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const AI_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "buscar_catalogo",
    description: "Consulta artículos disponibles en el catálogo oficial con precios unitarios.",
    parameters: {
      type: "object",
      properties: {
        categoria: { type: "string" },
        termino_busqueda: { type: "string" },
      },
    },
  },
  {
    name: "consultar_disponibilidad",
    description: "Verifica stock real por rango de fechas en PostgreSQL.",
    parameters: {
      type: "object",
      required: ["items", "fecha_inicio", "fecha_fin"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["productId", "quantity"],
            properties: {
              productId: { type: "string" },
              quantity: { type: "integer" },
            },
          },
        },
        fecha_inicio: { type: "string", description: "ISO 8601" },
        fecha_fin: { type: "string", description: "ISO 8601" },
      },
    },
  },
  {
    name: "cotizar",
    description: "Calcula precio determinista (mobiliario + flete + maniobras) y devuelve quote_id.",
    parameters: {
      type: "object",
      required: ["items", "fecha_inicio", "fecha_fin"],
      properties: {
        items: { type: "array", items: { type: "object" } },
        fecha_inicio: { type: "string" },
        fecha_fin: { type: "string" },
        codigo_postal: { type: "string" },
        colonia: { type: "string" },
      },
    },
  },
  {
    name: "crear_prerreserva",
    description: "Bloquea inventario temporalmente en estado pre_reserved (nunca acepta precio del LLM).",
    parameters: {
      type: "object",
      required: ["items", "fecha_inicio", "fecha_fin", "direccion_evento"],
      properties: {
        items: { type: "array", items: { type: "object" } },
        fecha_inicio: { type: "string" },
        fecha_fin: { type: "string" },
        direccion_evento: { type: "string" },
        notas_entrega: { type: "string" },
        codigo_postal: { type: "string" },
        colonia: { type: "string" },
        quote_id: { type: "string" },
      },
    },
  },
  {
    name: "guardar_datos_cliente",
    description: "Actualiza ficha del cliente vinculada a su wa_id.",
    parameters: {
      type: "object",
      required: ["nombre_completo"],
      properties: {
        nombre_completo: { type: "string" },
        telefono_alterno: { type: "string" },
        direccion_habitual: { type: "string" },
      },
    },
  },
  {
    name: "consultar_estado_pedido",
    description: "Consulta el estado actual de un pedido del cliente.",
    parameters: {
      type: "object",
      properties: {
        pedido_id: { type: "string" },
      },
    },
  },
  {
    name: "escalar_a_humano",
    description: "Pausa la IA y alerta al administrador para atención humana directa.",
    parameters: {
      type: "object",
      required: ["motivo"],
      properties: {
        motivo: { type: "string" },
        resumen_caso: { type: "string" },
      },
    },
  },
];

const itemListSchema = z.array(
  z.object({
    productId: z.string().uuid(),
    quantity: z.number().int().positive(),
  }),
);

/**
 * Ejecuta una herramienta del asistente inyectando SIEMPRE `tenantId` y `waId`
 * desde el contexto autenticado del backend (jamás provistos por el LLM).
 */
export async function executeAiTool(
  ctx: ToolExecutionContext,
  toolName: string,
  rawArgs: unknown,
): Promise<unknown> {
  switch (toolName) {
    case "buscar_catalogo": {
      const args = z
        .object({ categoria: z.string().optional(), termino_busqueda: z.string().optional() })
        .parse(rawArgs ?? {});
      return withTenantTx(ctx.tenantId, (tx) =>
        tx.product.findMany({
          where: {
            active: true,
            ...(args.categoria ? { category: { equals: args.categoria, mode: "insensitive" } } : {}),
            ...(args.termino_busqueda
              ? { name: { contains: args.termino_busqueda, mode: "insensitive" } }
              : {}),
          },
          select: {
            id: true,
            sku: true,
            name: true,
            category: true,
            description: true,
            dailyPrice: true,
            totalQty: true,
          },
          take: 25,
        }),
      );
    }

    case "consultar_disponibilidad": {
      const args = z
        .object({
          items: itemListSchema,
          fecha_inicio: z.coerce.date(),
          fecha_fin: z.coerce.date(),
        })
        .parse(rawArgs);
      const { blockedFrom, blockedUntil } = computeBlockRange(args.fecha_inicio, args.fecha_fin, 4);
      return withTenantTx(ctx.tenantId, (tx) =>
        checkAvailabilityInTx(tx, ctx.tenantId, args.items, blockedFrom, blockedUntil),
      );
    }

    case "cotizar": {
      const args = z
        .object({
          items: itemListSchema,
          fecha_inicio: z.coerce.date(),
          fecha_fin: z.coerce.date(),
          codigo_postal: z.string().optional(),
          colonia: z.string().optional(),
        })
        .parse(rawArgs);
      return withTenantTx(ctx.tenantId, (tx) =>
        calculateAndSaveQuoteInTx(tx, ctx.tenantId, {
          waId: ctx.waId,
          items: args.items,
          eventStart: args.fecha_inicio,
          eventEnd: args.fecha_fin,
          ...(args.codigo_postal ? { postalCode: args.codigo_postal } : {}),
          ...(args.colonia ? { neighborhood: args.colonia } : {}),
        }),
      );
    }

    case "crear_prerreserva": {
      const args = z
        .object({
          items: itemListSchema,
          fecha_inicio: z.coerce.date(),
          fecha_fin: z.coerce.date(),
          direccion_evento: z.string().min(5),
          notas_entrega: z.string().optional(),
          codigo_postal: z.string().optional(),
          colonia: z.string().optional(),
          quote_id: z.string().uuid().optional(),
        })
        .parse(rawArgs);

      const idempotencyKey = computeIdempotencyKey({
        tenantId: ctx.tenantId,
        waId: ctx.waId,
        start: args.fecha_inicio.toISOString(),
        end: args.fecha_fin.toISOString(),
        items: [...args.items].sort((a, b) => a.productId.localeCompare(b.productId)),
      });

      const res = await createPreReservation({
        tenantId: ctx.tenantId,
        waId: ctx.waId,
        items: args.items,
        eventStart: args.fecha_inicio,
        eventEnd: args.fecha_fin,
        eventAddress: args.direccion_evento,
        idempotencyKey,
        preReserveHours: ctx.preReserveHours,
        ...(args.notas_entrega ? { deliveryNotes: args.notas_entrega } : {}),
        ...(args.codigo_postal ? { postalCode: args.codigo_postal } : {}),
        ...(args.colonia ? { neighborhood: args.colonia } : {}),
        ...(args.quote_id ? { quoteId: args.quote_id } : {}),
      });

      return {
        orderId: res.order.id,
        folio: res.order.folio,
        status: res.order.status,
        totalAmount: res.order.totalAmount,
        expiresAt: res.order.expiresAt,
        deduplicated: res.deduplicated,
      };
    }

    case "guardar_datos_cliente": {
      const args = z
        .object({
          nombre_completo: z.string().min(2),
          telefono_alterno: z.string().optional(),
          direccion_habitual: z.string().optional(),
        })
        .parse(rawArgs);
      return withTenantTx(ctx.tenantId, (tx) =>
        tx.customer.upsert({
          where: { tenantId_waId: { tenantId: ctx.tenantId, waId: ctx.waId } },
          update: {
            name: args.nombre_completo,
            ...(args.telefono_alterno ? { secondaryPhone: args.telefono_alterno } : {}),
            ...(args.direccion_habitual ? { defaultAddress: args.direccion_habitual } : {}),
          },
          create: {
            tenantId: ctx.tenantId,
            waId: ctx.waId,
            name: args.nombre_completo,
            secondaryPhone: args.telefono_alterno ?? null,
            defaultAddress: args.direccion_habitual ?? null,
          },
        }),
      );
    }

    case "consultar_estado_pedido": {
      const args = z.object({ pedido_id: z.string().uuid().optional() }).parse(rawArgs ?? {});
      return withTenantTx(ctx.tenantId, (tx) =>
        tx.order.findMany({
          where: {
            ...(args.pedido_id ? { id: args.pedido_id } : {}),
            customer: { waId: ctx.waId },
          },
          select: {
            id: true,
            folio: true,
            status: true,
            eventStart: true,
            totalAmount: true,
            expiresAt: true,
          },
          orderBy: { createdAt: "desc" },
          take: 5,
        }),
      );
    }

    case "escalar_a_humano": {
      const args = z
        .object({ motivo: z.string().min(2), resumen_caso: z.string().optional() })
        .parse(rawArgs);
      await withTenantTx(ctx.tenantId, (tx) =>
        tx.aiConversation.upsert({
          where: { tenantId_waId: { tenantId: ctx.tenantId, waId: ctx.waId } },
          update: { humanHandoff: true, handoffReason: args.motivo },
          create: {
            tenantId: ctx.tenantId,
            waId: ctx.waId,
            humanHandoff: true,
            handoffReason: args.motivo,
          },
        }),
      );
      await sendPushToTenantRole(ctx.tenantId, "admin", {
        title: "Escalado a humano requerido",
        body: `Cliente ${ctx.waId}: ${args.motivo}`,
        data: { waId: ctx.waId, type: "human_handoff" },
      });
      return { escalated: true, motivo: args.motivo };
    }

    default:
      throw new Error(`Herramienta desconocida: ${toolName}`);
  }
}
