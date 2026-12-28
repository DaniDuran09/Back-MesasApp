import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "../../shared/middlewares/auth.middleware.js";
import {
  createDownloadPresignedUrl,
  createUploadPresignedUrl,
  readLocalObject,
  writeLocalObject,
} from "./storage.service.js";

const uploadUrlSchema = z.object({
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
});

const downloadUrlSchema = z.object({
  fileKey: z.string().min(5),
});

const localQuerySchema = z.object({
  key: z.string().min(5),
  exp: z.coerce.number().int(),
  sig: z.string().min(32),
});

export async function storageRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/v1/storage/upload-url", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const body = uploadUrlSchema.parse(request.body);
    const baseUrl = `${request.protocol}://${request.headers.host ?? "localhost:3000"}`;
    return createUploadPresignedUrl(tenantId, body.mimeType, baseUrl);
  });

  app.get("/api/v1/storage/download-url", { preHandler: [requireAuth] }, async (request) => {
    const { tenantId } = request.authUser!;
    const query = downloadUrlSchema.parse(request.query);
    if (!query.fileKey.startsWith(`tenants/${tenantId}/`)) {
      return { error: "FORBIDDEN", message: "El archivo no pertenece a este inquilino" };
    }
    const baseUrl = `${request.protocol}://${request.headers.host ?? "localhost:3000"}`;
    return createDownloadPresignedUrl(query.fileKey, baseUrl);
  });

  // Endpoints de storage local ($0) con validación HMAC para emular Presigned URLs
  app.addContentTypeParser(
    ["image/jpeg", "image/png", "image/webp", "application/octet-stream"],
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );

  app.put("/api/v1/storage/local", async (request, reply) => {
    const { key, exp, sig } = localQuerySchema.parse(request.query);
    const buffer = Buffer.isBuffer(request.body)
      ? request.body
      : Buffer.from(String(request.body ?? ""));
    await writeLocalObject(key, exp, sig, buffer);
    return reply.code(200).send({ ok: true, fileKey: key });
  });

  app.get("/api/v1/storage/local", async (request, reply) => {
    const { key, exp, sig } = localQuerySchema.parse(request.query);
    const data = await readLocalObject(key, exp, sig);
    return reply.type("application/octet-stream").send(data);
  });
}
