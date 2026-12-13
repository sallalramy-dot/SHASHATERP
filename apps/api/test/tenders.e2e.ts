import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Inquiries quoted to several integrators, each with options: one wins, the
 * winner's other options close as not chosen, the other integrators as lost,
 * and pipeline opportunities follow their bids.
 */
describe('tenders (e2e)', () => {
  let t: TestContext;
  const SALES = 'tender-sales@test.local';
  const HR = 'tender-hr@test.local';

  beforeAll(async () => {
    t = await setup();
    await createUser(t, SALES, ['sales_engineer']);
    await createUser(t, HR, ['hr_manager']);
  });
  afterAll(() => teardown(t));

  it('awards one option and closes the rest, counting the inquiry once', async () => {
    const sales = await as(t, SALES);
    const a = await sales.post('/customers').send({ name: 'Alpha Integration' }).expect(201);
    const b = await sales.post('/customers').send({ name: 'Beta Systems' }).expect(201);
    // An opportunity from before deals took over (CRM-3), made directly.
    const opp = {
      body: await t.db
        .insertInto('opportunities')
        .values({
          company_id: t.companyId,
          number: 'OPP-26-0001',
          customer_id: b.body.id,
          title: 'Control room LED',
          stage: 'proposal',
          probability: 30,
          estimated_value: '90000.00',
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    };
    const tender = await sales
      .post('/tenders')
      .send({
        title: 'Police control room',
        endClient: 'Police HQ',
        probability: 50,
        bids: [
          { customerId: a.body.id, optionLabel: '1', value: '100000.00' },
          { customerId: a.body.id, optionLabel: '2', value: '150000.00' },
          { opportunityId: opp.body.id },
        ],
      })
      .expect(201);
    // The deal ID is a plain running number; the tender number is gone.
    expect(tender.body.deal_no).toMatch(/^\d+$/);
    expect(tender.body.number).toBe(tender.body.deal_no);
    expect(tender.body.value).toBe(90000); // lowest by default (Beta, from its opportunity)
    const opt1 = tender.body.bids.find((x: { option_label: string }) => x.option_label === '1');
    const opt2 = tender.body.bids.find((x: { option_label: string }) => x.option_label === '2');
    const liked2 = await sales
      .post(`/tenders/${tender.body.id}/bids/${opt2.id}/likely`)
      .expect(201);
    expect(liked2.body.value).toBe(150000); // the likely option
    const liked = await sales.post(`/tenders/${tender.body.id}/bids/${opt1.id}/likely`).expect(201);
    expect(liked.body.value).toBe(100000);
    const list = (await sales.get('/tenders?status=open').expect(200)).body;
    expect(list.find((x: { id: string }) => x.id === tender.body.id)).toMatchObject({
      value: 100000,
      weighted: 50000,
      integrator_count: 2,
    });

    const done = await sales
      .post(`/tenders/${tender.body.id}/award`)
      .send({ bidId: opt1.id, note: 'PO received' })
      .expect(201);
    expect(done.body.status).toBe('won');
    const out = Object.fromEntries(
      done.body.bids.map(
        (x: {
          option_label: string | null;
          integrator_name: string;
          outcome: string;
          outcome_reason: string;
        }) => [
          `${x.integrator_name} ${x.option_label ?? ''}`.trim(),
          [x.outcome, x.outcome_reason],
        ],
      ),
    );
    expect(out['Alpha Integration 1'][0]).toBe('won');
    expect(out['Alpha Integration 2']).toEqual([
      'not_chosen',
      'Alternative not chosen: option 1 won',
    ]);
    expect(out['Beta Systems'][0]).toBe('lost');
    expect(out['Beta Systems'][1]).toMatch(/Another integrator won: Alpha Integration/);
    const o = await sales.get(`/opportunities/${opp.body.id}`).expect(200);
    expect(o.body).toMatchObject({ stage: 'lost' });
    expect(o.body.lost_reason).toMatch(/Another integrator won/);

    // Closed: no new bids until reopened.
    await sales
      .post(`/tenders/${tender.body.id}/bids`)
      .send({ integratorName: 'Late Co' })
      .expect(409);
    const reopened = await sales.post(`/tenders/${tender.body.id}/reopen`).expect(201);
    expect(reopened.body.bids.every((x: { outcome: string }) => x.outcome === 'open')).toBe(true);
    const closed = await sales
      .post(`/tenders/${tender.body.id}/close`)
      .send({ outcome: 'cancelled', reason: 'Project on hold' })
      .expect(201);
    expect(closed.body.status).toBe('cancelled');

    const report = (await sales.get('/tenders/integrators').expect(200)).body;
    expect(
      report.find((r: { integrator: string }) => r.integrator === 'Alpha Integration'),
    ).toMatchObject({
      bids: 1,
      lost: 1,
    });
  });

  it('keeps budgetary quotes to the end client out of value and win/loss', async () => {
    const sales = await as(t, SALES);
    const x = await sales
      .post('/tenders')
      .send({
        title: 'HQ lobby wall',
        bids: [
          { integratorName: 'Owner Energy HQ', value: '500000.00', kind: 'budgetary' },
          { integratorName: 'Epsilon Contracting', value: '200000.00' },
          { integratorName: 'Zeta Integration', value: '180000.00' },
        ],
      })
      .expect(201);
    expect(x.body.value).toBe(180000); // lowest bid; the budgetary price is not the pipeline value
    expect(x.body.integrator_count).toBe(2);
    const by = (name: string, body = x.body) =>
      body.bids.find((b: { integrator_name: string }) => b.integrator_name === name);
    const budget = by('Owner Energy HQ');
    expect(budget.kind).toBe('budgetary');
    await sales.post(`/tenders/${x.body.id}/award`).send({ bidId: budget.id }).expect(400);
    await sales.post(`/tenders/${x.body.id}/bids/${budget.id}/likely`).expect(400);

    const won = await sales
      .post(`/tenders/${x.body.id}/award`)
      .send({ bidId: by('Zeta Integration').id })
      .expect(201);
    expect(won.body.value).toBe(180000);
    expect(by('Owner Energy HQ', won.body).outcome).toBe('open'); // untouched
    expect(by('Epsilon Contracting', won.body).outcome).toBe('lost');
    const report = (await sales.get('/tenders/integrators').expect(200)).body;
    expect(report.some((r: { integrator: string }) => r.integrator === 'Owner Energy HQ')).toBe(
      false,
    );

    // A quote marked by hand: counts again once it is a bid.
    await sales.post(`/tenders/${x.body.id}/reopen`).expect(201);
    const asBid = await sales
      .post(`/tenders/${x.body.id}/bids/${budget.id}/kind`)
      .send({ kind: 'bid' })
      .expect(201);
    expect(asBid.body.bids.find((b: { id: string }) => b.id === budget.id).kind).toBe('bid');
    expect(asBid.body.value).toBe(180000); // still the lowest bid
  });

  it('matches an inquiry to its PO, invoices and payments received', async () => {
    const admin = await as(t, 'admin@test.local');
    const doc = (v: Record<string, unknown>) =>
      t.db
        .insertInto('legacy_documents')
        .values({
          company_id: t.companyId,
          data: JSON.stringify({}),
          source_path: `P-IN/${String(v.number)}.pdf`,
          ...(v as { document_type: 'quotation'; number: string }),
        })
        .execute();
    await doc({
      document_type: 'quotation',
      number: 'SHA-QT-24-950',
      project_ref: 'SHA-QT-24-950',
      party_name: 'Omega Signs',
      net_amount: '100000.00',
      total_amount: '105000.00',
    });
    await doc({
      document_type: 'customer_po',
      number: 'PO-7781',
      project_ref: 'SHA-QT-24-950',
      net_amount: '100000.00',
      total_amount: '105000.00',
    });
    await doc({
      document_type: 'customer_invoice',
      number: 'SHA-INV-24-031',
      // The printed project ID, with the quotation read separately.
      project_ref: 'SHA-24-950-Lobby',
      data: JSON.stringify({ quotation: 'SHA-QT-24-950' }),
      net_amount: '40000.00',
      total_amount: '42000.00',
    });
    // A scan misread: amounts that can't be right are not counted.
    await doc({
      document_type: 'customer_po',
      number: 'PO-7790',
      project_ref: 'SHA-24-950',
      net_amount: '-16952.90',
      total_amount: '3.75',
    });
    // Filed without the quote number, but it quotes the PO.
    await doc({
      document_type: 'customer_invoice',
      number: 'SHA-INV-24-032',
      net_amount: '20000.00',
      total_amount: '21000.00',
      data: JSON.stringify({ po_reference: 'PO 7781' }),
    });
    const x = await admin
      .post('/tenders')
      .send({
        title: 'Lobby LED',
        projectRef: 'SHA-QT-24-950',
        bids: [{ legacyQuoteNumber: 'SHA-QT-24-950' }],
      })
      .expect(201);
    const o = x.body.order_to_cash;
    expect(o.orders.map((d: { number: string }) => d.number).sort()).toEqual([
      'PO-7781',
      'PO-7790',
    ]);
    expect(o.orders.find((d: { number: string }) => d.number === 'PO-7790').amount_unread).toBe(
      true,
    );
    expect(o.invoices.map((d: { number: string }) => d.number).sort()).toEqual([
      'SHA-INV-24-031',
      'SHA-INV-24-032',
    ]);
    expect(o).toMatchObject({
      ordered: 100000,
      invoiced: 63000,
      received: 0,
      outstanding: 63000,
      to_invoice: 40000,
      payment_recorded: false,
      stage: 'partly_invoiced',
      ordered_quotes: ['SHA-QT-24-950'],
    });

    const line = {
      invoiceNumbers: ['SHA-INV-24-31'],
      amount: '42000.00',
      asOf: '2024-06-11',
      sourcePath: 'P-IN/Statement.xlsx',
    };
    await admin.post('/tenders/receipts').send(line).expect(201);
    const again = await admin.post('/tenders/receipts').send(line).expect(201);
    expect(again.body.duplicate).toBe(true); // the same statement line once
    const r2 = await admin
      .post('/tenders/receipts')
      .send({ poNumber: 'PO-7781', amount: '1000.00', note: 'Cheque' })
      .expect(201);
    const after = (await admin.get(`/tenders/${x.body.id}`).expect(200)).body.order_to_cash;
    expect(after).toMatchObject({ received: 43000, outstanding: 20000, payment_recorded: true });
    expect(
      after.invoices.find((d: { number: string }) => d.number === 'SHA-INV-24-031').received,
    ).toBe(42000);
    await admin
      .post(`/tenders/receipts/${r2.body.id}/void`)
      .send({ reason: 'Entered twice' })
      .expect(201);
    const list = (await admin.get('/tenders?stage=part_paid').expect(200)).body;
    expect(list.find((r: { id: string }) => r.id === x.body.id)).toMatchObject({
      received: 42000,
      outstanding: 21000,
    });
    // A receivables sheet gives the received-to-date per PO: it replaces earlier figures for it.
    await admin
      .post('/tenders/receipts')
      .send({ poNumber: 'PO-7781', amount: '5000.00', sourcePath: 'P-IN/Old statement.xlsx' })
      .expect(201);
    await admin
      .post('/tenders/receipts')
      .send({
        poNumber: 'PO: PO-7781',
        amount: '50000.00',
        asOf: '2026-11-30',
        sourcePath: 'P-IN/Invoices/Receivables.xlsx',
        replacePo: true,
      })
      .expect(201);
    const latest = (await admin.get(`/tenders/${x.body.id}`).expect(200)).body.order_to_cash;
    expect(latest.received).toBe(92000); // 42,000 on the invoice + 50,000 to date on the PO
    const cov = (await admin.get('/tenders/coverage').expect(200)).body;
    expect(cov.with_order).toBeGreaterThanOrEqual(1);
    expect(cov.invoiced).toBeGreaterThanOrEqual(63000);

    // People without finance access see no invoices or payments.
    const sales = await as(t, SALES);
    await sales.post('/tenders/receipts').send(line).expect(403);
    const seen = (await sales.get(`/tenders/${x.body.id}`).expect(200)).body.order_to_cash;
    expect(seen.invoices).toEqual([]);
    expect(seen.received).toBe(0);
  });

  it('files unlinked POs and payments under their quotation', async () => {
    const admin = await as(t, 'admin@test.local');
    const ins = (v: Record<string, unknown>) =>
      t.db
        .insertInto('legacy_documents')
        .values({
          company_id: t.companyId,
          data: JSON.stringify({}),
          source_path: `P-IN/${String(v.number)}.pdf`,
          ...(v as { document_type: 'quotation'; number: string }),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    await ins({
      document_type: 'quotation',
      number: 'SHA-QT-25-951',
      project_ref: 'SHA-QT-25-951',
      party_name: 'Omega Signs',
      net_amount: '200000.00',
      total_amount: '210000.00',
    });
    // A PO filed without its quotation, and an invoice that names a PO never filed.
    const po = await ins({
      document_type: 'customer_po',
      number: 'PO-8800',
      net_amount: '200000.00',
      total_amount: '210000.00',
    });
    await ins({
      document_type: 'customer_invoice',
      number: 'SHA-INV-25-091',
      net_amount: '100000.00',
      total_amount: '105000.00',
      data: JSON.stringify({ quotation: 'SHA-QT-25-951', po_reference: 'LPO 4411' }),
    });
    const x = await admin
      .post('/tenders')
      .send({ title: 'Gate screens', bids: [{ legacyQuoteNumber: 'SHA-QT-25-951' }] })
      .expect(201);
    expect(x.body.order_to_cash.orders).toEqual([]);

    await admin
      .post(`/migration/history/${po.id}/revise`)
      .send({ quotation: 'sha-qt-25-951', note: 'PO for the gate screens' })
      .expect(201);
    // Paid against the PO the invoice names; and a line named only by project.
    await admin
      .post('/tenders/receipts')
      .send({ poNumber: 'LPO4411', amount: '60000.00', sourcePath: 'P-IN/Rcv.xlsx' })
      .expect(201);
    const loose = await admin
      .post('/tenders/receipts')
      .send({ poNumber: 'Gate screens 25', amount: '45000.00', sourcePath: 'P-IN/Rcv.xlsx' })
      .expect(201);
    let cov = (await admin.get('/tenders/coverage').expect(200)).body;
    expect(cov.receipts_unmatched.map((r: { id: string }) => r.id)).toContain(loose.body.id);
    const moved = await admin
      .post(`/tenders/receipts/${loose.body.id}/link`)
      .send({ projectRef: 'SHA-QT-25-951', note: 'Gate screens = QT-25-951' })
      .expect(201);
    cov = (await admin.get('/tenders/coverage').expect(200)).body;
    expect(cov.receipts_unmatched.map((r: { id: string }) => r.id)).not.toContain(moved.body.id);
    const o = (await admin.get(`/tenders/${x.body.id}`).expect(200)).body.order_to_cash;
    expect(o.orders.map((d: { number: string }) => d.number)).toEqual(['PO-8800']);
    expect(o).toMatchObject({
      ordered: 200000,
      invoiced: 105000,
      received: 105000,
      stage: 'partly_invoiced',
    });
    await admin
      .post(`/tenders/receipts/${loose.body.id}/link`)
      .send({ projectRef: 'SHA-QT-25-951' })
      .expect(404); // the old line is voided
  });

  it('flags inquiries for review and finds them by integrator', async () => {
    const sales = await as(t, SALES);
    const x = await sales
      .post('/tenders')
      .send({
        title: 'Mall screens',
        needsReview: true,
        reviewNote: 'Grouped by project name',
        bids: [{ integratorName: 'Gamma AV' }, { integratorName: 'Delta Media' }],
      })
      .expect(201);
    const flagged = (await sales.get('/tenders?needsReview=true&search=gamma').expect(200)).body;
    expect(flagged.map((r: { id: string }) => r.id)).toContain(x.body.id);
    const ok = await sales.patch(`/tenders/${x.body.id}`).send({ needsReview: false }).expect(200);
    expect(ok.body.needs_review).toBe(false);
    const delta = x.body.bids.find(
      (b: { integrator_name: string }) => b.integrator_name === 'Delta Media',
    );
    const less = await sales.delete(`/tenders/${x.body.id}/bids/${delta.id}`).expect(200);
    expect(less.body.bids).toHaveLength(1);
  });

  it('is closed to people without pipeline or quotation access', async () => {
    const hr = await as(t, HR);
    await hr.get('/tenders').expect(403);
    await hr.post('/tenders').send({ title: 'Nope' }).expect(403);
  });
});
