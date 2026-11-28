import { z } from 'zod';

/**
 * All runtime configuration comes from environment variables and is
 * validated once at startup. In Azure these are App Service settings backed
 * by Key Vault references; locally they come from `.env`.
 */
const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().url(),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

    /**
     * entra: validate Microsoft Entra ID (Microsoft 365) access tokens.
     * dev:   accept locally signed tokens from POST /auth/dev-login. Never in production.
     */
    AUTH_MODE: z.enum(['entra', 'dev']).default('entra'),
    ENTRA_TENANT_ID: z.string().optional(),
    ENTRA_API_AUDIENCE: z.string().optional(), // e.g. api://shashat-erp
    /**
     * Also reject tokens whose `amr` claim lacks 'mfa'. The primary MFA control
     * is an Entra Conditional Access policy on the ERP app registration; this is
     * defence in depth and depends on the tenant emitting `amr` in access tokens.
     */
    AUTH_REQUIRE_MFA: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    DEV_AUTH_SECRET: z.string().min(32).optional(),

    STORAGE_DRIVER: z.enum(['local', 'azure']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('./storage'),
    AZURE_STORAGE_CONNECTION_STRING: z.string().optional(),
    AZURE_STORAGE_CONTAINER: z.string().default('documents'),
    DOCUMENT_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(50 * 1024 * 1024),

    EMAIL_DRIVER: z.enum(['console', 'none']).default('console'),
    NOTIFICATION_WORKER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    WEB_BASE_URL: z.string().url().default('http://localhost:5173'),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
  })
  .superRefine((c, ctx) => {
    if (c.AUTH_MODE === 'entra' && (!c.ENTRA_TENANT_ID || !c.ENTRA_API_AUDIENCE)) {
      ctx.addIssue({
        code: 'custom',
        message: 'ENTRA_TENANT_ID and ENTRA_API_AUDIENCE are required when AUTH_MODE=entra',
      });
    }
    if (c.AUTH_MODE === 'dev') {
      if (c.NODE_ENV === 'production') {
        ctx.addIssue({ code: 'custom', message: 'AUTH_MODE=dev is not allowed in production' });
      }
      if (!c.DEV_AUTH_SECRET) {
        ctx.addIssue({ code: 'custom', message: 'DEV_AUTH_SECRET is required when AUTH_MODE=dev' });
      }
    }
    if (c.STORAGE_DRIVER === 'azure' && !c.AZURE_STORAGE_CONNECTION_STRING) {
      ctx.addIssue({
        code: 'custom',
        message: 'AZURE_STORAGE_CONNECTION_STRING is required when STORAGE_DRIVER=azure',
      });
    }
  });

export type AppConfig = z.infer<typeof schema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i) => `  - ${i.path.join('.') || '(config)'}: ${i.message}`,
    );
    throw new Error(`Invalid configuration:\n${issues.join('\n')}`);
  }
  return parsed.data;
}

/** Load `.env` from the working directory when present (local development only). */
export function loadDotEnv(): void {
  try {
    process.loadEnvFile('.env');
  } catch {
    // No .env file: rely on the real environment.
  }
}
