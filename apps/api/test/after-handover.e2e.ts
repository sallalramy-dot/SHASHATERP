import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Deal-to-cash pack E (2026-12-05): retention (G9), variation orders (G9),
 * statement of account and post-dated cheques (G21).
 */
describe('after handover (e2e)', () => {
  let t: TestContext;
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const FIN = 'finance@test.local';
  const ACC = 'accountant@test.local';
  const TRS = 'treasury@test.local';
  const PM = 'pm@test.local';
  let customerId: string;
  let bankId: string;
  let today: string;

  const approve = async (who: string, documentId: string) => {
    const api = await as(t, who);
    const inbox = await api.get('/approvals/inbox').expect(200);
    const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
    expect(req).toBeTruthy();
    await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
  };
  const glFor = async (sourceId: string) =>
    t.db
      .selectFrom('gl_entries as e')
      .innerJoin('accounts as a', 'a.id', 'e.account_id')
      .innerJoin('journals as j', 'j.id', 'e.journal_id')
      .select(['a.code', 'e.debit', 'e.credit'])
      .where('j.source_id', '=', sourceId)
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
    const finId = await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    await createUser(t, ACC, ['accountant'], { managerId: finId });
    await createUser(t, TRS, ['treasury'], { managerId: finId });
    await createUser(t, PM, ['project_manager'], { managerId: opsId });
    const acc = await as(t, ACC);
    await acc.get('/finance/accounts').expect(200);
    today = (await acc.get('/finance/reports/trial-balance').expect(200)).body.as_of;
    bankId = (
      await (
        await as(t, FIN)
      )
        .post('/finance/bank-accounts')
        .send({ code: 'BANK-AED', name: 'Current AED', bankName: 'Test Bank', currency: 'AED' })
        .expect(201)
    ).body.id;
    customerId = (
      await t.db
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
        .executeTakeFirstOrThrow()
    ).id;
  });
  afterAll(() => teardown(t));

  let pid: string;
  let contractDocId: string;
  let invId: string;
  let invTotal: number;
  let retention: number;

  it('holds retention on a milestone invoice as its own receivable', async () => {
    const pm = await as(t, PM);
    const acc = await as(t, ACC);
    const p = await pm
      .post('/projects')
      .send({ name: 'Lobby screen', customerId, contractValue: '10000.00' })
      .expect(201);
    pid = p.body.id;
    await pm
      .put(`/projects/${pid}/wbs`)
      .send({ nodes: [{ code: 'MAT', name: 'Materials', budgetCost: '6000.00' }] })
      .expect(200);
    await pm
      .put(`/projects/${pid}/milestones`)
      .send({ milestones: [{ name: 'Advance', billingPct: '100', stage: 1 }] })
      .expect(200);
    await pm.post(`/projects/${pid}/submit`).expect(201);
    await approve(OPS, pid);
    // Retention is set per project (off by default), at most 20%.
    expect((await pm.get(`/projects/${pid}`)).body.retention_pct).toBe('0.00');
    await pm.patch(`/projects/${pid}`).send({ retentionPct: '25' }).expect(400);
    await pm.patch(`/projects/${pid}`).send({ retentionPct: '10' }).expect(200);

    const doc = await pm
      .post('/documents')
      .field('entityType', 'project')
      .field('entityId', pid)
      .field('category', 'contract')
      .attach('file', Buffer.from('customer PO'), { filename: 'PO-lobby.pdf' })
      .expect(201);
    contractDocId = doc.body.id;
    const milestone = (await pm.get(`/projects/${pid}`)).body.milestones[0];
    await pm
      .post(`/projects/${pid}/milestones/${milestone.id}/achieve`)
      .send({ proofDocumentId: contractDocId })
      .expect(201);
    const inv = await acc.post(`/finance/invoices/from-milestone/${milestone.id}`).expect(201);
    invId = inv.body.id;
    const posted = await acc.post(`/finance/invoices/${invId}/post`);
    expect(posted.status).toBe(201);
    invTotal = Number(posted.body.total);
    retention = Math.round(invTotal * 10) / 100;
    expect(Number(posted.body.retention_amount)).toBe(retention);
    const g = net(await glFor(invId));
    expect(g['1200']).toBe(Math.round((invTotal - retention) * 100) / 100);
    expect(g['1210']).toBe(retention);
    // The rate is fixed once invoices are posted.
    await pm.patch(`/projects/${pid}`).send({ retentionPct: '5' }).expect(409);
  });

  it('collects only what is due, shows retention on the statement, then releases it', async () => {
    const acc = await as(t, ACC);
    const trs = await as(t, TRS);
    const pay = (amount: number) =>
      trs.post('/finance/payments').send({
        direction: 'in',
        partyId: customerId,
        bankAccountId: bankId,
        amount: amount.toFixed(2),
        reference: `RET-${amount}`,
        allocations: [{ invoiceId: invId, amount: amount.toFixed(2) }],
      });
    await pay(invTotal).expect(422);
    const r = await pay(invTotal - retention).expect(201);
    await trs.post(`/finance/payments/${r.body.id}/post`).expect(201);
    expect((await acc.get(`/finance/invoices/${invId}`)).body.status).toBe('partially_paid');

    const st = await acc.get(`/finance/statements/${customerId}`).expect(200);
    expect(Number(st.body.retention_held)).toBe(retention);
    const line = st.body.lines.find((l: { id: string }) => l.id === invId);
    expect(Number(line.retention_held)).toBe(retention);
    const pdf = await acc.get(`/finance/statements/${customerId}/pdf`).expect(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');

    // Released only after the DLP or with the final acceptance certificate.
    await acc.post(`/finance/projects/${pid}/release-retention`).expect(409);
    const pm = await as(t, PM);
    await pm
      .post('/documents')
      .field('entityType', 'project')
      .field('entityId', pid)
      .field('category', 'dlp_certificate')
      .attach('file', Buffer.from('FAC'), { filename: 'FAC.pdf' })
      .expect(201);
    const rel = await acc.post(`/finance/projects/${pid}/release-retention`).expect(201);
    expect(rel.body.invoices).toBe(1);
    expect(net(await glFor(invId))['1210'] ?? 0).toBe(0);
    await acc.post(`/finance/projects/${pid}/release-retention`).expect(409);
    const r2 = await pay(retention).expect(201);
    await trs.post(`/finance/payments/${r2.body.id}/post`).expect(201);
    expect((await acc.get(`/finance/invoices/${invId}`)).body.status).toBe('paid');
  });

  it('approves a variation order like a quote and adds it to budget, contract and milestones', async () => {
    const pm = await as(t, PM);
    const vo = await pm
      .post(`/projects/${pid}/variations`)
      .send({ title: 'Extra 2 m² of screen', priceChange: '2000', costChange: '800' })
      .expect(201);
    expect(vo.body.number).toMatch(/^SHA-VO-\d{2}-/);
    // The customer's written instruction comes first.
    await pm.post(`/projects/variations/${vo.body.id}/submit`).expect(422);
    await pm
      .patch(`/projects/variations/${vo.body.id}`)
      .send({ customerDocumentId: contractDocId, customerReference: 'Email 3 Dec' })
      .expect(200);
    const sub = await pm.post(`/projects/variations/${vo.body.id}/submit`).expect(201);
    expect(sub.body.status).toBe('pending_approval');
    await approve(OPS, vo.body.id);
    const p = await pm.get(`/projects/${pid}`).expect(200);
    expect(p.body.variations[0]).toMatchObject({ status: 'approved', price_change: '2000.00' });
    expect(p.body.budget_cost).toBe('6800.00');
    expect(p.body.approved_budget_cost).toBe('6800.00');
    const m = p.body.milestones.find((x: { name: string }) => x.name.startsWith('Variation'));
    expect(m).toMatchObject({ amount: '2000.00', proof_kind: 'contract' });
  });

  it('registers post-dated cheques and deposits them only from their date', async () => {
    const trs = await as(t, TRS);
    const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
    const c = await trs
      .post('/finance/cheques')
      .send({
        customerId,
        chequeNo: '000123',
        bankName: 'Test Bank',
        chequeDate: tomorrow,
        amount: '2100.00',
      })
      .expect(201);
    await trs
      .post(`/finance/cheques/${c.body.id}/status`)
      .send({ status: 'deposited' })
      .expect(409);
    await trs.post(`/finance/cheques/${c.body.id}/status`).send({ status: 'cleared' }).expect(409);
    const due = await trs
      .post('/finance/cheques')
      .send({
        customerId,
        chequeNo: '000124',
        bankName: 'Test Bank',
        chequeDate: today,
        amount: '50.00',
      })
      .expect(201);
    const ex = await trs.get('/exceptions').expect(200);
    expect(ex.body.some((e: { id: string }) => e.id === `cheque:${due.body.id}`)).toBe(true);
    await trs
      .post(`/finance/cheques/${due.body.id}/status`)
      .send({ status: 'deposited' })
      .expect(201);
    await trs
      .post(`/finance/cheques/${due.body.id}/status`)
      .send({ status: 'bounced' })
      .expect(422);
    const b = await trs
      .post(`/finance/cheques/${due.body.id}/status`)
      .send({ status: 'bounced', notes: 'Insufficient funds' })
      .expect(201);
    expect(b.body.status).toBe('bounced');
    const open = await trs.get('/finance/cheques?status=open').expect(200);
    expect(open.body).toHaveLength(2);
  });
});
