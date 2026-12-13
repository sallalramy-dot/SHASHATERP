import { sql } from 'kysely';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LiveDealsService } from '../src/modules/sales/live-deals.service';
import { QuoteSheetsService } from '../src/modules/sales/quote-sheets.service';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Go-live of pre-ERP inquiries: a won job becomes opportunity → quotation →
 * sales order → project → invoices → receipts; the other integrator's quote
 * is declined; an open quote stays open; only what is still owed enters the
 * ledger, as an opening journal.
 */
describe('go-live of pre-ERP records (e2e)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await setup();
  });
  afterAll(() => teardown(t));

  it('converts 2025-26 inquiries into live documents with opening balances', async () => {
    const admin = await as(t, 'admin@test.local');
    const omega = (await admin.post('/customers').send({ name: 'Omega Integration' }).expect(201))
      .body.id as string;
    const beta = (await admin.post('/customers').send({ name: 'Beta Systems' }).expect(201)).body
      .id as string;
    const ins = (v: Record<string, unknown>) =>
      t.db
        .insertInto('legacy_documents')
        .values({
          company_id: t.companyId,
          data: JSON.stringify({}),
          source_path: `GL/${String(v.number)}.pdf`,
          ...(v as { document_type: 'quotation'; number: string }),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    await ins({
      document_type: 'quotation',
      number: 'SHA-QT-25-961',
      project_ref: 'SHA-QT-25-961',
      customer_id: omega,
      document_date: '2025-02-01',
      net_amount: '200000.00',
      total_amount: '210000.00',
    });
    for (const [number, date] of [
      ['SHA-QT-25-962', '2025-02-02'],
      ['SHA-QT-26-970', '2026-11-01'],
      ['SHA-QT-24-900', '2024-03-01'],
      ['SHA-QT-25-980', '2025-06-01'],
    ])
      await ins({ document_type: 'quotation', number, project_ref: number, document_date: date });
    await ins({
      document_type: 'customer_po',
      number: 'PO-9900',
      project_ref: 'SHA-QT-25-961',
      customer_id: omega,
      document_date: '2025-03-01',
      net_amount: '200000.00',
      total_amount: '210000.00',
    });
    await ins({
      document_type: 'customer_invoice',
      number: 'SHA-INV-26-101',
      project_ref: 'SHA-QT-25-961',
      customer_id: omega,
      document_date: '2026-01-10',
      net_amount: '100000.00',
      total_amount: '105000.00',
    });
    const inv2 = await ins({
      document_type: 'customer_invoice',
      number: 'SHA-INV-26-102',
      project_ref: 'SHA-QT-25-961',
      customer_id: omega,
      document_date: '2026-02-10',
      net_amount: '100000.00',
      total_amount: '105000.00',
    });
    await admin
      .post('/tenders')
      .send({
        title: 'Stadium screens',
        projectRef: 'SHA-QT-25-961',
        bids: [
          { customerId: omega, legacyQuoteNumber: 'SHA-QT-25-961', bidDate: '2025-02-01' },
          {
            customerId: omega,
            legacyQuoteNumber: 'SHA-QT-25-961',
            optionLabel: 'B',
            value: '230000.00',
            bidDate: '2025-02-01',
          },
          {
            customerId: beta,
            legacyQuoteNumber: 'SHA-QT-25-962',
            value: '190000.00',
            bidDate: '2025-02-02',
          },
        ],
      })
      .expect(201);
    await admin
      .post('/tenders/receipts')
      .send({ invoiceNumbers: ['SHA-INV-26-101'], amount: '105000.00', receivedOn: '2026-02-01' })
      .expect(201);
    await admin
      .post('/tenders/receipts')
      .send({ projectRef: 'SHA-QT-25-961', amount: '50000.00', receivedOn: '2026-03-01' })
      .expect(201);

    await admin
      .post('/tenders')
      .send({
        title: 'Lobby screen',
        bids: [
          {
            customerId: beta,
            legacyQuoteNumber: 'SHA-QT-26-970',
            value: '8399.00',
            bidDate: '2026-11-01',
          },
        ],
      })
      .expect(201);
    await admin
      .post('/tenders')
      .send({
        title: 'Old kiosk',
        bids: [
          {
            customerId: beta,
            legacyQuoteNumber: 'SHA-QT-24-900',
            value: '7000.00',
            bidDate: '2024-03-01',
          },
        ],
      })
      .expect(201);

    // Quoted in 2025, no PO a year later: lost.
    await admin
      .post('/tenders')
      .send({
        title: 'Mall kiosk',
        bids: [
          {
            customerId: beta,
            legacyQuoteNumber: 'SHA-QT-25-980',
            value: '9000.00',
            bidDate: '2025-06-01',
          },
        ],
      })
      .expect(201);
    const body = { from: '2025-01-01', cutover: '2026-11-30' };
    const dry = (
      await admin
        .post('/tenders/go-live')
        .send({ ...body, dryRun: true })
        .expect(201)
    ).body;
    expect(dry.totals).toMatchObject({
      inquiries: 3,
      won: 1,
      open: 1,
      lost: 1,
      quotations: 4,
      invoices: 2,
      receipts: 2,
      open_receivable: 55000,
      opening_receivable: 55000,
    });
    const stadium = dry.rows.find((r: { title: string }) => r.title === 'Stadium screens');
    expect(stadium).toMatchObject({
      outcome: 'won',
      project: 'SHA-25-961',
      project_status: 'active',
      customer: 'Omega Integration',
      open_receivable: 55000,
    });
    // Nothing changed.
    expect(
      await t.db
        .selectFrom('quotations')
        .select('id')
        .where('number', 'like', 'SHA-QT-2%')
        .execute(),
    ).toHaveLength(0);

    const run = (
      await admin
        .post('/tenders/go-live')
        .send({ ...body, dryRun: false })
        .expect(201)
    ).body;
    expect(run.totals.opening_journal).toBeTruthy();
    const quotes = await t.db
      .selectFrom('quotations')
      .select(['number', 'status', 'customer_id'])
      .where('number', 'like', 'SHA-QT-2%')
      .orderBy('number')
      .execute();
    expect(quotes.map((q) => [q.number, q.status])).toEqual([
      ['SHA-QT-25-961', 'accepted'],
      ['SHA-QT-25-962', 'declined'],
      ['SHA-QT-25-980', 'declined'],
      ['SHA-QT-26-970', 'sent'],
    ]);
    const so = await t.db
      .selectFrom('sales_orders')
      .selectAll()
      .where('quotation_number', '=', 'SHA-QT-25-961')
      .executeTakeFirstOrThrow();
    expect(so).toMatchObject({ customer_po_number: 'PO-9900', status: 'completed' });
    expect(Number(so.net_total)).toBe(200000);
    const invoices = await t.db
      .selectFrom('customer_invoices')
      .select(['number', 'status', 'amount_paid', 'sales_order_id', 'journal_id'])
      .orderBy('number')
      .execute();
    expect(invoices.map((i) => [i.number, i.status, Number(i.amount_paid)])).toEqual([
      ['SHA-INV-26-101', 'paid', 105000],
      ['SHA-INV-26-102', 'partially_paid', 50000],
    ]);
    expect(invoices.every((i) => i.sales_order_id === so.id && !i.journal_id)).toBe(true);

    // Receivables ledger and general ledger agree: 55,000 owed by Omega.
    const aging = (await admin.get('/finance/reports/aging/ar?asOf=2026-11-30').expect(200)).body;
    expect(aging.totals.total).toBe('55000.00');
    const tb = (await admin.get('/finance/reports/trial-balance?asOf=2026-11-30').expect(200)).body;
    expect(tb.rows.find((r: { code: string }) => r.code === '1200')).toMatchObject({
      debit: '55000.00',
    });
    expect(tb.rows.find((r: { code: string }) => r.code === '3900')).toMatchObject({
      credit: '55000.00',
    });

    // The archive rows now point at their live documents.
    const hist = (await admin.get('/migration/history?type=customer_invoice').expect(200)).body;
    expect(hist.find((d: { id: string }) => d.id === inv2.id).promoted_id).toBeTruthy();

    // Invoice numbering continues after the converted ones.
    const seq = await t.db
      .selectFrom('document_sequences')
      .select(['next_value', 'current_year'])
      .where('company_id', '=', t.companyId)
      .where('document_type', '=', 'customer_invoice')
      .executeTakeFirstOrThrow();
    expect(Number(seq.next_value)).toBeGreaterThanOrEqual(103);

    // A second run has nothing left to convert.
    const again = (
      await admin
        .post('/tenders/go-live')
        .send({ ...body, dryRun: false })
        .expect(201)
    ).body;
    expect(again.totals).toMatchObject({ inquiries: 0, opening_journal: null });

    // The weekly OneDrive delta files a new invoice (with a non-VAT adjustment)
    // and a payment for the converted project: they join it live.
    await ins({
      document_type: 'customer_invoice',
      number: 'SHA-INV-26-103',
      project_ref: 'SHA-QT-25-961',
      customer_id: omega,
      document_date: '2026-12-01',
      net_amount: '100000.00',
      total_amount: '105500.00',
    });
    await admin
      .post('/tenders/receipts')
      .send({ projectRef: 'SHA-QT-25-961', amount: '155000.00', receivedOn: '2026-12-02' })
      .expect(201);
    // A second deal for the same project (a duplicate) is left alone.
    await admin
      .post('/tenders')
      .send({ title: 'Stadium screens (again)', projectRef: 'SHA-QT-25-961' })
      .expect(201);
    const later = (
      await admin
        .post('/tenders/go-live')
        .send({ ...body, dryRun: false })
        .expect(201)
    ).body;
    expect(later.totals).toMatchObject({ inquiries: 1, invoices: 1, receipts: 1 });
    expect(later.skipped.map((x: { title: string }) => x.title)).toContain(
      'Stadium screens (again)',
    );
    expect(later.rows[0]).toMatchObject({ project: 'SHA-25-961', open_receivable: 5500 });
    const added = await t.db
      .selectFrom('customer_invoices')
      .select(['id', 'status', 'amount_paid', 'vat_amount', 'sales_order_id'])
      .where('number', '=', 'SHA-INV-26-103')
      .executeTakeFirstOrThrow();
    expect(added).toMatchObject({
      status: 'partially_paid',
      vat_amount: '5000.00',
      sales_order_id: so.id,
    });
    expect(Number(added.amount_paid)).toBe(100000);
    const lines = await t.db
      .selectFrom('customer_invoice_lines')
      .select(['line_total', 'vat_amount'])
      .where('invoice_id', '=', added.id)
      .orderBy('line_no')
      .execute();
    expect(lines.map((l) => [l.line_total, l.vat_amount])).toEqual([
      ['100000.00', '5000.00'],
      ['500.00', '0.00'],
    ]);
    const aging2 = (await admin.get('/finance/reports/aging/ar?asOf=2026-12-03').expect(200)).body;
    expect(aging2.totals.total).toBe('5500.00');
    const tb2 = (await admin.get('/finance/reports/trial-balance?asOf=2026-12-03').expect(200))
      .body;
    expect(tb2.rows.find((r: { code: string }) => r.code === '1200')).toMatchObject({
      debit: '5500.00',
    });
  });

  it('brings every other deal live, fills quotes from their workbooks and links supplier POs', async () => {
    const admin = await as(t, 'admin@test.local');
    const gamma = (await admin.post('/customers').send({ name: 'Gamma Contracting' }).expect(201))
      .body.id as string;
    const supplier = (
      await admin.post('/suppliers').send({ name: 'Panel Works', currency: 'AED' }).expect(201)
    ).body.id as string;
    const ins = (v: Record<string, unknown>) =>
      t.db
        .insertInto('legacy_documents')
        .values({
          company_id: t.companyId,
          data: JSON.stringify(v.data ?? {}),
          source_path: `GL/${String(v.number)}.${v.document_type === 'costing_sheet' ? 'xlsx' : 'pdf'}`,
          ...(v as { document_type: 'quotation'; number: string }),
          ...(v.data ? { data: JSON.stringify(v.data) } : {}),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    // A 2021 job, won and invoiced, its last invoice never marked paid in the archive.
    await ins({
      document_type: 'quotation',
      number: 'SHA-QT-21-401',
      project_ref: 'SHA-QT-21-401',
      customer_id: gamma,
      document_date: '2021-04-01',
      net_amount: '40000.00',
    });
    await ins({
      document_type: 'customer_invoice',
      number: 'SHA-INV-21-044',
      project_ref: 'SHA-QT-21-401',
      customer_id: gamma,
      document_date: '2021-06-01',
      net_amount: '40000.00',
      total_amount: '42000.00',
    });
    await ins({
      document_type: 'supplier_po',
      number: 'SHA-21-07',
      supplier_id: supplier,
      party_name: 'Panel Works',
      project_ref: 'SHA-QT-21-401',
      document_date: '2021-05-01',
      net_amount: '10000.00',
      vat_amount: '500.00',
      total_amount: '10500.00',
      data: { project: 'LED panels for SHA-QT-21-401' },
    });
    // Keyed wrongly in the archive: net 700, no VAT, total 17,000.
    await ins({
      document_type: 'supplier_po',
      number: 'SHA-22-06',
      supplier_id: supplier,
      party_name: 'Panel Works',
      document_date: '2022-02-01',
      net_amount: '700.00',
      total_amount: '17000.00',
    });
    // Bought abroad in USD, no date and no VAT on file.
    await ins({
      document_type: 'supplier_po',
      number: 'SHA-23-11',
      supplier_id: supplier,
      party_name: 'Panel Works',
      currency: 'USD',
      total_amount: '1000.00',
    });
    await admin
      .post('/tenders')
      .send({
        title: 'Old stadium',
        bids: [
          {
            customerId: gamma,
            legacyQuoteNumber: 'SHA-QT-21-401',
            value: '40000.00',
            bidDate: '2021-04-01',
          },
        ],
      })
      .expect(201);
    // The workbook behind the open 2026 quote: one USD tab, two lines.
    const sheetData = {
      excel_hash: 'h1',
      options: [
        {
          tab: 'QT-970',
          usd_rate: 3.7,
          lines: [
            {
              model: 'LED-P2',
              description: 'Indoor LED wall',
              quantity: 2,
              unit_cost: 500,
              supplier_discount: 0,
              shipping_pct: 0.1,
              margin: 0.5,
              total_aed: 7400,
              total_aed_delivered: 8140,
            },
            {
              model: 'Install',
              description: 'Installation, priced by hand',
              quantity: 1,
              unit_cost: 100,
              margin: 0.3,
              total_aed: 999,
              total_aed_delivered: 999,
            },
          ],
        },
      ],
    };
    await ins({
      document_type: 'costing_sheet',
      number: 'SHA-QT-26-970',
      project_ref: 'SHA-QT-26-970',
      data: sheetData,
    });
    // A workbook copied from another quote: its tab doesn't match what 25-980 was quoted at.
    await ins({
      document_type: 'costing_sheet',
      number: 'SHA-QT-25-980',
      project_ref: 'SHA-QT-25-980',
      data: {
        options: [
          {
            tab: 'QT-603',
            lines: [{ model: 'X', description: 'Other job', quantity: 1, total_aed: 1790000 }],
          },
        ],
      },
    });
    const tbBefore = (await admin.get('/finance/reports/trial-balance?asOf=2026-11-30').expect(200))
      .body;

    const dry = (await admin.post('/migration/live-deals').send({ dryRun: true }).expect(201)).body;
    expect(dry.totals).toMatchObject({
      history_deals: 2,
      history_won: 1,
      history_lost: 1,
      quotes_filled: 1,
      quotes_held_for_review: 1,
      quotes_price_changed: 0,
      purchase_orders: 2,
      purchase_orders_linked: 1,
    });
    expect(
      await t.db
        .selectFrom('purchase_orders')
        .select('id')
        .where('number', '=', 'SHA-21-07')
        .execute(),
    ).toHaveLength(0);

    const run = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(run.totals).toMatchObject({ history_deals: 2, quotes_filled: 1, purchase_orders: 2 });

    // The old job: order, project closed, invoice settled before the ERP, no ledger effect.
    const deal = await t.db
      .selectFrom('tenders')
      .select(['id', 'deal_no', 'status', 'closed_at'])
      .where('title', '=', 'Old stadium')
      .executeTakeFirstOrThrow();
    expect(deal.status).toBe('won');
    // Closed when it was won, not on the day it was brought live.
    expect(deal.closed_at!.getUTCFullYear()).toBe(2021);
    const so = await t.db
      .selectFrom('sales_orders')
      .select(['id', 'number'])
      .where('quotation_number', '=', 'SHA-QT-21-401')
      .executeTakeFirstOrThrow();
    expect(so.number).toBe(`SHA-SO-21-${deal.deal_no}-001`);
    const project = await t.db
      .selectFrom('projects')
      .select(['id', 'code', 'status', 'stage', 'tender_id'])
      .where('sales_order_id', '=', so.id)
      .executeTakeFirstOrThrow();
    expect(project).toMatchObject({ status: 'closed', stage: 9, tender_id: deal.id });
    expect(project.code).toBe(`SHA-21-${deal.deal_no}`);
    const inv = await t.db
      .selectFrom('customer_invoices')
      .select(['status', 'amount_paid', 'journal_id'])
      .where('number', '=', 'SHA-INV-21-044')
      .executeTakeFirstOrThrow();
    expect(inv).toMatchObject({ status: 'paid', journal_id: null });
    expect(Number(inv.amount_paid)).toBe(42000);
    const tbAfter = (await admin.get('/finance/reports/trial-balance?asOf=2026-11-30').expect(200))
      .body;
    expect(tbAfter.rows).toEqual(tbBefore.rows);

    // The kiosk quoted in 2024 with no PO: lost, expired.
    const kiosk = await t.db
      .selectFrom('tenders')
      .select(['status', 'lost_reason_code', 'last_activity_at', 'closed_at'])
      .where('title', '=', 'Old kiosk')
      .executeTakeFirstOrThrow();
    expect(kiosk).toMatchObject({ status: 'lost', lost_reason_code: 'expired' });
    expect(kiosk.closed_at!.getUTCFullYear()).toBe(2024);
    expect(kiosk.last_activity_at.toISOString().slice(0, 10)).toBe('2024-03-01');

    // The supplier PO is a live, closed purchase order on the project.
    const po = await t.db
      .selectFrom('purchase_orders')
      .select(['status', 'project_id', 'total'])
      .where('number', '=', 'SHA-21-07')
      .executeTakeFirstOrThrow();
    expect(po).toMatchObject({ status: 'closed', project_id: project.id });
    expect(Number(po.total)).toBe(10500);
    expect(
      run.purchase_orders.find((r: { number: string }) => r.number === 'SHA-22-06').issue,
    ).toMatch(/don't fit together/);
    // The USD one: at the rate on file, no UAE VAT, dated by the year in its number.
    const usd = await t.db
      .selectFrom('purchase_orders')
      .select(['order_date', 'fx_rate', 'vat_amount', 'total', 'total_base'])
      .where('number', '=', 'SHA-23-11')
      .executeTakeFirstOrThrow();
    expect(usd).toMatchObject({ fx_rate: '3.672500', vat_amount: '0.00', total: '1000.00' });
    expect(Number(usd.total_base)).toBe(3672.5);
    expect(String(usd.order_date)).toMatch(/2023-01-01|^Sun Jan 01 2023/);

    // The open quote has its workbook lines; the hand-typed price is kept.
    const q = await t.db
      .selectFrom('quotations')
      .select(['id', 'workbook_path', 'status'])
      .where('number', '=', 'SHA-QT-26-970')
      .executeTakeFirstOrThrow();
    expect(q.workbook_path).toBe('GL/SHA-QT-26-970.xlsx');
    const full = (await admin.get(`/quotations/${q.id}`).expect(200)).body;
    const lines = full.options[0].sections[0].lines;
    expect(lines.map((l: { model: string }) => l.model)).toEqual(['LED-P2', 'Install']);
    expect(lines[0]).toMatchObject({ unit_price_override: null, unit_price: '3700.00' });
    expect(Number(lines[1].unit_price_override)).toBe(999);
    expect(full.options[0]).toMatchObject({ price_basis: 'ex_works', net_total: '8399.00' });

    // Saved in Excel: the quote keeps the ERP's figures (QUO-1). The save
    // waits for a person, who compares it and imports it into a new draft
    // revision (the quote was sent).
    const sheets = t.app.get(QuoteSheetsService);
    const changed = structuredClone(sheetData);
    changed.excel_hash = 'h2';
    changed.options[0]!.lines[0]!.quantity = 3;
    changed.options[0]!.lines[0]!.total_aed = 11100;
    const sheet2 = await ins({
      document_type: 'costing_sheet',
      number: 'SHA-QT-26-970',
      project_ref: 'SHA-QT-26-970',
      revision: 1,
      data: changed,
    });
    const saved = { id: sheet2.id, data: changed, source_path: 'GL/SHA-QT-26-970.xlsx' };
    expect(await sheets.workbookSaved(t.companyId, 'SHA-QT-26-970', saved)).toMatch(
      /saved in Excel/,
    );
    const still = (await admin.get(`/quotations/${q.id}`).expect(200)).body;
    expect(still).toMatchObject({ status: q.status, revision: 0 });
    expect(still.options[0].net_total).toBe('8399.00');
    const diff = (await admin.get(`/quotations/${q.id}/sheet/edit`).expect(200)).body;
    expect(diff).toMatchObject({
      edit: { source: 'workbook', path: 'GL/SHA-QT-26-970.xlsx' },
      target: { kind: 'new_revision' },
      held: null,
    });
    expect(diff.options[0]).toMatchObject({ before_net: '8399.00', after_net: '12099.00' });
    const rev = (
      await admin
        .post(`/quotations/${q.id}/sheet/edit/import`)
        .send({ editId: diff.edit.id })
        .expect(201)
    ).body;
    expect(rev).toMatchObject({ revision: 1, status: 'draft' });
    expect(rev.options[0].net_total).toBe('12099.00');
    // The same save read again changes nothing.
    expect(await sheets.workbookSaved(t.companyId, 'SHA-QT-26-970', saved)).toBeNull();

    // Nothing left to do on a second run.
    const again = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(again.totals).toMatchObject({
      history_deals: 0,
      quotes_filled: 0,
      purchase_orders: 0,
      deals_close_dated: 0,
    });
    // The held quote kept its one line and its quoted total.
    const kept = await t.db
      .selectFrom('quotations as q')
      .innerJoin('quotation_options as o', 'o.quotation_id', 'q.id')
      .select(['q.workbook_path', 'o.net_total'])
      .where('q.number', '=', 'SHA-QT-25-980')
      .executeTakeFirstOrThrow();
    expect(kept).toMatchObject({ workbook_path: null, net_total: '9000.00' });

    // It is listed for review with the workbook's tabs; a person picks a tab.
    const review = (await admin.get('/quotations/workbook-review').expect(200)).body;
    const held = review.find((r: { number: string }) => r.number === 'SHA-QT-25-980');
    expect(held).toMatchObject({ quoted: '9000.00', placeholder: true });
    expect(held.tabs).toEqual([{ tab: 'QT-603', ex_works: '1790000.00', delivered: null }]);
    expect(held.reason).toMatch(/no tab matches/);
    const linked = (
      await admin.post(`/quotations/${held.id}/workbook-link`).send({ tab: 'QT-603' }).expect(201)
    ).body;
    expect(linked).toMatchObject({ workbook_path: 'GL/SHA-QT-25-980.xlsx' });
    expect(linked.options[0].net_total).toBe('1790000.00');
    // The accepted quote can only take a tab that matches its total.
    const acc = await t.db
      .selectFrom('quotations')
      .select('id')
      .where('number', '=', 'SHA-QT-25-961')
      .executeTakeFirstOrThrow();
    await ins({
      document_type: 'costing_sheet',
      number: 'SHA-QT-25-961',
      project_ref: 'SHA-QT-25-961',
      data: {
        options: [
          { tab: 'T1', lines: [{ model: 'Y', description: 'Y', quantity: 1, total_aed: 5 }] },
        ],
      },
    });
    await admin.post(`/quotations/${acc.id}/workbook-link`).send({ tab: 'T1' }).expect(409);
    await admin.post(`/quotations/${acc.id}/workbook-link`).send({ tab: null }).expect(201);
  });

  it('cleans up numbers by the year issued, applies matching receipts and parks demo data', async () => {
    const admin = await as(t, 'admin@test.local');
    // Numbers as an earlier go-live left them: this year's counter on older documents.
    const so = await t.db
      .selectFrom('sales_orders')
      .select(['id', 'number'])
      .where('quotation_number', '=', 'SHA-QT-21-401')
      .executeTakeFirstOrThrow();
    await t.db
      .updateTable('sales_orders')
      .set({ number: 'SO-2026-000003' })
      .where('id', '=', so.id)
      .execute();
    const rv = await t.db
      .selectFrom('payments')
      .select(['id', sql<string>`to_char(payment_date, 'YY')`.as('year')])
      .where('direction', '=', 'in')
      .where('notes', 'like', '%converted at go-live%')
      .orderBy('payment_date')
      .executeTakeFirstOrThrow();
    await t.db
      .updateTable('payments')
      .set({ number: 'RV-2099-000050' })
      .where('id', '=', rv.id)
      .execute();
    // A converted receipt that pays nothing, and the open invoice it matches.
    const inv = await t.db
      .selectFrom('customer_invoices')
      .selectAll()
      .where('status', 'in', ['posted', 'partially_paid'])
      .executeTakeFirst();
    let openInvoice: string | null = null;
    if (inv) {
      openInvoice = inv.id;
      const open = (Number(inv.total) - Number(inv.amount_paid)).toFixed(2);
      await t.db
        .insertInto('payments')
        .values({
          company_id: t.companyId,
          number: 'RV-TEST-1',
          direction: 'in',
          status: 'posted',
          party_type: 'customer',
          party_id: inv.customer_id,
          bank_account_id: (
            await t.db.selectFrom('bank_accounts').select('id').executeTakeFirstOrThrow()
          ).id,
          payment_date: '2026-03-01',
          currency: 'AED',
          amount: open,
          amount_base: open,
          allocated: '0',
          method: 'bank_transfer',
          notes: 'Received before the ERP; converted at go-live.',
        })
        .execute();
    }
    await admin.post('/customers').send({ name: 'DEMO 3.9', code: 'DEMO-39' });

    const dry = (await admin.post('/migration/cleanup').send({ dryRun: true }).expect(201)).body;
    expect(dry.totals.sales_orders_renumbered).toBeGreaterThanOrEqual(1);
    expect(
      (
        await t.db
          .selectFrom('sales_orders')
          .select('number')
          .where('id', '=', so.id)
          .executeTakeFirstOrThrow()
      ).number,
    ).toBe('SO-2026-000003');

    await admin.post('/migration/cleanup').send({ dryRun: false }).expect(201);
    const deal = await t.db
      .selectFrom('tenders')
      .select('deal_no')
      .where('title', '=', 'Old stadium')
      .executeTakeFirstOrThrow();
    expect(
      (
        await t.db
          .selectFrom('sales_orders')
          .select('number')
          .where('id', '=', so.id)
          .executeTakeFirstOrThrow()
      ).number,
    ).toBe(`SHA-SO-21-${deal.deal_no}-001`);
    const rvAfter = await t.db
      .selectFrom('payments')
      .select('number')
      .where('id', '=', rv.id)
      .executeTakeFirstOrThrow();
    expect(rvAfter.number).toMatch(new RegExp(`^RV-${rv.year}-\\d{4}$`));
    expect(openInvoice).not.toBeNull();
    if (openInvoice) {
      const paid = await t.db
        .selectFrom('customer_invoices')
        .select(['status'])
        .where('id', '=', openInvoice)
        .executeTakeFirstOrThrow();
      expect(paid.status).toBe('paid');
    }
    // Ageing: the buckets and the unapplied money add up to the total.
    const ar = (await admin.get('/finance/reports/aging/ar').expect(200)).body;
    const sum = ['current', '1_30', '31_60', '61_90', 'over_90', 'unapplied'].reduce(
      (a, k) => a + Number(ar.totals[k] ?? 0),
      0,
    );
    expect(sum).toBeCloseTo(Number(ar.totals.total), 2);
    // A report asked for without its dates says so, rather than failing.
    await admin.get('/service/reports/sla').expect(400);
    // A second run finds nothing left to do.
    const again = (await admin.post('/migration/cleanup').send({ dryRun: false }).expect(201)).body;
    expect(again.totals).toMatchObject({
      sales_orders_renumbered: 0,
      receipts_renumbered: 0,
      receipts_applied: 0,
    });
  });

  it('lines receivables up with the receivables sheet, with the ledger following', async () => {
    const admin = await as(t, 'admin@test.local');
    const inv = await t.db
      .selectFrom('customer_invoices')
      .selectAll()
      .where('status', 'in', ['posted', 'partially_paid'])
      .executeTakeFirst();
    const bank = await t.db.selectFrom('bank_accounts').select('id').executeTakeFirstOrThrow();
    const c = (await admin.post('/customers').send({ name: 'Sigma Media' }).expect(201)).body
      .id as string;
    await t.db
      .insertInto('payments')
      .values({
        company_id: t.companyId,
        number: 'RV-TEST-2',
        direction: 'in',
        status: 'posted',
        party_type: 'customer',
        party_id: c,
        bank_account_id: bank.id,
        payment_date: '2026-05-01',
        currency: 'AED',
        amount: '1000.00',
        amount_base: '1000.00',
        allocated: '0',
        method: 'bank_transfer',
        notes: 'Received before the ERP; converted at go-live.',
      })
      .execute();
    const body = {
      asOf: '2026-11-30',
      settle: inv ? [{ invoice: inv.number, reason: 'paid per the sheet' }] : [],
      cleared: [{ receipt: 'RV-TEST-2', reason: 'paid an invoice never brought in' }],
      moves: [{ invoice: 'NO-SUCH-INVOICE', toOrder: 'NO-SUCH-ORDER' }],
    };
    const dry = (
      await admin
        .post('/migration/receivables-align')
        .send({ ...body, dryRun: true })
        .expect(201)
    ).body;
    expect(dry.totals).toMatchObject({ receipts_cleared: 1, skipped: 1 });
    const run = (
      await admin
        .post('/migration/receivables-align')
        .send({ ...body, dryRun: false })
        .expect(201)
    ).body;
    expect(run.journal).toBeTruthy();
    if (inv)
      expect(
        (
          await t.db
            .selectFrom('customer_invoices')
            .select('status')
            .where('id', '=', inv.id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe('paid');
    // The ledger stays balanced and receivables equal open invoices less unapplied money.
    const tb = (await admin.get('/finance/reports/trial-balance?asOf=2026-12-31').expect(200)).body;
    const dr = tb.rows.reduce((a: number, r: { debit: string }) => a + Number(r.debit), 0);
    const cr = tb.rows.reduce((a: number, r: { credit: string }) => a + Number(r.credit), 0);
    expect(dr).toBeCloseTo(cr, 2);
    // A second run changes nothing.
    const again = (
      await admin
        .post('/migration/receivables-align')
        .send({ ...body, dryRun: false })
        .expect(201)
    ).body;
    expect(again.totals).toMatchObject({ invoices_settled: 0, receipts_cleared: 0 });
  });

  it('gives every quote its workbook lines, the quoted price kept, and itemises won orders', async () => {
    const admin = await as(t, 'admin@test.local');
    const delta = (await admin.post('/customers').send({ name: 'Delta Fitouts' }).expect(201)).body
      .id as string;
    const ins = (v: Record<string, unknown>) =>
      t.db
        .insertInto('legacy_documents')
        .values({
          company_id: t.companyId,
          source_path: `GL/${String(v.number)}.${v.document_type === 'costing_sheet' ? 'xlsx' : 'pdf'}`,
          ...(v as { document_type: 'quotation'; number: string }),
          data: JSON.stringify(v.data ?? {}),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    await t.db
      .insertInto('products')
      .values({ company_id: t.companyId, sku: 'LAWN P1', name: 'LawnLED P1 cabinet' })
      .execute();
    const tab = (name: string, lines: [string, number, number][]) => ({
      tab: name,
      lines: lines.map(([model, quantity, total]) => ({
        model,
        description: `${model} supply`,
        quantity,
        total_aed: total,
      })),
    });
    // Lost: the one-line quote held the total with VAT (10,500) of a 10,000 workbook.
    await ins({
      document_type: 'quotation',
      number: 'SHA-QT-24-501',
      project_ref: 'SHA-QT-24-501',
      customer_id: delta,
      document_date: '2024-05-01',
      net_amount: '10500.00',
    });
    await admin
      .post('/tenders')
      .send({
        title: 'Mall atrium',
        bids: [
          {
            customerId: delta,
            legacyQuoteNumber: 'SHA-QT-24-501',
            value: '10500.00',
            bidDate: '2024-05-01',
          },
        ],
      })
      .expect(201);
    await ins({
      document_type: 'costing_sheet',
      number: 'SHA-QT-24-501',
      data: {
        options: [
          tab('QT-501', [
            ['LAWN-P1', 2, 8000],
            ['Mount', 1, 2000],
          ]),
        ],
      },
    });
    // Won: quoted at 9,500, the workbook says 10,000 (a discount given on the PDF).
    await ins({
      document_type: 'quotation',
      number: 'SHA-QT-24-502',
      project_ref: 'SHA-QT-24-502',
      customer_id: delta,
      document_date: '2024-06-01',
      net_amount: '9500.00',
    });
    await ins({
      document_type: 'customer_invoice',
      number: 'SHA-INV-24-090',
      project_ref: 'SHA-QT-24-502',
      customer_id: delta,
      document_date: '2024-08-01',
      // Ordered and invoiced 20 above the quote.
      net_amount: '9520.00',
      total_amount: '9996.00',
    });
    await admin
      .post('/tenders')
      .send({
        title: 'Clinic wall',
        bids: [
          {
            customerId: delta,
            legacyQuoteNumber: 'SHA-QT-24-502',
            value: '9500.00',
            bidDate: '2024-06-01',
          },
        ],
      })
      .expect(201);
    await ins({
      document_type: 'costing_sheet',
      number: 'SHA-QT-24-502',
      data: {
        options: [
          tab('QT-502', [
            ['LAWN-P1', 1, 6000],
            ['Cable', 4, 4000],
          ]),
        ],
      },
    });

    const run = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(run.totals).toMatchObject({ quotes_filled_to_check: 2, orders_itemised: 1 });
    expect(run.totals.quote_lines_with_product).toBeGreaterThanOrEqual(2);

    const quote = async (number: string) => {
      const row = await t.db
        .selectFrom('quotations')
        .select('id')
        .where('number', '=', number)
        .where('status', '!=', 'superseded')
        .executeTakeFirstOrThrow();
      return (await admin.get(`/quotations/${row.id}`).expect(200)).body;
    };
    // VAT taken out: the quote's net is the workbook's, its lines linked to the catalogue.
    const lost = await quote('SHA-QT-24-501');
    expect(lost.options[0].net_total).toBe('10000.00');
    expect(lost.lines_review).toMatch(/total with VAT; net corrected to 10000.00/);
    const l0 = lost.options[0].sections[0].lines[0];
    expect(l0).toMatchObject({ model: 'LAWN-P1', product_sku: 'LAWN P1' });

    // The won quote keeps 9,500, the gap shown as its discount; the order lists the items.
    const won = await quote('SHA-QT-24-502');
    expect(won.status).toBe('accepted');
    expect(won.options[0]).toMatchObject({ net_total: '9500.00', discount_pct: '5.0000' });
    expect(won.lines_review).toMatch(/shown as a discount/);
    const so = await t.db
      .selectFrom('sales_orders')
      .select(['id', 'net_total', 'subtotal', 'discount_amount'])
      .where('quotation_id', '=', won.id)
      .executeTakeFirstOrThrow();
    expect(so).toMatchObject({
      net_total: '9520.00',
      subtotal: '10020.00',
      discount_amount: '500.00',
    });
    const soLines = await t.db
      .selectFrom('sales_order_lines')
      .select(['model', 'quantity', 'invoiced_qty', 'product_id'])
      .where('sales_order_id', '=', so.id)
      .orderBy('line_no')
      .execute();
    expect(soLines.map((l) => l.model)).toEqual(['LAWN-P1', 'Cable', null]);
    expect(soLines[1]).toMatchObject({ quantity: '4.0000', invoiced_qty: '4.0000' });
    expect(soLines[0].product_id).not.toBeNull();

    // Accepted: prices are locked, but a line's model and wording can be corrected,
    // and the order follows.
    const cable = won.options[0].sections[0].lines[1];
    await admin.put(`/quotations/${won.id}`).send({ projectName: 'X' }).expect(409);
    const fixed = (
      await admin
        .patch(`/quotations/${won.id}/lines/${cable.id}`)
        .send({ model: 'CAB-4', description: 'Cat6 cabling' })
        .expect(200)
    ).body;
    expect(fixed.options[0].sections[0].lines[1]).toMatchObject({
      model: 'CAB-4',
      description: 'Cat6 cabling',
      line_total: cable.line_total,
    });
    expect(fixed.options[0].net_total).toBe('9500.00');
    const soCable = await t.db
      .selectFrom('sales_order_lines')
      .select(['model', 'description'])
      .where('sales_order_id', '=', so.id)
      .where('line_no', '=', 20)
      .executeTakeFirstOrThrow();
    expect(soCable).toEqual({ model: 'CAB-4', description: 'Cat6 cabling' });

    // Checked by a person: off the list.
    const checked = (await admin.post(`/quotations/${won.id}/lines-checked`).expect(201)).body;
    expect(checked.lines_checked_at).not.toBeNull();

    // Nothing left to do on a second run.
    const again = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(again.totals).toMatchObject({ quotes_filled: 0, orders_itemised: 0 });
  });

  it('gives quotes with no workbook the items of their archived quote PDF', async () => {
    const admin = await as(t, 'admin@test.local');
    const omega = (await admin.post('/customers').send({ name: 'Omega Signs' }).expect(201)).body
      .id as string;
    const text = readFileSync(join(__dirname, 'fixtures/quote-sabha.table.txt'), 'utf8');
    const live = t.app.get(LiveDealsService);
    const read = jest
      .spyOn(live, 'readPdfText')
      .mockImplementation(async (path: string) => (/26-65[34]/.test(path) ? text : null));
    const deal = async (number: string, value: string, title: string) => {
      await t.db
        .insertInto('legacy_documents')
        .values({
          company_id: t.companyId,
          document_type: 'quotation',
          number,
          project_ref: number,
          customer_id: omega,
          document_date: '2026-06-12',
          net_amount: value,
          source_path: `GL/${number}.pdf`,
          data: JSON.stringify({}),
        })
        .execute();
      await admin
        .post('/tenders')
        .send({
          title,
          bids: [{ customerId: omega, legacyQuoteNumber: number, value, bidDate: '2026-06-12' }],
        })
        .expect(201);
    };
    // The PDF's items total what was quoted; and one recorded at a tenth of the PDF.
    await deal('SHA-QT-26-653', '270598.81', 'Al Ain video wall');
    await deal('SHA-QT-26-654', '27059.88', 'Al Ain video wall (copy)');
    await admin
      .post('/tenders/go-live')
      .send({ from: '2026-01-01', cutover: '2026-11-30', dryRun: false })
      .expect(201);

    const run = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(run.totals).toMatchObject({ quotes_from_pdf: 2, quotes_from_pdf_priced: 1 });
    const quote = async (number: string) => {
      const row = await t.db
        .selectFrom('quotations')
        .select('id')
        .where('number', '=', number)
        .where('status', '!=', 'superseded')
        .executeTakeFirstOrThrow();
      return (await admin.get(`/quotations/${row.id}`).expect(200)).body;
    };
    const priced = await quote('SHA-QT-26-653');
    // As printed: 30 cabinets at 6,519.9603 make the 195,598.81 on the PDF.
    expect(priced.options[0].net_total).toBe('270598.81');
    expect(priced.options[0].sections.map((s: { title: string }) => s.title)).toEqual([
      'Al Ain Outdoor Video Wall',
      'Mounting Steel Structure Works & Electrical Works',
    ]);
    expect(priced.options[0].sections[0].lines[0]).toMatchObject({
      model: 'LawnLED-P7.8-OUT-A-M',
      quantity: '30.0000',
    });
    expect(priced.lines_review).toMatch(/items read from the archived quote PDF/);

    const unpriced = await quote('SHA-QT-26-654');
    expect(unpriced.options[0].net_total).toBe('27059.88');
    const lines = unpriced.options[0].sections.flatMap(
      (s: { lines: { description: string; line_total: string }[] }) => s.lines,
    );
    expect(lines).toHaveLength(9);
    expect(lines.at(-1)).toMatchObject({ description: 'Price as quoted', line_total: '27059.88' });
    expect(unpriced.lines_review).toMatch(/PDF totals 270598.81 .* records 27059.88/);

    // No line anywhere says it is a stand-in; the ones left are flagged instead.
    const said = await t.db
      .selectFrom('quotation_lines')
      .select('id')
      .where('description', 'like', '%as quoted before the ERP%')
      .execute();
    expect(said).toHaveLength(0);
    const left = await t.db
      .selectFrom('quotations as q')
      .innerJoin('quotation_options as o', 'o.quotation_id', 'q.id')
      .innerJoin('quotation_sections as s', 's.option_id', 'o.id')
      .innerJoin('quotation_lines as l', 'l.section_id', 's.id')
      .select(['q.number', 'q.lines_review'])
      .where('l.stand_in', '=', true)
      .where('q.status', 'not in', ['superseded', 'cancelled'])
      .execute();
    expect(left.length).toBeGreaterThan(0);
    for (const q of left) expect(q.lines_review).toBeTruthy();

    const again = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(again.totals).toMatchObject({ quotes_from_pdf: 0 });

    // Lines read by an earlier reading of the PDF, not yet checked, are read again.
    await t.db
      .updateTable('quotation_options')
      .set({ pdf_read: 1 })
      .where('id', '=', priced.options[0].id)
      .execute();
    const reread = (await admin.post('/migration/live-deals').send({ dryRun: false }).expect(201))
      .body;
    expect(reread.totals).toMatchObject({ quotes_from_pdf: 1 });
    const read2 = await quote('SHA-QT-26-653');
    expect(read2.options[0].net_total).toBe('270598.81');
    expect(read2.lines_review.match(/items read from the archived quote PDF/g)).toHaveLength(1);
    // Read again at a net given for it (one an earlier reading moved).
    await t.db
      .updateTable('quotation_options')
      .set({ pdf_read: 1 })
      .where('id', '=', priced.options[0].id)
      .execute();
    await admin
      .post('/migration/live-deals')
      .send({
        dryRun: false,
        quotedNets: [{ quote: 'SHA-QT-26-653', option: priced.options[0].name, net: '270600.00' }],
      })
      .expect(201);
    expect((await quote('SHA-QT-26-653')).options[0].net_total).toBe('270600.00');
    read.mockRestore();
  });

  it('needs the migration load permission', async () => {
    await createUser(t, 'golive-sales@test.local', ['sales_engineer']);
    const sales = await as(t, 'golive-sales@test.local');
    await sales.post('/tenders/go-live').send({ from: '2025-01-01', dryRun: true }).expect(403);
  });
});
