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
            value: '5000.00',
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
  });

  it('needs the migration load permission', async () => {
    await createUser(t, 'golive-sales@test.local', ['sales_engineer']);
    const sales = await as(t, 'golive-sales@test.local');
    await sales.post('/tenders/go-live').send({ from: '2025-01-01', dryRun: true }).expect(403);
  });
});
