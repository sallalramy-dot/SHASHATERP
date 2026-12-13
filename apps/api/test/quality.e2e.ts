import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Quality (ISO 9001) against a real database: a controlled document
 * approved by an independent Quality Manager and revised; an NCR raised by
 * any employee, decided by Quality and blocked from closing until its CAPA
 * exists; a CAPA worked by its owner and verified by someone else; a
 * supplier disapproved by evaluation and refused on a new PO; certificates
 * with expiry and surveillance reminders; and an internal audit whose
 * auditor may not audit their own area.
 */
describe('quality (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const QM = 'quality@test.local';
  const QM2 = 'quality2@test.local';
  const EMP = 'employee@test.local';
  const PROC = 'procurement@test.local';
  const ENG = 'engineer@test.local';
  const ids: Record<string, string> = {};

  const approve = async (who: string, documentId: string) => {
    const api = await as(t, who);
    const inbox = await api.get('/approvals/inbox').expect(200);
    const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
    expect(req).toBeTruthy();
    await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
  };

  beforeAll(async () => {
    t = await setup();
    ids.ceo = await createUser(t, 'ceo@test.local', ['ceo'], { group: true });
    ids.ops = await createUser(t, 'ops@test.local', ['ops_director'], { managerId: ids.ceo });
    ids.qm = await createUser(t, QM, ['quality_manager'], { managerId: ids.ops });
    ids.qm2 = await createUser(t, QM2, ['quality_manager'], { managerId: ids.ops });
    ids.emp = await createUser(t, EMP, ['employee'], { managerId: ids.ops });
    ids.eng = await createUser(t, ENG, ['engineer'], { managerId: ids.ops });
    ids.proc = await createUser(t, PROC, ['procurement_manager'], { managerId: ids.ops });
  });
  afterAll(() => teardown(t));

  it('controls a document: first issue approved by another Quality Manager, then revised', async () => {
    const qm = await as(t, QM);
    const doc = await qm
      .post('/quality/documents')
      .send({
        title: 'Control of nonconforming output',
        docType: 'procedure',
        isoClauses: ['8.7'],
        processArea: 'Production',
      })
      .expect(201);
    expect(doc.body).toMatchObject({ code: 'QP-001', status: 'draft' });
    const rev = doc.body.revisions[0];
    expect(rev).toMatchObject({ revision: 'A', status: 'draft' });

    // No file yet: refused.
    const noFile = await qm.post(`/quality/revisions/${rev.id}/submit`).expect(422);
    expect(noFile.body.message).toMatch(/Attach the document file/);
    await qm
      .post('/documents')
      .field('entityType', 'qms_revision')
      .field('entityId', rev.id)
      .attach('file', Buffer.from('procedure text'), {
        filename: 'QP-001 A.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    await qm.post(`/quality/revisions/${rev.id}/submit`).expect(201);
    // The author cannot approve their own document; the other QM can.
    const own = await qm.get('/approvals/inbox').expect(200);
    expect(own.body.some((r: { document_id: string }) => r.document_id === rev.id)).toBe(false);
    await approve(QM2, rev.id);
    const effective = await qm.get(`/quality/documents/${doc.body.id}`).expect(200);
    expect(effective.body).toMatchObject({ status: 'effective', current_revision: 'A' });
    expect(effective.body.next_review).toBeTruthy();

    // Everyone reads documents in force.
    const list = await (await as(t, EMP)).get('/quality/documents').expect(200);
    expect(list.body[0]).toMatchObject({ code: 'QP-001' });

    // Revision B: the old one stays in force until B is approved.
    const b = await qm
      .post(`/quality/documents/${doc.body.id}/revise`)
      .send({ changeSummary: 'Add the scrap approval step' })
      .expect(201);
    const revB = b.body.revisions.find((r: { revision: string }) => r.revision === 'B');
    expect(b.body).toMatchObject({ status: 'effective', current_revision: 'A' });
    await qm
      .post(`/quality/documents/${doc.body.id}/revise`)
      .send({ changeSummary: 'Again' })
      .expect(409);
    await qm
      .post('/documents')
      .field('entityType', 'qms_revision')
      .field('entityId', revB.id)
      .attach('file', Buffer.from('procedure text B'), {
        filename: 'QP-001 B.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    await qm.post(`/quality/revisions/${revB.id}/submit`).expect(201);
    await approve(QM2, revB.id);
    const after = await qm.get(`/quality/documents/${doc.body.id}`).expect(200);
    expect(after.body.current_revision).toBe('B');
    expect(
      after.body.revisions.map(
        (r: { revision: string; status: string }) => `${r.revision}:${r.status}`,
      ),
    ).toEqual(['B:effective', 'A:superseded']);
  });

  it('runs an NCR and its CAPA with independent verification', async () => {
    const emp = await as(t, EMP);
    const qm = await as(t, QM);
    const ncr = await emp
      .post('/quality/ncrs')
      .send({
        title: 'Dead pixels on cabinet 3 after burn-in',
        source: 'final_inspection',
        severity: 'major',
        serialNo: 'LAWN-0001-A-0003',
      })
      .expect(201);
    expect(ncr.body.number).toMatch(/^NCR-\d{2}-0001$/);
    expect(ncr.body).toMatchObject({ status: 'open', capa_required: true });
    // An employee cannot decide the disposition.
    await emp.patch(`/quality/ncrs/${ncr.body.id}`).send({ disposition: 'scrap' }).expect(403);

    await qm
      .patch(`/quality/ncrs/${ncr.body.id}`)
      .send({
        rootCause: 'Module batch with weak solder joints',
        disposition: 'rework',
        costAed: '1250.00',
      })
      .expect(200);
    const blocked = await qm.post(`/quality/ncrs/${ncr.body.id}/close`).send({}).expect(422);
    expect(blocked.body.message).toMatch(/raise a corrective action/);

    const capa = await qm
      .post('/quality/capas')
      .send({
        title: 'Burn-in screening of LED modules',
        problem: 'Weak solder joints reach final inspection',
        ncrId: ncr.body.id,
        ownerId: ids.eng,
        actions: [{ description: 'Add 24 h burn-in at incoming for module batches' }],
      })
      .expect(201);
    expect(capa.body.number).toMatch(/^CAPA-\d{2}-0001$/);
    await qm.post(`/quality/ncrs/${ncr.body.id}/close`).send({ notes: 'Reworked' }).expect(201);

    // The owner works the CAPA.
    const eng = await as(t, ENG);
    const notReady = await eng.post(`/quality/capas/${capa.body.id}/ready`).expect(422);
    expect(notReady.body.message).toMatch(/root cause/);
    await eng
      .patch(`/quality/capas/${capa.body.id}`)
      .send({ rootCause: 'No burn-in at incoming', rootCauseMethod: 'five_whys' })
      .expect(200);
    await eng.patch(`/quality/capas/${capa.body.id}`).send({ dueDate: '2030-01-01' }).expect(403);
    await eng
      .post(`/quality/capas/${capa.body.id}/actions/${capa.body.actions[0].id}/done`)
      .send({})
      .expect(201);
    const ready = await eng.post(`/quality/capas/${capa.body.id}/ready`).expect(201);
    expect(ready.body).toMatchObject({ status: 'verification' });
    await eng
      .post(`/quality/capas/${capa.body.id}/verify`)
      .send({ result: 'effective', notes: 'x'.repeat(5) })
      .expect(403);
    const closed = await qm
      .post(`/quality/capas/${capa.body.id}/verify`)
      .send({ result: 'effective', notes: 'No repeat in 3 batches' })
      .expect(201);
    expect(closed.body).toMatchObject({ status: 'closed', effectiveness_result: 'effective' });
  });

  it('flags and blocks POs to a supplier disapproved by Quality', async () => {
    const proc = await as(t, PROC);
    const qm = await as(t, QM);
    const sup = await proc
      .post('/suppliers')
      .send({ name: 'Weak Cables Trading', currency: 'AED' })
      .expect(201);
    await (
      await as(t, 'ceo@test.local')
    )
      .post(`/suppliers/${sup.body.id}/approve`)
      .send({})
      .expect(200);
    const product = await (
      await as(t, ADMIN)
    )
      .post('/products')
      .send({ sku: 'CABLE-01', name: 'Cable', kind: 'component', brand: 'Acme', mpn: 'CABLE-01' })
      .expect(201);
    const po = await proc
      .post('/purchase-orders')
      .send({
        supplierId: sup.body.id,
        lines: [{ productId: product.body.id, quantity: '1', unitPrice: '10' }],
      })
      .expect(201);
    expect(po.body.supplier_quality).toMatchObject({
      quality_status: 'not_evaluated',
      message: 'Not yet evaluated by Quality',
    });

    // The buyer cannot evaluate suppliers.
    await proc
      .post(`/quality/suppliers/${sup.body.id}/evaluations`)
      .send({ scores: [] })
      .expect(403);
    const facts = await qm.get(`/quality/suppliers/${sup.body.id}`).expect(200);
    expect(facts.body.metrics).toMatchObject({ orders: 0, ncrs: 0 });
    const override = await qm
      .post(`/quality/suppliers/${sup.body.id}/evaluations`)
      .send({
        scores: [
          { code: 'quality', score: 30 },
          { code: 'delivery', score: 40 },
          { code: 'price', score: 60 },
          { code: 'service', score: 50 },
        ],
        result: 'approved',
      })
      .expect(422);
    expect(override.body.message).toMatch(/gives "disapproved"/);
    const evaluated = await qm
      .post(`/quality/suppliers/${sup.body.id}/evaluations`)
      .send({
        scores: [
          { code: 'quality', score: 30 },
          { code: 'delivery', score: 40 },
          { code: 'price', score: 60 },
          { code: 'service', score: 50 },
        ],
      })
      .expect(201);
    expect(evaluated.body.history[0]).toMatchObject({
      result: 'disapproved',
      total_score: '40.50',
    });

    const refused = await proc
      .post('/purchase-orders')
      .send({
        supplierId: sup.body.id,
        lines: [{ productId: product.body.id, quantity: '1', unitPrice: '10' }],
      })
      .expect(422);
    expect(refused.body.message).toMatch(/disapproved by Quality/);
    await proc.post(`/purchase-orders/${po.body.id}/submit`).expect(422);

    // Set to warn only: allowed, and flagged.
    await qm.patch('/quality/settings').send({ poDisapprovedSupplier: 'warn' }).expect(200);
    const flagged = await proc.get(`/purchase-orders/${po.body.id}`).expect(200);
    expect(flagged.body.supplier_quality.message).toBe('Disapproved by Quality');
    await qm.patch('/quality/settings').send({ poDisapprovedSupplier: 'block' }).expect(200);
  });

  it('keeps certificates with expiry and surveillance reminders, sent once', async () => {
    const qm = await as(t, QM);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
    const plus = (days: number) =>
      new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    const iso = await qm
      .post('/quality/certificates')
      .send({
        kind: 'management_system',
        standard: 'ISO 9001:2015',
        title: 'Quality management system',
        issuer: 'Demo certification body',
        issuedOn: plus(-1000),
        expiresOn: plus(25),
        surveillanceMonths: 12,
        nextSurveillance: plus(40),
      })
      .expect(201);
    expect(iso.body).toMatchObject({ code: 'CERT-0001', validity: 'expiring' });
    await qm
      .post('/quality/certificates')
      .send({ kind: 'product', standard: 'CE', title: 'CE for indoor displays' })
      .expect(422);
    await qm
      .post('/quality/certificates')
      .send({
        kind: 'product',
        standard: 'CE',
        title: 'CE for indoor displays',
        productFamily: 'lawn',
      })
      .expect(201);

    const admin = await as(t, ADMIN);
    const run = await admin.post('/governance/jobs/quality.reminders/run').expect(201);
    expect(run.body.result.sent).toMatchObject({ certificate: 1, certificate_surveillance: 1 });
    const again = await admin.post('/governance/jobs/quality.reminders/run').expect(201);
    expect(again.body.result.sent).toEqual({});
    const notes = await t.db
      .selectFrom('notifications')
      .select('title')
      .where('user_id', '=', ids.qm)
      .where('type', '=', 'quality.certificate_reminder')
      .execute();
    expect(notes[0].title).toMatch(/expires in 25 days/);

    // A surveillance audit done moves the next surveillance on 12 months.
    const audit = await qm
      .post('/quality/audits')
      .send({
        kind: 'surveillance',
        title: 'ISO 9001 surveillance 1',
        plannedDate: today,
        externalAuditor: 'Demo certification body',
        certificateId: iso.body.id,
      })
      .expect(201);
    await qm.post(`/quality/audits/${audit.body.id}/start`).expect(201);
    await qm
      .post(`/quality/audits/${audit.body.id}/complete`)
      .send({ summary: 'No findings' })
      .expect(201);
    const cert = await qm.get(`/quality/certificates/${iso.body.id}`).expect(200);
    // Capped: the certificate expires before the next surveillance would be due.
    expect(cert.body.next_surveillance).toBeNull();
  });

  it('runs an internal audit: independent auditor, NC findings need a CAPA to close', async () => {
    const qm = await as(t, QM);
    const own = await qm
      .post('/quality/audits')
      .send({
        kind: 'internal',
        title: 'Purchasing process',
        plannedDate: '2027-01-15',
        leadAuditorId: ids.proc,
        auditeeId: ids.proc,
      })
      .expect(422);
    expect(own.body.message).toMatch(/cannot audit their own area/);
    const audit = await qm
      .post('/quality/audits')
      .send({
        kind: 'internal',
        title: 'Purchasing process',
        processArea: 'Procurement',
        isoClauses: ['8.4'],
        plannedDate: '2027-01-15',
        leadAuditorId: ids.qm2,
        auditeeId: ids.proc,
      })
      .expect(201);
    expect(audit.body.number).toMatch(/^AUD-\d{2}-0002$/);
    await qm.post(`/quality/audits/${audit.body.id}/start`).expect(201);
    const withFindings = await qm
      .post(`/quality/audits/${audit.body.id}/findings`)
      .send({ kind: 'minor_nc', clause: '8.4.1', description: 'Two suppliers never evaluated' })
      .expect(201);
    await qm
      .post(`/quality/audits/${audit.body.id}/findings`)
      .send({ kind: 'observation', description: 'Approved vendor list printed, not live' })
      .expect(201);
    await qm
      .post(`/quality/audits/${audit.body.id}/complete`)
      .send({ summary: 'One minor NC' })
      .expect(201);
    const early = await qm.post(`/quality/audits/${audit.body.id}/close`).expect(422);
    expect(early.body.message).toMatch(/Raise a CAPA for finding 1/);
    await qm
      .post('/quality/capas')
      .send({
        title: 'Evaluate all active suppliers',
        problem: 'Suppliers in use without evaluation',
        auditFindingId: withFindings.body.findings[0].id,
        ownerId: ids.proc,
      })
      .expect(201);
    const closed = await qm.post(`/quality/audits/${audit.body.id}/close`).expect(201);
    expect(closed.body.status).toBe('closed');

    const overview = await qm.get('/quality/overview').expect(200);
    expect(overview.body.ncrs).toMatchObject({ this_year: 1, cost_this_year: '1250.00' });
    expect(overview.body.capas.open).toBe(1);
    expect(overview.body.certificates.active).toBe(2);
  });
});
