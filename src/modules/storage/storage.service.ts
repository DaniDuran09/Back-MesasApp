import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { env } from "../../config/env.js";
import { signHmacToken, verifyHmacToken } from "../../shared/crypto/crypto.js";
import { AppError } from "../../shared/errors/app-error.js";

const ALLOWED_MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

const s3Client =
  env.STORAGE_MODE === "s3"
    ? new S3Client({
        region: env.STORAGE_REGION,
        ...(env.STORAGE_ENDPOINT ? { endpoint: env.STORAGE_ENDPOINT } : {}),
        forcePathStyle: env.STORAGE_FORCE_PATH_STYLE,
        credentials: {
          accessKeyId: env.STORAGE_ACCESS_KEY_ID,
          secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY,
        },
      })
    : null;

export async function createUploadPresignedUrl(
  tenantId: string,
  mimeType: string,
  baseUrl: string,
): Promise<{ fileKey: string; uploadUrl: string; expiresInSeconds: number }> {
  const ext = ALLOWED_MIME_EXT[mimeType];
  if (!ext) {
    throw new AppError(400, "INVALID_MIME_TYPE", "Solo se permiten imágenes JPEG, PNG o WebP");
  }

  const fileKey = `tenants/${tenantId}/evidences/${Date.now()}-${randomUUID()}.${ext}`;
  const expiresInSeconds = 15 * 60; // 15 minutos según especificación

  if (env.STORAGE_MODE === "s3" && s3Client) {
    const cmd = new PutObjectCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: fileKey,
      ContentType: mimeType,
    });
    const uploadUrl = await getSignedUrl(s3Client, cmd, { expiresIn: expiresInSeconds });
    return { fileKey, uploadUrl, expiresInSeconds };
  }

  // Modo local ($0): URL firmada con HMAC y expiración de 15 min
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const sig = signHmacToken(`PUT:${fileKey}:${exp}`);
  const uploadUrl = `${baseUrl}/api/v1/storage/local?key=${encodeURIComponent(fileKey)}&exp=${exp}&sig=${sig}`;
  return { fileKey, uploadUrl, expiresInSeconds };
}

export async function createDownloadPresignedUrl(
  fileKey: string,
  baseUrl: string,
): Promise<{ downloadUrl: string; expiresInSeconds: number }> {
  const expiresInSeconds = 30 * 60; // 30 minutos según especificación

  if (env.STORAGE_MODE === "s3" && s3Client) {
    const cmd = new GetObjectCommand({
      Bucket: env.STORAGE_BUCKET,
      Key: fileKey,
    });
    const downloadUrl = await getSignedUrl(s3Client, cmd, { expiresIn: expiresInSeconds });
    return { downloadUrl, expiresInSeconds };
  }

  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const sig = signHmacToken(`GET:${fileKey}:${exp}`);
  const downloadUrl = `${baseUrl}/api/v1/storage/local?key=${encodeURIComponent(fileKey)}&exp=${exp}&sig=${sig}`;
  return { downloadUrl, expiresInSeconds };
}

export async function writeLocalObject(
  fileKey: string,
  exp: number,
  sig: string,
  data: Buffer,
): Promise<void> {
  if (Math.floor(Date.now() / 1000) > exp || !verifyHmacToken(`PUT:${fileKey}:${exp}`, sig)) {
    throw new AppError(403, "INVALID_SIGNATURE", "Presigned URL inválida o expirada");
  }
  const safePath = resolveSafeLocalPath(fileKey);
  await mkdir(path.dirname(safePath), { recursive: true });
  await writeFile(safePath, data);
}

export async function readLocalObject(fileKey: string, exp: number, sig: string): Promise<Buffer> {
  if (Math.floor(Date.now() / 1000) > exp || !verifyHmacToken(`GET:${fileKey}:${exp}`, sig)) {
    throw new AppError(403, "INVALID_SIGNATURE", "Presigned URL inválida o expirada");
  }
  const safePath = resolveSafeLocalPath(fileKey);
  return readFile(safePath);
}

function resolveSafeLocalPath(fileKey: string): string {
  const root = path.resolve(env.STORAGE_LOCAL_DIR);
  const full = path.resolve(root, fileKey);
  if (!full.startsWith(root)) {
    throw new AppError(400, "INVALID_KEY", "Ruta de archivo inválida");
  }
  return full;
}
