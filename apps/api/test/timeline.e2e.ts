import { sql } from 'kysely';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Record timelines and the exception inbox: comments sit next to the
 * record's history, @mentions notify colleagues, access follows the record,
 * and each person sees only the exceptions of registers they can open.
 */
describe('timeline and exceptions (e2e)', () => {
  let t: TestContext;
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const HR = 'hr@test.local';
  let estId: string;

  beforeAll(async () => {
    t = await setup();
    await createUser(t, SALES, ['sales_engineer']);
    estId = await createUser(t, EST, ['estimator']);
    await createUser(t, HR, ['hr_manager']);
  });
  afterAll(() => teardown(t));

  it('keeps comments with the history and notifies mentioned colleagues', async () => {
    const sales = await as(t, SALES);
    const est = await as(t, EST);
    const c = await sales.post('/customers').send({ name: 'Timeline Trading' }).expect(201);
    const q = `/timeline?entityType=customer&entityId=${c.body.id}`;

    await sales
      .post('/timeline/comments')
      .send({
        entity_type: 'customer',
        entity_id: c.body.id,
        body: '@estimator can you price the LED wall?',
        mentions: [estId],
      })
      .expect(201);
    const items = (await est.get(q).expect(200)).body;
    expect(items.map((i: { kind: string }) => i.kind)).toEqual(['comment', 'event']);
    expect(items[0].mentions[0].id).toBe(estId);
    expect(items[1].action).toBe('customer.created');

    const notes = await t.db
      .selectFrom('notifications')
      .select(['title', 'link', 'type'])
      .where('user_id', '=', estId)
      .execute();
    expect(notes).toEqual([
      expect.objectContaining({ type: 'mention', link: `/customers/${c.body.id}` }),
    ]);
    const ex = (await est.get('/exceptions').expect(200)).body;
    expect(ex.filter((e: { kind: string }) => e.kind === 'mention')).toHaveLength(1);

    // Only colleagues in the company can be mentioned; only the author deletes.
    await sales
      .post('/timeline/comments')
      .send({
        entity_type: 'customer',
        entity_id: c.body.id,
        body: 'hello',
        mentions: ['00000000-0000-4000-8000-000000000000'],
      })
      .expect(400);
    await est.delete(`/timeline/comments/${items[0].id}`).expect(404);
    await sales.delete(`/timeline/comments/${items[0].id}`).expect(204);
    expect((await est.get(q).expect(200)).body.map((i: { kind: string }) => i.kind)).toEqual([
      'event',
    ]);

    // No access to customers, no timeline.
    await (await as(t, HR)).get(q).expect(403);
  });

  it('lists quotations about to expire for people who can see them', async () => {
    const est = await as(t, EST);
    const c = await (
      await as(t, SALES)
    )
      .post('/customers')
      .send({ name: 'Expiry LLC' })
      .expect(201);
    const quote = await est
      .post('/quotations')
      .send({
        customerId: c.body.id,
        projectName: 'Lobby screen',
        options: [{ name: 'Option 1', sections: [{ title: 'A', lines: [] }] }],
      })
      .expect(201);
    await t.db
      .updateTable('quotations')
      .set({ status: 'sent', quote_date: sql`current_date - 40`, validity_days: 30 })
      .where('id', '=', quote.body.id)
      .execute();
    const ex = (await est.get('/exceptions').expect(200)).body;
    const row = ex.find((e: { kind: string }) => e.kind === 'quote_expiring');
    expect(row).toEqual(
      expect.objectContaining({ days: 10, level: 'warn', path: `/quotations/${quote.body.id}` }),
    );
    const hr = (await (await as(t, HR)).get('/exceptions').expect(200)).body;
    expect(hr.find((e: { kind: string }) => e.kind === 'quote_expiring')).toBeUndefined();
  });
});
