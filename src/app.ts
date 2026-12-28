import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { env } from "./config/env.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { catalogRoutes } from "./modules/catalog/catalog.routes.js";
import { ordersRoutes } from "./modules/orders/orders.routes.js";
import { storageRoutes } from "./modules/storage/storage.routes.js";
import { whatsappRoutes } from "./modules/whatsapp/whatsapp.routes.js";
import { AppError } from "./shared/errors/app-error.js";

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.NODE_ENV === "test"
        ? false
        : {
            level: env.LOG_LEVEL,
            redact: [
              "req.headers.authorization",
              "req.headers.cookie",
              "*.password",
              "*.token",
              "*.accessToken",
              "*.refreshToken",
            ],
            ...(env.NODE_ENV === "development"
              ? { transport: { target: "pino-pretty", options: { colorize: true } } }
              : {}),
          },
  });

  await app.register(cors, { origin: true });
  await app.register(helmet, {
    contentSecurityPolicy: env.NODE_ENV === "production",
  });

  if (env.NODE_ENV !== "production") {
    await app.register(swagger, {
      openapi: {
        info: {
          title: "SillitasApp Backend API",
          description:
            "API REST multi-tenant para App Móvil (Admin / Empleado), motor transaccional de inventario, Presigned URLs y WhatsApp Cloud API.",
          version: "1.0.0",
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: "http",
              scheme: "bearer",
              bearerFormat: "JWT",
            },
          },
        },
      },
    });

    await app.register(swaggerUi, {
      routePrefix: "/docs",
      uiConfig: {
        docExpansion: "list",
        deepLinking: true,
      },
    });
  }

  // Preservar rawBody en JSON para validar X-Hub-Signature-256 en webhooks de Meta
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    (req as unknown as { rawBody?: Buffer }).rawBody = buf;
    if (buf.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(buf.toString("utf8")));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/health", async () => ({
    status: "ok",
    service: "sillitas-backend",
    env: env.NODE_ENV,
    modes: {
      whatsapp: env.WHATSAPP_MODE,
      llm: env.LLM_PROVIDER,
      storage: env.STORAGE_MODE,
      push: env.PUSH_MODE,
    },
    timestamp: new Date().toISOString(),
  }));

  await app.register(authRoutes);
  await app.register(catalogRoutes);
  await app.register(ordersRoutes);
  await app.register(storageRoutes);
  await app.register(whatsappRoutes);

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: "VALIDATION_ERROR",
        message: "Datos de entrada inválidos",
        details: err.flatten(),
      });
    }
    app.log.error(err);
    return reply.code(500).send({
      error: "INTERNAL_SERVER_ERROR",
      message: "Error interno del servidor",
    });
  });

  return app;
}
