import { as, createUser, setup, teardown, TestContext, REVIEW_OK, bidDecided } from './helpers';

/**
 * Control pack: dated exchange rates used by new documents, and credit
 * control on quotation-to-order with a finance credit release
 * (maker-checker with sales).
 */
describe('controls (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const MGR = 'manager@test.local';
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const FIN = 'finance@test.local';

  beforeAll(async () => {
    t = await setup();
    const managerId = await createUser(t, MGR, ['manager']);
    await createUser(t, OPS, ['ops_director']);
    await createUser(t, CEO, ['ceo']);
    await createUser(t, FIN, ['finance_manager']);
    await createUser(t, SALES, ['sales_engineer'], { managerId });
    await createUser(t, EST, ['estimator'], { managerId });
  });
  afterAll(() => teardown(t));

  it('keeps dated exchange rates and uses the latest on or before a date', async () => {
    const fin = await as(t, FIN);
    const sales = await as(t, SALES);
    await sales
      .post('/fx-rates')
      .send({ currency: 'USD', rateDate: '2026-11-01', rate: '3.6725' })
      .expect(403);
    await fin
      .post('/fx-rates')
      .send({ currency: 'AED', rateDate: '2026-11-01', rate: '1' })
      .expect(400);
    await fin
      .post('/fx-rates')
      .send({ currency: 'USD', rateDate: '2999-01-01', rate: '3.6' })
      .expect(400);
    await fin
      .post('/fx-rates')
      .send({ currency: 'USD', rateDate: '2026-11-01', rate: '3.6725' })
      .expect(201);
    await fin
      .post('/fx-rates')
      .send({ currency: 'USD', rateDate: '2026-11-20', rate: '3.6730' })
      .expect(201);
    // Same day again replaces the rate.
    await fin
      .post('/fx-rates')
      .send({ currency: 'USD', rateDate: '2026-11-20', rate: '3.6735' })
      .expect(201);
    const list = await sales.get('/fx-rates').expect(200);
    expect(list.body.base_currency).toBe('AED');
    expect(list.body.latest).toHaveLength(1);
    expect(Number(list.body.latest[0].rate)).toBe(3.6735);
    expect(list.body.history).toHaveLength(2);

    // A quotation dated between the two rates takes the earlier one.
    const est = await as(t, EST);
    const c = await sales.post('/customers').send({ name: 'Rate Test LLC' }).expect(201);
    const q = await est
      .post('/quotations')
      .send({
        customerId: c.body.id,
        projectName: 'FX',
        quoteDate: '2026-11-10',
        options: [{ name: 'Option 1', sections: [{ title: 'A', lines: [] }] }],
      })
      .expect(201);
    const full = await est.get(`/quotations/${q.body.id}`).expect(200);
    expect(Number(full.body.fx_rates.USD)).toBe(3.6725);
  });

  describe('credit control', () => {
    let customerId: string;
    let quotationId: string;
    let optionId: string;

    /** A small approved quotation for the customer (AED 4,200 with VAT). */
    const approvedQuote = async (forCustomer: string) => {
      const est = await as(t, EST);
      const q = await est
        .post('/quotations')
        .send({
          customerId: forCustomer,
          projectName: 'Small screen',
          options: [
            {
              name: 'Option 1',
              sections: [
                {
                  title: 'Screen',
                  lines: [
                    {
                      model: 'X1',
                      description: 'Screen',
                      quantity: '1',
                      unitCost: '2000',
                      costCurrency: 'AED',
                      shippingPct: '0',
                      marginPct: '50',
                    },
                  ],
                },
              ],
            },
          ],
        })
        .expect(201);
      await bidDecided(t, q.body.id);
      const sub = await est.post(`/quotations/${q.body.id}/submit`).send({}).expect(201);
      for (const who of [MGR, OPS, CEO]) {
        const r = await (
          await as(t, who)
        )
          .post(`/approvals/requests/${sub.body.approval.id}/approve`)
          .send({});
        if (r.status !== 200) continue;
      }
      expect((await est.get(`/quotations/${q.body.id}`)).body.status).toBe('approved');
      return { quotationId: q.body.id as string, optionId: q.body.options[0].id as string };
    };

    beforeAll(async () => {
      const admin = await as(t, ADMIN);
      const c = await admin
        .post('/customers')
        .send({ name: 'Tight Credit Trading', creditLimit: '1000' })
        .expect(201);
      customerId = c.body.id;
      ({ quotationId, optionId } = await approvedQuote(customerId));
    });

    it('shows the credit position', async () => {
      const sales = await as(t, SALES);
      const r = await sales
        .get(`/customers/${customerId}/credit?amount=4200&currency=AED`)
        .expect(200);
      expect(r.body).toMatchObject({
        credit_limit: '1000.00',
        open_receivables: '0.00',
        exposure: '4200.00',
        blocked: true,
      });
      expect(r.body.reasons[0]).toContain('over their credit limit');
    });

    it('blocks the order until finance releases credit, then uses the release once', async () => {
      const sales = await as(t, SALES);
      const mgr = await as(t, MGR);
      const fin = await as(t, FIN);
      const blocked = await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId, review: REVIEW_OK })
        .expect(422);
      expect(blocked.body.code).toBe('credit_hold');
      expect(blocked.body.credit.blocked).toBe(true);

      // Sales cannot release their own credit.
      await sales
        .post(`/customers/${customerId}/credit-releases`)
        .send({ maxAmount: '10000', reason: 'Strategic customer' })
        .expect(403);
      // A release too small does not cover the order.
      const small = await fin
        .post(`/customers/${customerId}/credit-releases`)
        .send({ maxAmount: '100', reason: 'Too small' })
        .expect(201);
      await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId, review: REVIEW_OK })
        .expect(422);
      await fin.delete(`/credit-releases/${small.body.id}`).expect(204);

      const rel = await fin
        .post(`/customers/${customerId}/credit-releases`)
        .send({ maxAmount: '10000', reason: 'CEO agreed 50% advance', validDays: 3 })
        .expect(201);
      const so = await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId, review: REVIEW_OK })
        .expect(201);
      expect(so.body.credit_release_id).toBe(rel.body.id);
      const pos = await sales.get(`/customers/${customerId}/credit`).expect(200);
      const used = pos.body.releases.find((r: { id: string }) => r.id === rel.body.id);
      expect(used.used_at).not.toBeNull();
      await fin.delete(`/credit-releases/${rel.body.id}`).expect(404);
    });

    it('needs the Operations Director to release an order for a customer with overdue invoices', async () => {
      const admin = await as(t, ADMIN);
      const c = await admin
        .post('/customers')
        .send({ name: 'Slow Payer Trading', creditLimit: '1000000' })
        .expect(201);
      // An invoice 60 days past due (the allowance is 30 days).
      await t.db
        .insertInto('customer_invoices')
        .values({
          company_id: t.companyId,
          customer_id: c.body.id,
          status: 'posted',
          total: '500.00',
          due_date: new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10),
        })
        .execute();
      const quote = await approvedQuote(c.body.id);
      const mgr = await as(t, MGR);
      const convert = () =>
        mgr
          .post(`/quotations/${quote.quotationId}/convert`)
          .send({ optionId: quote.optionId, review: REVIEW_OK });
      const blocked = await convert().expect(422);
      expect(blocked.body.message).toMatch(/Ask the Operations Director/);

      // Finance can release credit-limit blocks, not overdue customers (SO-2).
      const fin = await as(t, FIN);
      const refused = await fin
        .post(`/customers/${c.body.id}/credit-releases`)
        .send({ maxAmount: '10000', reason: 'Promised to pay next week' })
        .expect(403);
      expect(refused.body.message).toMatch(/Operations Director releases/);
      const ops = await as(t, OPS);
      const rel = await ops
        .post(`/customers/${c.body.id}/credit-releases`)
        .send({ maxAmount: '10000', reason: 'Payment plan agreed with their CFO' })
        .expect(201);
      expect(rel.body.covers_overdue).toBe(true);
      // Whoever released the credit does not also create the order.
      await ops
        .post(`/quotations/${quote.quotationId}/convert`)
        .send({ optionId: quote.optionId, review: REVIEW_OK })
        .expect(422);
      const so = await convert().expect(201);
      expect(so.body.credit_release_id).toBe(rel.body.id);
    });

    it('blocks a customer on hold even without a limit', async () => {
      const admin = await as(t, ADMIN);
      const c = await admin
        .post('/customers')
        .send({ name: 'Hold Co', status: 'on_hold' })
        .expect(201);
      const r = await (await as(t, SALES)).get(`/customers/${c.body.id}/credit`).expect(200);
      expect(r.body.blocked).toBe(true);
      expect(r.body.reasons).toContain('The customer is on credit hold.');
    });
  });
});
