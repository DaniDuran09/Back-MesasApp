import type { InventoryLogType, OrderStatus } from "../../generated/prisma/client.js";
import type { TenantTx } from "../../shared/db/prisma.js";
import { withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";

const ACTIVE_BLOCKING_STATUSES: OrderStatus[] = [
  "confirmed",
  "assigned",
  "loading",
  "in_route",
  "delivered",
  "in_pickup",
];

export interface RequestedItem {
  productId: string;
  quantity: number;
}

export interface ProductAvailability {
  productId: string;
  productName: string;
  requestedQty: number;
  usableQty: number;
  peakCommittedQty: number;
  availableQty: number;
  isAvailable: boolean;
  dailyPrice: number;
  extraDayRate: number;
  bufferHours: number;
}

interface LockedProductRow {
  id: string;
  name: string;
  total_qty: number;
  damaged_qty: number;
  missing_qty: number;
  daily_price: string;
  extra_day_rate: string;
  buffer_hours: number;
}

export function computeBlockRange(
  eventStart: Date,
  eventEnd: Date,
  maxBufferHours: number,
  loadBufferHours = 4,
): { blockedFrom: Date; blockedUntil: Date } {
  const blockedFrom = new Date(eventStart.getTime() - loadBufferHours * 3600 * 1000);
  const blockedUntil = new Date(eventEnd.getTime() + maxBufferHours * 3600 * 1000);
  return { blockedFrom, blockedUntil };
}

/**
 * Calcula el pico máximo de unidades comprometidas en cualquier instante t dentro de [start, end]
 * usando barrido de eventos (sweep-line) sobre las órdenes traslapadas.
 */
export function computePeakOverlap(
  intervals: Array<{ start: Date; end: Date; quantity: number }>,
  rangeStart: Date,
  rangeEnd: Date,
): number {
  const events: Array<{ time: number; delta: number }> = [];
  const winStart = rangeStart.getTime();
  const winEnd = rangeEnd.getTime();

  for (const iv of intervals) {
    const s = Math.max(iv.start.getTime(), winStart);
    const e = Math.min(iv.end.getTime(), winEnd);
    if (s < e) {
      events.push({ time: s, delta: iv.quantity });
      events.push({ time: e, delta: -iv.quantity });
    }
  }

  // En empates de timestamp, procesamos salidas (-delta) antes que entradas (+delta)
  events.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.delta - b.delta));

  let current = 0;
  let peak = 0;
  for (const ev of events) {
    current += ev.delta;
    if (current > peak) peak = current;
  }
  return peak;
}

export async function checkAvailabilityInTx(
  tx: TenantTx,
  tenantId: string,
  items: RequestedItem[],
  blockedFrom: Date,
  blockedUntil: Date,
  options: { lockRows?: boolean; excludeOrderId?: string } = {},
): Promise<{ allAvailable: boolean; results: ProductAvailability[]; maxBufferHours: number }> {
  if (items.length === 0) {
    throw new AppError(400, "EMPTY_ITEMS", "Se requiere al menos un producto");
  }

  // Consolidar cantidades por productId y ordenar para evitar deadlocks en FOR UPDATE
  const qtyByProduct = new Map<string, number>();
  for (const item of items) {
    qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
  }
  const sortedIds = [...qtyByProduct.keys()].sort();

  const lockedRows = options.lockRows
    ? await tx.$queryRaw<LockedProductRow[]>`
        SELECT id, name, total_qty, damaged_qty, missing_qty, daily_price::text, extra_day_rate::text, buffer_hours
        FROM products
        WHERE id = ANY(${sortedIds}::uuid[])
          AND tenant_id = ${tenantId}::uuid
          AND active = true
        ORDER BY id
        FOR UPDATE
      `
    : await tx.$queryRaw<LockedProductRow[]>`
        SELECT id, name, total_qty, damaged_qty, missing_qty, daily_price::text, extra_day_rate::text, buffer_hours
        FROM products
        WHERE id = ANY(${sortedIds}::uuid[])
          AND tenant_id = ${tenantId}::uuid
          AND active = true
        ORDER BY id
      `;

  const productMap = new Map(lockedRows.map((r) => [r.id, r]));
  for (const id of sortedIds) {
    if (!productMap.has(id)) {
      throw new AppError(404, "PRODUCT_NOT_FOUND", `Producto ${id} no encontrado o inactivo`);
    }
  }

  const now = new Date();
  const overlappingItems = await tx.orderItem.findMany({
    where: {
      productId: { in: sortedIds },
      order: {
        ...(options.excludeOrderId ? { id: { not: options.excludeOrderId } } : {}),
        blockedFrom: { lt: blockedUntil },
        blockedUntil: { gt: blockedFrom },
        OR: [
          { status: { in: ACTIVE_BLOCKING_STATUSES } },
          { status: "pre_reserved", expiresAt: { gt: now } },
        ],
      },
    },
    select: {
      productId: true,
      quantity: true,
      order: {
        select: { blockedFrom: true, blockedUntil: true },
      },
    },
  });

  const intervalsByProduct = new Map<string, Array<{ start: Date; end: Date; quantity: number }>>();
  for (const row of overlappingItems) {
    const list = intervalsByProduct.get(row.productId) ?? [];
    list.push({
      start: row.order.blockedFrom,
      end: row.order.blockedUntil,
      quantity: row.quantity,
    });
    intervalsByProduct.set(row.productId, list);
  }

  let allAvailable = true;
  let maxBufferHours = 4;
  const results: ProductAvailability[] = [];

  for (const productId of sortedIds) {
    const product = productMap.get(productId)!;
    const requestedQty = qtyByProduct.get(productId)!;
    const usableQty = Math.max(0, product.total_qty - product.damaged_qty - product.missing_qty);
    const peakCommittedQty = computePeakOverlap(
      intervalsByProduct.get(productId) ?? [],
      blockedFrom,
      blockedUntil,
    );
    const availableQty = Math.max(0, usableQty - peakCommittedQty);
    const isAvailable = availableQty >= requestedQty;
    if (!isAvailable) allAvailable = false;
    if (product.buffer_hours > maxBufferHours) maxBufferHours = product.buffer_hours;

    results.push({
      productId,
      productName: product.name,
      requestedQty,
      usableQty,
      peakCommittedQty,
      availableQty,
      isAvailable,
      dailyPrice: Number(product.daily_price),
      extraDayRate: Number(product.extra_day_rate),
      bufferHours: product.buffer_hours,
    });
  }

  return { allAvailable, results, maxBufferHours };
}

export async function recordInventoryAdjustment(
  tenantId: string,
  userId: string,
  input: {
    productId: string;
    type: InventoryLogType;
    quantity: number;
    evidenceFileKey?: string;
    notes?: string;
  },
) {
  return withTenantTx(tenantId, async (tx) => {
    const product = await tx.product.findUnique({ where: { id: input.productId } });
    if (!product) throw new AppError(404, "PRODUCT_NOT_FOUND", "Producto no encontrado");

    let damagedDelta = 0;
    let missingDelta = 0;
    let totalDelta = 0;

    if (input.type === "broken") damagedDelta = input.quantity;
    if (input.type === "lost") missingDelta = input.quantity;
    if (input.type === "repaired") damagedDelta = -Math.min(product.damagedQty, input.quantity);
    if (input.type === "restocked") totalDelta = input.quantity;

    const updated = await tx.product.update({
      where: { id: input.productId },
      data: {
        totalQty: { increment: totalDelta },
        damagedQty: { increment: damagedDelta },
        missingQty: { increment: missingDelta },
      },
    });

    const log = await tx.inventoryLog.create({
      data: {
        tenantId,
        productId: input.productId,
        type: input.type,
        quantity: input.quantity,
        responsibleUserId: userId,
        evidenceFileKey: input.evidenceFileKey ?? null,
        notes: input.notes ?? null,
      },
    });

    return { product: updated, log };
  });
}
