import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Saved list views: personal by default, shared views visible to the
 * company, only the owner changes or deletes a view, names are unique per
 * person and list.
 */
describe('saved views (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const SALES = 'sales@test.local';

  beforeAll(async () => {
    t = await setup();
    await createUser(t, SALES, ['sales_engineer']);
  });
  afterAll(() => teardown(t));

  it('keeps personal and shared views apart', async () => {
    const admin = await as(t, ADMIN);
    const sales = await as(t, SALES);
    const state = { filters: { status: ['approved'] }, sort: { key: 'date', dir: 'desc' } };
    const mine = await admin
      .post('/views')
      .send({ list_key: 'quotations', name: 'Approved', state })
      .expect(201);
    expect(mine.body.shared).toBe(false);
    await admin
      .post('/views')
      .send({ list_key: 'quotations', name: 'approved', state })
      .expect(409);

    expect((await sales.get('/views?list=quotations').expect(200)).body).toEqual([]);
    await admin.patch(`/views/${mine.body.id}`).send({ shared: true }).expect(200);
    const seen = (await sales.get('/views?list=quotations').expect(200)).body;
    expect(seen).toHaveLength(1);
    expect(seen[0].state).toEqual(state);

    await sales.patch(`/views/${mine.body.id}`).send({ name: 'Mine now' }).expect(404);
    await sales.delete(`/views/${mine.body.id}`).expect(404);
    await admin.delete(`/views/${mine.body.id}`).expect(204);
    expect((await admin.get('/views?list=quotations').expect(200)).body).toEqual([]);
  });

  it('lists colleagues by name only', async () => {
    const r = await (await as(t, SALES)).get('/directory/users').expect(200);
    expect(r.body.map((u: { display_name: string }) => u.display_name)).toContain('sales');
    expect(Object.keys(r.body[0]).sort()).toEqual(['display_name', 'id']);
  });

  it('rejects bad list keys and oversized views', async () => {
    const admin = await as(t, ADMIN);
    await admin.get('/views?list=Bad%20Key').expect(400);
    await admin
      .post('/views')
      .send({ list_key: 'quotations', name: 'Huge', state: { x: 'y'.repeat(9000) } })
      .expect(400);
  });
});
