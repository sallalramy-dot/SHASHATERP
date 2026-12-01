import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests: the real web app against the real API and a throwaway
 * PostgreSQL database (E2E_DATABASE_URL, default shashat_erp_e2e). The API
 * is migrated and seeded with the demo users before it starts.
 *
 *   pnpm --filter @shashat/web test:e2e
 *
 * PLAYWRIGHT_CHROMIUM_PATH points at a preinstalled Chromium when the
 * Playwright download is not available (CI installs its own).
 */
const DB =
  process.env.E2E_DATABASE_URL ?? 'postgres://shashat:shashat@localhost:5432/shashat_erp_e2e';
const API_PORT = 3100;
const WEB_PORT = 5174;
const apiEnv = {
  NODE_ENV: 'development',
  PORT: String(API_PORT),
  DATABASE_URL: DB,
  AUTH_MODE: 'dev',
  DEV_AUTH_SECRET: 'e2e-secret-e2e-secret-e2e-secret-1234',
  EMAIL_DRIVER: 'none',
  STORAGE_DRIVER: 'local',
  STORAGE_LOCAL_DIR: './storage-e2e',
  WEB_BASE_URL: `http://localhost:${WEB_PORT}`,
  CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
  NOTIFICATION_WORKER_ENABLED: 'false',
  SCHEDULER_ENABLED: 'false',
};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  timeout: 30_000,
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH
          ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
          : {},
      },
    },
  ],
  webServer: [
    {
      cwd: '../api',
      command:
        'pnpm db:reset-e2e && pnpm db:migrate && pnpm db:seed -- --demo && node -r @swc-node/register src/main.ts',
      url: `http://localhost:${API_PORT}/health/live`,
      env: apiEnv,
      timeout: 120_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `pnpm exec vite --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      env: { API_PROXY_TARGET: `http://localhost:${API_PORT}` },
      timeout: 60_000,
      reuseExistingServer: false,
    },
  ],
});
