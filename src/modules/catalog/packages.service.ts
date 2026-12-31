import type { TenantTx } from "../../shared/db/prisma.js";
import { withTenantTx } from "../../shared/db/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";

export interface PackageItemInput {
  productId: string;
  quantity: number;
}

export interface CreatePackageInput {
  name: string;
  description?: string | undefined;
  dailyPrice: number;
  items: PackageItemInput[];
}

export interface UpdatePackageInput {
  name?: string | undefined;
  description?: string | null | undefined;
  dailyPrice?: number | undefined;
  active?: boolean | undefined;
  items?: PackageItemInput[] | undefined;
}

export interface ListPackagesOptions {
  search?: string | undefined;
  includeInactive?: boolean | undefined;
}

const PACKAGE_INCLUDE = {
  items: {
    include: {
      product: {
        select: {
          id: true,
          sku: true,
          name: true,
          category: true,
          dailyPrice: true,
          totalQty: true,
          active: true,
        },
      },
    },
    orderBy: {
      product: {
        name: "asc" as const,
      },
    },
  },
};

export async function validatePackageItemsInTx(
  tx: TenantTx,
  items: PackageItemInput[],
): Promise<void> {
  if (items.length === 0) {
    throw new AppError(400, "EMPTY_ITEMS", "El paquete debe incluir al menos un producto");
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    if (seen.has(item.productId)) {
      duplicates.add(item.productId);
    }
    seen.add(item.productId);
  }

  if (duplicates.size > 0) {
    throw new AppError(
      400,
      "DUPLICATE_PACKAGE_ITEM",
      "No se pueden repetir productos dentro del mismo paquete",
      { duplicateProductIds: [...duplicates] },
    );
  }

  const productIds = [...seen];
  const foundProducts = await tx.product.findMany({
    where: {
      id: { in: productIds },
      active: true,
    },
    select: { id: true },
  });

  if (foundProducts.length !== productIds.length) {
    const foundSet = new Set(foundProducts.map((p) => p.id));
    const missingProductIds = productIds.filter((id) => !foundSet.has(id));
    throw new AppError(
      404,
      "PRODUCT_NOT_FOUND",
      "Uno o más productos del paquete no existen o están inactivos",
      { missingProductIds },
    );
  }
}

export async function listPackages(tenantId: string, options: ListPackagesOptions = {}) {
  return withTenantTx(tenantId, (tx) =>
    tx.package.findMany({
      where: {
        ...(options.includeInactive ? {} : { active: true }),
        ...(options.search
          ? {
              OR: [
                { name: { contains: options.search, mode: "insensitive" } },
                { description: { contains: options.search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      include: PACKAGE_INCLUDE,
      orderBy: { name: "asc" },
    }),
  );
}

export async function getPackageById(tenantId: string, id: string) {
  return withTenantTx(tenantId, async (tx) => {
    const pkg = await tx.package.findUnique({
      where: { id },
      include: PACKAGE_INCLUDE,
    });
    if (!pkg) {
      throw new AppError(404, "PACKAGE_NOT_FOUND", "Paquete no encontrado");
    }
    return pkg;
  });
}

export async function createPackage(tenantId: string, input: CreatePackageInput) {
  return withTenantTx(tenantId, async (tx) => {
    await validatePackageItemsInTx(tx, input.items);

    return tx.package.create({
      data: {
        tenantId,
        name: input.name,
        description: input.description ?? null,
        dailyPrice: input.dailyPrice.toFixed(2),
        items: {
          create: input.items.map((item) => ({
            tenantId,
            productId: item.productId,
            quantity: item.quantity,
          })),
        },
      },
      include: PACKAGE_INCLUDE,
    });
  });
}

export async function updatePackage(tenantId: string, id: string, input: UpdatePackageInput) {
  return withTenantTx(tenantId, async (tx) => {
    const existing = await tx.package.findUnique({ where: { id } });
    if (!existing) {
      throw new AppError(404, "PACKAGE_NOT_FOUND", "Paquete no encontrado");
    }

    if (input.items !== undefined) {
      await validatePackageItemsInTx(tx, input.items);
      await tx.packageItem.deleteMany({ where: { packageId: id } });
    }

    return tx.package.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.dailyPrice !== undefined ? { dailyPrice: input.dailyPrice.toFixed(2) } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
        ...(input.items !== undefined
          ? {
              items: {
                create: input.items.map((item) => ({
                  tenantId,
                  productId: item.productId,
                  quantity: item.quantity,
                })),
              },
            }
          : {}),
      },
      include: PACKAGE_INCLUDE,
    });
  });
}
