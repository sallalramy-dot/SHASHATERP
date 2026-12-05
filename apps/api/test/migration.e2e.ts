import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Data migration: a batch extracted from pre-ERP files is staged, reviewed
 * record by record and loaded. Master data matches existing parties by TRN,
 * history lands in the read-only legacy archive linked to its party, and a
 * failure on one record does not stop the others.
 */
describe('data migration (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const FINANCE = 'finance@test.local';
  const SALES = 'sales@test.local';
  let batchId: string;
  const byRef = new Map<string, { id: string; status: string }>();

  const batch = {
    name: 'Dry run 1',
    source: 'OneDrive / pre-sales orders',
    extractor: 'shashat-extract 0.1',
    records: [
      {
        recordType: 'customer',
        reference: 'Gulf Signs LLC',
        data: { name: 'Gulf Signs LLC', trn: '100000000000011', address: 'Abu Dhabi' },
        sourcePath: 'P-IN/Invoices/SHA-INV-25-901.pdf',
        confidence: 0.9,
      },
      {
        recordType: 'customer',
        reference: 'Existing Trading',
        data: { name: 'Existing Trading Co', trn: '100000000000022' },
        sourcePath: 'P-IN/PO 25/PO-1.pdf',
        confidence: 0.9,
      },
      {
        recordType: 'supplier',
        reference: 'Panel Maker Ltd',
        data: { name: 'Panel Maker Ltd', country: 'HK', currency: 'USD' },
        sourcePath: "P-OUT/PO's/SHA-25-16/PO.pdf",
        confidence: 0.9,
      },
      {
        recordType: 'customer_invoice',
        reference: 'SHA-INV-25-901',
        data: {
          number: 'SHA-INV-25-901',
          date: '2025-11-19',
          customer: 'Gulf Signs LLC',
          customer_trn: '100000000000011',
          project_id: 'SHA-25-901',
          quotation: 'SHA-QT-25-901',
          net: '80000.00',
          vat: '4000.00',
          total: '84000.00',
        },
        sourcePath: 'P-IN/Invoices/SHA-INV-25-901.pdf',
        confidence: 0.95,
      },
      {
        recordType: 'customer_invoice',
        reference: 'SHA-INV-25-902',
        data: {
          number: 'SHA-INV-25-902',
          customer: 'Existing Trading Co',
          customer_trn: '100000000000022',
          net: '1000',
          vat: '50',
          total: '1050',
        },
        sourcePath: 'P-IN/Invoices/SHA-INV-25-902.pdf',
        confidence: 0.7,
        flags: ['Invoice date not found'],
      },
      {
        recordType: 'supplier_po',
        reference: 'SHA-25-016',
        data: {
          number: 'SHA-25-016',
          supplier: 'Panel Maker Ltd',
          currency: 'USD',
          total: '1,234.50',
        },
        sourcePath: "P-OUT/PO's/SHA-25-16/PO.pdf",
        confidence: 0.75,
      },
      {
        recordType: 'quotation',
        reference: 'SHA-QT-25-901',
        data: { number: 'SHA-QT-25-901', customer: 'Gulf Signs', date: '19/11/2025' },
        sourcePath: 'Inquires/SHA-QT-25-901/QT.pdf',
        confidence: 0.6,
      },
    ],
  };

  beforeAll(async () => {
    // The original files, as in the synced OneDrive folder.
    const root = mkdtempSync(join(tmpdir(), 'shashat-source-'));
    mkdirSync(join(root, 'P-IN/Invoices'), { recursive: true });
    writeFileSync(join(root, 'P-IN/Invoices/SHA-INV-25-901.pdf'), '%PDF-1.4 original invoice');
    // The inquiry folder of SHA-QT-25-901, and a completion certificate filed elsewhere.
    mkdirSync(join(root, 'Inquires/SHA-QT-25-901 Gulf Signs LED/Delivery'), { recursive: true });
    writeFileSync(join(root, 'Inquires/SHA-QT-25-901 Gulf Signs LED/QT-901 Quote.xlsx'), 'xlsx');
    writeFileSync(
      join(root, 'Inquires/SHA-QT-25-901 Gulf Signs LED/Delivery/SHA-DN-2025-901.pdf'),
      'dn',
    );
    writeFileSync(join(root, 'Inquires/SHA-QT-25-901 Gulf Signs LED/Site photo.jpg'), 'jpg');
    writeFileSync(join(root, 'P-IN/Invoices/SHA-CC-25-901.pdf'), 'cc');
    writeFileSync(join(root, 'P-IN/Invoices/SHA-CC-25-902.pdf'), 'other project');
    process.env.MIGRATION_SOURCE_ROOT = root;
    t = await setup();
    await createUser(t, FINANCE, ['finance_manager']);
    await createUser(t, SALES, ['sales_engineer']);
    const admin = await as(t, ADMIN);
    await admin
      .post('/customers')
      .send({ code: 'EXIST', name: 'Existing Trading', vatTrn: '100000000000022' })
      .expect(201);
  });
  afterAll(() => teardown(t));

  it('stages a batch for users who may load, and hides it from others', async () => {
    await (await as(t, FINANCE)).post('/migration/batches').send(batch).expect(403);
    const res = await (await as(t, ADMIN)).post('/migration/batches').send(batch).expect(201);
    batchId = res.body.id;
    expect(res.body.records).toBe(7);
    await (await as(t, SALES)).get('/migration/batches').expect(403);
    const list = await (
      await as(t, FINANCE)
    )
      .get(`/migration/batches/${batchId}/records`)
      .expect(200);
    expect(list.body).toHaveLength(7);
    for (const r of list.body) byRef.set(r.reference, r);
    const flagged = await (
      await as(t, FINANCE)
    )
      .get(`/migration/batches/${batchId}/records?flagged=true`)
      .expect(200);
    expect(flagged.body.map((r: { reference: string }) => r.reference)).toEqual(['SHA-INV-25-902']);
  });

  it('needs a note to approve a flagged record or to reject one', async () => {
    const fin = await as(t, FINANCE);
    const flagged = byRef.get('SHA-INV-25-902')!.id;
    await fin
      .post(`/migration/records/${flagged}/review`)
      .send({ decision: 'approve' })
      .expect(400);
    const ok = await fin
      .post(`/migration/records/${flagged}/review`)
      .send({ decision: 'approve', note: 'Date is on page 2', data: { date: '2025-11-20' } })
      .expect(201);
    expect(ok.body.status).toBe('approved');
    expect(ok.body.data.date).toBe('2025-11-20');
    expect(ok.body.data.total).toBe('1050');

    const quote = byRef.get('SHA-QT-25-901')!.id;
    await fin.post(`/migration/records/${quote}/review`).send({ decision: 'reject' }).expect(400);

    for (const ref of [
      'Gulf Signs LLC',
      'Existing Trading',
      'Panel Maker Ltd',
      'SHA-INV-25-901',
      'SHA-25-016',
      'SHA-QT-25-901',
    ])
      await fin
        .post(`/migration/records/${byRef.get(ref)!.id}/review`)
        .send({ decision: 'approve' })
        .expect(201);
  });

  it('loads approved records: parties first, history into the archive', async () => {
    await (await as(t, FINANCE)).post(`/migration/batches/${batchId}/load`).expect(403);
    const admin = await as(t, ADMIN);
    const res = await admin.post(`/migration/batches/${batchId}/load`).expect(201);
    // 2 new parties + 1 matched by TRN + 3 documents; the quotation fails on its date.
    expect(res.body).toMatchObject({ loaded: 5, linked: 1, failed: 1 });
    expect(res.body.errors[0].error).toMatch(/YYYY-MM-DD/);

    const customers = await admin.get('/customers?search=Gulf').expect(200);
    expect(customers.body).toHaveLength(1);
    expect(customers.body[0].vat_trn).toBe('100000000000011');
    expect(customers.body[0].notes).toMatch(/Migrated from P-IN/);
    const existing = await admin.get('/customers?search=Existing').expect(200);
    expect(existing.body).toHaveLength(1);

    const legacy = await admin.get('/migration/legacy-documents?type=customer_invoice').expect(200);
    expect(legacy.body).toHaveLength(2);
    const inv = legacy.body.find((d: { number: string }) => d.number === 'SHA-INV-25-901');
    expect(inv.customer_name).toBe('Gulf Signs LLC');
    expect(inv.total_amount).toBe('84000.00');
    expect(inv.source_path).toBe('P-IN/Invoices/SHA-INV-25-901.pdf');
    const inv2 = legacy.body.find((d: { number: string }) => d.number === 'SHA-INV-25-902');
    expect(inv2.customer_name).toBe('Existing Trading');
    const po = await admin.get('/migration/legacy-documents?type=supplier_po').expect(200);
    expect(po.body[0].supplier_name).toBe('Panel Maker Ltd');
    expect(po.body[0].total_amount).toBe('1234.50');

    const b = await admin.get(`/migration/batches/${batchId}`).expect(200);
    expect(b.body.status).toBe('staged');
    expect(b.body.counts).toMatchObject({ loaded: 6, failed: 1 });
  });

  it('retries a fixed record, and the batch closes when nothing is left', async () => {
    const admin = await as(t, ADMIN);
    const quote = byRef.get('SHA-QT-25-901')!.id;
    await (
      await as(t, FINANCE)
    )
      .post(`/migration/records/${quote}/review`)
      .send({ decision: 'approve', data: { date: '2025-11-19' } })
      .expect(201);
    const res = await admin.post(`/migration/batches/${batchId}/load`).expect(201);
    expect(res.body).toMatchObject({ loaded: 1, failed: 0 });
    const b = await admin.get(`/migration/batches/${batchId}`).expect(200);
    expect(b.body.status).toBe('loaded');
    // No TRN on the quote: matched by name, ignoring the LLC suffix.
    const quotes = await admin.get('/migration/legacy-documents?type=quotation').expect(200);
    expect(quotes.body[0].customer_name).toBe('Gulf Signs LLC');
    // The invoice is linked to its quote, so the project search finds both.
    const project = await admin.get('/migration/legacy-documents?search=SHA-QT-25-901').expect(200);
    expect(project.body.map((d: { number: string }) => d.number).sort()).toEqual([
      'SHA-INV-25-901',
      'SHA-QT-25-901',
    ]);
    expect(quotes.body[0].project_ref).toBe('SHA-QT-25-901');
    // The main screens show legacy documents to whoever may read that kind of document.
    const sales = await as(t, SALES);
    const seen = await sales.get('/migration/history').expect(200);
    expect(seen.body.map((d: { document_type: string }) => d.document_type)).toEqual(['quotation']);
    await sales.get('/migration/history?type=customer_invoice').expect(403);
    const mine = await admin.get('/migration/history?search=SHA-25-901').expect(200);
    // The original file opens from the source folder, for readers of that document type.
    const invId = mine.body[0].id;
    const file = await admin.get(`/migration/history/${invId}/file`).expect(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.body.toString()).toBe('%PDF-1.4 original invoice');
    await sales.get(`/migration/history/${invId}/file`).expect(403);
    // A live project's code (SHA-25-901) finds the invoice that printed it.
    expect(mine.body.map((d: { number: string }) => d.number)).toEqual(['SHA-INV-25-901']);
    await admin.post(`/migration/batches/${batchId}/discard`).expect(409);
    const loaded = byRef.get('SHA-INV-25-901')!.id;
    await (
      await as(t, FINANCE)
    )
      .post(`/migration/records/${loaded}/review`)
      .send({ decision: 'reject', note: 'too late' })
      .expect(409);
  });

  it('rejects a duplicate number, archives a revision, and keeps the archive read-only', async () => {
    const admin = await as(t, ADMIN);
    const again = await admin
      .post('/migration/batches')
      .send({ ...batch, name: 'Again', records: [batch.records[3]] })
      .expect(201);
    const recs = await admin.get(`/migration/batches/${again.body.id}/records`).expect(200);
    await admin
      .post(`/migration/records/${recs.body[0].id}/review`)
      .send({ decision: 'approve' })
      .expect(201);
    const res = await admin.post(`/migration/batches/${again.body.id}/load`).expect(201);
    expect(res.body.failed).toBe(1);
    expect(res.body.errors[0].error).toMatch(/already in the legacy archive/);
    await admin.post(`/migration/batches/${again.body.id}/discard`).expect(201);

    // A revised file (delta run marks it `supersedes`) is archived as revision 1.
    const rev = batch.records[3];
    const revised = await admin
      .post('/migration/batches')
      .send({
        ...batch,
        name: 'Delta',
        records: [{ ...rev, data: { ...rev.data, total: '90000.00', supersedes: true } }],
      })
      .expect(201);
    const rrecs = await admin.get(`/migration/batches/${revised.body.id}/records`).expect(200);
    await admin
      .post(`/migration/records/${rrecs.body[0].id}/review`)
      .send({ decision: 'approve' })
      .expect(201);
    const rres = await admin.post(`/migration/batches/${revised.body.id}/load`).expect(201);
    expect(rres.body).toMatchObject({ loaded: 1, failed: 0 });
    const inv = (
      await admin.get('/migration/legacy-documents?type=customer_invoice').expect(200)
    ).body.filter((d: { number: string }) => d.number === 'SHA-INV-25-901');
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ revision: 1, total_amount: '90000.00' });

    await expect(sql`UPDATE legacy_documents SET total_amount = 1`.execute(t.db)).rejects.toThrow(
      /read-only/,
    );
    const audit = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('action', 'like', 'migration.%')
      .execute();
    expect(new Set(audit.map((a) => a.action))).toEqual(
      new Set([
        'migration.batch_staged',
        'migration.record_approved',
        'migration.batch_loaded',
        'migration.legacy_document_loaded',
        'migration.legacy_document_revised',
        'migration.batch_discarded',
      ]),
    );
  });

  it('archives a costing sheet under its quote, visible only with costing access', async () => {
    const admin = await as(t, ADMIN);
    const staged = await admin
      .post('/migration/batches')
      .send({
        name: 'Costing sheets',
        source: 'OneDrive / inquiries',
        records: [
          {
            recordType: 'costing_sheet',
            reference: 'SHA-QT-25-901',
            data: {
              number: 'SHA-QT-25-901',
              quotation: 'SHA-QT-25-901',
              customer: 'Gulf Signs LLC',
              currency: 'AED',
              net: '74439.77',
              gross_margin: 0.54,
              options: [
                {
                  tab: 'QT-901',
                  total_cost: 13998.4,
                  total_price: 30425.89,
                  lines: [{ model: 'LED-P1.8', quantity: 1, unit_cost: 9090.34, margin: 0.55 }],
                },
              ],
            },
            sourcePath: 'Inquires/SHA-QT-25-901 Gulf/QT-901 Quote.xlsx',
            confidence: 0.9,
          },
        ],
      })
      .expect(201);
    const recs = await admin.get(`/migration/batches/${staged.body.id}/records`).expect(200);
    await admin
      .post(`/migration/records/${recs.body[0].id}/review`)
      .send({ decision: 'approve' })
      .expect(201);
    await admin.post(`/migration/batches/${staged.body.id}/load`).expect(201);
    const sheets = await admin
      .get('/migration/history?type=quotation,costing_sheet&search=SHA-QT-25-901')
      .expect(200);
    const types = sheets.body.map((d: { document_type: string }) => d.document_type).sort();
    expect(types).toEqual(['costing_sheet', 'quotation']);
    const sheet = sheets.body.find(
      (d: { document_type: string }) => d.document_type === 'costing_sheet',
    );
    expect(sheet.project_ref).toBe('SHA-QT-25-901');
    expect(sheet.data.options[0].lines[0].model).toBe('LED-P1.8');
  });

  it('opens a legacy document with its project, and sums history by year', async () => {
    const admin = await as(t, ADMIN);
    const [quote] = (
      await admin.get('/migration/history?type=quotation&search=SHA-QT-25-901').expect(200)
    ).body;
    const page = await admin.get(`/migration/history/${quote.id}`).expect(200);
    expect(page.body.number).toBe('SHA-QT-25-901');
    expect(page.body.related.map((d: { document_type: string }) => d.document_type)).toContain(
      'costing_sheet',
    );
    const summary = await admin.get('/migration/history/summary').expect(200);
    const quoted = summary.body.filter((r: { type: string }) => r.type === 'quotation');
    expect(quoted.reduce((n: number, r: { count: number }) => n + r.count, 0)).toBeGreaterThan(0);
  });

  it('lists leads by outcome, and edits a quote outcome and its costing as new revisions', async () => {
    const admin = await as(t, ADMIN);
    const leads = (await admin.get('/migration/history/leads').expect(200)).body;
    const lead = leads.find((l: { number: string }) => l.number === 'SHA-QT-25-901');
    expect(['won', 'active', 'lost']).toContain(lead.outcome);

    const edited = await admin
      .post(`/migration/history/${lead.id}/revise`)
      .send({ outcome: 'won', outcomeNote: 'PO by email' })
      .expect(201);
    expect(edited.body.revision).toBeGreaterThan(0);
    // Editing an older revision is refused.
    await admin.post(`/migration/history/${lead.id}/revise`).send({ outcome: 'lost' }).expect(409);
    const after = (await admin.get('/migration/history/leads').expect(200)).body.find(
      (l: { number: string }) => l.number === 'SHA-QT-25-901',
    );
    expect(after).toMatchObject({ id: edited.body.id, outcome: 'won', basis: 'set by hand' });

    const [sheet] = (
      await admin.get('/migration/history?type=costing_sheet&search=SHA-QT-25-901').expect(200)
    ).body;
    const options = sheet.data.options;
    options[0].usd_rate = 3.685;
    options[0].lines[0] = {
      ...options[0].lines[0],
      quantity: 2,
      unit_cost: 1000,
      supplier_discount: 0.1,
      shipping_pct: 0.2,
      margin: 0.5,
    };
    const rev = await admin
      .post(`/migration/history/${sheet.id}/revise`)
      .send({ options, note: 'two panels' })
      .expect(201);
    const page = (await admin.get(`/migration/history/${rev.body.id}`).expect(200)).body;
    const line = page.data.options[0].lines[0];
    expect(line.unit_price_exworks).toBe(1800); // 1000 x 0.9 / 0.5
    expect(line.total_price_delivered).toBe(4320); // x 1.2 x 2
    expect(line.total_aed).toBeCloseTo(13266, 2);
    expect(page.data.edit_note).toBe('two panels');
    // A line costed in another currency: AED from that currency's rate; no rate is flagged.
    const opts2 = page.data.options;
    opts2[0].lines[0] = { ...opts2[0].lines[0], cost_currency: 'EUR' };
    const noRate = await admin
      .post(`/migration/history/${rev.body.id}/revise`)
      .send({ options: opts2 })
      .expect(201);
    const p2 = (await admin.get(`/migration/history/${noRate.body.id}`).expect(200)).body;
    expect(p2.data.options[0].lines[0].currency_issue).toMatch(/No rate to AED for EUR/);
    expect(p2.data.options[0].lines[0].total_aed).toBeUndefined();
    p2.data.options[0].fx = { EUR: 4 };
    const withRate = await admin
      .post(`/migration/history/${noRate.body.id}/revise`)
      .send({ options: p2.data.options })
      .expect(201);
    const p3 = (await admin.get(`/migration/history/${withRate.body.id}`).expect(200)).body;
    expect(p3.data.options[0].lines[0].total_aed).toBeCloseTo(14400, 2); // 1800 x 2 x 4
    expect(p3.data.options[0].lines[0].currency_issue).toBeUndefined();

    const sales = await as(t, SALES);
    await sales.post(`/migration/history/${withRate.body.id}/revise`).send({ options }).expect(403);
  });

  it('marks a legacy document cancelled or removes it from the lists, keeping it on record', async () => {
    const admin = await as(t, ADMIN);
    const [inv] = (
      await admin.get('/migration/history?type=customer_invoice&search=SHA-INV-25-901').expect(200)
    ).body;
    const count = async () =>
      (await admin.get('/migration/history/summary').expect(200)).body
        .filter((r: { type: string }) => r.type === 'customer_invoice')
        .reduce((n: number, r: { count: number }) => n + r.count, 0);
    const before = await count();
    const c = await admin
      .post(`/migration/history/${inv.id}/revise`)
      .send({ cancelled: true, note: 'cancelled by customer' })
      .expect(201);
    expect(await count()).toBe(before - 1);
    await admin.post(`/migration/history/${c.body.id}/revise`).send({ voided: true }).expect(201);
    const listed = (
      await admin.get('/migration/history?type=customer_invoice&search=SHA-INV-25-901').expect(200)
    ).body;
    expect(listed).toHaveLength(0);
    const archive = (
      await admin.get('/migration/legacy-documents?search=SHA-INV-25-901').expect(200)
    ).body;
    expect(archive.length).toBeGreaterThan(0);
  });

  it('merges a duplicate customer, moving its pre-ERP documents', async () => {
    const admin = await as(t, ADMIN);
    const [quote] = (
      await admin.get('/migration/history?type=quotation&search=SHA-QT-25-901').expect(200)
    ).body;
    expect(quote.customer_id).toBeTruthy();
    const keep = await admin
      .post('/customers')
      .send({ name: 'Gulf Signs Trading LLC' })
      .expect(201);
    const res = await admin
      .post(`/customers/${quote.customer_id}/merge`)
      .send({ intoId: keep.body.id })
      .expect(201);
    expect(res.body.moved.legacy_documents).toBeGreaterThan(0);
    const moved = (await admin.get(`/migration/history?customerId=${keep.body.id}`).expect(200))
      .body;
    expect(moved.map((d: { number: string }) => d.number)).toContain('SHA-QT-25-901');
    // A document can also be linked to a customer by hand (here, a costing sheet).
    const [sheet] = (
      await admin.get('/migration/history?type=costing_sheet&search=SHA-QT-25-901').expect(200)
    ).body;
    const other = await admin.post('/customers').send({ name: 'Harbour Displays LLC' }).expect(201);
    const set = await admin
      .post(`/migration/history/${sheet.id}/revise`)
      .send({ customerId: other.body.id })
      .expect(201);
    const page = (await admin.get(`/migration/history/${set.body.id}`).expect(200)).body;
    expect(page).toMatchObject({ customer_id: other.body.id, party_name: 'Harbour Displays LLC' });
    // The date can be corrected too; the date as read is kept.
    const dated = await admin
      .post(`/migration/history/${set.body.id}/revise`)
      .send({ date: '2025-02-18' })
      .expect(201);
    const after = (await admin.get(`/migration/history/${dated.body.id}`).expect(200)).body;
    expect(after.document_date).toBe('2025-02-18');
    expect(after.data.date_as_read).toBeDefined();
    const old = await admin.get(`/customers/${quote.customer_id}`).expect(200);
    expect(old.body.status).toBe('inactive');
    // The archive is still read-only outside a merge.
    await expect(
      t.db
        .updateTable('legacy_documents')
        .set({ customer_id: null })
        .where('id', '=', quote.id)
        .execute(),
    ).rejects.toThrow(/read-only/);
  });

  it('keeps a TRN that is not 15 digits as printed, with the reason and a review comment', async () => {
    const admin = await as(t, ADMIN);
    const c = await admin
      .post('/customers')
      .send({ name: 'Short TRN Trading LLC', vatTrn: '10012345678903' })
      .expect(201);
    expect(c.body).toMatchObject({ vat_trn: null, vat_trn_as_printed: '10012345678903' });
    expect(c.body.vat_trn_issue).toMatch(/has 14 digits; a UAE TRN has 15 \(1 missing\)/);
    const tl = (await admin.get(`/timeline?entityType=customer&entityId=${c.body.id}`).expect(200))
      .body;
    expect(JSON.stringify(tl)).toMatch(/TRN to review: 10012345678903/);
    // Correcting it clears the flag; a valid TRN is stored normally.
    const fixed = await admin
      .patch(`/customers/${c.body.id}`)
      .send({ vatTrn: '100123456789003' })
      .expect(200);
    expect(fixed.body).toMatchObject({
      vat_trn: '100123456789003',
      vat_trn_as_printed: null,
      vat_trn_issue: null,
    });
    // Suppliers work the same way.
    const s = await admin
      .post('/suppliers')
      .send({ name: 'Long TRN Supplies', vatTrn: '1001234567890031' })
      .expect(201);
    expect(s.body).toMatchObject({ vat_trn: null, vat_trn_as_printed: '1001234567890031' });
    expect(s.body.vat_trn_issue).toMatch(/16 digits.*1 too many/);
  });

  it('lists every file of the project with its kind, and opens it', async () => {
    const admin = await as(t, ADMIN);
    const [quote] = (
      await admin.get('/migration/history?type=quotation&search=SHA-QT-25-901').expect(200)
    ).body;
    const res = (await admin.get(`/migration/history/${quote.id}/files`).expect(200)).body;
    const kinds = Object.fromEntries(
      res.files.map((f: { name: string; kind: string }) => [f.name, f.kind]),
    );
    expect(kinds).toMatchObject({
      'QT-901 Quote.xlsx': 'Master sheet (costing)',
      'SHA-DN-2025-901.pdf': 'Delivery note',
      'Site photo.jpg': 'Photo',
      'SHA-CC-25-901.pdf': 'Completion / handover',
      'SHA-INV-25-901.pdf': 'Invoice',
    });
    expect(kinds['SHA-CC-25-902.pdf']).toBeUndefined();
    expect(res.master_sheet).toMatch(/QT-901 Quote\.xlsx$/);
    const file = await admin
      .get(`/migration/project-file?path=${encodeURIComponent('P-IN/Invoices/SHA-CC-25-901.pdf')}`)
      .expect(200);
    expect(file.body.toString()).toBe('cc');
    await admin
      .get(`/migration/project-file?path=${encodeURIComponent('../secret.txt')}`)
      .expect(404);
  });

  it('groups quotes to several integrators into one inquiry that counts once', async () => {
    const admin = await as(t, ADMIN);
    const [quote] = (
      await admin.get('/migration/history?type=quotation&search=SHA-QT-25-901').expect(200)
    ).body;
    const rival = await admin.post('/customers').send({ name: 'Rival Integrator LLC' }).expect(201);
    const before = (await admin.get('/migration/history/leads').expect(200)).body.length;
    const tender = await admin
      .post('/tenders')
      .send({
        title: 'Gulf Signs LED wall',
        endClient: 'Municipality',
        projectRef: 'SHA-QT-25-901',
        bids: [
          { legacyQuoteNumber: 'SHA-QT-25-901', optionLabel: '1', value: '100000.00' },
          { legacyQuoteNumber: 'SHA-QT-25-901', optionLabel: '2', value: '80000.00' },
          {
            legacyQuoteNumber: 'SHA-QT-25-901',
            customerId: rival.body.id,
            value: '120000.00',
            optionLabel: '1',
          },
        ],
      })
      .expect(201);
    // No order on file (the invoice here is filed under another number): open, counted at the lowest bid.
    expect(tender.body).toMatchObject({ status: 'open', value: 80000, integrator_count: 2 });
    const mine = tender.body.bids.find(
      (b: { customer_id: string; option_label: string }) =>
        b.customer_id === quote.customer_id && b.option_label === '1',
    );
    const done = await admin
      .post(`/tenders/${tender.body.id}/award`)
      .send({ bidId: mine.id })
      .expect(201);
    const byOutcome = (o: string) =>
      done.body.bids.filter((b: { outcome: string }) => b.outcome === o).length;
    expect(byOutcome('not_chosen')).toBe(1);
    expect(byOutcome('lost')).toBe(1);
    expect(done.body.value).toBe(100000);
    // Leads: the inquiry replaces its quote, once.
    const leads = (await admin.get('/migration/history/leads').expect(200)).body;
    expect(leads.length).toBe(before);
    const lead = leads.find((l: { id: string }) => l.id === tender.body.id);
    expect(lead).toMatchObject({ source: 'tender', outcome: 'won', value: 100000, bids: 3 });
    // A quote can be in one inquiry only.
    await admin
      .post('/tenders')
      .send({ title: 'Again', bids: [{ legacyQuoteNumber: 'SHA-QT-25-901' }] })
      .expect(409);
    const report = (await admin.get('/tenders/integrators').expect(200)).body;
    expect(
      report.find((r: { integrator: string }) => r.integrator === 'Rival Integrator LLC'),
    ).toMatchObject({
      bids: 1,
      won: 0,
      lost: 1,
    });
  });
});
