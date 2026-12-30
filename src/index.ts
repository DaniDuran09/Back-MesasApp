import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { closeDbPools } from "./shared/db/prisma.js";
import { startQueue, stopQueue } from "./shared/queue/boss.js";
import { registerQueueWorkers } from "./shared/queue/workers.js";

async function main(): Promise<void> {
  await startQueue();
  await registerQueueWorkers();

  const app = await buildApp();
  await app.listen({ port: env.PORT, host: env.HOST });

  app.log.info(`Healthcheck: http://localhost:${env.PORT}/health`);
  if (env.NODE_ENV !== "production") {
    app.log.info(`Swagger UI:  http://localhost:${env.PORT}/docs`);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Cerrando servidor de forma ordenada...");
    await app.close();
    await stopQueue();
    await closeDbPools();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[SillitasApp Backend] Error fatal al iniciar:", err);
  process.exit(1);
});
