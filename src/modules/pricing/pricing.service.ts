import type { TenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import {
  checkAvailabilityInTx,
  computeBlockRange,
  type RequestedItem,
} from "../inventory/inventory.service.js";

export interface QuoteInput {
  waId?: string;
  items: RequestedItem[];
  eventStart: Date;
  eventEnd: Date;
  postalCode?: string;
  neighborhood?: string;
  extraKm?: number;
  hasComplexManeuver?: boolean;
  nightDelivery?: boolean;
}

export interface QuoteResult {
  quoteId: string;
  allAvailable: boolean;
  daysBilled: number;
  subtotalAmount: number;
  shippingFee: number;
  maneuverFee: number;
  totalAmount: number;
  blockedFrom: Date;
  blockedUntil: Date;
  expiresAt: Date;
  zoneName: string | null;
  items: Array<{
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    availableQty: number;
    isAvailable: boolean;
  }>;
}

export function computeDaysBilled(eventStart: Date, eventEnd: Date): number {
  const diffMs = eventEnd.getTime() - eventStart.getTime();
  if (diffMs <= 0) {
    throw new AppError(400, "INVALID_DATE_RANGE", "fecha_fin debe ser posterior a fecha_inicio");
  }
  const hours = diffMs / (1000 * 60 * 60);
  return Math.max(1, Math.ceil(hours / 24));
}

/**
 * Motor de precios determinista (100% backend, nunca calculado por el LLM).
 * Total = sum(PrecioItem * factorDias) + TarifaZonaEnvio + RecargosManiobra
 */
export async function calculateAndSaveQuoteInTx(
  tx: TenantTx,
  tenantId: string,
  input: QuoteInput,
): Promise<QuoteResult> {
  const daysBilled = computeDaysBilled(input.eventStart, input.eventEnd);
  const initialRange = computeBlockRange(input.eventStart, input.eventEnd, 4);
  const availability = await checkAvailabilityInTx(
    tx,
    tenantId,
    input.items,
    initialRange.blockedFrom,
    initialRange.blockedUntil,
  );

  const finalRange = computeBlockRange(input.eventStart, input.eventEnd, availability.maxBufferHours);

  let subtotalAmount = 0;
  const lineDetails = availability.results.map((item) => {
    const dayMultiplier = 1 + Math.max(0, daysBilled - 1) * item.extraDayRate;
    const lineTotal = Number((item.dailyPrice * dayMultiplier * item.requestedQty).toFixed(2));
    subtotalAmount += lineTotal;
    return {
      productId: item.productId,
      productName: item.productName,
      quantity: item.requestedQty,
      unitPrice: item.dailyPrice,
      lineTotal,
      availableQty: item.availableQty,
      isAvailable: item.isAvailable,
    };
  });
  subtotalAmount = Number(subtotalAmount.toFixed(2));

  // Determinar zona de flete
  const zones = await tx.shippingZone.findMany({ where: { active: true } });
  const matchedZone = zones.find((z) => {
    if (input.postalCode && z.postalCodes.includes(input.postalCode.trim())) return true;
    if (
      input.neighborhood &&
      z.neighborhoods.some((n) => n.toLowerCase() === input.neighborhood!.trim().toLowerCase())
    ) {
      return true;
    }
    return false;
  });

  const baseShipping = matchedZone ? Number(matchedZone.flatFee) : 350;
  const extraKmCost =
    matchedZone && input.extraKm ? Number(matchedZone.extraKmFee) * Math.max(0, input.extraKm) : 0;
  const shippingFee = Number((baseShipping + extraKmCost).toFixed(2));

  let maneuverFee = 0;
  if (input.hasComplexManeuver) {
    maneuverFee += matchedZone ? Number(matchedZone.maneuverFee) : 150;
  }
  if (input.nightDelivery) {
    maneuverFee += 250;
  }
  maneuverFee = Number(maneuverFee.toFixed(2));

  const totalAmount = Number((subtotalAmount + shippingFee + maneuverFee).toFixed(2));
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutos de vigencia

  const quote = await tx.quote.create({
    data: {
      tenantId,
      waId: input.waId ?? null,
      eventStart: input.eventStart,
      eventEnd: input.eventEnd,
      blockedFrom: finalRange.blockedFrom,
      blockedUntil: finalRange.blockedUntil,
      itemsSnapshot: lineDetails,
      subtotalAmount: subtotalAmount.toFixed(2),
      shippingFee: shippingFee.toFixed(2),
      maneuverFee: maneuverFee.toFixed(2),
      totalAmount: totalAmount.toFixed(2),
      expiresAt,
    },
  });

  return {
    quoteId: quote.id,
    allAvailable: availability.allAvailable,
    daysBilled,
    subtotalAmount,
    shippingFee,
    maneuverFee,
    totalAmount,
    blockedFrom: finalRange.blockedFrom,
    blockedUntil: finalRange.blockedUntil,
    expiresAt,
    zoneName: matchedZone?.name ?? null,
    items: lineDetails,
  };
}
