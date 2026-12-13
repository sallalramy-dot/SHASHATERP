import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Sales gates from the 2026-12-13 process review (docs/assumptions.md,
 * "Phase 1 build"): the Sales Manager's bid/no-bid on a new deal (G1,
 * CRM-1, APR-2) and quote follow-up reminders at day 7 and day 14 (CRM-2).
 */
describe('deal gates (e2e)', () => {
  let t: TestContext;
  let salesId: string;
  let managerId: string;
  let customerId: string;
  const ADMIN = 'admin@test.local';
  const MGR = 'manager@test.local';
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';

  beforeAll(async () => {
    t = await setup();
    managerId = await createUser(t, MGR, ['manager']);
    salesId = await createUser(t, SALES, ['sales_engineer'], { managerId });
    await createUser(t, EST, ['estimator'], { managerId });
    customerId = (
      await (await as(t, SALES)).post('/customers').send({ name: 'Gate Test LLC' }).expect(201)
    ).body.id;
  });
  afterAll(() => teardown(t));

  it('keeps a new deal at New until the Sales Manager decides to bid, with a reason (G1)', async () => {
    const sales = await as(t, SALES);
    const mgr = await as(t, MGR);
    const deal = await sales.post('/tenders').send({ title: 'Lobby LED wall' }).expect(201);
    expect(deal.body).toMatchObject({ sales_stage: 'new', bid_decision: null, probability: 10 });
    const id = deal.body.id;

    // The salesperson cannot take it out of New: that is the bid decision.
    const refused = await sales
      .patch(`/tenders/${id}`)
      .send({ salesStage: 'presales', bidReason: 'Looks good' })
      .expect(403);
    expect(refused.body.message).toMatch(/bid\/no-bid decision \(gate G1\)/);
    // On hold needs no decision.
    await sales.patch(`/tenders/${id}`).send({ salesStage: 'on_hold' }).expect(200);
    // The Sales Manager's move is the decision, and it needs a reason.
    const silent = await mgr.patch(`/tenders/${id}`).send({ salesStage: 'presales' }).expect(422);
    expect(silent.body.code).toBe('bid_reason');
    const moved = await mgr
      .patch(`/tenders/${id}`)
      .send({ salesStage: 'presales', bidReason: 'Repeat customer, budget confirmed' })
      .expect(200);
    expect(moved.body).toMatchObject({
      sales_stage: 'presales',
      bid_decision: 'bid',
      bid_decision_reason: 'Repeat customer, budget confirmed',
      bid_decided_by_name: 'manager',
    });
    // Once decided, the salesperson moves the deal on as before.
    await sales.patch(`/tenders/${id}`).send({ salesStage: 'negotiation' }).expect(200);
    const audit = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('entity_id', '=', id)
      .where('action', '=', 'tender.bid_decided')
      .execute();
    expect(audit).toHaveLength(1);
  });

  it('closes a no-bid deal as lost, and asks again when it is reopened', async () => {
    const sales = await as(t, SALES);
    const mgr = await as(t, MGR);
    const id = (await sales.post('/tenders').send({ title: 'Stadium screen' }).expect(201)).body.id;
    await sales
      .post(`/tenders/${id}/bid-decision`)
      .send({ decision: 'no_bid', reason: 'Not our product range' })
      .expect(403);
    const lost = await mgr
      .post(`/tenders/${id}/bid-decision`)
      .send({ decision: 'no_bid', reason: 'Not our product range' })
      .expect(201);
    expect(lost.body).toMatchObject({
      status: 'lost',
      lost_reason_code: 'no_bid',
      bid_decision: 'no_bid',
      probability: 0,
    });
    expect(lost.body.close_reason).toMatch(/Not our product range/);
    const reopened = await mgr.post(`/tenders/${id}/reopen`).expect(201);
    expect(reopened.body).toMatchObject({
      status: 'open',
      sales_stage: 'new',
      bid_decision: null,
      probability: 10,
    });
  });

  it('reminds the salesperson to follow up a sent quote at day 7, and the manager at day 14 (CRM-2)', async () => {
    const est = await as(t, EST);
    const admin = await as(t, ADMIN);
    const quote = async (title: string) =>
      (
        await est
          .post('/quotations')
          .send({
            customerId,
            salespersonId: salesId,
            projectName: title,
            options: [
              {
                name: 'Option 1',
                sections: [
                  {
                    title: 'Display',
                    lines: [
                      {
                        description: 'Screen',
                        quantity: '1',
                        unitCost: '1000',
                        costCurrency: 'AED',
                      },
                    ],
                  },
                ],
              },
            ],
          })
          .expect(201)
      ).body as { id: string; deal: { id: string } };
    // Sent n days ago (the send itself is covered by the commercial tests).
    const sentDaysAgo = (id: string, days: number) =>
      t.db
        .updateTable('quotations')
        .set({ status: 'sent', sent_at: new Date(Date.now() - days * 864e5) })
        .where('id', '=', id)
        .execute();
    const reminders = (id: string) =>
      t.db
        .selectFrom('notifications')
        .select(['user_id', 'title'])
        .where('type', '=', 'quotation.follow_up')
        .where('link', '=', `/quotations/${id}`)
        .orderBy('created_at')
        .execute();
    const run = async () =>
      (await admin.post('/governance/jobs/quotes.follow_up/run').expect(201)).body.result;

    const a = await quote('Mall kiosk screens');
    await sentDaysAgo(a.id, 3);
    expect(await run()).toEqual({ day7: 0, day14: 0, skipped: 0 });
    await sentDaysAgo(a.id, 8);
    expect(await run()).toEqual({ day7: 1, day14: 0, skipped: 0 });
    expect(await reminders(a.id)).toEqual([
      { user_id: salesId, title: expect.stringMatching(/^Follow up SHA-QT-.*: sent 7 days ago$/) },
    ]);
    // Once per quote.
    expect(await run()).toEqual({ day7: 0, day14: 0, skipped: 0 });
    // A follow-up logged on the deal since makes the day-14 reminder unnecessary.
    await (
      await as(t, SALES)
    )
      .post('/activities')
      .send({ customerId, tenderId: a.deal.id, kind: 'call', subject: 'Customer reviewing' })
      .expect(201);
    await sentDaysAgo(a.id, 15);
    expect(await run()).toEqual({ day7: 0, day14: 0, skipped: 1 });
    expect(await reminders(a.id)).toHaveLength(1);

    // Found past day 14 with nothing logged: one reminder, to the salesperson and their manager.
    const b = await quote('Hotel ballroom screen');
    await sentDaysAgo(b.id, 16);
    expect(await run()).toEqual({ day7: 0, day14: 1, skipped: 0 });
    const sent = await reminders(b.id);
    expect(sent.map((r) => r.user_id).sort()).toEqual([salesId, managerId].sort());
    expect(sent[0].title).toMatch(/sent 14 days ago$/);
    const marks = await t.db
      .selectFrom('quotations')
      .select(['follow_up_7_at', 'follow_up_14_at'])
      .where('id', '=', b.id)
      .executeTakeFirstOrThrow();
    expect(marks.follow_up_7_at).not.toBeNull();
    expect(marks.follow_up_14_at).not.toBeNull();
  });
});
