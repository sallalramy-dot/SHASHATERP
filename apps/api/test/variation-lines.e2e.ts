import { as, bidDecided, createUser, REVIEW_OK, setup, teardown, TestContext } from './helpers';

/**
 * Variations that change the order's items (PRJ-2, closes SO-3), development
 * plan of 2026-12-13: a variation lists the items it adds or omits; its
 * price and cost follow the lines, and on approval the sales order's lines
 * and totals change, so production, delivery and invoicing see them.
 */
describe('variations that change the order (e2e)', () => {
  let t: TestContext;
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const MGR = 'manager@test.local';
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const PM = 'pm@test.local';
  const ENG = 'engineer@test.local';
  const FIN = 'finance@test.local';
  const WHM = 'warehouse@test.local';
  const APPROVERS = [MGR, OPS, CEO, FIN];

  let screenId: string;
  let cabinetId: string;
  let soId: string;
  let projectId: string;
  let moduleId: string;
  let voId: string;
  let today: string;

  const approveAll = async (documentId: string) => {
    for (let round = 0; round < 5; round++) {
      let progressed = false;
      for (const a of APPROVERS) {
        const api = await as(t, a);
        const inbox = await api.get('/approvals/inbox').expect(200);
        const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
        if (!req) continue;
        await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
        progressed = true;
      }
      if (!progressed) break;
    }
  };
  const upload = async (name: string, category = 'drawing', project = projectId) =>
    (
      await (
        await as(t, PM)
      )
        .post('/documents')
        .field('entityType', 'project')
        .field('entityId', project)
        .field('category', category)
        .attach('file', Buffer.from(`%PDF-1.4 ${name}`), { filename: name })
        .expect(201)
    ).body.id as string;

  beforeAll(async () => {
    t = await setup();
    const opsId = await createUser(t, OPS, ['ops_director']);
    const ceoId = await createUser(t, CEO, ['ceo'], { group: true });
    const mgrId = await createUser(t, MGR, ['manager'], { managerId: opsId });
    await createUser(t, SALES, ['sales_engineer'], { managerId: mgrId });
    await createUser(t, EST, ['estimator'], { managerId: mgrId });
    // Reports to the Sales Manager here, so a variation's line manager, Operations
    // Director and CEO steps go to three different people.
    await createUser(t, PM, ['project_manager'], { managerId: mgrId });
    await createUser(t, ENG, ['engineer'], { managerId: opsId });
    await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    await createUser(t, WHM, ['warehouse_manager'], { managerId: opsId });
    today = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);

    const admin = await as(t, 'admin@test.local');
    moduleId = (
      await admin
        .post('/products')
        .send({
          sku: 'SUB-MOD',
          name: 'LED module',
          kind: 'component',
          purchasePrice: '100',
          brand: 'Acme',
          mpn: 'SUB-MOD',
        })
        .expect(201)
    ).body.id;
    const own = async (sku: string, name: string) =>
      (
        await admin
          .post('/products')
          .send({
            sku,
            name,
            kind: 'finished_good',
            isManufactured: true,
            isPurchased: false,
            family: 'LAWN',
          })
          .expect(201)
      ).body.id as string;
    screenId = await own('SUB-SCREEN', 'LawnLED screen');
    cabinetId = await own('SUB-CAB', 'LawnLED control cabinet');
    // Released BoMs, so production can be planned for both.
    const eng = await as(t, ENG);
    for (const productId of [screenId, cabinetId]) {
      const bom = await eng.post(`/products/${productId}/boms`).send({}).expect(201);
      await eng
        .put(`/boms/${bom.body.id}`)
        .send({ lines: [{ componentProductId: moduleId, quantity: '4' }] })
        .expect(200);
      await eng.post(`/boms/${bom.body.id}/submit`).send({}).expect(201);
      await approveAll(bom.body.id);
      await (await as(t, OPS)).post(`/boms/${bom.body.id}/release`).send({}).expect(201);
    }

    // Quote, order and project.
    const customerId = (
      await (
        await as(t, SALES)
      )
        .post('/customers')
        .send({ name: 'Mall Screens LLC', vatTrn: '100000000000302' })
        .expect(201)
    ).body.id;
    const line = (productId: string, quantity: string) => ({
      productId,
      description: 'LawnLED',
      quantity,
      unitCost: '10000',
      costCurrency: 'AED',
      shippingPct: '0',
      marginPct: '50',
    });
    const q = await (
      await as(t, EST)
    )
      .post('/quotations')
      .send({
        customerId,
        projectName: 'Mall atrium screen',
        paymentTerms: '30% advance with PO, 70% on delivery',
        options: [
          {
            name: 'Option 1',
            sections: [{ title: 'Screen', lines: [line(screenId, '2'), line(cabinetId, '1')] }],
          },
        ],
      })
      .expect(201);
    await bidDecided(t, q.body.id);
    await (await as(t, EST)).post(`/quotations/${q.body.id}/submit`).send({}).expect(201);
    await approveAll(q.body.id);
    soId = (
      await (
        await as(t, MGR)
      )
        .post(`/quotations/${q.body.id}/convert`)
        .send({
          optionId: q.body.options[0].id,
          customerPoNumber: 'MS-PO-1',
          customerPoDate: today,
          review: REVIEW_OK,
        })
        .expect(201)
    ).body.id;
    const pm = await as(t, PM);
    await pm
      .post('/documents')
      .field('entityType', 'sales_order')
      .field('entityId', soId)
      .field('category', 'contract')
      .attach('file', Buffer.from('%PDF-1.4 PO'), { filename: 'MS-PO-1.pdf' })
      .expect(201);
    projectId = (await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(201)).body.id;
    await pm.post(`/projects/${projectId}/submit`).send({}).expect(201);
    await approveAll(projectId);
  });
  afterAll(() => teardown(t));

  interface OrderLine {
    id: string;
    line_no: number;
    product_id: string | null;
    model: string | null;
    quantity: string;
    unit_price: string;
    line_total: string;
    variation_order_id: string | null;
  }
  const order = async () =>
    (await (await as(t, SALES)).get(`/sales-orders/${soId}`).expect(200)).body;
  const lineOf = (lines: OrderLine[], productId: string) =>
    lines.find((l) => l.product_id === productId && !l.variation_order_id)!;

  it('prices a variation from the items it adds or omits, within what the order still allows', async () => {
    const pm = await as(t, PM);
    const so = await order();
    const screen = lineOf(so.lines, screenId);
    const cabinet = lineOf(so.lines, cabinetId);
    // Production planned for both lines: an omission cannot cut into it.
    await (await as(t, WHM)).post(`/sales-orders/${soId}/plan-production`).send({}).expect(201);
    const contract = await upload('customer-instruction-vo1.pdf', 'contract');
    const create = (lines: object[]) =>
      pm.post(`/projects/${projectId}/variations`).send({
        title: 'Spare modules, one more screen, no control cabinet',
        customerDocumentId: contract,
        lines,
      });
    const building = await create([{ salesOrderLineId: cabinet.id, quantityChange: '-1' }]).expect(
      422,
    );
    expect(building.body.message).toMatch(/cancel or reduce production first/);
    const mos = (
      await (await as(t, WHM)).get(`/production-orders?salesOrderId=${soId}`).expect(200)
    ).body as { id: string; product_id: string }[];
    const cabinetMo = mos.find((o) => o.product_id === cabinetId)!;
    await (
      await as(t, WHM)
    )
      .post(`/production-orders/${cabinetMo.id}/cancel`)
      .send({ reason: 'Customer is dropping the cabinet (variation)' })
      .expect(201);

    // Rules on the lines.
    await create([{ salesOrderLineId: cabinet.id, quantityChange: '-2' }]).expect(422);
    expect(
      (
        await create([
          { salesOrderLineId: cabinet.id, quantityChange: '-1', unitPrice: '100' },
        ]).expect(422)
      ).body.message,
    ).toMatch(/credited at the order price/);
    await create([{ productId: screenId, quantityChange: '-1', unitPrice: '1' }]).expect(422);
    await create([{ description: 'Spare parts kit', quantityChange: '1' }]).expect(422); // no price
    await create([{ description: 'Spare parts kit', quantityChange: '1', unitPrice: '50' }]).expect(
      422,
    ); // no cost

    const vo = await create([
      { salesOrderLineId: cabinet.id, quantityChange: '-1' },
      { salesOrderLineId: screen.id, quantityChange: '1', unitPrice: '18000' },
      { productId: moduleId, quantityChange: '10', unitPrice: '250' },
    ]).expect(201);
    expect(vo.body.lines).toHaveLength(3);
    // −1 cabinet at the order price, +1 screen at the agreed price, +10 modules.
    const expected = (-Number(cabinet.unit_price) + 18000 + 2500).toFixed(2);
    expect(vo.body.price_change).toBe(expected);
    // Costs: the cabinet's order cost back, the screen's order cost, and the
    // module's cost from the item master (USD 100 at 3.685).
    expect(vo.body.lines[2]).toMatchObject({ unit_cost: '368.500000', model: 'SUB-MOD' });
    // With lines, price and cost follow them.
    await pm.patch(`/projects/variations/${vo.body.id}`).send({ priceChange: '1' }).expect(422);
    voId = vo.body.id;
  });

  it('changes the sales order once the variation is approved', async () => {
    const pm = await as(t, PM);
    const before = await order();
    await pm.post(`/projects/variations/${voId}/submit`).expect(201);
    await approveAll(voId);
    const vo = (await pm.get(`/projects/${projectId}`).expect(200)).body.variations[0];
    expect(vo.status).toBe('approved');

    const so = await order();
    const cabinet = lineOf(so.lines, cabinetId);
    expect(cabinet.quantity).toBe('0.0000');
    expect(cabinet.line_total).toBe('0.00');
    const added = (so.lines as OrderLine[]).filter((l) => l.variation_order_id === voId);
    expect(added.map((l) => [l.product_id, l.quantity, l.unit_price])).toEqual([
      [screenId, '1.0000', '18000.00'],
      [moduleId, '10.0000', '250.00'],
    ]);
    const delta = Number(vo.price_change);
    expect(Number(so.net_total)).toBeCloseTo(Number(before.net_total) + delta, 2);
    expect(Number(so.grand_total)).toBeCloseTo(Number(so.net_total) * 1.05, 2);
    // Production sees the added screen.
    const plan = await (
      await as(t, WHM)
    )
      .post(`/sales-orders/${soId}/plan-production`)
      .send({})
      .expect(201);
    expect(plan.body.created).toHaveLength(1);
    // The project page shows the order as it is now.
    const p = await pm.get(`/projects/${projectId}`).expect(200);
    expect(p.body.order_lines.filter((l: OrderLine) => l.variation_order_id)).toHaveLength(2);
    // The acknowledgement still prints (the original PO, naming the variation).
    const oa = await (
      await as(t, SALES)
    )
      .get(`/sales-orders/${soId}/acknowledgement`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((oa.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    const applied = await t.db
      .selectFrom('variation_orders')
      .select('order_amount')
      .where('id', '=', voId)
      .executeTakeFirstOrThrow();
    expect(applied.order_amount).toBe(vo.price_change);
    // The order's audit trail records the change.
    const audit = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('entity_id', '=', soId)
      .where('action', '=', 'sales_order.changed_by_variation')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('keeps lump-sum variations for work without items, and hides costs from those who cannot see them', async () => {
    const pm = await as(t, PM);
    await pm
      .post(`/projects/${projectId}/variations`)
      .send({ title: 'Two extra site days' })
      .expect(422); // neither a price nor lines
    const lump = await pm
      .post(`/projects/${projectId}/variations`)
      .send({ title: 'Two extra site days', priceChange: '3000', costChange: '1200' })
      .expect(201);
    expect(lump.body.lines).toEqual([]);
    const eng = await as(t, ENG);
    const seen = await eng.get(`/projects/${projectId}/variations`).expect(200);
    const mine = seen.body.find((v: { id: string }) => v.id === voId);
    expect(mine.cost_change).toBeNull();
    expect(mine.lines[0].unit_cost).toBeNull();
  });
});
