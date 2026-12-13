import { as, bidDecided, createUser, REVIEW_OK, setup, teardown, TestContext } from './helpers';

/**
 * Submittal register (PRJ-4) and drawing approval before production
 * (MFG-4), development plan of 2026-12-13: what goes to the customer is
 * numbered with revisions and the customer's answer (A-D) on file; stage 3,
 * drawing milestones and production release wait for approved shop
 * drawings unless the project manager records that none are needed.
 */
describe('submittal register and drawing approval (e2e)', () => {
  let t: TestContext;
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const MGR = 'manager@test.local';
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const PM = 'pm@test.local';
  const ENG = 'engineer@test.local';
  const FIN = 'finance@test.local';
  const WHM = 'warehouse@test.local';
  const APPROVERS = [MGR, OPS, CEO, FIN];

  let screenId: string;
  let cabinetId: string;
  let soId: string;
  let projectId: string;
  let moId: string;
  let today: string;

  interface Item {
    id: string;
    number: string;
    revision: number;
    status: string;
    latest: boolean;
    overdue: boolean;
    due_on: string | null;
    submitted_on: string | null;
    response_document_name: string | null;
  }
  interface Register {
    drawings_required: boolean;
    gate: { ok: boolean; waived: boolean; reason: string | null; pending: unknown[] };
    items: Item[];
  }

  const approveAll = async (documentId: string) => {
    for (let round = 0; round < 5; round++) {
      let progressed = false;
      for (const a of APPROVERS) {
        const api = await as(t, a);
        const inbox = await api.get('/approvals/inbox').expect(200);
        const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
        if (!req) continue;
        await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
        progressed = true;
      }
      if (!progressed) break;
    }
  };
  const upload = async (name: string, category = 'drawing', project = projectId) =>
    (
      await (
        await as(t, PM)
      )
        .post('/documents')
        .field('entityType', 'project')
        .field('entityId', project)
        .field('category', category)
        .attach('file', Buffer.from(`%PDF-1.4 ${name}`), { filename: name })
        .expect(201)
    ).body.id as string;
  const addDays = (day: string, n: number) => {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };

  beforeAll(async () => {
    t = await setup();
    const opsId = await createUser(t, OPS, ['ops_director']);
    const ceoId = await createUser(t, CEO, ['ceo'], { group: true });
    const mgrId = await createUser(t, MGR, ['manager'], { managerId: opsId });
    await createUser(t, SALES, ['sales_engineer'], { managerId: mgrId });
    await createUser(t, EST, ['estimator'], { managerId: mgrId });
    await createUser(t, PM, ['project_manager'], { managerId: opsId });
    await createUser(t, ENG, ['engineer'], { managerId: opsId });
    await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    await createUser(t, WHM, ['warehouse_manager'], { managerId: opsId });
    today = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);

    const admin = await as(t, 'admin@test.local');
    const moduleId = (
      await admin
        .post('/products')
        .send({
          sku: 'SUB-MOD',
          name: 'LED module',
          kind: 'component',
          purchasePrice: '100',
          brand: 'Acme',
          mpn: 'SUB-MOD',
        })
        .expect(201)
    ).body.id;
    const own = async (sku: string, name: string) =>
      (
        await admin
          .post('/products')
          .send({
            sku,
            name,
            kind: 'finished_good',
            isManufactured: true,
            isPurchased: false,
            family: 'LAWN',
          })
          .expect(201)
      ).body.id as string;
    screenId = await own('SUB-SCREEN', 'LawnLED screen');
    cabinetId = await own('SUB-CAB', 'LawnLED control cabinet');
    // Released BoMs, so production can be planned for both.
    const eng = await as(t, ENG);
    for (const productId of [screenId, cabinetId]) {
      const bom = await eng.post(`/products/${productId}/boms`).send({}).expect(201);
      await eng
        .put(`/boms/${bom.body.id}`)
        .send({ lines: [{ componentProductId: moduleId, quantity: '4' }] })
        .expect(200);
      await eng.post(`/boms/${bom.body.id}/submit`).send({}).expect(201);
      await approveAll(bom.body.id);
      await (await as(t, OPS)).post(`/boms/${bom.body.id}/release`).send({}).expect(201);
    }

    // Quote, order and project.
    const customerId = (
      await (
        await as(t, SALES)
      )
        .post('/customers')
        .send({ name: 'Mall Screens LLC', vatTrn: '100000000000302' })
        .expect(201)
    ).body.id;
    const line = (productId: string, quantity: string) => ({
      productId,
      description: 'LawnLED',
      quantity,
      unitCost: '10000',
      costCurrency: 'AED',
      shippingPct: '0',
      marginPct: '50',
    });
    const q = await (
      await as(t, EST)
    )
      .post('/quotations')
      .send({
        customerId,
        projectName: 'Mall atrium screen',
        paymentTerms: '30% advance with PO, 70% on delivery',
        options: [
          {
            name: 'Option 1',
            sections: [{ title: 'Screen', lines: [line(screenId, '2'), line(cabinetId, '1')] }],
          },
        ],
      })
      .expect(201);
    await bidDecided(t, q.body.id);
    await (await as(t, EST)).post(`/quotations/${q.body.id}/submit`).send({}).expect(201);
    await approveAll(q.body.id);
    soId = (
      await (
        await as(t, MGR)
      )
        .post(`/quotations/${q.body.id}/convert`)
        .send({
          optionId: q.body.options[0].id,
          customerPoNumber: 'MS-PO-1',
          customerPoDate: today,
          review: REVIEW_OK,
        })
        .expect(201)
    ).body.id;
    const pm = await as(t, PM);
    await pm
      .post('/documents')
      .field('entityType', 'sales_order')
      .field('entityId', soId)
      .field('category', 'contract')
      .attach('file', Buffer.from('%PDF-1.4 PO'), { filename: 'MS-PO-1.pdf' })
      .expect(201);
    projectId = (await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(201)).body.id;
    await pm.post(`/projects/${projectId}/submit`).send({}).expect(201);
    await approveAll(projectId);
  });
  afterAll(() => teardown(t));

  it('holds production and procurement until the shop drawings are approved (MFG-4)', async () => {
    const whm = await as(t, WHM);
    const plan = await whm.post(`/sales-orders/${soId}/plan-production`).send({}).expect(201);
    expect(plan.body.created).toHaveLength(2);
    const orders = (await whm.get(`/production-orders?salesOrderId=${soId}`).expect(200)).body;
    moId = orders.find((o: { product_id: string }) => o.product_id === screenId).id;
    const mo = await whm.get(`/production-orders/${moId}`).expect(200);
    expect(mo.body.drawings).toMatchObject({ project_id: projectId, ok: false, waived: false });

    const ops = await as(t, OPS);
    const held = await ops.post(`/production-orders/${moId}/release`).expect(409);
    expect(held.body.code).toBe('drawings_not_approved');
    expect(held.body.message).toMatch(/no shop drawing for this product/);

    const pm = await as(t, PM);
    const stage = await pm.post(`/projects/${projectId}/stage`).send({ stage: 3 }).expect(409);
    expect(stage.body.code).toBe('drawings_not_approved');
    expect(stage.body.message).toMatch(/Procurement \(stage 3\)/);
  });

  it('keeps the register: numbers, revisions and the customer answers on file (PRJ-4)', async () => {
    // Only those who keep the register can write to it.
    await (
      await as(t, SALES)
    )
      .post(`/projects/${projectId}/submittals`)
      .send({ kind: 'shop_drawing', title: 'x' })
      .expect(403);

    const eng = await as(t, ENG);
    let reg: Register = (
      await eng
        .post(`/projects/${projectId}/submittals`)
        .send({ kind: 'shop_drawing', title: 'Screen shop drawings', productId: screenId })
        .expect(201)
    ).body;
    const first = reg.items[0];
    expect(first).toMatchObject({ revision: 0, status: 'draft', latest: true });
    expect(first.number).toMatch(/^SHA-SUB-\d{2}-\d+-001$/);

    // Sent only with the file on record.
    const nothing = await eng.post(`/projects/submittals/${first.id}/submit`).send({}).expect(422);
    expect(nothing.body.message).toMatch(/Attach the file/);
    const sent = await upload('screen-shop-drawings-r0.pdf');
    reg = (
      await eng
        .post(`/projects/submittals/${first.id}/submit`)
        .send({ documentId: sent })
        .expect(201)
    ).body;
    expect(reg.items[0]).toMatchObject({
      status: 'submitted',
      submitted_on: today,
      due_on: addDays(today, 14),
    });
    // A draft only changes before it is sent.
    await eng.patch(`/projects/submittals/${first.id}`).send({ title: 'y' }).expect(409);

    // The answer: an approval needs the customer's own reply on file; comments for B, C, D.
    const answer = (body: object) => eng.post(`/projects/submittals/${first.id}/answer`).send(body);
    expect((await answer({ status: 'approved' }).expect(422)).body.message).toMatch(
      /customer's reply/,
    );
    expect(
      (await answer({ status: 'approved', documentId: sent }).expect(422)).body.message,
    ).toMatch(/not the file that was sent/);
    await answer({ status: 'revise_resubmit' }).expect(422);
    await answer({ status: 'revise_resubmit', note: 'x', respondedOn: addDays(today, 1) }).expect(
      422,
    );
    reg = (
      await answer({
        status: 'revise_resubmit',
        note: 'Show the access door on the left side',
        responseBy: 'Consultant',
      }).expect(201)
    ).body;
    expect(reg.items[0].status).toBe('revise_resubmit');
    expect(reg.gate.ok).toBe(false);

    // Code C still holds production.
    const held = await (await as(t, OPS)).post(`/production-orders/${moId}/release`).expect(409);
    expect(held.body.message).toMatch(/rev 0 "Screen shop drawings" \(C revise and resubmit\)/);

    // Resubmission: same number, next revision.
    reg = (await eng.post(`/projects/submittals/${first.id}/revise`).expect(201)).body;
    await eng.post(`/projects/submittals/${first.id}/revise`).expect(409); // already revised
    const rev1 = reg.items.find((i) => i.number === first.number && i.revision === 1)!;
    expect(rev1).toMatchObject({ status: 'draft', latest: true });
    expect(reg.items.find((i) => i.revision === 0)!.latest).toBe(false);
    await eng
      .post(`/projects/submittals/${rev1.id}/submit`)
      .send({ documentId: await upload('screen-shop-drawings-r1.pdf') })
      .expect(201);
    const stamped = await upload('screen-r1-stamped-B.pdf');
    reg = (
      await eng
        .post(`/projects/submittals/${rev1.id}/answer`)
        .send({
          status: 'approved_as_noted',
          note: 'Approved; paint the frame RAL 9005',
          responseBy: 'Consultant',
          documentId: stamped,
        })
        .expect(201)
    ).body;
    expect(reg.items.find((i) => i.id === rev1.id)).toMatchObject({
      status: 'approved_as_noted',
      response_document_name: 'screen-r1-stamped-B.pdf',
    });
  });

  it('checks the drawings of the product being built, plus those that name no product', async () => {
    const ops = await as(t, OPS);
    // The screen's drawings are approved (B): its order is released.
    const released = await ops.post(`/production-orders/${moId}/release`).expect(201);
    expect(released.body.status).toBe('released');
    expect(released.body.drawings.ok).toBe(true);

    // A general drawing (no product) waiting for the customer holds the cabinet's order.
    const eng = await as(t, ENG);
    const reg: Register = (
      await eng
        .post(`/projects/${projectId}/submittals`)
        .send({ kind: 'shop_drawing', title: 'General arrangement' })
        .expect(201)
    ).body;
    const ga = reg.items.find((i) => i.status === 'draft')!;
    await eng
      .post(`/projects/submittals/${ga.id}/submit`)
      .send({ documentId: await upload('general-arrangement.pdf') })
      .expect(201);
    const orders = (await ops.get(`/production-orders?salesOrderId=${soId}`).expect(200)).body;
    const cabinetMo = orders.find((o: { product_id: string }) => o.product_id === cabinetId).id;
    const held = await ops.post(`/production-orders/${cabinetMo}/release`).expect(409);
    expect(held.body.message).toMatch(
      /SHA-SUB-\d{2}-\d+-002 rev 0 "General arrangement" \(with the customer\)/,
    );

    // Other kinds (a method statement) are tracked but hold nothing.
    await eng
      .post(`/projects/${projectId}/submittals`)
      .send({ kind: 'method_statement', title: 'Installation method statement' })
      .expect(201);

    await eng
      .post(`/projects/submittals/${ga.id}/answer`)
      .send({ status: 'approved', documentId: await upload('ga-stamped-A.pdf') })
      .expect(201);
    await ops.post(`/production-orders/${cabinetMo}/release`).expect(201);

    // Stage 3 opens once every shop drawing is approved.
    const pm = await as(t, PM);
    const s3 = await pm.post(`/projects/${projectId}/stage`).send({ stage: 3 }).expect(201);
    expect(s3.body.stage).toBe(3);
  });

  it('withdraws what is no longer needed and reports overdue replies once', async () => {
    const eng = await as(t, ENG);
    let reg: Register = (
      await eng
        .post(`/projects/${projectId}/submittals`)
        .send({ kind: 'sample', title: 'Frame colour sample' })
        .expect(201)
    ).body;
    const sample = reg.items.find((i) => i.status === 'draft' && i.revision === 0)!;
    await eng
      .post(`/projects/submittals/${sample.id}/submit`)
      .send({
        documentId: await upload('sample-photo.pdf', 'photo'),
        submittedOn: addDays(today, -20),
        dueOn: addDays(today, -6),
      })
      .expect(201);
    reg = (await eng.get(`/projects/${projectId}/submittals`).expect(200)).body;
    expect(reg.items.find((i) => i.id === sample.id)!.overdue).toBe(true);

    const admin = await as(t, 'admin@test.local');
    const run = await admin.post('/governance/jobs/projects.submittals_overdue/run').expect(201);
    expect(run.body.result.overdue).toBe(1);
    const again = await admin.post('/governance/jobs/projects.submittals_overdue/run').expect(201);
    expect(again.body.result.overdue).toBe(0);
    const pmUser = await t.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', PM)
      .executeTakeFirstOrThrow();
    const note = await t.db
      .selectFrom('notifications')
      .select(['title', 'link'])
      .where('user_id', '=', pmUser.id)
      .where('type', '=', 'project.submittal_overdue')
      .execute();
    expect(note).toHaveLength(1);
    expect(note[0].link).toBe(`/projects/${projectId}`);

    await eng.post(`/projects/submittals/${sample.id}/withdraw`).send({ reason: '' }).expect(400);
    reg = (
      await eng
        .post(`/projects/submittals/${sample.id}/withdraw`)
        .send({ reason: 'Customer chose the colour on site' })
        .expect(201)
    ).body;
    expect(reg.items.find((i) => i.id === sample.id)!.status).toBe('withdrawn');
    await eng
      .post(`/projects/submittals/${sample.id}/withdraw`)
      .send({ reason: 'again' })
      .expect(409);
  });

  it('proves a drawing milestone only with the drawings approved, or recorded as not needed', async () => {
    const pm = await as(t, PM);
    // A separate project with a stage-2 checkpoint milestone.
    const p = await pm
      .post('/projects')
      .send({ name: 'Showroom demo wall', contractValue: '50000' })
      .expect(201);
    const id = p.body.id as string;
    await pm
      .put(`/projects/${id}/wbs`)
      .send({ nodes: [{ code: '1', name: 'Wall', category: 'materials', budgetCost: '30000' }] })
      .expect(200);
    await pm
      .put(`/projects/${id}/milestones`)
      .send({ milestones: [{ name: 'Drawings approved', stage: 2, proofKind: 'drawing' }] })
      .expect(200);
    await pm.post(`/projects/${id}/submit`).send({}).expect(201);
    await approveAll(id);
    await pm.post(`/projects/${id}/stage`).send({ stage: 2 }).expect(201);
    const project = await pm.get(`/projects/${id}`).expect(200);
    const milestone = project.body.milestones[0];
    const drawing = await upload('demo-wall-layout.pdf', 'drawing', id);
    const refused = await pm
      .post(`/projects/${id}/milestones/${milestone.id}/achieve`)
      .send({ proofDocumentId: drawing })
      .expect(409);
    expect(refused.body.code).toBe('drawings_not_approved');

    // The project manager records that no drawing approval is needed.
    await (
      await as(t, ENG)
    )
      .put(`/projects/${id}/drawing-approval`)
      .send({ required: false, note: 'Internal showroom, no customer approval' })
      .expect(403);
    const reg: Register = (
      await pm
        .put(`/projects/${id}/drawing-approval`)
        .send({ required: false, note: 'Internal showroom, no customer approval' })
        .expect(200)
    ).body;
    expect(reg).toMatchObject({ drawings_required: false, gate: { ok: true, waived: true } });
    await pm
      .post(`/projects/${id}/milestones/${milestone.id}/achieve`)
      .send({ proofDocumentId: drawing })
      .expect(201);
    const audit = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('entity_id', '=', id)
      .where('action', '=', 'project.drawing_approval_rule')
      .execute();
    expect(audit).toHaveLength(1);
  });
});
