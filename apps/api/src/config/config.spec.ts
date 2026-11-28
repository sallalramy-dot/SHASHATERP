import { loadConfig } from './config';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };

describe('config', () => {
  it('refuses dev auth in production', () => {
    expect(() =>
      loadConfig({
        ...base,
        NODE_ENV: 'production',
        AUTH_MODE: 'dev',
        DEV_AUTH_SECRET: 'x'.repeat(40),
      }),
    ).toThrow(/not allowed in production/);
  });

  it('requires the Entra tenant and audience in entra mode', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'entra' })).toThrow(/ENTRA_TENANT_ID/);
  });

  it('accepts a complete entra configuration', () => {
    const c = loadConfig({
      ...base,
      AUTH_MODE: 'entra',
      ENTRA_TENANT_ID: 't',
      ENTRA_API_AUDIENCE: 'api://erp',
    });
    expect(c.AUTH_REQUIRE_MFA).toBe(false);
    expect(c.STORAGE_DRIVER).toBe('local');
  });
});
