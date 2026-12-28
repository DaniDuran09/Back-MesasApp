import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  DATABASE_URL: z.string().min(1),
  DATABASE_APP_URL: z.string().optional(),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default("15m"),
  JWT_REFRESH_TTL: z.string().default("7d"),
  ENCRYPTION_MASTER_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "Must be a 64-char hex string (32 bytes)"),

  WHATSAPP_MODE: z.enum(["mock", "live"]).default("mock"),
  META_APP_SECRET: z.string().default("dev_meta_app_secret"),
  META_WEBHOOK_VERIFY_TOKEN: z.string().default("sillitas_verify_token_dev"),
  META_GRAPH_API_VERSION: z.string().default("v22.0"),
  WHATSAPP_DEBOUNCE_SECONDS: z.coerce.number().int().min(0).max(30).default(4),

  LLM_PROVIDER: z.enum(["mock", "google", "anthropic", "openai"]).default("mock"),
  LLM_MODEL: z.string().default(""),
  ANTHROPIC_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  GEMINI_API_KEY: z.string().default(""),

  STORAGE_MODE: z.enum(["local", "s3"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./.local-storage"),
  STORAGE_ENDPOINT: z.string().default(""),
  STORAGE_REGION: z.string().default("auto"),
  STORAGE_BUCKET: z.string().default("sillitas-evidences"),
  STORAGE_ACCESS_KEY_ID: z.string().default(""),
  STORAGE_SECRET_ACCESS_KEY: z.string().default(""),
  STORAGE_FORCE_PATH_STYLE: z
    .string()
    .transform((v) => v === "true")
    .default(false),

  PUSH_MODE: z.enum(["mock", "fcm"]).default("mock"),
  FIREBASE_PROJECT_ID: z.string().default(""),
  FIREBASE_CLIENT_EMAIL: z.string().default(""),
  FIREBASE_PRIVATE_KEY: z.string().default(""),

  SENTRY_DSN: z.string().default(""),
});

export type Env = z.infer<typeof envSchema>;
export const env: Env = envSchema.parse(process.env);
