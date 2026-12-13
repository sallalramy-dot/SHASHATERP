import { as, bidDecided, createUser, setup, teardown, TestContext } from './helpers';

/**
 * QUO-3: a product whose certificate has expired cannot be quoted without a
 * warning (company process map). The warning shows on the quote; submitting
 * for approval needs it acknowledged, and the approvers see it.
 */
describe('product certificates on quotes (e2e)', () => {
  let t: TestContext;
  const MGR = 'manager@test.local';
  const SALES = 'sales@test.local';
  const ENG = 'engineer@test.local';
  const QM = 'qm@test.local';
  let salesId: string;
  let customerId: string;
  let screenId: string;
  let playerId: string;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
  const plus = (days: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    t = await setup();
    const managerId = await createUser(t, MGR, ['manager']);
    salesId = await createUser(t, SALES, ['sales_engineer'], { managerId });
    await createUser(t, ENG, ['engineer']);
    await createUser(t, QM, ['quality_manager']);
    customerId = (
      await (await as(t, SALES)).post('/customers').send({ name: 'Cert Test LLC' }).expect(201)
    ).body.id;
    const eng = await as(t, ENG);
    screenId = (
      await eng
        .post('/products')
        .send({
          sku: 'LAWNLED-P1.8',
          name: 'LawnLED P1.8',
          kind: 'finished_good',
          isManufactured: true,
          isPurchased: false,
          family: 'LAWN',
        })
        .expect(201)
    ).body.id;
    playerId = (
      await eng
        .post('/products')
        .send({
          sku: 'XT1144',
          name: 'Media player',
          kind: 'component',
          brand: 'BrightSign',
          mpn: 'XT1144',
        })
        .expect(201)
    ).body.id;
  });
  afterAll(() => teardown(t));

  const quote = async (productIds: string[]) => {
    const q = await (
      await as(t, SALES)
    )
      .post('/quotations')
      .send({
        customerId,
        salespersonId: salesId,
        projectName: 'Lobby wall',
        options: [
          {
            name: 'Option 1',
            sections: [
              {
                title: 'Display',
                lines: productIds.map((productId) => ({
                  productId,
                  description: 'Item',
                  quantity: '1',
                  unitPriceOverride: '5000',
                })),
              },
            ],
          },
        ],
      })
      .expect(201);
    await bidDecided(t, q.body.id);
    return q.body.id as string;
  };

  it('warns about an expired family certificate and needs it acknowledged on submit', async () => {
    const qm = await as(t, QM);
    await qm
      .post('/quality/certificates')
      .send({
        kind: 'product',
        standard: 'CE',
        title: 'CE for LawnLED indoor displays',
        productFamily: 'LawnLED',
        issuedOn: plus(-800),
        expiresOn: plus(-5),
      })
      .expect(201);
    const sales = await as(t, SALES);
    const id = await quote([screenId, playerId]);
    const q = await sales.get(`/quotations/${id}`).expect(200);
    expect(q.body.certificate_warnings).toEqual([
      expect.objectContaining({
        product_id: screenId,
        standard: 'CE',
        kind: 'expired',
        blocking: true,
        message: `LAWNLED-P1.8: CE certificate CERT-0001 expired on ${plus(-5)}`,
      }),
    ]);

    const refused = await sales.post(`/quotations/${id}/submit`).send({}).expect(422);
    expect(refused.body).toMatchObject({ code: 'certificate_expired' });
    const sent = await sales
      .post(`/quotations/${id}/submit`)
      .send({ acknowledgeCertificates: true })
      .expect(201);
    expect(sent.body.status).toBe('pending_approval');
    const request = await t.db
      .selectFrom('approval_requests')
      .select('title')
      .where('document_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(request.title).toMatch(/certificate warning$/);
    const audit = await t.db
      .selectFrom('audit_log')
      .select('after')
      .where('entity_id', '=', id)
      .where('action', '=', 'quotation.submitted')
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(audit.after)).toMatch(/CE certificate CERT-0001 expired/);
  });

  it('clears once renewed, reminds when it ends before the quote does, and flags a suspension', async () => {
    const qm = await as(t, QM);
    const sales = await as(t, SALES);
    await qm
      .post('/quality/certificates')
      .send({
        kind: 'product',
        standard: 'CE',
        title: 'CE for LawnLED indoor displays (renewed)',
        productFamily: 'LAWN',
        issuedOn: plus(-4),
        expiresOn: plus(1000),
      })
      .expect(201);
    const ul = await qm
      .post('/quality/certificates')
      .send({
        kind: 'product',
        standard: 'UL 62368-1',
        title: 'UL for the media player',
        productId: playerId,
        issuedOn: plus(-300),
        expiresOn: plus(10),
      })
      .expect(201);
    const id = await quote([screenId, playerId]);
    let q = await sales.get(`/quotations/${id}`).expect(200);
    expect(q.body.certificate_warnings).toEqual([
      expect.objectContaining({
        product_id: playerId,
        kind: 'expires_before_validity',
        blocking: false,
      }),
    ]);
    await qm
      .post(`/quality/certificates/${ul.body.id}/status`)
      .send({ status: 'suspended', reason: 'Surveillance audit missed' })
      .expect(201);
    q = await sales.get(`/quotations/${id}`).expect(200);
    expect(q.body.certificate_warnings).toEqual([
      expect.objectContaining({ product_id: playerId, kind: 'suspended', blocking: true }),
    ]);
  });
});
