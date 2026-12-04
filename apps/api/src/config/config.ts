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
     * dev:   local sign-in (POST /auth/dev-login), the default while SHASHAT
     *        develops and pilots on a local machine. Refused in production.
     * entra: Microsoft Entra ID (Microsoft 365) sign-in, switched on later
     *        by configuration only.
     */
    AUTH_MODE: z.enum(['entra', 'dev']).default('dev'),
    ENTRA_TENANT_ID: z.string().optional(),
    ENTRA_API_AUDIENCE: z.string().optional(), // e.g. api://shashat-erp
    /** Client id of the web app's (SPA) app registration; given to the browser for MSAL sign-in. */
    ENTRA_WEB_CLIENT_ID: z.string().optional(),
    /** Scope the web app requests for the API, e.g. api://shashat-erp/access_as_user. */
    ENTRA_API_SCOPE: z.string().optional(),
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
    /**
     * Folder holding the pre-ERP files (the synced OneDrive folder). Lets users
     * open the original PDF or spreadsheet of a migrated record. Optional.
     */
    MIGRATION_SOURCE_ROOT: z.string().optional(),
    /** pdftotext (xpdf or poppler), to read the item tables of archived quote PDFs. */
    PDFTOTEXT: z.string().default('pdftotext'),

    /**
     * Live link to SHASHAT's OneDrive through Microsoft Graph (app-only): an
     * Entra app registration with the Files.Read.All application permission
     * and admin consent. The folder itself is connected in the app
     * (Administration > Data migration). Changes in Excel online come back as
     * new costing-sheet revisions within seconds.
     */
    ONEDRIVE_TENANT_ID: z.string().optional(),
    ONEDRIVE_CLIENT_ID: z.string().optional(),
    ONEDRIVE_CLIENT_SECRET: z.string().optional(),
    /** Seconds between delta checks (a fallback when change notifications are on). */
    ONEDRIVE_POLL_SECONDS: z.coerce.number().int().min(5).max(3600).default(15),
    /**
     * Public HTTPS base URL of the API (e.g. https://erp.shashat.ae). When set,
     * Microsoft notifies the ERP of changes at <url>/api/v1/onedrive/notifications,
     * so a save reaches the ERP in a few seconds. Leave empty on a laptop.
     */
    ONEDRIVE_NOTIFICATION_URL: z.string().url().optional(),
    ONEDRIVE_SYNC_ENABLED: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
    GRAPH_BASE_URL: z.string().url().default('https://graph.microsoft.com/v1.0'),
    GRAPH_LOGIN_URL: z.string().url().default('https://login.microsoftonline.com'),
    DOCUMENT_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(50 * 1024 * 1024),

    /**
     * console: print emails to the log. smtp: send through an SMTP server
     * (locally Mailpit from docker-compose, which shows every email at
     * http://localhost:8025 without delivering it). graph: send through
     * Microsoft 365 (Graph sendMail) from GRAPH_SENDER_MAILBOX. none: drop
     * (tests).
     */
    EMAIL_DRIVER: z.enum(['console', 'smtp', 'graph', 'none']).default('console'),
    /** Shared mailbox the ERP sends customer and supplier emails from. */
    GRAPH_SENDER_MAILBOX: z.string().email().optional(),
    /** App registration with Mail.Send. Falls back to the ONEDRIVE_* settings. */
    GRAPH_TENANT_ID: z.string().optional(),
    GRAPH_CLIENT_ID: z.string().optional(),
    GRAPH_CLIENT_SECRET: z.string().optional(),
    SMTP_HOST: z.string().default('localhost'),
    SMTP_PORT: z.coerce.number().int().positive().default(1025),
    SMTP_SECURE: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    EMAIL_FROM: z.string().default('SHASHAT ERP <erp@shashat.local>'),
    NOTIFICATION_WORKER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /**
     * Runs the scheduled controls in-process (document expiry alerts,
     * preventive maintenance, calibration lapses, approval reminders and
     * escalation, SLA breaches). Only one instance should run it; in Azure
     * a single scheduled job (or one App Service instance) has it on.
     */
    SCHEDULER_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** Minutes between scheduler passes. */
    SCHEDULER_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
    /**
     * Deliver business events from the outbox to in-process subscribers
     * (integrations, MES, alerts). The pull feed at /platform/events works
     * either way.
     */
    EVENT_DISPATCH_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    WEB_BASE_URL: z.string().url().default('http://localhost:5173'),
    CORS_ORIGINS: z.string().default('http://localhost:5173'),
  })
  .superRefine((c, ctx) => {
    if (
      c.AUTH_MODE === 'entra' &&
      (!c.ENTRA_TENANT_ID || !c.ENTRA_API_AUDIENCE || !c.ENTRA_WEB_CLIENT_ID || !c.ENTRA_API_SCOPE)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'ENTRA_TENANT_ID, ENTRA_API_AUDIENCE, ENTRA_WEB_CLIENT_ID and ENTRA_API_SCOPE are required when AUTH_MODE=entra',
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
