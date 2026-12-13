import { as, createUser, setup, teardown, TestContext, REVIEW_OK, bidDecided } from './helpers';

/**
 * Deal-to-cash controls found in the 2026-12-05 walkthrough (docs/assumptions.md):
 * quotation approval by margin (G11), advance milestones billed in advance and
 * released to revenue on proven delivery (G2), milestone proof by document type,
 * one document per milestone (G6), and no billing beyond the contract (G1).
 */
describe('deal-to-cash controls (e2e)', () => {
  let t: TestContext;
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const MGR = 'manager@test.local';
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const PM = 'pm@test.local';
  const ACC = 'accountant@test.local';
  const FIN = 'finance@test.local';
  const WHM = 'warehouse@test.local';
  const STORES = 'stores@test.local';
  const APPROVERS = [MGR, OPS, CEO, FIN];

  let productId: string;
  let customerId: string;
  let quotationId: string;
  let soId: string;
  let projectId: string;
  let today: string;

  const approveAll = async (documentId: string) => {
    const who: string[] = [];
    for (let round = 0; round < 5; round++) {
      let progressed = false;
      for (const a of APPROVERS) {
        const api = await as(t, a);
        const inbox = await api.get('/approvals/inbox').expect(200);
        const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
        if (!req) continue;
        await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
        who.push(a);
        progressed = true;
      }
      if (!progressed) break;
    }
    return who;
  };
  const glFor = async (sourceId: string) => {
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
    for (const k of Object.keys(m)) if (m[k] === 0) delete m[k];
    return m;
  };
  const upload = async (category: string, name: string) =>
    (
      await (
        await as(t, PM)
      )
        .post('/documents')
        .field('entityType', 'project')
        .field('entityId', projectId)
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
    await createUser(t, PM, ['project_manager'], { managerId: opsId });
    const finId = await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    await createUser(t, ACC, ['accountant'], { managerId: finId });
    const whmId = await createUser(t, WHM, ['warehouse_manager'], { managerId: opsId });
    await createUser(t, STORES, ['storekeeper'], { managerId: whmId });
    today = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);

    const admin = await as(t, 'admin@test.local');
    productId = (
      await admin
        .post('/products')
        .send({
          sku: 'D2C-CAB',
          name: 'LED cabinet',
          kind: 'component',
          purchasePrice: '1000',
          brand: 'Acme',
          mpn: 'D2C-CAB',
        })
        .expect(201)
    ).body.id;
    customerId = (
      await (
        await as(t, SALES)
      )
        .post('/customers')
        .send({ name: 'Control Room Integration LLC', vatTrn: '100000000000201' })
        .expect(201)
    ).body.id;
    // Stock on hand so the order can be delivered.
    const whs = await admin.get('/warehouses').expect(200);
    const wh = await admin.get(`/warehouses/${whs.body[0].id}`).expect(200);
    const loc =
      wh.body.locations.find((l: { code: string }) => l.code === 'RECV') ?? wh.body.locations[0];
    const stores = await as(t, STORES);
    const adj = await stores
      .post('/stock-adjustments')
      .send({
        warehouseId: whs.body[0].id,
        reason: 'Opening stock',
        lines: [{ productId, locationId: loc.id, quantityChange: '10', unitCost: '1000' }],
      })
      .expect(201);
    await stores.post(`/stock-adjustments/${adj.body.id}/submit`).expect(201);
    for (const who of [WHM, FIN, OPS, CEO]) {
      const api = await as(t, who);
      const inbox = await api.get('/approvals/inbox').expect(200);
      const req = inbox.body.find((r: { document_id: string }) => r.document_id === adj.body.id);
      if (req) await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
    }
    await stores.post(`/stock-adjustments/${adj.body.id}/post`).expect(201);
  });
  afterAll(() => teardown(t));

  it('sends a 47 % margin quote to the Operations Director as well (G11)', async () => {
    const q = await (
      await as(t, EST)
    )
      .post('/quotations')
      .send({
        customerId,
        projectName: 'Control room wall',
        paymentTerms: '30% advance with PO, 60% on delivery, 10% on handover',
        options: [
          {
            name: 'Option 1',
            sections: [
              {
                title: 'Wall',
                lines: [
                  {
                    productId,
                    description: 'LED cabinet',
                    quantity: '10',
                    unitCost: '1000',
                    costCurrency: 'AED',
                    shippingPct: '0',
                    marginPct: '47',
                  },
                ],
              },
            ],
          },
        ],
      })
      .expect(201);
    quotationId = q.body.id;
    await bidDecided(t, quotationId);
    await (await as(t, EST)).post(`/quotations/${quotationId}/submit`).send({}).expect(201);
    const who = await approveAll(quotationId);
    expect(who).toEqual([MGR, OPS]);
    const after = await (await as(t, SALES)).get(`/quotations/${quotationId}`).expect(200);
    expect(after.body.status).toBe('approved');
  });

  it('bills the advance as billing in advance, not sales (G2)', async () => {
    const sales = await as(t, SALES);
    const q = await sales.get(`/quotations/${quotationId}`).expect(200);
    const mgr = await as(t, MGR);
    const convert = (extra: Record<string, unknown>) =>
      mgr.post(`/quotations/${quotationId}/convert`).send({
        optionId: q.body.options[0].id,
        customerPoNumber: 'CR-PO-1',
        customerPoDate: today,
        review: REVIEW_OK,
        ...extra,
      });
    // Order review (G4): a PO below the accepted option needs a reason.
    const short = await convert({ customerPoAmount: '18000' }).expect(422);
    expect(short.body.code).toBe('po_mismatch');
    soId = (
      await convert({
        customerPoAmount: '18000',
        poDifferenceReason: 'Customer rounded down; agreed by phone',
      }).expect(201)
    ).body.id;
    const so = await sales.get(`/sales-orders/${soId}`).expect(200);
    expect(so.body.po_difference_reason).toMatch(/rounded down/);
    expect(so.body.includes_installation).toBe(true);
    const pm = await as(t, PM);
    // No kick-off without the customer's PO on file.
    await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(422);
    await sales
      .post('/documents')
      .field('entityType', 'sales_order')
      .field('entityId', soId)
      .field('category', 'contract')
      .attach('file', Buffer.from('%PDF-1.4 PO'), { filename: 'CR-PO-1.pdf' })
      .expect(201);
    const p = await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(201);
    projectId = p.body.id;
    expect(p.body.milestones.map((m: { proof_kind: string }) => m.proof_kind)).toEqual([
      'contract',
      'delivery',
      'handover_certificate',
    ]);
    await pm.post(`/projects/${projectId}/submit`).send({}).expect(201);
    await approveAll(projectId);

    // Wrong type of document: refused. The customer PO: accepted.
    const photo = await upload('photo', 'site.jpg');
    const [advance] = (await pm.get(`/projects/${projectId}`)).body.milestones;
    const wrong = await pm
      .post(`/projects/${projectId}/milestones/${advance.id}/achieve`)
      .send({ proofDocumentId: photo })
      .expect(422);
    expect(wrong.body.message).toMatch(/customer PO or contract/);
    const po = await upload('contract', 'customer-po.pdf');
    await pm
      .post(`/projects/${projectId}/milestones/${advance.id}/achieve`)
      .send({ proofDocumentId: po })
      .expect(201);
    const acc = await as(t, ACC);
    const inv = await acc.post(`/finance/invoices/from-milestone/${advance.id}`).expect(201);
    await acc.post(`/finance/invoices/${inv.body.id}/post`).expect(201);
    // 30 % of 18,867.92 → net 5,660.38 to 2410, no sales yet.
    const gl = await glFor(inv.body.id);
    expect(gl['4100']).toBeUndefined();
    expect(gl['2410']).toBeLessThan(0);
    expect(gl['1200']).toBeCloseTo(-gl['2410'] * 1.05, 1);
    const posted = await acc.get(`/finance/invoices/${inv.body.id}`).expect(200);
    expect(posted.body.revenue_deferred).toBe(true);
  });

  it('releases the advance to revenue once delivery is signed for (G2)', async () => {
    const stores = await as(t, STORES);
    const so = await (await as(t, SALES)).get(`/sales-orders/${soId}`).expect(200);
    const admin = await as(t, 'admin@test.local');
    const whs = await admin.get('/warehouses').expect(200);
    const wh = await admin.get(`/warehouses/${whs.body[0].id}`).expect(200);
    const loc =
      wh.body.locations.find((l: { code: string }) => l.code === 'RECV') ?? wh.body.locations[0];
    const gi = await stores
      .post('/goods-issues')
      .send({
        salesOrderId: soId,
        deliveryAddress: 'Site',
        lines: so.body.lines.map((l: { id: string; quantity: string }) => ({
          productId,
          quantity: l.quantity,
          locationId: loc.id,
          salesOrderLineId: l.id,
        })),
      })
      .expect(201);
    await stores
      .post(`/goods-issues/${gi.body.id}/proof-of-delivery`)
      .attach('file', Buffer.from('%PDF-1.4 signed'), 'signed.pdf')
      .field('receivedByName', 'Site engineer')
      .field('receivedOn', today)
      .expect(201);
    const pm = await as(t, PM);
    await pm
      .put(`/projects/${projectId}/drawing-approval`)
      .send({ required: false, note: 'Standard cabinets, no shop drawings needed' })
      .expect(200);
    await pm.post(`/projects/${projectId}/stage`).send({ stage: 5 }).expect(201);
    const [advance, delivery] = (await pm.get(`/projects/${projectId}`)).body.milestones;
    // Delivery is proven by the signed note, not by a file.
    const po = advance.proof_document_id;
    await pm
      .post(`/projects/${projectId}/milestones/${delivery.id}/achieve`)
      .send({ proofDocumentId: po })
      .expect(422);
    await pm
      .post(`/projects/${projectId}/milestones/${delivery.id}/achieve`)
      .send({ proofGoodsIssueId: gi.body.id })
      .expect(201);
    const inv = await (await as(t, ACC)).get(`/finance/invoices?projectId=${projectId}`);
    const advanceInv = (inv.body.items ?? inv.body).find(
      (i: { milestone_id: string }) => i.milestone_id === advance.id,
    );
    const released = await (await as(t, ACC)).get(`/finance/invoices/${advanceInv.id}`).expect(200);
    expect(released.body.revenue_released_at).toBeTruthy();
    const gl = await glFor(advanceInv.id);
    expect(gl['2410']).toBeUndefined();
    expect(gl['4100']).toBeLessThan(0);
  });

  it('never bills beyond the contract, even with the project manager allowing it (G1)', async () => {
    const pm = await as(t, PM);
    const acc = await as(t, ACC);
    // Invoice the delivery milestone, then hand over and invoice the rest.
    let p = (await pm.get(`/projects/${projectId}`)).body;
    const delivery = p.milestones[1];
    const d = await acc.post(`/finance/invoices/from-milestone/${delivery.id}`).expect(201);
    await acc.post(`/finance/invoices/${d.body.id}/post`).expect(201);
    // Invoiced after delivery: straight to sales.
    expect((await glFor(d.body.id))['2410']).toBeUndefined();
    // Handover needs the customer's sign-off of the installation (G5, G8).
    await pm.post(`/projects/${projectId}/stage`).send({ stage: 7 }).expect(409);
    const inst = (
      await pm
        .post(`/projects/${projectId}/installation`)
        .send({ items: ['Installed', 'SAT'] })
        .expect(201)
    ).body.installation;
    for (const [index] of inst.checklist.entries())
      await pm
        .post(`/projects/${projectId}/installation/check`)
        .send({ index, done: true })
        .expect(201);
    const sat = await upload('tc_certificate', 'sat.pdf');
    await pm
      .post(`/projects/${projectId}/installation/sign-off`)
      .send({ customerSignatory: 'Client engineer', documentId: sat })
      .expect(201);
    await pm.post(`/projects/${projectId}/stage`).send({ stage: 7 }).expect(201);
    // A file already proving another milestone cannot prove this one.
    const handover = p.milestones[2];
    await pm
      .post(`/projects/${projectId}/milestones/${handover.id}/achieve`)
      .send({ proofDocumentId: p.milestones[0].proof_document_id })
      .expect(422);
    const cert = await upload('handover_certificate', 'handover.pdf');
    await pm
      .post(`/projects/${projectId}/milestones/${handover.id}/achieve`)
      .send({ proofDocumentId: cert })
      .expect(201);
    const h = await acc.post(`/finance/invoices/from-milestone/${handover.id}`).expect(201);
    await acc.post(`/finance/invoices/${h.body.id}/post`).expect(201);
    p = (await pm.get(`/projects/${projectId}`)).body;
    expect(p.milestones.every((m: { status: string }) => m.status === 'invoiced')).toBe(true);

    // 100 % billed: a second full invoice is refused even when allowed by the PM.
    const extra = await acc
      .post(`/finance/invoices/from-sales-order/${soId}`)
      .send({ basis: 'ordered' })
      .expect(201);
    await pm
      .post(`/finance/invoices/${extra.body.id}/allow-without-milestone`)
      .send({ reason: 'Billing the order again' })
      .expect(201);
    const refused = await acc.post(`/finance/invoices/${extra.body.id}/post`).expect(409);
    expect(refused.body.message).toMatch(/against a contract of AED 18,867/);

    // Into the defects liability period only with its end date; not closed
    // before it ends (G5).
    await pm.post(`/projects/${projectId}/stage`).send({ stage: 8 }).expect(422);
    const nextYear = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
    await pm
      .post(`/projects/${projectId}/stage`)
      .send({ stage: 8, dlpEndsOn: nextYear })
      .expect(201);
    const early = await pm.post(`/projects/${projectId}/stage`).send({ stage: 9 }).expect(409);
    expect(early.body.message).toMatch(/defects liability period runs until/);
  });

  it('shows the live order, invoices and money on the deal and the project (G3, G12, G13, G22)', async () => {
    const sales = await as(t, SALES);
    const q = await sales.get(`/quotations/${quotationId}`).expect(200);
    // Invoices on the deal need finance access: read it as the administrator.
    const deal = await (
      await as(t, 'admin@test.local')
    )
      .get(`/tenders/${q.body.tender_id}`)
      .expect(200);
    expect(deal.body.status).toBe('won');
    expect(deal.body.probability).toBe(100);
    // One bidder, one bid: no phantom "not chosen" line.
    expect(deal.body.bids).toHaveLength(1);
    const o2c = deal.body.order_to_cash;
    expect(o2c.orders).toHaveLength(1);
    expect(o2c.orders[0].live).toMatchObject({ type: 'sales_order', id: soId });
    expect(o2c.ordered).toBeCloseTo(18867.92, 2);
    expect(o2c.invoices.filter((i: { live: unknown }) => i.live)).toHaveLength(3);
    expect(o2c.invoiced_net).toBeCloseTo(18867.92, 2);
    expect(o2c.stage).toBe('invoiced');

    const pm = await as(t, PM);
    const p = await pm.get(`/projects/${projectId}`).expect(200);
    expect(Number(p.body.documents.money.invoiced)).toBeCloseTo(18867.92 * 1.05, 1);
    expect(p.body.documents.money.received).toBe('0.00');
  });

  it('types lines, splits the budget and follows supply-only to the project (G4, G14, G15, G16)', async () => {
    const est = await as(t, EST);
    const q = await est
      .post('/quotations')
      .send({
        customerId,
        projectName: 'Lobby screen, supply only',
        includesInstallation: false,
        options: [
          {
            name: 'Main',
            sections: [
              {
                title: 'Screen',
                lines: [
                  {
                    productId,
                    description: 'LED cabinet',
                    quantity: '4',
                    unitCost: '1000',
                    costCurrency: 'AED',
                    shippingPct: '10',
                    marginPct: '50',
                  },
                  {
                    description: 'Testing and commissioning on site',
                    quantity: '1',
                    unitCost: '2000',
                    costCurrency: 'AED',
                    marginPct: '50',
                  },
                ],
              },
            ],
          },
        ],
      })
      .expect(201);
    const lines = q.body.options[0].sections[0].lines;
    expect(lines.map((l: { line_type: string }) => l.line_type)).toEqual(['bought_in', 'service']);
    // Services carry no freight unless costed so.
    expect(Number(lines[1].shipping_pct)).toBe(0);
    await bidDecided(t, q.body.id);
    await est.post(`/quotations/${q.body.id}/submit`).send({}).expect(201);
    await approveAll(q.body.id);
    const sales = await as(t, SALES);
    const so = await (
      await as(t, MGR)
    )
      .post(`/quotations/${q.body.id}/convert`)
      .send({
        optionId: q.body.options[0].id,
        customerPoAmount: q.body.options[0].net_total,
        review: REVIEW_OK,
      })
      .expect(201);
    const order = await sales.get(`/sales-orders/${so.body.id}`).expect(200);
    expect(order.body.includes_installation).toBe(false);
    await sales
      .post('/documents')
      .field('entityType', 'sales_order')
      .field('entityId', so.body.id)
      .field('category', 'contract')
      .attach('file', Buffer.from('%PDF-1.4 PO'), { filename: 'PO.pdf' })
      .expect(201);
    const p = await (
      await as(t, PM)
    )
      .post(`/projects/from-sales-order/${so.body.id}`)
      .send({})
      .expect(201);
    expect(p.body.includes_installation).toBe(false);
    const budget = Object.fromEntries(
      p.body.wbs.map((w: { category: string; budget_cost: string }) => [
        w.category,
        Number(w.budget_cost),
      ]),
    );
    expect(budget).toMatchObject({ materials: 4000, logistics: 400, subcontract: 2000 });

    // No credit limit of their own: the company default (AED 250,000) applies.
    const credit = await sales
      .get(`/customers/${customerId}/credit?amount=300000&currency=AED`)
      .expect(200);
    expect(credit.body.limit_is_default).toBe(true);
    expect(credit.body.blocked).toBe(true);
    expect(credit.body.reasons.join(' ')).toMatch(/default credit limit/);
  });
});
