import { sql } from 'kysely';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Phase 3 supply chain against a real database: suppliers and the approved
 * vendor list, requisitions with DoA approval, RFQ bid comparison and award,
 * purchase orders (approve, issue, revise, close), goods receipts with
 * landed costs, lots, serials and inspection, returns, transfers,
 * reservations, goods issues to a sales order, adjustments with approval,
 * stock counts, the append-only ledger, valuation visibility and scanning.
 */
describe('supply chain (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const BUYER = 'buyer@test.local';
  const PROC = 'procurement@test.local';
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const WHM = 'warehouse@test.local';
  const FIN = 'finance@test.local';
  const STORES = 'stores@test.local';
  const EMP = 'employee@test.local';

  let warehouseId: string;
  const loc: Record<string, string> = {};
  const prod: Record<string, string> = {};
  let ledSupplier: string;
  let localSupplier: string;
  let costCentre: string;
  let soId: string;
  const soLine: Record<string, string> = {};

  /** Approve the pending request for a document, acting as `who`. */
  const approve = async (who: string, documentId: string) => {
    const api = await as(t, who);
    const inbox = await api.get('/approvals/inbox').expect(200);
    const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
    expect(req).toBeTruthy();
    await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
  };

  beforeAll(async () => {
    t = await setup();
    const opsId = await createUser(t, OPS, ['ops_director']);
    const ceoId = await createUser(t, CEO, ['ceo'], { group: true });
    await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    const procId = await createUser(t, PROC, ['procurement_manager'], { managerId: opsId });
    await createUser(t, BUYER, ['buyer'], { managerId: procId });
    const whmId = await createUser(t, WHM, ['warehouse_manager'], { managerId: opsId });
    await createUser(t, STORES, ['storekeeper'], { managerId: whmId });
    await createUser(t, EMP, ['employee'], { managerId: procId });

    // The seed gives every company a MAIN warehouse with standard locations.
    const admin = await as(t, ADMIN);
    const whs = await admin.get('/warehouses').expect(200);
    expect(whs.body.map((w: { code: string }) => w.code)).toEqual(['MAIN']);
    warehouseId = whs.body[0].id;
    const wh = await admin.get(`/warehouses/${warehouseId}`).expect(200);
    for (const l of wh.body.locations) loc[l.code] = l.id;
    expect(Object.keys(loc).sort()).toEqual(['QC', 'RECV', 'REJ', 'STOCK']);
    const bin = await admin
      .post(`/warehouses/${warehouseId}/locations`)
      .send({ code: 'a-01-01', zone: 'A', rack: 'A', shelf: '01', bin: '01' })
      .expect(201);
    expect(bin.body.barcode).toBe('LOC-MAIN-A-01-01');
    loc['A-01-01'] = bin.body.id;
    costCentre = (
      await admin.post('/departments').send({ code: 'SCM', name: 'Procurement and stores' })
    ).body.id;

    const make = async (sku: string, extra: object = {}) =>
      (
        await admin
          .post('/products')
          .send({ sku, name: `${sku} item`, kind: 'component', brand: 'Acme', mpn: sku, ...extra })
          .expect(201)
      ).body.id as string;
    prod.PANEL = await make('PANEL-P1.8', { uom: 'm2', tracking: 'lot', requiresInspection: true });
    prod.CARD = await make('RCV-CARD', { tracking: 'serial', barcode: '6290000000017' });
    prod.PSU = await make('PSU-200W', { purchasePrice: '11', costCurrency: 'USD' });
    prod.FRAME = await make('CAB-FRAME');
    prod.SERVICE = await make('INSTALL', { kind: 'service' });
    prod.KIT = await make('LED-KIT', {
      kind: 'assembly',
      isManufactured: true,
      isPurchased: false,
      family: 'LAWN',
    });

    // A released BoM for the kit: 2 PSU + 1 frame per kit.
    const bom = await t.db
      .insertInto('boms')
      .values({ company_id: t.companyId, product_id: prod.KIT, revision: 1, status: 'released' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.db
      .insertInto('bom_lines')
      .values([
        { bom_id: bom.id, line_no: 10, component_product_id: prod.PSU, quantity: '2' },
        { bom_id: bom.id, line_no: 20, component_product_id: prod.FRAME, quantity: '1' },
      ])
      .execute();

    // A sales order (made directly; Phase 2 tests cover conversion).
    const customer = await t.db
      .insertInto('customers')
      .values({
        company_id: t.companyId,
        code: 'C1',
        name: 'Test customer',
        billing_address: '{}',
        shipping_address: '{}',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const q = await t.db
      .insertInto('quotations')
      .values({
        company_id: t.companyId,
        number: 'Q-1',
        customer_id: customer.id,
        project_name: 'Video wall',
        fx_rates: '{}',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const opt = await t.db
      .insertInto('quotation_options')
      .values({ quotation_id: q.id, sort: 1, name: 'Option 1' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const so = await t.db
      .insertInto('sales_orders')
      .values({
        company_id: t.companyId,
        number: 'SO-T-1',
        customer_id: customer.id,
        quotation_id: q.id,
        quotation_option_id: opt.id,
        quotation_number: 'Q-1',
        quotation_revision: 0,
        project_name: 'Video wall',
        project_reference: 'SHA-26-001-TEST-IN',
        vat_rate: '5',
        subtotal: '0',
        discount_amount: '0',
        net_total: '0',
        vat_amount: '0',
        grand_total: '0',
        cost_total: '0',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    soId = so.id;
    const lines = [
      ['PANEL', prod.PANEL, '6', 'm2'],
      ['CARD', prod.CARD, '2', 'EA'],
      ['KIT', prod.KIT, '3', 'EA'],
      ['SERVICE', prod.SERVICE, '1', 'EA'],
    ] as const;
    for (const [i, [key, productId, qty, uom]] of lines.entries()) {
      const row = await t.db
        .insertInto('sales_order_lines')
        .values({
          sales_order_id: soId,
          line_no: (i + 1) * 10,
          product_id: productId,
          description: key,
          quantity: qty,
          uom,
          unit_price: '0',
          line_total: '0',
          unit_cost: '0',
          line_cost: '0',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      soLine[key] = row.id;
    }
  });
  afterAll(() => teardown(t));

  // -------------------------------------------------------------------------
  describe('suppliers', () => {
    it('creates suppliers with automatic codes and keeps them off POs until approved', async () => {
      const buyer = await as(t, BUYER);
      const a = await buyer
        .post('/suppliers')
        .send({ name: 'Shenzhen Panels Ltd', currency: 'USD', country: 'China', leadTimeDays: 28 })
        .expect(201);
      expect(a.body).toMatchObject({ code: 'SHA-SUP-0001', status: 'prospective' });
      ledSupplier = a.body.id;
      const b = await buyer
        .post('/suppliers')
        .send({ name: 'Gulf Power Trading', currency: 'AED', vatTrn: '100000000000003' })
        .expect(201);
      localSupplier = b.body.id;

      // Finance approves suppliers (PUR-4): the buyer cannot, by creating,
      // editing or approving, and nobody approves a supplier they created.
      await buyer
        .post('/suppliers')
        .send({ name: 'Self Approved', status: 'approved' })
        .expect(403);
      await buyer.patch(`/suppliers/${localSupplier}`).send({ status: 'approved' }).expect(403);
      await buyer.post(`/suppliers/${localSupplier}/approve`).send({}).expect(403);
      const told = await t.db
        .selectFrom('notifications as n')
        .innerJoin('users as u', 'u.id', 'n.user_id')
        .select('u.email')
        .where('n.type', '=', 'supplier.approval_needed')
        .where('n.link', '=', `/suppliers/${localSupplier}`)
        .execute();
      expect(told.map((r) => r.email)).toContain(FIN);
      const fin = await as(t, FIN);
      const ok = await fin
        .post(`/suppliers/${localSupplier}/approve`)
        .send({ note: 'Trade licence and TRN checked' })
        .expect(200);
      expect(ok.body).toMatchObject({
        status: 'approved',
        approval_note: 'Trade licence and TRN checked',
        approved_by_name: expect.any(String),
      });
      await fin.post(`/suppliers/${localSupplier}/approve`).send({}).expect(409);
      const ops = await as(t, OPS);
      const own = await ops.post('/suppliers').send({ name: 'Ops Picks', currency: 'AED' });
      const denied = await ops.post(`/suppliers/${own.body.id}/approve`).send({}).expect(403);
      expect(denied.body.message).toMatch(/someone else/);
      await buyer
        .post('/suppliers')
        .send({ name: 'Bad', vatTrn: '1'.repeat(41) })
        .expect(400);

      await buyer
        .put(`/suppliers/${ledSupplier}/items`)
        .send({ productId: prod.PSU, unitPrice: '10.00', isPreferred: true, supplierSku: 'SZ-PSU' })
        .expect(200);
      await buyer
        .put(`/suppliers/${ledSupplier}/items`)
        .send({ productId: prod.PANEL, unitPrice: '1246.96' })
        .expect(200);
      const withItems = await buyer
        .put(`/suppliers/${localSupplier}/items`)
        .send({ productId: prod.FRAME, unitPrice: '88', isPreferred: true })
        .expect(200);
      expect(withItems.body.items[0]).toMatchObject({ sku: 'CAB-FRAME', currency: 'AED' });

      const emp = await as(t, EMP);
      await emp.get('/suppliers').expect(403);
    });
  });

  // -------------------------------------------------------------------------
  describe('requisitions, RFQ and purchase orders', () => {
    let prId: string;
    let poId: string;

    it('raises a requisition priced from the preferred supplier and approves it by DoA', async () => {
      const emp = await as(t, EMP);
      const pr = await emp
        .post('/purchase-requisitions')
        .send({
          title: 'Power supplies for stock',
          warehouseId,
          lines: [{ productId: prod.PSU, quantity: '100' }],
        })
        .expect(201);
      expect(pr.body.number).toMatch(/^PR-\d{2}-0001$/);
      // 10 USD × 3.685 from the preferred price list entry.
      expect(pr.body.lines[0]).toMatchObject({
        estimated_unit_cost: '36.850000',
        suggested_supplier_id: ledSupplier,
      });
      expect(pr.body.estimated_total).toBe('3685.00');
      prId = pr.body.id;

      // Charged to neither a deal nor a cost centre: refused (PUR-1).
      const orphan = await emp.post(`/purchase-requisitions/${prId}/submit`).expect(422);
      expect(orphan.body.message).toMatch(/deal .* or to a cost centre/);
      await emp
        .patch(`/purchase-requisitions/${prId}`)
        .send({ projectReference: 'SHA-26-999' })
        .expect(200);
      const unknown = await emp.post(`/purchase-requisitions/${prId}/submit`).expect(422);
      expect(unknown.body.message).toMatch(/not a project or deal/);
      await emp
        .patch(`/purchase-requisitions/${prId}`)
        .send({ projectReference: null, departmentId: costCentre })
        .expect(200);

      const submitted = await emp.post(`/purchase-requisitions/${prId}/submit`).expect(201);
      expect(submitted.body.status).toBe('pending_approval');
      // Below AED 50,000: the line manager is the only step.
      expect(submitted.body.approval.steps.map((s: { name: string }) => s.name)).toEqual([
        'Line manager',
      ]);
      await emp.patch(`/purchase-requisitions/${prId}`).send({ title: 'x' }).expect(409);
      await approve(PROC, prId);
      const approved = await emp.get(`/purchase-requisitions/${prId}`).expect(200);
      expect(approved.body.status).toBe('approved');
    });

    it('routes a large requisition through the Operations Director and CEO', async () => {
      const emp = await as(t, EMP);
      const pr = await emp
        .post('/purchase-requisitions')
        .send({
          title: 'LED panels',
          departmentId: costCentre,
          lines: [{ productId: prod.PANEL, quantity: '60', estimatedUnitCost: '4595.05' }],
        })
        .expect(201);
      expect(pr.body.estimated_total).toBe('275703.00');
      const s = await emp.post(`/purchase-requisitions/${pr.body.id}/submit`).expect(201);
      expect(s.body.approval.steps.map((x: { name: string }) => x.name)).toEqual([
        'Line manager',
        'Operations Director',
        'CEO',
      ]);
      await emp.post(`/purchase-requisitions/${pr.body.id}/withdraw`).expect(201);
      const back = await emp
        .post(`/purchase-requisitions/${pr.body.id}/cancel`)
        .send({})
        .expect(201);
      expect(back.body.status).toBe('cancelled');
    });

    it('compares supplier quotes in AED and awards the cheapest to a draft PO', async () => {
      const buyer = await as(t, BUYER);
      const rfq = await buyer
        .post('/rfqs')
        .send({
          requisitionId: prId,
          supplierIds: [ledSupplier, localSupplier],
          responseDue: '2026-12-15',
        })
        .expect(201);
      expect(rfq.body.number).toMatch(/^RFQ-\d{2}-0001$/);
      expect(rfq.body.lines).toHaveLength(1);
      const lineId = rfq.body.lines[0].id;
      await buyer
        .put(`/rfqs/${rfq.body.id}/quotes/${ledSupplier}`)
        .send({
          currency: 'USD',
          leadTimeDays: 30,
          lines: [{ rfqLineId: lineId, unitPrice: '10.20' }],
        })
        .expect(200);
      await buyer
        .put(`/rfqs/${rfq.body.id}/quotes/${localSupplier}`)
        .send({
          currency: 'AED',
          leadTimeDays: 5,
          quoteReference: 'GP-77',
          lines: [{ rfqLineId: lineId, unitPrice: '36.00' }],
        })
        .expect(200);
      const cmp = await buyer.get(`/rfqs/${rfq.body.id}/comparison`).expect(200);
      // 10.20 USD × 3.685 = 37.587 AED vs 36.00 AED.
      const quotes = cmp.body.lines[0].quotes;
      expect(
        quotes.find((q: { supplier_id: string }) => q.supplier_id === ledSupplier).line_total_base,
      ).toBe('3758.70');
      expect(quotes.find((q: { cheapest: boolean }) => q.cheapest).supplier_id).toBe(localSupplier);
      expect(cmp.body.recommended_supplier_id).toBe(localSupplier);

      const awarded = await buyer
        .post(`/rfqs/${rfq.body.id}/award`)
        .send({ supplierId: localSupplier })
        .expect(201);
      expect(awarded.body.rfq.status).toBe('awarded');
      expect(awarded.body.purchaseOrderIds).toHaveLength(1);
      poId = awarded.body.purchaseOrderIds[0];
      const po = await buyer.get(`/purchase-orders/${poId}`).expect(200);
      expect(po.body).toMatchObject({
        status: 'draft',
        currency: 'AED',
        supplier_reference: 'GP-77',
        subtotal: '3600.00',
        vat_amount: '180.00',
        total: '3780.00',
        total_base: '3600.00',
        requisition_number: expect.stringMatching(/^PR-/),
      });
      // The requisition is now fully on order.
      const pr = await buyer.get(`/purchase-requisitions/${prId}`).expect(200);
      expect(pr.body.status).toBe('ordered');
    });

    it('approves, refuses issue after a material change, and issues with a stored PDF', async () => {
      const buyer = await as(t, BUYER);
      await buyer.post(`/purchase-orders/${poId}/issue`).expect(409);
      await buyer.post(`/purchase-orders/${poId}/submit`).expect(201);
      await approve(PROC, poId);
      let po = await buyer.get(`/purchase-orders/${poId}`).expect(200);
      expect(po.body.status).toBe('approved');

      // A price change after approval sends it back to draft.
      const line = po.body.lines[0];
      const changed = await buyer
        .patch(`/purchase-orders/${poId}`)
        .send({ lines: [{ id: line.id, quantity: '100', unitPrice: '35.50' }] })
        .expect(200);
      expect(changed.body.status).toBe('draft');
      expect(changed.body.subtotal).toBe('3550.00');
      // Notes only: stays approved after re-approval.
      await buyer.post(`/purchase-orders/${poId}/submit`).expect(201);
      await approve(PROC, poId);
      const internal = await buyer
        .patch(`/purchase-orders/${poId}`)
        .send({ internalNotes: 'call before delivery' })
        .expect(200);
      expect(internal.body.status).toBe('approved');

      const pdf = await buyer.get(`/purchase-orders/${poId}/pdf`).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      po = await buyer.post(`/purchase-orders/${poId}/issue`).expect(201);
      expect(po.body.status).toBe('issued');
      expect(po.body.issued_document_id).toBeTruthy();
      const events = await t.db
        .selectFrom('domain_events')
        .select('event_type')
        .where('aggregate_id', '=', poId)
        .execute();
      expect(events.map((e) => e.event_type)).toEqual(['purchase_order.issued']);
    });

    it('keeps POs away from suppliers that are not approved', async () => {
      const buyer = await as(t, BUYER);
      const po = await buyer
        .post('/purchase-orders')
        .send({ supplierId: ledSupplier, lines: [{ productId: prod.PANEL, quantity: '10' }] })
        .expect(201);
      // Price comes from this supplier's list, currency from the supplier.
      expect(po.body).toMatchObject({
        currency: 'USD',
        fx_rate: '3.685000',
        subtotal: '12469.60',
        total_base: '45950.48',
      });
      const refused = await buyer.post(`/purchase-orders/${po.body.id}/submit`).expect(422);
      expect(refused.body.message).toMatch(/approved vendor list/);
      await (await as(t, FIN)).post(`/suppliers/${ledSupplier}/approve`).send({}).expect(200);
      // AED 45,950 before VAT with no RFQ: three quotes or a written reason (PUR-2).
      const unsourced = await buyer.post(`/purchase-orders/${po.body.id}/submit`).expect(422);
      expect(unsourced.body.message).toMatch(/quotes from 3 suppliers \(it has no RFQ\)/);
      await buyer
        .patch(`/purchase-orders/${po.body.id}`)
        .send({ singleSourceReason: 'too short' })
        .expect(400);
      await buyer
        .patch(`/purchase-orders/${po.body.id}`)
        .send({ singleSourceReason: 'Sole UAE distributor of this panel series' })
        .expect(200);
      await buyer.post(`/purchase-orders/${po.body.id}/submit`).expect(201);
      await approve(PROC, po.body.id);
      await buyer.post(`/purchase-orders/${po.body.id}/issue`).expect(201);
    });
  });

  // -------------------------------------------------------------------------
  describe('receiving, inspection and the ledger', () => {
    const poFor = async (supplierId: string, lines: object[]) => {
      const buyer = await as(t, BUYER);
      const singleSourceReason = 'Repeat order from the agreed price list';
      const po = await buyer
        .post('/purchase-orders')
        .send({ supplierId, lines, singleSourceReason })
        .expect(201);
      await buyer.post(`/purchase-orders/${po.body.id}/submit`).expect(201);
      const status = (await buyer.get(`/purchase-orders/${po.body.id}`)).body.status;
      if (status !== 'approved') {
        const pending = await t.db
          .selectFrom('approval_request_steps as s')
          .innerJoin('approval_requests as r', 'r.id', 's.request_id')
          .select('s.name')
          .where('r.document_id', '=', po.body.id)
          .where('s.status', '=', 'pending')
          .executeTakeFirstOrThrow();
        expect(pending.name).toBe('Line manager');
        await approve(PROC, po.body.id);
        if ((await buyer.get(`/purchase-orders/${po.body.id}`)).body.status !== 'approved')
          await approve(OPS, po.body.id);
      }
      return (await buyer.post(`/purchase-orders/${po.body.id}/issue`).expect(201)).body;
    };

    let psuPo: { id: string; lines: { id: string }[] };
    let panelPo: { id: string; lines: { id: string }[] };

    it('receives part of a PO with landed costs and values stock at weighted average', async () => {
      psuPo = await poFor(ledSupplier, [{ productId: prod.PSU, quantity: '100', unitPrice: '10' }]);
      const stores = await as(t, STORES);
      await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: psuPo.id,
          lines: [{ purchaseOrderLineId: psuPo.lines[0].id, quantity: '101' }],
        })
        .expect(422);
      const grn = await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: psuPo.id,
          deliveryNote: 'DN-1',
          landedCosts: [
            { kind: 'freight', amount: '300.00' },
            { kind: 'duty', amount: '110.55' },
          ],
          lines: [{ purchaseOrderLineId: psuPo.lines[0].id, quantity: '60' }],
        })
        .expect(201);
      expect(grn.body.number).toMatch(/^GRN-\d{2}-0001$/);
      expect(grn.body.lines[0]).toMatchObject({
        location_code: 'RECV',
        inspection_status: 'not_required',
      });
      // Storekeepers do not see costs.
      expect(grn.body.lines[0].unit_cost).toBeUndefined();

      const whm = await as(t, WHM);
      const full = await whm.get(`/goods-receipts/${grn.body.id}`).expect(200);
      // 60 × 10 USD × 3.685 = 2211.00 + 410.55 landed = 2621.55 → 43.6925 per unit.
      expect(full.body.lines[0]).toMatchObject({ unit_cost: '43.692500', landed_cost: '410.55' });
      const po = await whm.get(`/purchase-orders/${psuPo.id}`).expect(200);
      expect(po.body.status).toBe('partially_received');

      const stock = await whm.get(`/stock?productId=${prod.PSU}`).expect(200);
      // On order: 40 left on this PO plus the 100 awarded from the RFQ.
      expect(stock.body[0]).toMatchObject({
        on_hand: '60',
        available: '60',
        on_order: '140',
        average_cost: '43.692500',
        value: '2621.55',
      });
      const storeView = await stores.get(`/stock?productId=${prod.PSU}`).expect(200);
      expect(storeView.body[0].value).toBeUndefined();

      // Second receipt at a different cost moves the average.
      await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: psuPo.id,
          lines: [{ purchaseOrderLineId: psuPo.lines[0].id, quantity: '40' }],
        })
        .expect(201);
      const after = await whm.get(`/stock?productId=${prod.PSU}`).expect(200);
      // (2621.55 + 40 × 36.85) ÷ 100 = 40.9555
      expect(after.body[0]).toMatchObject({
        on_hand: '100',
        average_cost: '40.955500',
        value: '4095.55',
      });
      expect((await whm.get(`/purchase-orders/${psuPo.id}`)).body.status).toBe('received');
    });

    it('quarantines lot-tracked goods until inspected, and returns rejects to the supplier', async () => {
      panelPo = await poFor(ledSupplier, [
        { productId: prod.PANEL, quantity: '10', unitPrice: '1246.96' },
      ]);
      const stores = await as(t, STORES);
      await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: panelPo.id,
          lines: [{ purchaseOrderLineId: panelPo.lines[0].id, quantity: '10' }],
        })
        .expect(422); // lot number missing
      const grn = await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: panelPo.id,
          lines: [
            {
              purchaseOrderLineId: panelPo.lines[0].id,
              quantity: '10',
              lotNo: 'B2611-07',
              expiryDate: null,
            },
          ],
        })
        .expect(201);

      expect(grn.body.lines[0]).toMatchObject({
        location_code: 'QC',
        inspection_status: 'pending',
        lot_no: 'B2611-07',
      });
      const stock = await stores.get(`/stock?productId=${prod.PANEL}`).expect(200);
      expect(stock.body[0]).toMatchObject({ on_hand: '0', quarantine: '10', available: '0' });
      // Quarantined stock cannot be transferred or reserved.
      await stores
        .post('/stock-transfers')
        .send({
          lines: [
            {
              productId: prod.PANEL,
              quantity: '1',
              fromLocationId: loc.QC,
              toLocationId: loc.STOCK,
            },
          ],
        })
        .expect(422);
      await stores
        .post('/stock-reservations')
        .send({ productId: prod.PANEL, warehouseId, quantity: '1' })
        .expect(422);

      const lineId = grn.body.lines[0].id;
      const inspected = await stores
        .post(`/goods-receipts/${grn.body.id}/lines/${lineId}/inspect`)
        .send({ acceptedQty: '8', rejectedQty: '2', notes: 'Two panels with dead pixels' })
        .expect(201);
      expect(inspected.body.lines[0]).toMatchObject({
        inspection_status: 'partial',
        accepted_qty: '8.0000',
        rejected_qty: '2.0000',
      });
      // ISO 9001 8.7: the rejection opened an NCR against the supplier and receipt.
      const ncr = await t.db
        .selectFrom('ncrs')
        .select(['number', 'source', 'quantity', 'supplier_id', 'purchase_order_id', 'status'])
        .where('goods_receipt_id', '=', grn.body.id)
        .executeTakeFirstOrThrow();
      expect(ncr).toMatchObject({ source: 'incoming', quantity: '2.0000', status: 'open' });
      expect(ncr.supplier_id).toBeTruthy();
      expect(ncr.purchase_order_id).toBeTruthy();
      await stores
        .post(`/goods-receipts/${grn.body.id}/lines/${lineId}/inspect`)
        .send({ acceptedQty: '1', rejectedQty: '0' })
        .expect(409);
      const after = await stores.get(`/stock?productId=${prod.PANEL}`).expect(200);
      expect(after.body[0]).toMatchObject({
        on_hand: '8',
        quarantine: '0',
        rejected: '2',
        available: '8',
      });

      await stores
        .post(`/goods-receipts/${grn.body.id}/lines/${lineId}/return`)
        .send({ quantity: '3' })
        .expect(422);
      await stores
        .post(`/goods-receipts/${grn.body.id}/lines/${lineId}/return`)
        .send({ quantity: '2', reason: 'Dead pixels' })
        .expect(201);
      const buyer = await as(t, BUYER);
      const po = await buyer.get(`/purchase-orders/${panelPo.id}`).expect(200);
      // The PO is open again for the two replacements.
      expect(po.body.status).toBe('partially_received');
      expect(po.body.lines[0].received_qty).toBe('8.0000');
      const perf = await buyer.get(`/suppliers/${ledSupplier}`).expect(200);
      expect(perf.body.performance.reject_pct).toBe('20.0');
    });

    it('receives serial numbers one per unit and refuses duplicates', async () => {
      const po = await poFor(localSupplier, [
        { productId: prod.CARD, quantity: '3', unitPrice: '60' },
      ]);
      const stores = await as(t, STORES);
      const line = po.lines[0].id;
      await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: po.id,
          lines: [{ purchaseOrderLineId: line, quantity: '3', serialNos: ['SN1', 'SN2'] }],
        })
        .expect(422);
      await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: po.id,
          lines: [{ purchaseOrderLineId: line, quantity: '2', serialNos: ['SN1', 'SN1'] }],
        })
        .expect(422);
      const grn = await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: po.id,
          lines: [
            {
              purchaseOrderLineId: line,
              quantity: '3',
              serialNos: ['SN1', 'SN2', 'SN3'],
              locationId: loc['A-01-01'],
            },
          ],
        })
        .expect(201);
      expect(
        grn.body.lines[0].serials.map((s: { serial_no: string }) => s.serial_no).sort(),
      ).toEqual(['SN1', 'SN2', 'SN3']);
      const serials = await stores.get(`/stock/serials?productId=${prod.CARD}`).expect(200);
      expect(
        serials.body.every(
          (s: { status: string; location: string }) =>
            s.status === 'in_stock' && s.location === 'MAIN/A-01-01',
        ),
      ).toBe(true);
    });

    it('keeps the stock ledger append-only', async () => {
      await expect(sql`UPDATE stock_moves SET quantity = 1`.execute(t.db)).rejects.toThrow(
        /append-only/,
      );
      await expect(sql`DELETE FROM stock_moves`.execute(t.db)).rejects.toThrow(/append-only/);
      const stores = await as(t, STORES);
      const moves = await stores.get(`/stock/moves?productId=${prod.PANEL}`).expect(200);
      expect(moves.body.map((m: { move_type: string }) => m.move_type).sort()).toEqual([
        'inspection',
        'inspection',
        'receipt',
        'supplier_return',
      ]);
      expect(moves.body[0].unit_cost).toBeUndefined();
    });

    it('moves stock between locations', async () => {
      const stores = await as(t, STORES);
      const trf = await stores
        .post('/stock-transfers')
        .send({
          lines: [
            {
              productId: prod.PSU,
              quantity: '30',
              fromLocationId: loc.RECV,
              toLocationId: loc['A-01-01'],
            },
          ],
        })
        .expect(201);
      expect(trf.body.number).toMatch(/^TRF-/);
      await stores
        .post('/stock-transfers')
        .send({
          lines: [
            {
              productId: prod.PSU,
              quantity: '80',
              fromLocationId: loc.RECV,
              toLocationId: loc.STOCK,
            },
          ],
        })
        .expect(422);
      const bal = await stores.get(`/stock/balances?productId=${prod.PSU}`).expect(200);
      expect(
        bal.body.map((b: { location_code: string; quantity: string }) => [
          b.location_code,
          b.quantity,
        ]),
      ).toEqual([
        ['A-01-01', '30.0000'],
        ['RECV', '70.0000'],
      ]);
      // Put away (G18): the first receipt's 60 to storage, once only; then back
      // to the dock for the tests below.
      const grns = await stores.get(`/goods-receipts?purchaseOrderId=${psuPo.id}`).expect(200);
      const first = grns.body.find((g: { number: string }) => g.number.endsWith('-0001'));
      await stores.post(`/goods-receipts/${first.id}/put-away`).send({}).expect(201);
      await stores.post(`/goods-receipts/${first.id}/put-away`).send({}).expect(409);
      const after = await stores.get(`/stock/balances?productId=${prod.PSU}`).expect(200);
      expect(
        after.body.map((b: { location_code: string; quantity: string }) => [
          b.location_code,
          b.quantity,
        ]),
      ).toEqual([
        ['A-01-01', '30.0000'],
        ['RECV', '10.0000'],
        ['STOCK', '60.0000'],
      ]);
      await stores
        .post('/stock-transfers')
        .send({
          lines: [
            {
              productId: prod.PSU,
              quantity: '60',
              fromLocationId: loc.STOCK,
              toLocationId: loc.RECV,
            },
          ],
        })
        .expect(201);
    });
  });

  // -------------------------------------------------------------------------
  describe('sales order demand, reservations and issues', () => {
    it('reserves free stock for the order and requisitions the rest through the BoM', async () => {
      const whm = await as(t, WHM);
      const res = await whm.post(`/sales-orders/${soId}/reserve`).send({ warehouseId }).expect(201);
      const byKey = Object.fromEntries(res.body.map((r: { sku: string }) => [r.sku, r]));
      expect(byKey['PANEL-P1.8']).toMatchObject({ needed: '6', reserved: '6', short: '0' });
      expect(byKey['RCV-CARD']).toMatchObject({ reserved: '2' });
      expect(byKey['LED-KIT']).toMatchObject({ reserved: '0', short: '3' });
      expect(byKey.INSTALL).toBeUndefined(); // services are not stocked

      const demand = await whm.get(`/sales-orders/${soId}/material-demand`).expect(200);
      expect(
        demand.body.map((d: { sku: string; quantity: string }) => [d.sku, d.quantity]),
      ).toEqual([
        ['PSU-200W', '6'],
        ['CAB-FRAME', '3'],
      ]);
      const pr = await whm
        .post(`/sales-orders/${soId}/requisition`)
        .send({ warehouseId })
        .expect(201);
      expect(pr.body).toMatchObject({
        source: 'sales_order',
        sales_order_number: 'SO-T-1',
        project_reference: 'SHA-26-001-TEST-IN',
      });
      expect(pr.body.lines.every((l: { bom_id: string | null }) => !!l.bom_id)).toBe(true);
      // Asking again finds nothing left to request.
      await whm.post(`/sales-orders/${soId}/requisition`).send({}).expect(422);
    });

    it('does not let another issue take reserved stock, and delivers against the order', async () => {
      const stores = await as(t, STORES);
      // 8 panels on hand, 6 reserved for SO-T-1: only 2 are free.
      await stores
        .post('/goods-issues')
        .send({
          issuedTo: 'Showroom',
          lines: [{ productId: prod.PANEL, quantity: '3', lotId: null, locationId: loc.STOCK }],
        })
        .expect(422);
      const lot = (await stores.get(`/stock/lots?productId=${prod.PANEL}`).expect(200)).body[0];
      const gi = await stores
        .post('/goods-issues')
        .send({
          salesOrderId: soId,
          lines: [
            {
              productId: prod.PANEL,
              quantity: '6',
              lotId: lot.id,
              locationId: loc.STOCK,
              salesOrderLineId: soLine.PANEL,
            },
          ],
        })
        .expect(201);
      expect(gi.body.number).toMatch(/^SHA-DN-\d{2}-(\d+-)?\d{3}$/);
      const sol = await t.db
        .selectFrom('sales_order_lines')
        .select('delivered_qty')
        .where('id', '=', soLine.PANEL)
        .executeTakeFirstOrThrow();
      expect(sol.delivered_qty).toBe('6.0000');
      const reservations = await stores
        .get(`/stock-reservations?salesOrderId=${soId}&status=consumed`)
        .expect(200);
      expect(reservations.body).toHaveLength(1);
      const so = await t.db
        .selectFrom('sales_orders')
        .select('status')
        .where('id', '=', soId)
        .executeTakeFirstOrThrow();
      expect(so.status).toBe('in_progress');

      // Serials: issue SN2 and follow it.
      const serials = (await stores.get(`/stock/serials?productId=${prod.CARD}`)).body;
      const sn2 = serials.find((s: { serial_no: string }) => s.serial_no === 'SN2');
      await stores
        .post('/goods-issues')
        .send({
          salesOrderId: soId,
          lines: [
            {
              productId: prod.CARD,
              quantity: '1',
              serialIds: [sn2.id],
              locationId: loc['A-01-01'],
              salesOrderLineId: soLine.CARD,
            },
          ],
        })
        .expect(201);
      const s = await stores.get(`/stock/serials/${sn2.id}`).expect(200);
      expect(s.body).toMatchObject({
        status: 'issued',
        sales_order_number: 'SO-T-1',
        location: null,
      });
      expect(s.body.history.map((m: { move_type: string }) => m.move_type)).toEqual([
        'issue',
        'receipt',
      ]);
      // Over-delivery is refused.
      await stores
        .post('/goods-issues')
        .send({
          salesOrderId: soId,
          lines: [
            {
              productId: prod.PANEL,
              quantity: '1',
              lotId: lot.id,
              locationId: loc.STOCK,
              salesOrderLineId: soLine.PANEL,
            },
          ],
        })
        .expect(422);
    });
  });

  // -------------------------------------------------------------------------
  describe('adjustments and counts', () => {
    it('needs approval by value before a write-off is posted', async () => {
      const stores = await as(t, STORES);
      const adj = await stores
        .post('/stock-adjustments')
        .send({
          warehouseId,
          reason: 'Damaged in handling',
          lines: [
            {
              productId: prod.PANEL,
              locationId: loc.STOCK,
              lotNo: 'B2611-07',
              quantityChange: '-2',
            },
          ],
        })
        .expect(201);
      await stores.post(`/stock-adjustments/${adj.body.id}/post`).expect(409);
      const s = await stores.post(`/stock-adjustments/${adj.body.id}/submit`).expect(201);
      // 2 × the moving average (≈ 1246.96 USD × 3.685 = 4595.05 AED) ≥ 5,000:
      // manager, Finance Manager (from 1,000) and Operations Director. The average carries the rounding of
      // earlier movements: 9190.09 rather than 9190.10.
      expect(s.body.approval_amount).toBe('9190.09');
      expect(s.body.approval.steps.map((x: { name: string }) => x.name)).toEqual([
        'Line manager',
        'Finance Manager',
        'Operations Director',
      ]);
      await approve(WHM, adj.body.id);
      await approve(FIN, adj.body.id);
      await approve(OPS, adj.body.id);
      const posted = await stores.post(`/stock-adjustments/${adj.body.id}/post`).expect(201);
      expect(posted.body).toMatchObject({ status: 'posted', value_change: '-9190.09' });
      const stock = await stores.get(`/stock?productId=${prod.PANEL}`).expect(200);
      expect(stock.body).toEqual([]);
    });

    it('turns count differences into an adjustment waiting for approval', async () => {
      const stores = await as(t, STORES);
      const count = await stores
        .post('/stock-counts')
        .send({ warehouseId, locationId: loc['A-01-01'] })
        .expect(201);
      expect(
        count.body.lines.map((l: { sku: string; system_qty: string }) => [l.sku, l.system_qty]),
      ).toEqual([
        ['PSU-200W', '30.0000'],
        ['RCV-CARD', '2.0000'],
      ]);
      await stores
        .put(`/stock-counts/${count.body.id}/lines`)
        .send({ lines: [{ productId: prod.PSU, locationId: loc['A-01-01'], countedQty: '28' }] })
        .expect(200);
      const done = await stores.post(`/stock-counts/${count.body.id}/complete`).expect(201);
      expect(done.body).toMatchObject({
        status: 'completed',
        adjustment_status: 'pending_approval',
      });
      const adj = await stores.get(`/stock-adjustments/${done.body.adjustment_id}`).expect(200);
      expect(adj.body.lines[0]).toMatchObject({ quantity_change: '-2.0000' });
      expect(adj.body.approval.steps).toHaveLength(1);
      await approve(WHM, adj.body.id);
      await stores.post(`/stock-adjustments/${adj.body.id}/post`).expect(201);
      const bal = await stores
        .get(`/stock/balances?locationId=${loc['A-01-01']}&productId=${prod.PSU}`)
        .expect(200);
      expect(bal.body[0].quantity).toBe('28.0000');
    });
  });

  // -------------------------------------------------------------------------
  describe('PO revisions and closing', () => {
    it('revises an issued PO without losing receipts, and short-closes it', async () => {
      const buyer = await as(t, BUYER);
      const list = await buyer
        .get(`/purchase-orders?supplierId=${ledSupplier}&receivable=true`)
        .expect(200);
      const panelPo = list.body.find((p: { status: string }) => p.status === 'partially_received');
      const po = (await buyer.get(`/purchase-orders/${panelPo.id}`)).body;
      await buyer.post(`/purchase-orders/${po.id}/cancel`).send({}).expect(409);
      const rev = await buyer
        .post(`/purchase-orders/${po.id}/revise`)
        .send({ reason: 'Supplier will ship 9' })
        .expect(201);
      expect(rev.body).toMatchObject({ revision: 1, status: 'draft' });
      await buyer
        .patch(`/purchase-orders/${po.id}`)
        .send({ lines: [{ id: po.lines[0].id, quantity: '7' }] })
        .expect(422);
      const changed = await buyer
        .patch(`/purchase-orders/${po.id}`)
        .send({ lines: [{ id: po.lines[0].id, quantity: '9' }] })
        .expect(200);
      expect(changed.body.lines[0].received_qty).toBe('8.0000');
      await buyer.post(`/purchase-orders/${po.id}/submit`).expect(201);
      await approve(PROC, po.id);
      const reissued = await buyer.post(`/purchase-orders/${po.id}/issue`).expect(201);
      expect(reissued.body).toMatchObject({ status: 'partially_received', revision: 1 });
      const closed = await buyer
        .post(`/purchase-orders/${po.id}/close`)
        .send({ reason: 'Balance not needed' })
        .expect(201);
      expect(closed.body.status).toBe('closed');
    });
  });

  // -------------------------------------------------------------------------
  describe('scanning, labels and reorder', () => {
    it('resolves scanned codes and prints labels', async () => {
      const stores = await as(t, STORES);
      const l = await stores.get('/stock/scan?code=LOC-MAIN-A-01-01').expect(200);
      expect(l.body.type).toBe('location');
      const p = await stores.get('/stock/scan?code=6290000000017').expect(200);
      expect(p.body).toMatchObject({ type: 'product', product: { sku: 'RCV-CARD' } });
      const s = await stores.get('/stock/scan?code=SN:RCV-CARD:SN3').expect(200);
      expect(s.body).toMatchObject({
        type: 'serial',
        serial: { serial_no: 'SN3', status: 'in_stock' },
      });
      await stores.get('/stock/scan?code=NOPE').expect(404);

      const zplRes = await stores
        .get(`/stock/labels?type=location&ids=${loc['A-01-01']}&format=zpl`)
        .expect(200);
      expect(zplRes.text).toContain('^XA');
      expect(zplRes.text).toContain('QA,LOC-MAIN-A-01-01');
      const json = await stores.get(`/stock/labels?type=product&ids=${prod.PSU}`).expect(200);
      expect(json.body[0]).toMatchObject({ payload: 'SKU:PSU-200W', title: 'PSU-200W' });
    });

    it('suggests replenishment below the reorder point and raises a requisition', async () => {
      const whm = await as(t, WHM);
      await whm
        .put('/reorder-rules')
        .send({ productId: prod.FRAME, warehouseId, minQty: '10', reorderQty: '25' })
        .expect(200);
      const sug = await whm
        .get(`/purchase-requisitions/reorder-suggestions?warehouseId=${warehouseId}`)
        .expect(200);
      // 3 frames are already requested for SO-T-1 (draft requisition), so 10 − 3 = 7 short → one lot of 25.
      expect(sug.body).toHaveLength(1);
      expect(sug.body[0]).toMatchObject({ sku: 'CAB-FRAME', projected: '3', suggested_qty: '25' });
      const pr = await whm
        .post('/purchase-requisitions/from-reorder')
        .send({ warehouseId })
        .expect(201);
      expect(pr.body).toMatchObject({ source: 'reorder' });
      expect(pr.body.lines[0]).toMatchObject({
        quantity: '25.0000',
        estimated_unit_cost: '88.000000',
      });
    });

    it('stops product tracking from changing once stock has moved', async () => {
      const admin = await as(t, ADMIN);
      await admin.patch(`/products/${prod.PSU}`).send({ tracking: 'lot' }).expect(409);
    });
  });
});
