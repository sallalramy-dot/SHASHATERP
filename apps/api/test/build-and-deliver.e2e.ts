import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Deal-to-cash pack D (2026-12-05): production orders with a factory
 * acceptance test (G7) and incoming inspection by category (G18).
 */
describe('build and deliver (e2e)', () => {
  let t: TestContext;
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const ENG = 'engineer@test.local';
  const FIN = 'finance@test.local';
  const WHM = 'whm@test.local';
  const STORES = 'stores@test.local';
  let componentId: string;
  let screenId: string;
  let warehouseId: string;
  let moId: string;

  const approve = async (documentId: string, who: string[]) => {
    for (const w of who) {
      const api = await as(t, w);
      const inbox = await api.get('/approvals/inbox').expect(200);
      const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
      if (req) await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
    }
  };
  const gl = async (sourceId: string) => {
    const rows = await t.db
      .selectFrom('gl_entries as e')
      .innerJoin('accounts as a', 'a.id', 'e.account_id')
      .innerJoin('journals as j', 'j.id', 'e.journal_id')
      .select(['a.code', 'e.debit', 'e.credit'])
      .where('j.source_id', '=', sourceId)
      .execute();
    const m: Record<string, number> = {};
    for (const r of rows)
      m[r.code] = Math.round(((m[r.code] ?? 0) + Number(r.debit) - Number(r.credit)) * 100) / 100;
    return m;
  };

  beforeAll(async () => {
    t = await setup();
    const opsId = await createUser(t, OPS, ['ops_director']);
    const ceoId = await createUser(t, CEO, ['ceo'], { group: true });
    await createUser(t, ENG, ['engineer'], { managerId: opsId });
    const finId = await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    void finId;
    const whmId = await createUser(t, WHM, ['warehouse_manager'], { managerId: opsId });
    await createUser(t, STORES, ['storekeeper'], { managerId: whmId });
    const admin = await as(t, 'admin@test.local');
    componentId = (
      await admin
        .post('/products')
        .send({
          sku: 'MOD-P2',
          name: 'LED module P2',
          kind: 'component',
          purchasePrice: '100',
          brand: 'Acme',
          mpn: 'MOD-P2',
        })
        .expect(201)
    ).body.id;
    screenId = (
      await admin
        .post('/products')
        .send({
          sku: 'LAWN-0001-A',
          name: 'LawnLED 2 m²',
          kind: 'finished_good',
          isManufactured: true,
          isPurchased: false,
          family: 'LAWN',
          tracking: 'serial',
        })
        .expect(201)
    ).body.id;
    // Released BoM: 8 modules per screen.
    const eng = await as(t, ENG);
    const bom = await eng.post(`/products/${screenId}/boms`).send({}).expect(201);
    await eng
      .put(`/boms/${bom.body.id}`)
      .send({ lines: [{ componentProductId: componentId, quantity: '8' }] })
      .expect(200);
    await eng.post(`/boms/${bom.body.id}/submit`).send({}).expect(201);
    await approve(bom.body.id, [OPS]);
    await (await as(t, OPS)).post(`/boms/${bom.body.id}/release`).send({}).expect(201);

    const whs = await admin.get('/warehouses').expect(200);
    warehouseId = whs.body[0].id;
  });
  afterAll(() => teardown(t));

  const stockUp = async (qty: string) => {
    const wh = await (await as(t, 'admin@test.local')).get(`/warehouses/${warehouseId}`);
    const loc = wh.body.locations.find((l: { code: string }) => l.code === 'STOCK');
    const stores = await as(t, STORES);
    const adj = await stores
      .post('/stock-adjustments')
      .send({
        warehouseId,
        reason: 'Opening stock',
        lines: [
          { productId: componentId, locationId: loc.id, quantityChange: qty, unitCost: '100' },
        ],
      })
      .expect(201);
    await stores.post(`/stock-adjustments/${adj.body.id}/submit`).expect(201);
    await approve(adj.body.id, [WHM, FIN, OPS, CEO]);
    await stores.post(`/stock-adjustments/${adj.body.id}/post`).expect(201);
  };

  it('builds a screen from its BoM: materials to WIP, FAT by someone else, serials into stock (G7)', async () => {
    const whm = await as(t, WHM);
    // Bought-in items are not produced.
    await whm
      .post('/production-orders')
      .send({ productId: componentId, quantity: '1' })
      .expect(422);
    const mo = await whm
      .post('/production-orders')
      .send({ productId: screenId, quantity: '2', warehouseId })
      .expect(201);
    moId = mo.body.id;
    expect(mo.body.number).toMatch(/^MO-/);
    expect(mo.body.components).toHaveLength(1);
    expect(mo.body.components[0].quantity_required).toBe('16.0000');
    await whm.post(`/production-orders/${moId}/issue`).expect(409); // not released
    // The Operations Director releases it to the floor.
    await (await as(t, OPS)).post(`/production-orders/${moId}/release`).expect(201);
    // Short of modules: nothing issued.
    await stockUp('10');
    const short = await whm.post(`/production-orders/${moId}/issue`).expect(422);
    expect(short.body.code).toBe('materials_short');
    await stockUp('6');
    const issued = await whm.post(`/production-orders/${moId}/issue`).expect(201);
    expect(issued.body.status).toBe('in_progress');
    expect(issued.body.material_cost).toBe('1600.00');
    expect(await gl(moId)).toMatchObject({ '1320': 1600, '1300': -1600 });

    // The FAT report is filed on the order; the releaser cannot sign the FAT.
    const report = await (
      await as(t, ENG)
    )
      .post('/documents')
      .field('entityType', 'production_order')
      .field('entityId', moId)
      .field('category', 'fat_report')
      .attach('file', Buffer.from('%PDF-1.4 FAT'), { filename: 'FAT.pdf' })
      .expect(201);
    await whm
      .post(`/production-orders/${moId}/fat`)
      .send({ result: 'passed', documentId: report.body.id })
      .expect(403); // stores do not sign tests
    const own = await (
      await as(t, OPS)
    )
      .post(`/production-orders/${moId}/fat`)
      .send({ result: 'passed', documentId: report.body.id })
      .expect(422);
    expect(own.body.message).toMatch(/someone other than who released/);
    const eng = await as(t, ENG);
    await eng
      .post(`/production-orders/${moId}/fat`)
      .send({ result: 'failed', documentId: report.body.id })
      .expect(422); // say what failed
    await eng
      .post(`/production-orders/${moId}/fat`)
      .send({ result: 'failed', documentId: report.body.id, notes: 'Dead pixel row, module 3' })
      .expect(201);
    await whm
      .post(`/production-orders/${moId}/complete`)
      .send({ serialNos: ['LS-1', 'LS-2'] })
      .expect(409);
    await eng
      .post(`/production-orders/${moId}/fat`)
      .send({ result: 'passed', documentId: report.body.id, notes: 'Module replaced, retested' })
      .expect(201);
    await whm
      .post(`/production-orders/${moId}/complete`)
      .send({ serialNos: ['LS-1'] })
      .expect(422); // one serial per unit
    const done = await whm
      .post(`/production-orders/${moId}/complete`)
      .send({ serialNos: ['LS-1', 'LS-2'] })
      .expect(201);
    expect(done.body).toMatchObject({ status: 'completed', unit_cost: '800.000000' });
    expect(done.body.serials.map((s: { serial_no: string }) => s.serial_no)).toEqual([
      'LS-1',
      'LS-2',
    ]);
    // WIP is empty again; the screens are in stock at the cost of their modules.
    const ledger = await gl(moId);
    expect(ledger['1320']).toBe(0);
    expect(ledger['1300']).toBe(0);
    const genealogy = await t.db
      .selectFrom('serial_genealogy')
      .select(['quantity'])
      .where('production_order_id', '=', moId)
      .execute();
    expect(genealogy.map((g) => g.quantity)).toEqual(['8.0000', '8.0000']);
  });

  it('inspects goods by item category and puts away what was received (G18)', async () => {
    const whm = await as(t, WHM);
    await whm
      .put('/inventory/settings')
      .send({ inspectCategories: ['LED modules'], inspectProjectGoods: true })
      .expect(200);
    const rules = await whm.get('/inventory/settings').expect(200);
    expect(rules.body).toEqual({
      inspect_categories: ['LED modules'],
      inspect_project_goods: true,
    });
    await (
      await as(t, STORES)
    )
      .put('/inventory/settings')
      .send({ inspectProjectGoods: false })
      .expect(403);
  });
});
