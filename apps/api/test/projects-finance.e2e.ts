import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Phase 4 projects and finance against a real database: the starter UAE
 * chart, a project made from a sales order with budget approval, the
 * procure-to-pay flow posting to the ledger (receipt, three-way-matched
 * bill, approved supplier payment), stock issued to the project, customer
 * invoicing with a credit note and a receipt, manual journals, bank
 * reconciliation, fixed assets, the VAT 201 return and the statements.
 */
describe('projects and finance (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const PROC = 'procurement@test.local';
  const BUYER = 'buyer@test.local';
  const STORES = 'stores@test.local';
  const FIN = 'finance@test.local';
  const ACC = 'accountant@test.local';
  const TRS = 'treasury@test.local';
  const PM = 'pm@test.local';
  const AUD = 'auditor@test.local';
  const EMP = 'employee@test.local';

  let today: string;
  let customerId: string;
  let supplierId: string;
  let productId: string;
  let soId: string;
  let soLineId: string;
  let projectId: string;
  let projectCode: string;
  let poId: string;
  let billId: string;
  let invoiceId: string;
  let bankId: string;
  const loc: Record<string, string> = {};

  const approve = async (who: string, documentId: string) => {
    const api = await as(t, who);
    const inbox = await api.get('/approvals/inbox').expect(200);
    const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
    expect(req).toBeTruthy();
    await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
  };

  /** Ledger lines of the journals posted for a document. */
  const glFor = async (sourceId: string) =>
    t.db
      .selectFrom('gl_entries as e')
      .innerJoin('accounts as a', 'a.id', 'e.account_id')
      .innerJoin('journals as j', 'j.id', 'e.journal_id')
      .select(['a.code', 'e.debit', 'e.credit', 'e.project_id', 'j.kind'])
      .where('j.source_id', '=', sourceId)
      .orderBy('e.journal_id')
      .orderBy('e.line_no')
      .execute();
  const net = (rows: { code: string; debit: string; credit: string }[]) => {
    const m: Record<string, number> = {};
    for (const r of rows)
      m[r.code] = Math.round(((m[r.code] ?? 0) + Number(r.debit) - Number(r.credit)) * 100) / 100;
    for (const k of Object.keys(m)) if (m[k] === 0) delete m[k];
    return m;
  };

  beforeAll(async () => {
    t = await setup();
    const opsId = await createUser(t, OPS, ['ops_director']);
    const ceoId = await createUser(t, CEO, ['ceo'], { group: true });
    const procId = await createUser(t, PROC, ['procurement_manager'], { managerId: opsId });
    await createUser(t, BUYER, ['buyer'], { managerId: procId });
    await createUser(t, STORES, ['storekeeper'], { managerId: opsId });
    const finId = await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    await createUser(t, ACC, ['accountant'], { managerId: finId });
    await createUser(t, TRS, ['treasury'], { managerId: finId });
    await createUser(t, PM, ['project_manager'], { managerId: opsId });
    await createUser(t, AUD, ['read_only_auditor']);
    await createUser(t, EMP, ['employee'], { managerId: opsId });

    const admin = await as(t, ADMIN);
    const whs = await admin.get('/warehouses').expect(200);
    const wh = await admin.get(`/warehouses/${whs.body[0].id}`).expect(200);
    for (const l of wh.body.locations) loc[l.code] = l.id;
    productId = (
      await admin
        .post('/products')
        .send({
          sku: 'PSU-200W',
          name: 'Power supply',
          kind: 'component',
          brand: 'Acme',
          mpn: 'PSU-200W',
        })
        .expect(201)
    ).body.id;
    supplierId = (
      await admin
        .post('/suppliers')
        .send({ name: 'Gulf Power Trading', currency: 'AED', vatTrn: '100000000000003' })
        .expect(201)
    ).body.id;
    await (await as(t, FIN)).post(`/suppliers/${supplierId}/approve`).send({}).expect(200);

    const customer = await t.db
      .insertInto('customers')
      .values({
        company_id: t.companyId,
        code: 'C1',
        name: 'Test customer',
        vat_trn: '100000000000011',
        billing_address: '{}',
        shipping_address: '{}',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    customerId = customer.id;
    const q = await t.db
      .insertInto('quotations')
      .values({
        company_id: t.companyId,
        number: 'Q-1',
        customer_id: customerId,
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
        customer_id: customerId,
        quotation_id: q.id,
        quotation_option_id: opt.id,
        quotation_number: 'Q-1',
        quotation_revision: 0,
        project_name: 'Video wall',
        vat_rate: '5',
        subtotal: '1000',
        discount_amount: '0',
        net_total: '1000',
        vat_amount: '50',
        grand_total: '1050',
        cost_total: '400',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    soId = so.id;
    soLineId = (
      await t.db
        .insertInto('sales_order_lines')
        .values({
          sales_order_id: soId,
          line_no: 10,
          product_id: productId,
          description: 'Power supply 200W',
          quantity: '10',
          uom: 'EA',
          unit_price: '100',
          line_total: '1000',
          unit_cost: '40',
          line_cost: '400',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  });
  afterAll(() => teardown(t));

  // -------------------------------------------------------------------------
  describe('setup', () => {
    it('installs the starter UAE chart, VAT codes and an empty balanced ledger on first use', async () => {
      const acc = await as(t, ACC);
      const accounts = await acc.get('/finance/accounts').expect(200);
      const codes = accounts.body.map((a: { code: string }) => a.code);
      expect(codes).toEqual(
        expect.arrayContaining(['1120', '1200', '1300', '1400', '2100', '4000', '5000']),
      );
      const tax = await acc.get('/finance/tax-codes').expect(200);
      expect(tax.body.map((x: { code: string }) => x.code)).toEqual(
        expect.arrayContaining(['SR', 'ZR', 'EX', 'SR-P', 'RC-P']),
      );
      const tb = await acc.get('/finance/reports/trial-balance').expect(200);
      expect(tb.body).toMatchObject({ balanced: true, total_debit: '0.00' });
      today = tb.body.as_of;

      // Accountants cannot change the chart or the VAT settings.
      await acc
        .post('/finance/accounts')
        .send({ code: '6999', name: 'x', type: 'expense', subtype: 'operating_expense' })
        .expect(403);
      const emp = await as(t, EMP);
      await emp.get('/finance/invoices').expect(403);
      await emp.get('/projects').expect(403);
    });

    it('lets the finance manager add a bank account backed by a ledger account', async () => {
      const fin = await as(t, FIN);
      const bank = await fin
        .post('/finance/bank-accounts')
        .send({
          code: 'ENBD-AED',
          name: 'Current account AED',
          bankName: 'Test Bank',
          currency: 'AED',
        })
        .expect(201);
      bankId = bank.body.id;
      const list = await fin.get('/finance/bank-accounts').expect(200);
      expect(list.body.find((b: { id: string }) => b.id === bankId)).toMatchObject({
        code: 'ENBD-AED',
        book_balance: '0.00',
      });
    });
  });

  // -------------------------------------------------------------------------
  describe('projects', () => {
    it('creates a project from the sales order with a starter WBS and billing milestones', async () => {
      const pm = await as(t, PM);
      // The customer's PO on file before kick-off (order review).
      await pm
        .post('/documents')
        .field('entityType', 'sales_order')
        .field('entityId', soId)
        .field('category', 'contract')
        .attach('file', Buffer.from('%PDF-1.4 PO'), { filename: 'PO.pdf' })
        .expect(201);
      const p = await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(201);
      projectId = p.body.id;
      projectCode = p.body.code;
      expect(p.body).toMatchObject({ status: 'draft', contract_value: '1000.00' });
      expect(p.body.wbs.length).toBeGreaterThanOrEqual(3);
      // The agreed 30/60/5/5 template, each earned at its stage.
      expect(
        p.body.milestones.map((m: { billing_pct: string; stage: number }) => [
          Number(m.billing_pct),
          m.stage,
        ]),
      ).toEqual([
        [30, 1],
        [60, 5],
        [5, 6],
        [5, 7],
      ]);
      expect(p.body.stage).toBe(1);
      const so = await t.db
        .selectFrom('sales_orders')
        .select('project_reference')
        .where('id', '=', soId)
        .executeTakeFirstOrThrow();
      expect(so.project_reference).toBe(projectCode);
      await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(409);
    });

    it('approves the budget through the Operations Director and baselines it', async () => {
      const pm = await as(t, PM);
      const s = await pm.post(`/projects/${projectId}/submit`).expect(201);
      expect(s.body.status).toBe('pending_approval');
      await approve(OPS, projectId);
      const p = await pm.get(`/projects/${projectId}`).expect(200);
      expect(p.body.status).toBe('active');
      expect(p.body.approved_budget_cost).toBe(p.body.budget_cost);
    });
  });

  // -------------------------------------------------------------------------
  describe('procure to pay', () => {
    it('posts goods received to inventory against goods received not invoiced', async () => {
      const buyer = await as(t, BUYER);
      const po = await buyer
        .post('/purchase-orders')
        .send({
          supplierId,
          salesOrderId: soId,
          projectReference: projectCode,
          lines: [{ productId, quantity: '10', unitPrice: '40', salesOrderLineId: soLineId }],
        })
        .expect(201);
      poId = po.body.id;
      await buyer.post(`/purchase-orders/${poId}/submit`).expect(201);
      if ((await buyer.get(`/purchase-orders/${poId}`)).body.status !== 'approved')
        await approve(PROC, poId);
      const issued = await buyer.post(`/purchase-orders/${poId}/issue`).expect(201);

      // Open PO value shows as committed cost on the project.
      const pm = await as(t, PM);
      const before = await pm.get(`/projects/${projectId}/costs`).expect(200);
      expect(before.body.committed_cost).toBe('400.00');

      const stores = await as(t, STORES);
      const grn = await stores
        .post('/goods-receipts')
        .send({
          purchaseOrderId: poId,
          lines: [{ purchaseOrderLineId: issued.body.lines[0].id, quantity: '10' }],
        })
        .expect(201);
      expect(net(await glFor(grn.body.id))).toEqual({ '1300': 400, '2150': -400 });
      // Bought for the project: inspected before use (G18).
      await stores
        .post(`/goods-receipts/${grn.body.id}/lines/${grn.body.lines[0].id}/inspect`)
        .send({ acceptedQty: '10', rejectedQty: '0' })
        .expect(201);
    });

    it('matches the supplier bill to the receipt, refuses duplicates, and posts AP with input VAT', async () => {
      const acc = await as(t, ACC);
      const bill = await acc
        .post(`/finance/bills/from-purchase-order/${poId}`)
        .send({ supplierInvoiceNo: 'GP-INV-1' })
        .expect(201);
      billId = bill.body.id;
      expect(bill.body).toMatchObject({ subtotal: '400.00', vat_amount: '20.00', total: '420.00' });

      // A price above tolerance is held until finance accepts the variance.
      const line = bill.body.lines[0];
      await acc
        .patch(`/finance/bills/${billId}`)
        .send({
          lines: [
            {
              purchaseOrderLineId: line.purchase_order_line_id,
              quantity: '10',
              unitPrice: '45',
              taxCodeId: line.tax_code_id,
            },
          ],
        })
        .expect(200);
      const m = await acc.post(`/finance/bills/${billId}/match`).expect(201);
      expect(m.body.issues.length).toBeGreaterThan(0);
      await acc.post(`/finance/bills/${billId}/post`).send({}).expect(422);
      await acc
        .patch(`/finance/bills/${billId}`)
        .send({
          lines: [
            {
              purchaseOrderLineId: line.purchase_order_line_id,
              quantity: '10',
              unitPrice: '40',
              taxCodeId: line.tax_code_id,
            },
          ],
        })
        .expect(200);
      const posted = await acc.post(`/finance/bills/${billId}/post`).send({}).expect(201);
      expect(posted.body.status).toBe('posted');
      expect(net(await glFor(billId))).toEqual({ '2150': 400, '1400': 20, '2100': -420 });

      await acc
        .post('/finance/bills')
        .send({
          supplierId,
          supplierInvoiceNo: 'GP-INV-1',
          lines: [{ description: 'x', quantity: '1', unitPrice: '1' }],
        })
        .expect(409);
    });

    it('pays the supplier only after approval and settles the bill', async () => {
      const acc = await as(t, ACC);
      const trs = await as(t, TRS);
      // Booking bills and paying them are separate roles.
      await acc
        .post('/finance/payments')
        .send({ direction: 'out', partyId: supplierId, bankAccountId: bankId, amount: '1.00' })
        .expect(403);
      const pay = await trs
        .post('/finance/payments')
        .send({
          direction: 'out',
          partyId: supplierId,
          bankAccountId: bankId,
          amount: '420.00',
          allocations: [{ billId, amount: '420.00' }],
        })
        .expect(201);
      await trs.post(`/finance/payments/${pay.body.id}/post`).expect(409);
      const s = await trs.post(`/finance/payments/${pay.body.id}/submit`).expect(201);
      expect(s.body.status).toBe('pending_approval');
      await approve(FIN, pay.body.id);
      const posted = await trs.post(`/finance/payments/${pay.body.id}/post`).expect(201);
      expect(posted.body.status).toBe('posted');
      expect(posted.body.number).toMatch(/^PV-/);
      const bill = await acc.get(`/finance/bills/${billId}`).expect(200);
      expect(bill.body).toMatchObject({ status: 'paid', amount_paid: '420.00' });
    });
  });

  // -------------------------------------------------------------------------
  describe('project costs and customer billing', () => {
    it('charges stock issued to the order to the project', async () => {
      const stores = await as(t, STORES);
      const stock = await stores.get(`/stock?productId=${productId}`).expect(200);
      // Inspected and accepted into storage, reserved to the order.
      expect(stock.body[0].reserved).toBe('10');
      const locationId = loc.STOCK;
      const gi = await stores
        .post('/goods-issues')
        .send({
          salesOrderId: soId,
          lines: [{ productId, quantity: '10', locationId, salesOrderLineId: soLineId }],
        })
        .expect(201);
      const gl = await glFor(gi.body.id);
      expect(net(gl)).toEqual({ '5200': 400, '1300': -400 });
      expect(gl.find((e) => e.code === '5200')?.project_id).toBe(projectId);

      const pm = await as(t, PM);
      const costs = await pm.get(`/projects/${projectId}/costs`).expect(200);
      expect(costs.body).toMatchObject({ actual_cost: '400.00', committed_cost: '0.00' });
    });

    it('invoices the order with VAT, numbers it on posting and renders a tax invoice', async () => {
      const acc = await as(t, ACC);
      const draft = await acc
        .post(`/finance/invoices/from-sales-order/${soId}`)
        .send({ basis: 'delivered' })
        .expect(201);
      invoiceId = draft.body.id;
      expect(draft.body).toMatchObject({
        status: 'draft',
        number: null,
        subtotal: '1000.00',
        vat_amount: '50.00',
        total: '1050.00',
        project_id: projectId,
      });
      // A project bills by milestones: an invoice outside them needs the
      // project manager to allow it, with a reason.
      await acc.post(`/finance/invoices/${invoiceId}/post`).expect(409);
      const pm = await as(t, PM);
      await pm
        .post(`/finance/invoices/${invoiceId}/allow-without-milestone`)
        .send({ reason: 'Supply-only order billed in full on delivery' })
        .expect(201);
      const posted = await acc.post(`/finance/invoices/${invoiceId}/post`).expect(201);
      expect(posted.body.number).toMatch(/^SHA-INV-/);
      expect(net(await glFor(invoiceId))).toEqual({ '1200': 1050, '4100': -1000, '2200': -50 });
      const pdf = await acc.get(`/finance/invoices/${invoiceId}/pdf`).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      // Everything ordered is now invoiced.
      await acc
        .post(`/finance/invoices/from-sales-order/${soId}`)
        .send({ basis: 'delivered' })
        .expect(422);
    });

    it('needs approval for a credit note and applies it to the invoice', async () => {
      const acc = await as(t, ACC);
      const inv = await acc.get(`/finance/invoices/${invoiceId}`).expect(200);
      const cn = await acc
        .post(`/finance/invoices/${invoiceId}/credit-note`)
        .send({
          reason: 'One unit returned',
          lines: [{ ...lineOf(inv.body.lines[0]), quantity: '1' }],
        })
        .expect(201);
      await acc.post(`/finance/invoices/${cn.body.id}/post`).expect(409);
      await acc.post(`/finance/invoices/${cn.body.id}/submit`).expect(201);
      await approve(FIN, cn.body.id);
      const posted = await acc.post(`/finance/invoices/${cn.body.id}/post`).expect(201);
      expect(posted.body.number).toMatch(/^SHA-CN-/);
      expect(net(await glFor(cn.body.id))).toEqual({ '1200': -105, '4100': 100, '2200': 5 });
      const after = await acc.get(`/finance/invoices/${invoiceId}`).expect(200);
      expect(after.body).toMatchObject({ status: 'partially_paid', amount_paid: '105.00' });
    });

    it('moves the project through its stages and invoices a milestone marked done with proof', async () => {
      const pm = await as(t, PM);
      const acc = await as(t, ACC);
      const p = await pm.get(`/projects/${projectId}`).expect(200);
      const [advance, delivery] = p.body.milestones;
      // Not invoiceable until marked done.
      await acc.post(`/finance/invoices/from-milestone/${advance.id}`).expect(409);
      // Done needs proof.
      await pm.post(`/projects/${projectId}/milestones/${advance.id}/achieve`).send({}).expect(422);
      const doc = await pm
        .post('/documents')
        .field('entityType', 'project')
        .field('entityId', projectId)
        .field('category', 'contract')
        .attach('file', Buffer.from('customer PO'), { filename: 'PO.pdf' })
        .expect(201);
      // Delivery is earned at stage 5; the project is at stage 1.
      await pm
        .post(`/projects/${projectId}/milestones/${delivery.id}/achieve`)
        .send({ proofDocumentId: doc.body.id })
        .expect(409);
      const done = await pm
        .post(`/projects/${projectId}/milestones/${advance.id}/achieve`)
        .send({ proofDocumentId: doc.body.id })
        .expect(201);
      expect(done.body.milestones[0]).toMatchObject({
        status: 'achieved',
        proof_file_name: 'PO.pdf',
      });
      const inv = await acc.post(`/finance/invoices/from-milestone/${advance.id}`).expect(201);
      expect(inv.body.subtotal).toBe('300.00');

      // Stages: forward freely, back only with a reason; closing needs everything billed.
      // Past stage 2 only once the customer approved the shop drawings, or
      // the project manager records that none are needed (PRJ-4).
      const noDrawings = await pm
        .post(`/projects/${projectId}/stage`)
        .send({ stage: 5 })
        .expect(409);
      expect(noDrawings.body.code).toBe('drawings_not_approved');
      await pm
        .put(`/projects/${projectId}/drawing-approval`)
        .send({ required: false, note: 'short' })
        .expect(422);
      await pm
        .put(`/projects/${projectId}/drawing-approval`)
        .send({ required: false, note: 'Standard cabinets from stock, no shop drawings' })
        .expect(200);
      const s5 = await pm.post(`/projects/${projectId}/stage`).send({ stage: 5 }).expect(201);
      expect(s5.body.stage).toBe(5);
      await pm.post(`/projects/${projectId}/stage`).send({ stage: 3 }).expect(422);
      await pm.post(`/projects/${projectId}/stage`).send({ stage: 9 }).expect(409);
      const back = await pm
        .post(`/projects/${projectId}/stage`)
        .send({ stage: 4, note: 'QC failed on two cabinets' })
        .expect(201);
      expect(back.body.stage).toBe(4);
      // The project page lists its documents.
      expect(back.body.documents.invoices.length).toBeGreaterThanOrEqual(2);
      // Drop the draft so the balances below are unchanged.
      await acc.post(`/finance/invoices/${inv.body.id}/cancel`).send({}).expect(201);
    });

    it('receives the balance from the customer and shows the project position', async () => {
      const acc = await as(t, ACC);
      const trs = await as(t, TRS);
      const r = await trs
        .post('/finance/payments')
        .send({
          direction: 'in',
          partyId: customerId,
          bankAccountId: bankId,
          amount: '945.00',
          reference: 'TT-1',
          allocations: [{ invoiceId, amount: '945.00' }],
        })
        .expect(201);
      const posted = await trs.post(`/finance/payments/${r.body.id}/post`).expect(201);
      expect(posted.body.number).toMatch(/^RV-/);
      expect((await acc.get(`/finance/invoices/${invoiceId}`)).body.status).toBe('paid');

      const pm = await as(t, PM);
      const costs = await pm.get(`/projects/${projectId}/costs`).expect(200);
      expect(costs.body).toMatchObject({
        invoiced: '900.00',
        revenue_posted: '900.00',
        actual_cost: '400.00',
      });
      const pl = await acc
        .get(`/finance/reports/profit-and-loss?projectId=${projectId}`)
        .expect(200);
      expect(pl.body).toMatchObject({ gross_profit: '500.00' });
    });
  });

  // -------------------------------------------------------------------------
  describe('supplier bank detail changes', () => {
    it('blocks payment until someone other than the changer verifies the new details', async () => {
      const proc = await as(t, PROC);
      const trs = await as(t, TRS);
      const fin = await as(t, FIN);
      const changed = await proc
        .patch(`/suppliers/${supplierId}`)
        .send({ bankDetails: { bank: 'Demo Bank', iban: 'AE070331234567890123456' } })
        .expect(200);
      expect(changed.body.bank_verification_pending).toBe(true);

      const pay = await trs
        .post('/finance/payments')
        .send({ direction: 'out', partyId: supplierId, bankAccountId: bankId, amount: '10.00' })
        .expect(201);
      const blocked = await trs.post(`/finance/payments/${pay.body.id}/submit`).expect(409);
      expect(blocked.body.message).toMatch(/not been verified/);

      // Purchasing cannot verify its own change; finance can.
      await proc
        .post(`/suppliers/${supplierId}/verify-bank`)
        .send({ note: 'Called back' })
        .expect(403);
      const report = await (
        await as(t, CEO)
      )
        .get(`/governance/control-report?from=${today}&to=${today}`)
        .expect(200);
      expect(report.body.exceptions.supplier_bank_unverified.length).toBe(1);
      const ok = await fin
        .post(`/suppliers/${supplierId}/verify-bank`)
        .send({ note: 'Called the supplier on the number on file; confirmed' })
        .expect(201);
      expect(ok.body.bank_verification_pending).toBe(false);
      await trs.post(`/finance/payments/${pay.body.id}/submit`).expect(201);
      await trs.post(`/finance/payments/${pay.body.id}/withdraw`).expect(201);
      await trs
        .post(`/finance/payments/${pay.body.id}/cancel`)
        .send({ reason: 'Test of the bank check only' })
        .expect(201);

      // Someone who changed the details can never verify them, even with both roles.
      const both = 'procfin@test.local';
      await createUser(t, both, ['procurement_manager', 'finance_manager']);
      const pf = await as(t, both);
      await pf
        .patch(`/suppliers/${supplierId}`)
        .send({ bankDetails: { bank: 'Other Bank', iban: 'AE460260001234567890123' } })
        .expect(200);
      await pf
        .post(`/suppliers/${supplierId}/verify-bank`)
        .send({ note: 'I checked it myself' })
        .expect(403);
      await fin
        .post(`/suppliers/${supplierId}/verify-bank`)
        .send({ note: 'Called back on file number' })
        .expect(201);
    });
  });

  // -------------------------------------------------------------------------
  describe('journals and banking', () => {
    let feeLineId: string;

    it('refuses an unbalanced journal and posts an approved one, then reverses it', async () => {
      const acc = await as(t, ACC);
      const accounts = (await acc.get('/finance/accounts').expect(200)).body as {
        id: string;
        code: string;
      }[];
      const id = (code: string) => accounts.find((a) => a.code === code)!.id;
      // Drafts may be saved unbalanced, but cannot go for approval.
      const bad = await acc
        .post('/finance/journals')
        .send({
          description: 'Bad',
          lines: [
            { accountId: id('6200'), debit: '10' },
            { accountId: id('1120'), credit: '9' },
          ],
        })
        .expect(201);
      await acc.post(`/finance/journals/${bad.body.id}/submit`).expect(422);
      await acc.post(`/finance/journals/${bad.body.id}/cancel`).expect(201);
      const j = await acc
        .post('/finance/journals')
        .send({
          description: 'Accrued rent',
          lines: [
            { accountId: id('6200'), debit: '300' },
            { accountId: id('2300'), credit: '300' },
          ],
        })
        .expect(201);
      await acc.post(`/finance/journals/${j.body.id}/post`).expect(409);
      await acc.post(`/finance/journals/${j.body.id}/submit`).expect(201);
      await approve(FIN, j.body.id);
      const posted = await acc.post(`/finance/journals/${j.body.id}/post`).expect(201);
      expect(posted.body.status).toBe('posted');
      expect(posted.body.number).toMatch(/^JV-/);
      const rev = await acc
        .post(`/finance/journals/${j.body.id}/reverse`)
        .send({ reason: 'Paid in advance after all' })
        .expect(201);
      expect(rev.body.kind).toBe('reversal');
      await acc.post(`/finance/journals/${j.body.id}/reverse`).send({}).expect(409);
    });

    it('imports a bank statement, auto-matches payments, and books the fee', async () => {
      const acc = await as(t, ACC);
      const csv = [
        'Date,Description,Reference,Amount',
        `${today},Customer transfer,TT-1,945.00`,
        `${today},Payment to Gulf Power,,-420.00`,
        `${today},Monthly account fee,,-25.00`,
      ].join('\n');
      const st = await acc
        .post(`/finance/bank-accounts/${bankId}/statements`)
        .send({ csv })
        .expect(201);
      expect(st.body.lines ?? st.body).toBeTruthy();
      const rec = await acc.get(`/finance/bank-accounts/${bankId}/reconciliation`).expect(200);
      const open = rec.body.lines.filter((l: { status: string }) => l.status === 'unmatched');
      expect(open).toHaveLength(1);
      feeLineId = open[0].id;
      const accounts = (await acc.get('/finance/accounts').expect(200)).body as {
        id: string;
        code: string;
      }[];
      const charges = accounts.find((a) => a.code === '6500')!;
      await acc
        .post(`/finance/statement-lines/${feeLineId}/book`)
        .send({ accountId: charges.id })
        .expect(201);
      const after = await acc.get(`/finance/bank-accounts/${bankId}/reconciliation`).expect(200);
      expect(
        after.body.lines.filter((l: { status: string }) => l.status === 'unmatched'),
      ).toHaveLength(0);
      expect(after.body.summary.book_balance).toBe('500.00');
    });
  });

  // -------------------------------------------------------------------------
  describe('fixed assets', () => {
    it('activates an asset, depreciates it monthly and disposes of it with a gain or loss', async () => {
      const fin = await as(t, FIN);
      const accounts = (await fin.get('/finance/accounts').expect(200)).body as {
        id: string;
        code: string;
      }[];
      const id = (code: string) => accounts.find((a) => a.code === code)!.id;
      const monthStart = `${today.slice(0, 7)}-01`;
      const a = await fin
        .post('/finance/assets')
        .send({
          name: 'Laptop',
          category: 'IT',
          acquisitionDate: monthStart,
          cost: '1200.00',
          usefulLifeMonths: 12,
          assetAccountId: id('1630'),
        })
        .expect(201);
      await fin
        .post(`/finance/assets/${a.body.id}/activate`)
        .send({ offsetAccountId: id('3900') })
        .expect(201);
      const monthEnd = endOfMonth(today);
      const run = await fin
        .post('/finance/assets/depreciation-runs')
        .send({ periodEnd: monthEnd })
        .expect(201);
      expect(run.body.total ?? run.body.total_amount).toBe('100.00');
      await fin.post('/finance/assets/depreciation-runs').send({ periodEnd: monthEnd }).expect(409);
      const asset = await fin.get(`/finance/assets/${a.body.id}`).expect(200);
      expect(asset.body).toMatchObject({
        accumulated_depreciation: '100.00',
        net_book_value: '1100.00',
      });
      const disposed = await fin
        .post(`/finance/assets/${a.body.id}/dispose`)
        .send({ date: monthEnd, proceeds: '1000.00', proceedsAccountId: id('1120') })
        .expect(201);
      expect(disposed.body.status).toBe('disposed');
    });
  });

  // -------------------------------------------------------------------------
  describe('VAT and statements', () => {
    it('computes the VAT 201 boxes from the ledger and locks the period once filed', async () => {
      const fin = await as(t, FIN);
      const start = `${today.slice(0, 7)}-01`;
      const end = endOfMonth(today);
      const prev = await fin
        .get(`/finance/vat-returns/preview?start=${start}&end=${end}`)
        .expect(200);
      const box = (b: string) => prev.body.boxes.find((x: { box: string }) => x.box === b);
      // Default emirate is Dubai (1b): 1000 − 100 credit note.
      expect(box('1b')).toMatchObject({ amount: '900.00', vat: '45.00' });
      expect(box('9')).toMatchObject({ amount: '400.00', vat: '20.00' });
      expect(prev.body.net_vat).toBe('25.00');

      const v = await fin
        .post('/finance/vat-returns')
        .send({ periodStart: start, periodEnd: end })
        .expect(201);
      await fin
        .post('/finance/vat-returns')
        .send({ periodStart: start, periodEnd: end })
        .expect(409);
      const filed = await fin
        .post(`/finance/vat-returns/${v.body.id}/file`)
        .send({ filingReference: 'FTA-TEST-1' })
        .expect(201);
      expect(filed.body.status).toBe('filed');

      // A new VAT posting dated inside the filed period is refused.
      const acc = await as(t, ACC);
      const inv = await acc
        .post('/finance/invoices')
        .send({
          customerId,
          invoiceDate: today,
          lines: [{ description: 'Late extra', quantity: '1', unitPrice: '10' }],
        })
        .expect(201);
      const res = await acc.post(`/finance/invoices/${inv.body.id}/post`);
      expect([409, 422]).toContain(res.status);
    });

    it('produces a balanced trial balance and balance sheet, and ageing with nothing open', async () => {
      const aud = await as(t, AUD);
      const tb = await aud.get('/finance/reports/trial-balance').expect(200);
      expect(tb.body.balanced).toBe(true);
      const bs = await aud.get('/finance/reports/balance-sheet').expect(200);
      expect(bs.body.balanced).toBe(true);
      const ar = await aud.get('/finance/reports/aging/ar').expect(200);
      expect(ar.body.totals.total).toBe('0.00');
      const pl = await aud.get('/finance/reports/profit-and-loss').expect(200);
      expect(pl.body.sections[0].total).toBe('900.00');
      // Read only.
      await aud.post('/finance/journals').send({ description: 'x', lines: [] }).expect(403);
      await aud.get('/audit').expect(200);
    });

    it('closes a period so nothing more can post into it', async () => {
      const fin = await as(t, FIN);
      const periods = await fin.get(`/finance/periods?year=${today.slice(0, 4)}`).expect(200);
      const current = periods.body.find(
        (p: { start_date: string; end_date: string }) =>
          p.start_date <= today && p.end_date >= today,
      );
      await fin
        .post(`/finance/periods/${current.id}/status`)
        .send({ status: 'closed' })
        .expect(201);
      const acc = await as(t, ACC);
      const accounts = (await acc.get('/finance/accounts').expect(200)).body as {
        id: string;
        code: string;
      }[];
      const id = (code: string) => accounts.find((a) => a.code === code)!.id;
      const j = await acc
        .post('/finance/journals')
        .send({
          description: 'Late',
          journalDate: today,
          lines: [
            { accountId: id('6200'), debit: '5' },
            { accountId: id('2300'), credit: '5' },
          ],
        })
        .expect(201);
      // Refused as soon as it is submitted, not only when posting.
      const res = await acc.post(`/finance/journals/${j.body.id}/submit`);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/closed/i);
      // Reopening lets it through.
      await fin.post(`/finance/periods/${current.id}/status`).send({ status: 'open' }).expect(201);
      await acc.post(`/finance/journals/${j.body.id}/submit`).expect(201);
    });
  });
});

function endOfMonth(date: string) {
  const [y, m] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function lineOf(l: {
  description: string;
  quantity: string;
  unit_price: string;
  tax_code_id: string | null;
  sales_order_line_id: string | null;
}) {
  return {
    description: l.description,
    quantity: l.quantity,
    unitPrice: l.unit_price,
    taxCodeId: l.tax_code_id,
    salesOrderLineId: l.sales_order_line_id,
  };
}
