import { emitEvent } from '../src/common/domain-events';
import { EventsService } from '../src/modules/platform/events.service';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Redesign and AI-readiness foundations: the home dashboard only shows
 * figures the user may see, global search respects read permissions, the
 * API catalogue lists every route with its permission, the event feed reads
 * the outbox in order, the dispatcher publishes it, and audit rows say who
 * acted.
 */
describe('platform and home (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const CEO = 'ceo@test.local';
  const SALES = 'sales@test.local';
  const NOBODY = 'nobody@test.local';

  beforeAll(async () => {
    t = await setup();
    await createUser(t, CEO, ['ceo']);
    await createUser(t, SALES, ['sales_engineer']);
    await createUser(t, NOBODY, ['employee']);
    const admin = await as(t, ADMIN);
    await admin
      .post('/customers')
      .send({ code: 'ACME', name: 'Acme Searchable Trading' })
      .expect(201);
  });
  afterAll(() => teardown(t));

  it('home summary shows only what the user may read', async () => {
    const ceo = await (await as(t, CEO)).get('/home/summary').expect(200);
    expect(ceo.body.currency).toBe('AED');
    expect(ceo.body.kpis.revenueMonth).toBeDefined();
    expect(ceo.body.revenueByMonth).toHaveLength(6);
    expect(ceo.body.receivablesAgeing).toBeDefined();
    expect(ceo.body.approvals).toEqual([]);

    const sales = await (await as(t, SALES)).get('/home/summary').expect(200);
    expect(sales.body.kpis.pipeline).toBeDefined();
    expect(sales.body.kpis.revenueMonth).toBeUndefined();
    expect(sales.body.receivablesAgeing).toBeUndefined();
    expect(sales.body.kpis.employees).toBeUndefined();
  });

  it('search returns only areas the user can read', async () => {
    const admin = await (await as(t, ADMIN)).get('/home/search?q=searchable').expect(200);
    expect(admin.body.map((h: { kind: string }) => h.kind)).toContain('customer');
    const nobody = await (await as(t, NOBODY)).get('/home/search?q=searchable').expect(200);
    expect(nobody.body).toEqual([]);
    await (await as(t, ADMIN)).get('/home/search?q=a').expect(400);
  });

  it('catalogue lists routes with their permissions, for permitted callers only', async () => {
    await (await as(t, CEO)).get('/platform/catalogue').expect(403);
    const res = await (await as(t, ADMIN)).get('/platform/catalogue').expect(200);
    const approve = res.body.find(
      (e: { path: string; method: string }) =>
        e.path === '/api/v1/approvals/requests/{id}/approve' && e.method === 'POST',
    );
    expect(approve.permissions).toEqual(['approvals.requests.act']);
    const health = res.body.find((e: { path: string }) => e.path === '/api/v1/health/live');
    expect(health.public).toBe(true);
    const doc = await (await as(t, ADMIN)).get('/platform/openapi.json').expect(200);
    expect(doc.body.openapi).toBe('3.1.0');
    expect(
      doc.body.paths['/api/v1/approvals/requests/{id}/approve'].post['x-required-permissions'],
    ).toEqual(['approvals.requests.act']);
  });

  it('event feed reads the outbox in order and the dispatcher publishes it', async () => {
    const admin = await as(t, ADMIN);
    const before = await admin.get('/platform/events?limit=500').expect(200);
    const cursor = before.body.next;
    await t.db.transaction().execute(async (trx) => {
      for (const n of [1, 2])
        await emitEvent(trx, {
          companyId: t.companyId,
          type: 'project.created',
          aggregateType: 'project',
          aggregateId: '00000000-0000-4000-8000-00000000000' + n,
          payload: { n },
        });
    });
    const after = await admin
      .get(`/platform/events?${cursor ? `after=${cursor}&` : ''}types=project.created`)
      .expect(200);
    expect(after.body.events.map((e: { payload: { n: number } }) => e.payload.n)).toEqual([1, 2]);
    await admin.get('/platform/events?after=abc').expect(400);

    const events = t.app.get(EventsService);
    const seen: string[] = [];
    events.subscribe('project.*', (e) => {
      seen.push(e.aggregate_id);
    });
    expect(await events.dispatch()).toBeGreaterThanOrEqual(2);
    expect(seen).toHaveLength(2);
    const left = await t.db
      .selectFrom('domain_events')
      .select('id')
      .where('published_at', 'is', null)
      .execute();
    expect(left).toHaveLength(0);
  });

  it('audit rows record the actor type', async () => {
    await (
      await as(t, ADMIN)
    )
      .post('/customers')
      .send({ code: 'AUD1', name: 'Audit Actor Co' })
      .expect(201);
    const row = await t.db
      .selectFrom('audit_log')
      .select(['actor_type', 'actor_id'])
      .where('entity_type', '=', 'customer')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    expect(row.actor_id).not.toBeNull();
    expect(row.actor_type).toBe('user');
  });
});
