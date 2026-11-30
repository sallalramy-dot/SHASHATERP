import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Workbooks on records: access follows the record (quotation workbooks also
 * need costing), saves are guarded by version, values calculate on the
 * server with the shared formula engine, and changes are audited.
 */
describe('workbooks (e2e)', () => {
  let t: TestContext;
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const HR = 'hr@test.local';

  beforeAll(async () => {
    t = await setup();
    await createUser(t, SALES, ['sales_engineer']);
    await createUser(t, EST, ['estimator']);
    await createUser(t, HR, ['hr_manager']);
  });
  afterAll(() => teardown(t));

  it('saves cells, calculates values and refuses stale saves', async () => {
    const sales = await as(t, SALES);
    const c = await sales.post('/customers').send({ name: 'Sheet Test LLC' }).expect(201);
    const w = await sales
      .post('/workbooks')
      .send({ entity_type: 'customer', entity_id: c.body.id, title: 'Site survey' })
      .expect(201);
    expect(w.body.version).toBe(1);

    const cells = { A1: 'Qty', B1: '12', A2: 'Rate', B2: '1,250', B3: '=B1*B2*(1+5%)' };
    const saved = await sales
      .patch(`/workbooks/${w.body.id}`)
      .send({ version: 1, data: { cells, bold: ['A1'] } })
      .expect(200);
    expect(saved.body.version).toBe(2);
    // A save based on the old version is refused.
    await sales
      .patch(`/workbooks/${w.body.id}`)
      .send({ version: 1, data: { cells: {} } })
      .expect(409);

    const values = await sales.get(`/workbooks/${w.body.id}/values`).expect(200);
    expect(values.body.B3).toBe(15750);
    const list = await sales
      .get(`/workbooks?entityType=customer&entityId=${c.body.id}`)
      .expect(200);
    expect(list.body.map((x: { title: string }) => x.title)).toEqual(['Site survey']);

    const audit = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('entity_id', '=', w.body.id)
      .execute();
    expect(audit.map((a) => a.action).sort()).toEqual(['workbook.created', 'workbook.updated']);

    await sales
      .patch(`/workbooks/${w.body.id}`)
      .send({ version: 2, data: { cells: { ZZ9: '1' } } })
      .expect(400);
    await sales.delete(`/workbooks/${w.body.id}`).expect(204);
    await sales.get(`/workbooks/${w.body.id}`).expect(404);
  });

  it('follows the record: costs stay with people who may see them', async () => {
    const sales = await as(t, SALES);
    const est = await as(t, EST);
    const hr = await as(t, HR);
    const c = await sales.post('/customers').send({ name: 'Costing Sheet LLC' }).expect(201);
    const q = await est
      .post('/quotations')
      .send({
        customerId: c.body.id,
        projectName: 'Sheet',
        options: [{ name: 'Option 1', sections: [{ title: 'A', lines: [] }] }],
      })
      .expect(201);
    const w = await est
      .post('/workbooks')
      .send({ entity_type: 'quotation', entity_id: q.body.id, title: 'Costing' })
      .expect(201);
    // Sales sees selling prices only, so not the costing workbook.
    await sales.get(`/workbooks/${w.body.id}`).expect(403);
    await sales
      .post('/workbooks')
      .send({ entity_type: 'quotation', entity_id: q.body.id, title: 'Mine' })
      .expect(403);
    // HR has no access to customers at all.
    await hr.get(`/workbooks?entityType=customer&entityId=${c.body.id}`).expect(403);
    // A record in another company, or one that does not exist, is not found.
    await est
      .post('/workbooks')
      .send({
        entity_type: 'quotation',
        entity_id: '00000000-0000-4000-8000-000000000000',
        title: 'Ghost',
      })
      .expect(404);
    const full = await est.get(`/workbooks/${w.body.id}`).expect(200);
    expect(full.body.can_edit).toBe(true);
  });
});
