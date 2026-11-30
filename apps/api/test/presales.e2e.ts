import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Pre-sales foundations: the requirements record (versioned, confirmed by a
 * person), the costing preview (same engine, nothing saved, costing
 * permission) and proposal templates filled from a quotation with selling
 * prices only.
 */
describe('pre-sales foundations (e2e)', () => {
  let t: TestContext;
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const HR = 'hr@test.local';
  let customerId: string;
  let opportunityId: string;

  beforeAll(async () => {
    t = await setup();
    await createUser(t, SALES, ['sales_engineer']);
    await createUser(t, EST, ['estimator']);
    await createUser(t, HR, ['hr_manager']);
    const sales = await as(t, SALES);
    customerId = (
      await sales
        .post('/customers')
        .send({ name: 'Proposal Mall LLC', billingAddress: { city: 'Abu Dhabi' } })
        .expect(201)
    ).body.id;
    opportunityId = (
      await sales
        .post('/opportunities')
        .send({ customerId, title: 'Atrium LED wall', estimatedValue: '400000' })
        .expect(201)
    ).body.id;
  });
  afterAll(() => teardown(t));

  it('keeps versioned requirements that a person confirms', async () => {
    const sales = await as(t, SALES);
    const url = `/opportunities/${opportunityId}/requirements`;
    expect((await sales.get(url).expect(200)).body).toEqual(
      expect.objectContaining({ id: null, version: 0, data: {} }),
    );
    const data = {
      scope: 'Indoor LED video wall for the atrium, with controller and content player',
      site: 'Yas Mall, Abu Dhabi',
      environment: 'indoor',
      deadline: '2027-02-15',
      items: [
        {
          description: 'LED video wall',
          quantity: '1',
          unit: 'EA',
          width_m: '8',
          height_m: '4.5',
          pixel_pitch_mm: '2.6',
        },
      ],
    };
    const v1 = await sales.put(url).send({ version: 0, data }).expect(200);
    expect(v1.body).toEqual(expect.objectContaining({ version: 1, status: 'draft' }));
    await sales.put(url).send({ version: 0, data }).expect(409);
    await sales.post(`${url}/confirm`).send({ version: 1 }).expect(201);
    const got = (await sales.get(url).expect(200)).body;
    expect(got.status).toBe('confirmed');
    expect(got.data.items[0].pixel_pitch_mm).toBe('2.6');
    // A change after confirming makes it a draft again.
    const v2 = await sales
      .put(url)
      .send({ version: 1, data: { ...data, site: 'Yas Mall, North atrium' } })
      .expect(200);
    expect(v2.body).toEqual(expect.objectContaining({ version: 2, status: 'draft' }));
    await sales
      .put(url)
      .send({ version: 2, data: { ...data, environment: 'underwater' } })
      .expect(400);
    await (await as(t, HR)).get(url).expect(403);
  });

  it('prices a draft without saving it, for people who may see costs', async () => {
    const body = {
      options: [
        {
          lines: [
            {
              quantity: '2',
              unitCost: '1000',
              costCurrency: 'AED',
              shippingPct: '20',
              marginPct: '50',
            },
          ],
        },
      ],
    };
    const r = await (await as(t, EST)).post('/costing/preview').send(body).expect(201);
    // 1000 × 1.2 ÷ (1 − 0.5) = 2400 per unit, 4800 for two, plus 5 % VAT.
    expect(r.body.options[0].lines[0].unitPrice).toBe('2400.00');
    expect(r.body.options[0].grandTotal).toBe('5040.00');
    await (await as(t, SALES)).post('/costing/preview').send(body).expect(403);
  });

  it('fills proposal templates from a quotation with selling prices only', async () => {
    const est = await as(t, EST);
    const q = await est
      .post('/quotations')
      .send({
        customerId,
        opportunityId,
        projectName: 'Atrium LED wall',
        options: [
          {
            name: 'Option 1',
            sections: [
              {
                title: 'Display',
                lines: [
                  {
                    model: 'P2.6',
                    description: 'Indoor LED cabinet',
                    quantity: '72',
                    unitCost: '700',
                    costCurrency: 'AED',
                  },
                ],
              },
            ],
          },
        ],
      })
      .expect(201);
    const list = (await est.get('/proposal-templates').expect(200)).body;
    expect(list.templates.map((x: { name: string }) => x.name).sort()).toEqual([
      'Commercial proposal',
      'Technical proposal',
    ]);
    expect(list.placeholders['options.table']).toBeDefined();
    const byName = (n: string) => list.templates.find((x: { name: string }) => x.name === n).id;

    const tech = (
      await est.get(`/quotations/${q.body.id}/proposal/${byName('Technical proposal')}`).expect(200)
    ).body;
    expect(tech.markdown).toContain('Proposal Mall LLC, Abu Dhabi');
    expect(tech.markdown).toContain('Yas Mall, North atrium');
    expect(tech.markdown).toContain('| P2.6 | Indoor LED cabinet | 72 EA |');
    expect(tech.requirements_status).toBe('draft');

    const com = (
      await est
        .get(`/quotations/${q.body.id}/proposal/${byName('Commercial proposal')}`)
        .expect(200)
    ).body;
    expect(com.markdown).toMatch(/\| Option 1 \| [\d,]+\.\d\d \| [\d,]+\.\d\d \|/);
    expect(com.markdown).not.toMatch(/700|cost|margin/i);

    // Only sales settings managers edit templates.
    await est
      .patch(`/proposal-templates/${byName('Commercial proposal')}`)
      .send({ body: 'x' })
      .expect(403);
  });
});
