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
    const opp = await sales
      .post('/opportunities')
      .send({ customerId: b.body.id, title: 'Control room LED', estimatedValue: '90000.00' })
      .expect(201);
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
    expect(tender.body.number).toMatch(/^SHA-TND-\d\d-\d{3}$/);
    expect(tender.body.value).toBe(150000); // highest by default
    const opt1 = tender.body.bids.find((x: { option_label: string }) => x.option_label === '1');
    const liked = await sales.post(`/tenders/${tender.body.id}/bids/${opt1.id}/likely`).expect(201);
    expect(liked.body.value).toBe(100000); // the likely option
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
    expect(x.body.value).toBe(200000); // the budgetary price is not the pipeline value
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
    expect(asBid.body.value).toBe(500000);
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
