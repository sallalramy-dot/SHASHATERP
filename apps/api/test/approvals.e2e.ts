import { sql } from 'kysely';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * The approval engine against a real database, using the seeded starter DoA
 * for quotations: line manager always, Operations Director from AED 100,000,
 * CEO from AED 500,000.
 */
describe('approval engine (e2e)', () => {
  let t: TestContext;
  let managerId: string;

  const quote = (id: string, total: string, revision = 1, extra: Record<string, unknown> = {}) => ({
    documentType: 'quotation',
    documentId: id,
    documentNumber: `QT-${id}`,
    revision,
    title: `Quotation ${id}`,
    amount: total,
    currency: 'AED',
    materialFields: { total, customer: 'ACME', paymentTerms: '30 days', ...extra },
  });

  beforeAll(async () => {
    t = await setup();
    managerId = await createUser(t, 'manager@test.local', ['manager']);
    await createUser(t, 'sales@test.local', ['employee'], { managerId });
    await createUser(t, 'ops@test.local', ['ops_director']);
    await createUser(t, 'ceo@test.local', ['ceo'], { group: true });
    await createUser(t, 'other@test.local', ['employee']);
  });
  afterAll(() => teardown(t));

  it('routes a small quotation to the line manager only', async () => {
    const sales = await as(t, 'sales@test.local');
    const res = await sales.post('/approvals/requests').send(quote('small', '50000')).expect(201);
    expect(res.body.status).toBe('pending');
    expect(res.body.steps.map((s: { name: string }) => s.name)).toEqual(['Line manager']);
    expect(res.body.steps[0].approver_user_id).toBe(managerId);

    const manager = await as(t, 'manager@test.local');
    const inbox = await manager.get('/approvals/inbox').expect(200);
    expect(inbox.body.map((r: { document_id: string }) => r.document_id)).toContain('small');

    const approved = await manager
      .post(`/approvals/requests/${res.body.id}/approve`)
      .send({})
      .expect(200);
    expect(approved.body.status).toBe('approved');
  });

  it('routes a large quotation through manager, Operations Director and CEO in order', async () => {
    const sales = await as(t, 'sales@test.local');
    const res = await sales
      .post('/approvals/requests')
      .send(quote('large', '1200000.00'))
      .expect(201);
    const id = res.body.id;
    expect(res.body.steps.map((s: { name: string }) => s.name)).toEqual([
      'Line manager',
      'Operations Director',
      'CEO',
    ]);

    const ops = await as(t, 'ops@test.local');
    const ceo = await as(t, 'ceo@test.local');
    const manager = await as(t, 'manager@test.local');

    // Out of order: not the current step.
    await ops.post(`/approvals/requests/${id}/approve`).send({}).expect(403);
    await manager.post(`/approvals/requests/${id}/approve`).send({ comment: 'ok' }).expect(200);
    await ceo.post(`/approvals/requests/${id}/approve`).send({}).expect(403);
    await ops.post(`/approvals/requests/${id}/approve`).send({}).expect(200);
    const done = await ceo.post(`/approvals/requests/${id}/approve`).send({}).expect(200);

    expect(done.body.status).toBe('approved');
    expect(done.body.steps.every((s: { status: string }) => s.status === 'approved')).toBe(true);
    await ceo.post(`/approvals/requests/${id}/approve`).send({}).expect(409);
  });

  it('never lets the initiator approve their own request', async () => {
    // The manager submits; the manager's own step would be their line manager,
    // so use a role-only policy to put them in the chain.
    const admin = await as(t, 'admin@test.local');
    await admin
      .put('/approvals/policies/expense_claim')
      .send({
        name: 'Expenses',
        steps: [{ name: 'Manager', approverKind: 'role', approverRoleId: t.roleIds.manager }],
      })
      .expect(200);
    await createUser(t, 'manager2@test.local', ['manager']);

    const manager = await as(t, 'manager@test.local');
    const res = await manager
      .post('/approvals/requests')
      .send({ ...quote('exp1', '100'), documentType: 'expense_claim' })
      .expect(201);
    const denied = await manager
      .post(`/approvals/requests/${res.body.id}/approve`)
      .send({})
      .expect(403);
    expect(denied.body.message).toMatch(/you submitted/);
    const manager2 = await as(t, 'manager2@test.local');
    await manager2.post(`/approvals/requests/${res.body.id}/approve`).send({}).expect(200);
  });

  it('refuses a submission when a step has no possible approver', async () => {
    const other = await as(t, 'other@test.local'); // no line manager set
    const res = await other.post('/approvals/requests').send(quote('nomgr', '10')).expect(422);
    expect(res.body.message).toMatch(/line manager/);
  });

  it('requires a comment to reject, and tells the initiator', async () => {
    const sales = await as(t, 'sales@test.local');
    const manager = await as(t, 'manager@test.local');
    const res = await sales.post('/approvals/requests').send(quote('rej', '20000')).expect(201);
    await manager.post(`/approvals/requests/${res.body.id}/reject`).send({}).expect(400);
    const rejected = await manager
      .post(`/approvals/requests/${res.body.id}/reject`)
      .send({ comment: 'Margin too low' })
      .expect(200);
    expect(rejected.body.status).toBe('rejected');

    const notes = await (await as(t, 'sales@test.local', null)).get('/notifications').expect(200);
    expect(
      notes.body.some(
        (n: { type: string; body: string }) =>
          n.type === 'approval.rejected' && n.body.includes('Margin too low'),
      ),
    ).toBe(true);
  });

  it('invalidates an approval when a material field changes, and re-approves the new revision', async () => {
    const sales = await as(t, 'sales@test.local');
    const manager = await as(t, 'manager@test.local');
    const v1 = quote('reap', '40000');
    const r1 = await sales.post('/approvals/requests').send(v1).expect(201);
    await manager.post(`/approvals/requests/${r1.body.id}/approve`).send({}).expect(200);

    const check = (fields: Record<string, unknown>) =>
      sales
        .post('/approvals/check')
        .send({ documentType: 'quotation', documentId: 'reap', materialFields: fields })
        .expect(200);

    expect((await check(v1.materialFields)).body).toMatchObject({
      approved: true,
      approvedRevision: 1,
    });
    // Same data, different key order: still approved.
    expect(
      (await check({ paymentTerms: '30 days', customer: 'ACME', total: '40000' })).body.approved,
    ).toBe(true);

    // Price changed after approval: the approval no longer counts.
    const changed = { ...v1.materialFields, total: '45000' };
    expect((await check(changed)).body).toMatchObject({
      approved: false,
      reason: 'changed_since_approval',
    });

    // Same revision cannot be resubmitted with different content.
    await sales
      .post('/approvals/requests')
      .send(quote('reap', '45000', 1))
      .expect(409);

    // Revision 2 supersedes the old approval and needs its own.
    const r2 = await sales
      .post('/approvals/requests')
      .send(quote('reap', '45000', 2))
      .expect(201);
    expect(r2.body.status).toBe('pending');
    const old = await sales.get(`/approvals/requests/${r1.body.id}`).expect(200);
    expect(old.body.status).toBe('superseded');
    expect((await check(changed)).body).toMatchObject({ approved: false, reason: 'pending' });

    await manager.post(`/approvals/requests/${r2.body.id}/approve`).send({}).expect(200);
    expect((await check(changed)).body).toMatchObject({ approved: true, approvedRevision: 2 });
  });

  it('treats an identical resubmission as the same request', async () => {
    const sales = await as(t, 'sales@test.local');
    const a = await sales.post('/approvals/requests').send(quote('idem', '1000')).expect(201);
    const b = await sales.post('/approvals/requests').send(quote('idem', '1000')).expect(201);
    expect(b.body.id).toBe(a.body.id);
  });

  it('lets a delegate approve on behalf of the approver', async () => {
    const delegateId = await createUser(t, 'delegate@test.local', ['employee']);
    await t.db
      .insertInto('role_permissions')
      .values({ role_id: t.roleIds.employee, permission_code: 'approvals.requests.act' })
      .execute();
    const manager = await as(t, 'manager@test.local');
    await manager
      .post('/approvals/delegations')
      .send({
        toUserId: delegateId,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 86_400_000).toISOString(),
        reason: 'Leave',
      })
      .expect(201);

    const sales = await as(t, 'sales@test.local');
    const res = await sales.post('/approvals/requests').send(quote('deleg', '5000')).expect(201);
    const delegate = await as(t, 'delegate@test.local');
    const inbox = await delegate.get('/approvals/inbox').expect(200);
    expect(inbox.body.map((r: { id: string }) => r.id)).toContain(res.body.id);

    const done = await delegate
      .post(`/approvals/requests/${res.body.id}/approve`)
      .send({})
      .expect(200);
    expect(done.body.steps[0]).toMatchObject({
      acted_by: delegateId,
      acted_on_behalf_of: managerId,
    });

    await t.db
      .deleteFrom('role_permissions')
      .where('role_id', '=', t.roleIds.employee)
      .where('permission_code', '=', 'approvals.requests.act')
      .execute();
  });

  it('stops one person approving two levels of the same request', async () => {
    const both = await createUser(t, 'both@test.local', ['manager', 'ops_director']);
    await createUser(t, 'junior@test.local', ['employee'], { managerId: both });
    const junior = await as(t, 'junior@test.local');
    const res = await junior.post('/approvals/requests').send(quote('sod', '300000')).expect(201);
    const approver = await as(t, 'both@test.local');
    await approver.post(`/approvals/requests/${res.body.id}/approve`).send({}).expect(200);
    const second = await approver
      .post(`/approvals/requests/${res.body.id}/approve`)
      .send({})
      .expect(403);
    expect(second.body.message).toMatch(/earlier step/);
    await (
      await as(t, 'ops@test.local')
    )
      .post(`/approvals/requests/${res.body.id}/approve`)
      .send({})
      .expect(200);
  });

  it('keeps in-flight requests on their policy version when the policy changes', async () => {
    const sales = await as(t, 'sales@test.local');
    const res = await sales.post('/approvals/requests').send(quote('ver', '400000')).expect(201);
    expect(res.body.steps).toHaveLength(2);

    const admin = await as(t, 'admin@test.local');
    const saved = await admin
      .put('/approvals/policies/quotation')
      .send({
        name: 'Quotation v2',
        steps: [{ name: 'Line manager', approverKind: 'line_manager' }],
      })
      .expect(200);
    expect(saved.body.version).toBe(2);

    const still = await sales.get(`/approvals/requests/${res.body.id}`).expect(200);
    expect(still.body.steps).toHaveLength(2);
  });

  it('lets an administrator change the approval limits without code changes', async () => {
    const admin = await as(t, 'admin@test.local');
    const types = await admin.get('/approvals/document-types').expect(200);
    expect(types.body).toContainEqual({ code: 'purchase_order', label: 'Purchase order' });
    const options = await admin.get('/approvals/approver-options').expect(200);
    expect(options.body.roles.map((r: { code: string }) => r.code)).toContain('ceo');

    const policy = (limitOps: string, limitCeo: string) => ({
      name: 'PO approval',
      steps: [
        { name: 'Line manager', approverKind: 'line_manager' },
        {
          name: 'Operations Director',
          approverKind: 'role',
          approverRoleId: t.roleIds.ops_director,
          minAmount: limitOps,
        },
        { name: 'CEO', approverKind: 'role', approverRoleId: t.roleIds.ceo, minAmount: limitCeo },
      ],
    });
    const po = (id: string, amount: string) => ({
      ...quote(id, amount),
      documentType: 'purchase_order',
    });
    const sales = await as(t, 'sales@test.local');

    await admin
      .put('/approvals/policies/purchase_order')
      .send(policy('250000', '1000000'))
      .expect(200);
    const a = await sales.post('/approvals/requests').send(po('po1', '300000')).expect(201);
    expect(a.body.steps.map((s: { name: string }) => s.name)).toEqual([
      'Line manager',
      'Operations Director',
    ]);

    // Finance lowers the limits: the same amount now needs the CEO as well.
    await admin
      .put('/approvals/policies/purchase_order')
      .send(policy('50000', '200000'))
      .expect(200);
    const b = await sales.post('/approvals/requests').send(po('po2', '300000')).expect(201);
    expect(b.body.steps.map((s: { name: string }) => s.name)).toEqual([
      'Line manager',
      'Operations Director',
      'CEO',
    ]);

    // Limits must rise along the chain, and only people with the permission may edit them.
    await admin
      .put('/approvals/policies/purchase_order')
      .send(policy('500000', '100000'))
      .expect(400);
    await sales.put('/approvals/policies/purchase_order').send(policy('1', '2')).expect(403);

    const history = await admin.get('/approvals/policies?includeInactive=true').expect(200);
    const versions = history.body.filter(
      (p: { document_type: string }) => p.document_type === 'purchase_order',
    );
    // Version 1 is the starter purchase order DoA from the seed.
    expect(
      versions.map((p: { version: number; is_active: boolean }) => [p.version, p.is_active]),
    ).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
  });

  it('never approves by default: a document under every threshold still gets a reviewer', async () => {
    const admin = await as(t, 'admin@test.local');
    await admin
      .put('/approvals/policies/credit_note')
      .send({
        name: 'Credit notes (thresholds only)',
        steps: [
          {
            name: 'Operations Director',
            approverKind: 'role',
            approverRoleId: t.roleIds.ops_director,
            minAmount: '50000',
          },
          { name: 'CEO', approverKind: 'role', approverRoleId: t.roleIds.ceo, minAmount: '250000' },
        ],
      })
      .expect(200);
    const note = (id: string) => ({ ...quote(id, '1000'), documentType: 'credit_note' });
    const names = (body: { steps: { name: string }[] }) => body.steps.map((s) => s.name);

    // Under every threshold: the line manager reviews it, not nobody.
    const sales = await as(t, 'sales@test.local');
    const a = await sales.post('/approvals/requests').send(note('cn1')).expect(201);
    expect(a.body.status).toBe('pending');
    expect(names(a.body)).toEqual(['Review (no rule matched): line manager']);
    expect(a.body.steps[0].approver_user_id).toBe(managerId);
    const manager = await as(t, 'manager@test.local');
    const done = await manager
      .post(`/approvals/requests/${a.body.id}/approve`)
      .send({})
      .expect(200);
    expect(done.body.status).toBe('approved');

    // No line manager: the Operations Director reviews it.
    const other = await as(t, 'other@test.local');
    const b = await other.post('/approvals/requests').send(note('cn2')).expect(201);
    expect(names(b.body)).toEqual(['Review (no rule matched): Operations Director']);

    // The only active Operations Director submits: the CEO reviews it.
    const deputy = t.db.updateTable('users').where('email', '=', 'both@test.local');
    await deputy.set({ status: 'inactive' }).execute();
    const ops = await as(t, 'ops@test.local');
    const c = await ops.post('/approvals/requests').send(note('cn3')).expect(201);
    expect(names(c.body)).toEqual(['Review (no rule matched): CEO']);
    await deputy.set({ status: 'active' }).execute();

    // Each one is counted for governance, so the rule's gap can be closed.
    const events = await t.db
      .selectFrom('audit_log')
      .select('entity_id')
      .where('action', '=', 'approval.no_rule_matched')
      .execute();
    expect(events.map((e) => e.entity_id).sort()).toEqual(['cn1', 'cn2', 'cn3']);
    const auto = await t.db
      .selectFrom('approval_requests')
      .select('id')
      .where('document_type', '=', 'credit_note')
      .where('status', '=', 'approved')
      .execute();
    expect(auto).toHaveLength(1); // only the one the manager approved
  });

  it('hides requests from people who are not involved', async () => {
    const sales = await as(t, 'sales@test.local');
    const res = await sales.post('/approvals/requests').send(quote('private', '10')).expect(201);
    await (await as(t, 'other@test.local')).get(`/approvals/requests/${res.body.id}`).expect(404);
    await (await as(t, 'ops@test.local')).get(`/approvals/requests/${res.body.id}`).expect(200); // has approvals.requests.read
  });

  it('records every decision in the append-only audit log', async () => {
    const rows = await t.db
      .selectFrom('audit_log')
      .select(['action'])
      .where('entity_type', '=', 'quotation')
      .where('entity_id', '=', 'large')
      .orderBy('id')
      .execute();
    expect(rows.map((r) => r.action)).toEqual([
      'approval.submitted',
      'approval.approved',
      'approval.approved',
      'approval.approved',
    ]);
    await expect(sql`UPDATE audit_log SET action = 'x'`.execute(t.db)).rejects.toThrow(
      /append-only/,
    );
    await expect(sql`DELETE FROM audit_log`.execute(t.db)).rejects.toThrow(/append-only/);
  });
});
