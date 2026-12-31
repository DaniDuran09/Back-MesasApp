import type { TenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import {
  checkAvailabilityInTx,
  computeBlockRange,
  type ProductAvailability,
  type RequestedItem,
} from "../inventory/inventory.service.js";

export interface RequestedPackage {
  packageId: string;
  quantity: number;
}

export interface QuoteInput {
  waId?: string | undefined;
  items?: RequestedItem[] | undefined;
  packages?: RequestedPackage[] | undefined;
  eventStart: Date;
  eventEnd: Date;
  postalCode?: string | undefined;
  neighborhood?: string | undefined;
  extraKm?: number | undefined;
  hasComplexManeuver?: boolean | undefined;
  nightDelivery?: boolean | undefined;
  shippingFeeOverride?: number | undefined;
  maneuverFeeOverride?: number | undefined;
}

export interface QuoteItemLine {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  availableQty: number;
  isAvailable: boolean;
}

export interface QuotePackageItemLine {
  productId: string;
  productName: string;
  quantityPerPackage: number;
  totalQuantity: number;
  availableQty: number;
  isAvailable: boolean;
}

export interface QuotePackageLine {
  packageId: string;
  packageName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  isAvailable: boolean;
  items: QuotePackageItemLine[];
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
  items: QuoteItemLine[];
  packages: QuotePackageLine[];
}

export interface ResolvedPackageEntry {
  packageId: string;
  packageName: string;
  dailyPrice: number;
  quantity: number;
  items: Array<{
    productId: string;
    productName: string;
    quantityPerPackage: number;
    totalQuantity: number;
  }>;
}

const PACKAGE_EXTRA_DAY_RATE = 0.5;

export function computeDaysBilled(eventStart: Date, eventEnd: Date): number {
  const diffMs = eventEnd.getTime() - eventStart.getTime();
  if (diffMs <= 0) {
    throw new AppError(400, "INVALID_DATE_RANGE", "fecha_fin debe ser posterior a fecha_inicio");
  }
  const hours = diffMs / (1000 * 60 * 60);
  return Math.max(1, Math.ceil(hours / 24));
}

/**
 * Valida paquetes solicitados (existencia, estado activo, sin duplicados) y expande
 * sus productos físicos multiplicados por la cantidad de paquetes.
 */
export async function expandAndValidatePackagesInTx(
  tx: TenantTx,
  packages: RequestedPackage[],
): Promise<{
  resolvedPackages: ResolvedPackageEntry[];
  expandedItems: RequestedItem[];
}> {
  if (packages.length === 0) {
    return { resolvedPackages: [], expandedItems: [] };
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const reqPkg of packages) {
    if (seen.has(reqPkg.packageId)) {
      duplicates.add(reqPkg.packageId);
    }
    seen.add(reqPkg.packageId);
  }
  if (duplicates.size > 0) {
    throw new AppError(
      400,
      "DUPLICATE_PACKAGE_ITEM",
      "No se pueden repetir paquetes en la misma solicitud",
      { duplicatePackageIds: [...duplicates] },
    );
  }

  const packageIds = [...seen];
  const dbPackages = await tx.package.findMany({
    where: { id: { in: packageIds } },
    include: {
      items: {
        include: {
          product: {
            select: { id: true, name: true, active: true },
          },
        },
        orderBy: { product: { name: "asc" } },
      },
    },
  });

  const pkgMap = new Map(dbPackages.map((p) => [p.id, p]));
  const resolvedPackages: ResolvedPackageEntry[] = [];
  const expandedItems: RequestedItem[] = [];

  for (const reqPkg of packages) {
    const pkg = pkgMap.get(reqPkg.packageId);
    if (!pkg) {
      throw new AppError(404, "PACKAGE_NOT_FOUND", `Paquete ${reqPkg.packageId} no encontrado`);
    }
    if (!pkg.active) {
      throw new AppError(400, "PACKAGE_INACTIVE", `El paquete "${pkg.name}" no está activo`);
    }
    if (pkg.items.length === 0) {
      throw new AppError(
        400,
        "EMPTY_ITEMS",
        `El paquete "${pkg.name}" no tiene productos configurados`,
      );
    }

    const pkgItems: ResolvedPackageEntry["items"] = [];
    for (const pi of pkg.items) {
      const totalQuantity = pi.quantity * reqPkg.quantity;
      pkgItems.push({
        productId: pi.productId,
        productName: pi.product.name,
        quantityPerPackage: pi.quantity,
        totalQuantity,
      });
      expandedItems.push({
        productId: pi.productId,
        quantity: totalQuantity,
      });
    }

    resolvedPackages.push({
      packageId: pkg.id,
      packageName: pkg.name,
      dailyPrice: Number(pkg.dailyPrice),
      quantity: reqPkg.quantity,
      items: pkgItems,
    });
  }

  return { resolvedPackages, expandedItems };
}

/**
 * Motor de precios determinista (100% backend, nunca calculado por el LLM).
 * Soporta productos individuales (`items`) y paquetes (`packages`) con precio promocional.
 */
export async function calculateAndSaveQuoteInTx(
  tx: TenantTx,
  tenantId: string,
  input: QuoteInput,
  options: { precomputedAvailability?: { allAvailable: boolean; results: ProductAvailability[]; maxBufferHours: number } } = {},
): Promise<QuoteResult & { physicalItems: ProductAvailability[] }> {
  const standaloneItems = input.items ?? [];
  const requestedPackages = input.packages ?? [];

  if (standaloneItems.length === 0 && requestedPackages.length === 0) {
    throw new AppError(400, "EMPTY_ITEMS", "Se requiere al menos un producto o paquete");
  }

  const daysBilled = computeDaysBilled(input.eventStart, input.eventEnd);
  const { resolvedPackages, expandedItems } = await expandAndValidatePackagesInTx(
    tx,
    requestedPackages,
  );

  const combinedPhysicalItems: RequestedItem[] = [...standaloneItems, ...expandedItems];

  let availability = options.precomputedAvailability;
  if (!availability) {
    const initialRange = computeBlockRange(input.eventStart, input.eventEnd, 4);
    availability = await checkAvailabilityInTx(
      tx,
      tenantId,
      combinedPhysicalItems,
      initialRange.blockedFrom,
      initialRange.blockedUntil,
    );
    if (availability.maxBufferHours > 4) {
      const expandedRange = computeBlockRange(
        input.eventStart,
        input.eventEnd,
        availability.maxBufferHours,
      );
      availability = await checkAvailabilityInTx(
        tx,
        tenantId,
        combinedPhysicalItems,
        expandedRange.blockedFrom,
        expandedRange.blockedUntil,
      );
    }
  }

  const finalRange = computeBlockRange(
    input.eventStart,
    input.eventEnd,
    availability.maxBufferHours,
  );

  const availMap = new Map(availability.results.map((r) => [r.productId, r]));

  // 1. Consolidar y cotizar items individuales (fuera de paquetes)
  const standaloneQtyByProduct = new Map<string, number>();
  for (const it of standaloneItems) {
    standaloneQtyByProduct.set(
      it.productId,
      (standaloneQtyByProduct.get(it.productId) ?? 0) + it.quantity,
    );
  }

  let subtotalAmount = 0;
  const lineDetails: QuoteItemLine[] = [];
  for (const [productId, quantity] of standaloneQtyByProduct.entries()) {
    const avail = availMap.get(productId)!;
    const dayMultiplier = 1 + Math.max(0, daysBilled - 1) * avail.extraDayRate;
    const lineTotal = Number((avail.dailyPrice * dayMultiplier * quantity).toFixed(2));
    subtotalAmount += lineTotal;
    lineDetails.push({
      productId: avail.productId,
      productName: avail.productName,
      quantity,
      unitPrice: avail.dailyPrice,
      lineTotal,
      availableQty: avail.availableQty,
      isAvailable: avail.isAvailable,
    });
  }

  // 2. Cotizar paquetes usando package.dailyPrice (NO la suma de precios individuales)
  const packageLines: QuotePackageLine[] = resolvedPackages.map((pkg) => {
    const dayMultiplier = 1 + Math.max(0, daysBilled - 1) * PACKAGE_EXTRA_DAY_RATE;
    const lineTotal = Number((pkg.dailyPrice * dayMultiplier * pkg.quantity).toFixed(2));
    subtotalAmount += lineTotal;

    const pkgItems: QuotePackageItemLine[] = pkg.items.map((pi) => {
      const avail = availMap.get(pi.productId)!;
      return {
        productId: pi.productId,
        productName: pi.productName,
        quantityPerPackage: pi.quantityPerPackage,
        totalQuantity: pi.totalQuantity,
        availableQty: avail.availableQty,
        isAvailable: avail.isAvailable,
      };
    });

    const isAvailable = pkgItems.every((pi) => pi.isAvailable);

    return {
      packageId: pkg.packageId,
      packageName: pkg.packageName,
      quantity: pkg.quantity,
      unitPrice: pkg.dailyPrice,
      lineTotal,
      isAvailable,
      items: pkgItems,
    };
  });

  subtotalAmount = Number(subtotalAmount.toFixed(2));

  // 3. Determinar zona de flete y tarifas configurables del negocio (sin montos hardcodeados)
  const [zones, tenantDefaults] = await Promise.all([
    tx.shippingZone.findMany({ where: { active: true } }),
    tx.tenant.findUnique({
      where: { id: tenantId },
      select: {
        defaultShippingFee: true,
        defaultManeuverFee: true,
        defaultNightDeliveryFee: true,
      },
    }),
  ]);

  const defaultShippingFee = tenantDefaults ? Number(tenantDefaults.defaultShippingFee) : 0;
  const defaultManeuverFee = tenantDefaults ? Number(tenantDefaults.defaultManeuverFee) : 0;
  const defaultNightDeliveryFee = tenantDefaults
    ? Number(tenantDefaults.defaultNightDeliveryFee)
    : 0;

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

  const shippingFee =
    input.shippingFeeOverride !== undefined
      ? Number(Math.max(0, input.shippingFeeOverride).toFixed(2))
      : Number(
          (
            (matchedZone ? Number(matchedZone.flatFee) : defaultShippingFee) +
            (matchedZone && input.extraKm
              ? Number(matchedZone.extraKmFee) * Math.max(0, input.extraKm)
              : 0)
          ).toFixed(2),
        );

  let maneuverFee = 0;
  if (input.maneuverFeeOverride !== undefined) {
    maneuverFee = Number(Math.max(0, input.maneuverFeeOverride).toFixed(2));
  } else {
    if (input.hasComplexManeuver) {
      maneuverFee += matchedZone ? Number(matchedZone.maneuverFee) : defaultManeuverFee;
    }
    if (input.nightDelivery) {
      maneuverFee += defaultNightDeliveryFee;
    }
    maneuverFee = Number(maneuverFee.toFixed(2));
  }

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
      itemsSnapshot: lineDetails as unknown as object,
      packagesSnapshot: packageLines as unknown as object,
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
    packages: packageLines,
    physicalItems: availability.results,
  };
}
