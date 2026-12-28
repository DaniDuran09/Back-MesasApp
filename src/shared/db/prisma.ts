import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { env } from "../../config/env.js";
import { PrismaClient, type Prisma } from "../../generated/prisma/client.js";

const adminPool = new Pool({ connectionString: env.DATABASE_URL });
const appPool = new Pool({ connectionString: env.DATABASE_APP_URL ?? env.DATABASE_URL });

export const prismaAdmin = new PrismaClient({
  adapter: new PrismaPg(adminPool),
});

export const prismaApp = new PrismaClient({
  adapter: new PrismaPg(appPool),
});

export type TenantTx = Prisma.TransactionClient;

/**
 * Ejecuta una transacción bajo el rol restringido (`sillitas_app`, NOBYPASSRLS)
 * estableciendo `app.current_tenant_id` de forma local a la transacción.
 */
export async function withTenantTx<T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  return prismaApp.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      return fn(tx);
    },
    {
      isolationLevel: "ReadCommitted",
      maxWait: 5000,
      timeout: 15000,
    },
  );
}

export async function closeDbPools(): Promise<void> {
  await prismaApp.$disconnect();
  await prismaAdmin.$disconnect();
  await appPool.end();
  await adminPool.end();
}
