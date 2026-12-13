import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { createDatabase, Database } from '../src/database/database';
import { migrate } from '../src/database/migrator';
import { ORDER_REVIEW_ITEMS } from '@shashat/shared';
import { seed } from '../src/database/seed';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://shashat:shashat@localhost:5432/shashat_erp_test';

export interface TestContext {
  app: INestApplication;
  db: Database;
  companyId: string;
  adminId: string;
  roleIds: Record<string, string>;
  tokens: Map<string, string>;
}

/** Fresh schema, migrations, seed data and a running app for one test file. */
export async function setup(): Promise<TestContext> {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    AUTH_MODE: 'dev',
    DEV_AUTH_SECRET: 'test-secret-test-secret-test-secret-123',
    EMAIL_DRIVER: 'none',
    NOTIFICATION_WORKER_ENABLED: 'false',
    SCHEDULER_ENABLED: 'false',
    STORAGE_DRIVER: 'local',
    STORAGE_LOCAL_DIR: mkdtempSync(join(tmpdir(), 'shashat-docs-')),
  });
  const db = createDatabase(TEST_DATABASE_URL, 5);
  await sql`DROP SCHEMA IF EXISTS public CASCADE`.execute(db);
  await sql`CREATE SCHEMA public`.execute(db);
  await migrate(db);
  const seeded = await seed(db, { adminEmail: 'admin@test.local' });

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication());
  await app.init();
  return { app, db, ...seeded, tokens: new Map() };
}

export async function teardown(t: TestContext) {
  await t.app?.close();
  await t.db?.destroy();
}

export async function token(t: TestContext, email: string): Promise<string> {
  if (!t.tokens.has(email)) {
    const res = await request(t.app.getHttpServer())
      .post('/api/v1/auth/dev-login')
      .send({ email })
      .expect(200);
    t.tokens.set(email, res.body.accessToken);
  }
  return t.tokens.get(email)!;
}

/** Authenticated request helper scoped to a company. */
export async function as(t: TestContext, email: string, companyId: string | null = t.companyId) {
  const server = t.app.getHttpServer();
  const bearer = await token(t, email);
  const wrap = (method: 'get' | 'post' | 'patch' | 'put' | 'delete') => (path: string) => {
    const req = request(server)[method](`/api/v1${path}`).set('authorization', `Bearer ${bearer}`);
    return companyId ? req.set('x-company-id', companyId) : req;
  };
  return {
    get: wrap('get'),
    post: wrap('post'),
    patch: wrap('patch'),
    put: wrap('put'),
    delete: wrap('delete'),
  };
}

/** Insert a user directly and grant roles (company-scoped unless group=true). */
export async function createUser(
  t: TestContext,
  email: string,
  roles: string[],
  opts: { managerId?: string; group?: boolean } = {},
) {
  const user = await t.db
    .insertInto('users')
    .values({ email, display_name: email.split('@')[0], manager_id: opts.managerId ?? null })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const r of roles) {
    await t.db
      .insertInto('user_roles')
      .values({
        user_id: user.id,
        role_id: t.roleIds[r],
        company_id: opts.group ? null : t.companyId,
      })
      .execute();
  }
  return user.id;
}

/**
 * Gate G1 for tests that are not about it: the quote's deal is recorded as a
 * "bid", as the Sales Manager would on the deal page.
 */
export async function bidDecided(t: TestContext, quotationId: string) {
  await t.db
    .updateTable('tenders')
    .set({ bid_decision: 'bid', bid_decision_reason: 'Test: bid', bid_decided_at: new Date() })
    .where('id', 'in', (eb) =>
      eb.selectFrom('quotations').select('tender_id').where('id', '=', quotationId),
    )
    .execute();
}

/** Order review (G3) where the customer's PO matches the quote on every point. */
export const REVIEW_OK = ORDER_REVIEW_ITEMS.map((i) => ({ key: i.key, matches: true }));
