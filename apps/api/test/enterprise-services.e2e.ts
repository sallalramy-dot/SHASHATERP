import Decimal from 'decimal.js';
import { LedgerService } from '../src/modules/inventory/ledger.service';
import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Phase 5 against a real database: HR records with PDPL and salary
 * visibility, leave with balances and approvals, expense claims posted to
 * the ledger, a payroll run reconciled with the provider, approved by
 * independent approvers, posted with end-of-service and leave accruals and
 * exported as a WPS file; maintenance plans, work orders and calibration;
 * the service desk with warranty, SLA and an approved RMA replacement; and
 * governance: SoD at role grant, access review, approval escalation and
 * the control report.
 */
describe('enterprise services (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const CEO = 'ceo@test.local';
  const OPS = 'ops@test.local';
  const FIN = 'finance@test.local';
  const FINHR = 'finhr@test.local'; // finance manager who also manages salaries
  const ACC = 'accountant@test.local';
  const TRS = 'treasury@test.local';
  const HRM = 'hr@test.local';
  const HRO = 'hrofficer@test.local';
  const MGR = 'manager@test.local';
  const EMP = 'employee@test.local';
  const MM = 'maintenance@test.local';
  const TECH = 'tech@test.local';
  const SM = 'service@test.local';
  const SE = 'serviceeng@test.local';
  const AUD = 'auditor@test.local';

  const ids: Record<string, string> = {};
  const emp: Record<string, string> = {};
  const loc: Record<string, string> = {};
  let today: string;
  let period: { year: number; month: number };

  const approve = async (who: string, documentId: string) => {
    const api = await as(t, who);
    const inbox = await api.get('/approvals/inbox').expect(200);
    const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
    expect(req).toBeTruthy();
    await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
  };
  const inInbox = async (who: string, documentId: string) => {
    const inbox = await (await as(t, who)).get('/approvals/inbox').expect(200);
    return inbox.body.some((r: { document_id: string }) => r.document_id === documentId);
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
    ids.ceo = await createUser(t, CEO, ['ceo'], { group: true });
    ids.ops = await createUser(t, OPS, ['ops_director'], { managerId: ids.ceo });
    ids.fin = await createUser(t, FIN, ['finance_manager'], { managerId: ids.ceo });
    ids.finhr = await createUser(t, FINHR, ['finance_manager', 'hr_manager'], {
      managerId: ids.ceo,
    });
    ids.acc = await createUser(t, ACC, ['accountant'], { managerId: ids.fin });
    await createUser(t, TRS, ['treasury'], { managerId: ids.fin });
    ids.hrm = await createUser(t, HRM, ['hr_manager'], { managerId: ids.ceo });
    ids.hro = await createUser(t, HRO, ['hr_officer'], { managerId: ids.hrm });
    ids.mgr = await createUser(t, MGR, ['manager'], { managerId: ids.ops });
    ids.emp = await createUser(t, EMP, ['employee'], { managerId: ids.mgr });
    ids.mm = await createUser(t, MM, ['maintenance_manager'], { managerId: ids.ops });
    ids.tech = await createUser(t, TECH, ['maintenance_technician'], { managerId: ids.mm });
    ids.sm = await createUser(t, SM, ['service_manager'], { managerId: ids.ops });
    ids.se = await createUser(t, SE, ['service_engineer'], { managerId: ids.sm });
    await createUser(t, AUD, ['read_only_auditor']);

    const now = new Date(Date.now() + 4 * 3_600_000);
    today = now.toISOString().slice(0, 10);
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    period = { year: prev.getUTCFullYear(), month: prev.getUTCMonth() + 1 };

    const admin = await as(t, ADMIN);
    const whs = await admin.get('/warehouses').expect(200);
    const wh = await admin.get(`/warehouses/${whs.body[0].id}`).expect(200);
    for (const l of wh.body.locations) loc[l.code] = l.id;
  });

  afterAll(() => teardown(t));

  // ---------------------------------------------------------------------------
  // HR
  // ---------------------------------------------------------------------------

  describe('employees', () => {
    it('creates records; salary and bank details need hr.salary.manage', async () => {
      const hro = await as(t, HRO);
      await hro
        .post('/hr/employees')
        .send({
          firstName: 'Test',
          lastName: 'Manager',
          joinDate: '2021-01-01',
          userId: ids.mgr,
          salary: { basicSalary: '20000' },
        })
        .expect(403);
      const hrm = await as(t, HRM);
      const m = await hrm
        .post('/hr/employees')
        .send({
          firstName: 'Test',
          lastName: 'Manager',
          joinDate: '2021-01-01',
          userId: ids.mgr,
          jobTitle: 'Sales Manager',
          salary: {
            basicSalary: '20000.00',
            housingAllowance: '8000.00',
            transportAllowance: '2000.00',
          },
          bank: {
            paymentMethod: 'wps_bank',
            iban: 'AE070331234567890123456',
            wpsRoutingCode: '803320101',
            molPersonId: '10000000000001',
          },
        })
        .expect(201);
      emp.mgr = m.body.id;
      const e = await hrm
        .post('/hr/employees')
        .send({
          firstName: 'Test',
          lastName: 'Employee',
          joinDate: '2023-01-01',
          userId: ids.emp,
          managerId: emp.mgr,
          dateOfBirth: '1990-05-05',
          homeAddress: 'Demo address',
          salary: {
            basicSalary: '6000.00',
            housingAllowance: '2500.00',
            transportAllowance: '500.00',
          },
          bank: {
            paymentMethod: 'wps_bank',
            iban: 'AE070331234567890123457',
            wpsRoutingCode: '803320101',
            molPersonId: '10000000000002',
          },
        })
        .expect(201);
      emp.emp = e.body.id;
      expect(e.body.employee_no).toMatch(/^EMP-\d{4}$/);
      await hrm
        .post(`/hr/employees/${emp.emp}/bank`)
        .send({ paymentMethod: 'wps_bank', iban: 'AE12' })
        .expect(422);
    });

    it('shows salary and personal data only to those allowed, and logs the views', async () => {
      const mgr = await as(t, MGR);
      const asManager = await mgr.get(`/hr/employees/${emp.emp}`).expect(200);
      expect(asManager.body.basic_salary).toBeNull();
      expect(asManager.body.home_address).toBeNull();
      const own = await (await as(t, EMP)).get(`/hr/employees/${emp.emp}`).expect(200);
      expect(own.body.basic_salary).toBe('6000.00');
      const hro = await as(t, HRO);
      const viewed = await hro.get(`/hr/employees/${emp.emp}`).expect(200);
      expect(viewed.body.home_address).toBe('Demo address');
      const log = await t.db
        .selectFrom('audit_log')
        .select('actor_id')
        .where('action', '=', 'hr.personal_data_viewed')
        .where('entity_id', '=', emp.emp)
        .execute();
      expect(log.map((l) => l.actor_id)).toContain(ids.hro);
      const aud = await (await as(t, AUD)).get(`/hr/employees/${emp.emp}`).expect(200);
      expect(aud.body.home_address).toBeNull(); // PDPL minimisation
      expect(aud.body.basic_salary).toBe('6000.00');
      await (await as(t, SE)).get(`/hr/employees/${emp.emp}`).expect(403);
    });

    it('alerts on documents expiring', async () => {
      const hro = await as(t, HRO);
      const soon = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
      await hro
        .post(`/hr/employees/${emp.emp}/documents`)
        .send({ docType: 'visa', number: '784-TEST-1', expiryDate: soon })
        .expect(201);
      const list = await hro.get('/hr/employees/expiring-documents').expect(200);
      expect(list.body.documents.map((d: { employee_id: string }) => d.employee_id)).toContain(
        emp.emp,
      );
      const run = await (
        await as(t, ADMIN)
      )
        .post('/governance/jobs/hr.document_expiry/run')
        .expect(201);
      expect(run.body.result.alerted).toBe(1);
      const again = await (
        await as(t, ADMIN)
      )
        .post('/governance/jobs/hr.document_expiry/run')
        .expect(201);
      expect(again.body.result.alerted).toBe(0); // told once
    });
  });

  describe('leave', () => {
    let leaveId: string;
    it('accrues annual leave and goes through the line manager and HR', async () => {
      const e = await as(t, EMP);
      const types = await e.get('/hr/leave-types').expect(200);
      const annual = types.body.find((x: { code: string }) => x.code === 'ANNUAL');
      const bal = await e.get(`/hr/employees/${emp.emp}/leave-balances`).expect(200);
      const a = bal.body.balances.find(
        (b: { leave_type_id: string }) => b.leave_type_id === annual.id,
      );
      expect(Number(a.available)).toBeGreaterThan(30);
      const start = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
      const end = new Date(Date.now() + 51 * 86_400_000).toISOString().slice(0, 10);
      const r = await e
        .post('/hr/leave')
        .send({ leaveTypeId: annual.id, startDate: start, endDate: end, submit: true })
        .expect(201);
      leaveId = r.body.id;
      expect(r.body.status).toBe('pending_approval');
      expect(await inInbox(MGR, leaveId)).toBe(true);
      await approve(MGR, leaveId);
      await approve(HRM, leaveId); // 12 days: HR step from 10 days
      const done = await e.get(`/hr/leave/${leaveId}`).expect(200);
      expect(done.body.status).toBe('approved');
      // Overlapping request refused.
      await e
        .post('/hr/leave')
        .send({ leaveTypeId: annual.id, startDate: start, endDate: start })
        .expect(409);
    });

    it('lets an employee claim expenses, posted by finance and not by the claimant', async () => {
      const e = await as(t, EMP);
      const c = await e
        .post('/hr/claims')
        .send({
          title: 'Site visit Abu Dhabi',
          payVia: 'payroll',
          lines: [
            {
              expenseDate: today,
              category: 'fuel',
              description: 'Fuel',
              amount: '500.00',
              vatAmount: '25.00',
            },
          ],
        })
        .expect(201);
      await e.post(`/hr/claims/${c.body.id}/submit`).expect(201);
      await approve(MGR, c.body.id);
      await (await as(t, ACC)).post(`/hr/claims/${c.body.id}/post`).send({}).expect(201);
      const gl = net(await glFor(c.body.id));
      expect(gl['2320']).toBe(-500); // amounts include VAT
      expect(Object.values(gl).reduce((s, v) => s + v, 0)).toBeCloseTo(0, 2);
      ids.claim = c.body.id;
    });
  });

  describe('payroll', () => {
    let runId: string;
    it('flags salary changes and keeps the person who made them from approving', async () => {
      const finhr = await as(t, FINHR);
      await finhr
        .post(`/hr/employees/${emp.mgr}/salary`)
        .send({
          effectiveDate: `${period.year}-${String(period.month).padStart(2, '0')}-01`,
          basicSalary: '21000.00',
          housingAllowance: '8000.00',
          transportAllowance: '2000.00',
          reason: 'Annual increase',
        })
        .expect(201);
      await (
        await as(t, HRO)
      )
        .post(`/hr/employees/${emp.mgr}/salary`)
        .send({ effectiveDate: today, basicSalary: '99999', reason: 'nope' })
        .expect(403);
    });

    it('calculates the run, reconciles with the provider and is approved independently', async () => {
      const hro = await as(t, HRO);
      const run = await hro.post('/hr/payroll').send(period).expect(201);
      runId = run.body.id;
      expect(run.body.employee_count).toBe(2);
      const codes = run.body.exceptions.map((x: { code: string }) => x.code);
      expect(codes).toEqual(expect.arrayContaining(['SALARY_CHANGED', 'PROVIDER_PENDING']));
      const e = run.body.lines.find((l: { employee_id: string }) => l.employee_id === emp.emp);
      expect(e.reimbursements).toBe('500.00');
      expect(e.net).toBe('9500.00');
      expect(Number(e.gratuity_liability)).toBeGreaterThan(0);
      expect(Number(e.leave_liability)).toBeGreaterThan(0);
      const m = run.body.lines.find((l: { employee_id: string }) => l.employee_id === emp.mgr);
      expect(m.basic).toBe('21000.00');

      await hro.post(`/hr/payroll/${runId}/submit`).expect(422); // provider not imported
      const csv = `employee_no,gross,net\n${e.employee_no},${e.gross},${e.net}\n${m.employee_no},${m.gross},${new Decimal(m.net).plus(40).toFixed(2)}\n`;
      const imported = await hro
        .post(`/hr/payroll/${runId}/provider-results`)
        .send({ csv })
        .expect(201);
      expect(imported.body.exceptions.map((x: { code: string }) => x.code)).toContain(
        'PROVIDER_VARIANCE',
      );
      await hro.post(`/hr/payroll/${runId}/submit`).expect(422); // variance unexplained
      const line = imported.body.lines.find(
        (l: { employee_id: string }) => l.employee_id === emp.mgr,
      );
      await hro
        .post(`/hr/payroll/${runId}/lines/${line.id}/variance-note`)
        .send({ note: 'Provider rounding of increase; ERP figure is correct' })
        .expect(201);
      const sub = await hro.post(`/hr/payroll/${runId}/submit`).expect(201);
      expect(sub.body.status).toBe('pending_approval');
      expect(await inInbox(FINHR, runId)).toBe(false); // changed a salary in this run
      await approve(FIN, runId);
      await approve(CEO, runId);
      expect((await hro.get(`/hr/payroll/${runId}`).expect(200)).body.status).toBe('approved');
      // Managers without salary access cannot open payroll.
      await (await as(t, MGR)).get(`/hr/payroll/${runId}`).expect(403);
    });

    it('posts the payroll journal with the accruals and pays it', async () => {
      const hro = await as(t, HRO);
      const posted = await hro.post(`/hr/payroll/${runId}/post`).send({}).expect(201);
      expect(posted.body.status).toBe('posted');
      const gl = net(await glFor(runId));
      const r = posted.body;
      expect(gl['2310']).toBe(-Number(r.net_total));
      expect(gl['2320']).toBe(500); // claim reimbursed through payroll
      expect(gl['6110']).toBe(Number(r.gratuity_accrual));
      expect(gl['6120']).toBe(Number(r.leave_accrual));
      expect(Object.values(gl).reduce((s, v) => s + v, 0)).toBeCloseTo(0, 2);
      const claim = await t.db
        .selectFrom('expense_claims')
        .select('status')
        .where('id', '=', ids.claim)
        .executeTakeFirstOrThrow();
      expect(claim.status).toBe('paid');

      await hro.post(`/hr/payroll/${runId}/sif`).expect(422); // employer WPS id missing
      await (
        await as(t, HRM)
      )
        .patch('/hr/settings')
        .send({ wps_employer_id: '0000000000001', wps_bank_routing: '803320101' })
        .expect(200);
      const sif = await hro.post(`/hr/payroll/${runId}/sif`).expect(201);
      expect(sif.body.fileName).toMatch(/^0000000000001\d{12}\.SIF$/);
      const rows = sif.body.content.split('\r\n').filter(Boolean);
      expect(rows.filter((x: string) => x.startsWith('EDR'))).toHaveLength(2);
      expect(rows[rows.length - 1]).toMatch(/^SCR,/);

      await hro.post(`/hr/payroll/${runId}/pay`).send({}).expect(403); // not finance
      await (await as(t, ACC)).post(`/hr/payroll/${runId}/pay`).send({}).expect(403); // treasury pays
      const paid = await (await as(t, TRS)).post(`/hr/payroll/${runId}/pay`).send({}).expect(201);
      expect(paid.body.status).toBe('paid');
      const slip = await (
        await as(t, EMP)
      )
        .get(`/hr/payroll/${runId}/payslips/${emp.emp}`)
        .expect(200);
      expect(slip.body.net).toBe('9500.00');
      await (await as(t, EMP)).get(`/hr/payroll/${runId}/payslips/${emp.mgr}`).expect(403);
    });
  });

  // ---------------------------------------------------------------------------
  // Maintenance
  // ---------------------------------------------------------------------------

  describe('maintenance', () => {
    let eqId: string;
    let woId: string;
    it('opens preventive work when a plan is due and rolls the plan forward', async () => {
      const mm = await as(t, MM);
      eqId = (
        await mm
          .post('/maintenance/equipment')
          .send({ code: 'EQ-T1', name: 'Test bench', category: 'machine', criticality: 'A' })
          .expect(201)
      ).body.id;
      const plan = await mm
        .post('/maintenance/plans')
        .send({
          equipmentId: eqId,
          title: 'Monthly service',
          kind: 'preventive',
          intervalDays: 30,
          nextDue: today,
          assignedTo: ids.tech,
          checklist: ['Clean filters', 'Check voltages'],
        })
        .expect(201);
      const gen = await mm.post('/maintenance/plans/generate').send({}).expect(201);
      expect(gen.body.created).toHaveLength(1);
      expect(
        (await mm.post('/maintenance/plans/generate').send({}).expect(201)).body.created,
      ).toHaveLength(0);
      const wos = await mm.get(`/maintenance/work-orders?equipmentId=${eqId}`).expect(200);
      woId = wos.body[0].id;
      const tech = await as(t, TECH);
      await tech.post(`/maintenance/work-orders/${woId}/complete`).send({}).expect(422); // checklist open
      await tech
        .patch(`/maintenance/work-orders/${woId}`)
        .send({
          status: 'in_progress',
          checklist: [
            { item: 'Clean filters', done: true },
            { item: 'Check voltages', done: true },
          ],
        })
        .expect(200);
      await tech
        .post(`/maintenance/work-orders/${woId}/labour`)
        .send({ workDate: today, hours: '2', rate: '50' })
        .expect(201);
      const done = await tech
        .post(`/maintenance/work-orders/${woId}/complete`)
        .send({ completionNotes: 'OK' })
        .expect(201);
      expect(done.body.status).toBe('completed');
      expect(done.body.labour_cost).toBe('100.00');
      const plans = await mm.get(`/maintenance/plans?equipmentId=${eqId}`).expect(200);
      expect(plans.body[0].next_due > today).toBe(true);
      expect(plans.body[0].id).toBe(plan.body.id);
      await (
        await as(t, SE)
      )
        .post(`/maintenance/work-orders/${woId}/complete`)
        .send({})
        .expect(403);
    });

    it('takes a failed instrument out of service and records downtime from a fault report', async () => {
      const mm = await as(t, MM);
      const meter = (
        await mm
          .post('/maintenance/equipment')
          .send({ code: 'EQ-T2', name: 'Multimeter', category: 'instrument' })
          .expect(201)
      ).body.id;
      await mm
        .post(`/maintenance/equipment/${meter}/calibrations`)
        .send({ calibratedOn: today, result: 'fail', asFound: 'Out of tolerance' })
        .expect(201);
      expect((await mm.get(`/maintenance/equipment/${meter}`).expect(200)).body.status).toBe(
        'out_of_calibration',
      );
      const ok = await mm
        .post(`/maintenance/equipment/${meter}/calibrations`)
        .send({ calibratedOn: today, result: 'adjusted', certificateNo: 'CAL-1' })
        .expect(201);
      expect(ok.body.status).toBe('active');
      expect(ok.body.calibration_due > today).toBe(true);

      const req = await (
        await as(t, EMP)
      )
        .post('/maintenance/requests')
        .send({ equipmentId: eqId, description: 'Bench will not power on', machineDown: true })
        .expect(201);
      expect((await mm.get(`/maintenance/equipment/${eqId}`).expect(200)).body.status).toBe('down');
      const wo = await mm
        .post(`/maintenance/requests/${req.body.id}/convert`)
        .send({ assignedTo: ids.tech })
        .expect(201);
      await (
        await as(t, TECH)
      )
        .patch(`/maintenance/work-orders/${wo.body.id}`)
        .send({ remedy: 'Replaced fuse' })
        .expect(200);
      const done = await (
        await as(t, TECH)
      )
        .post(`/maintenance/work-orders/${wo.body.id}/complete`)
        .send({})
        .expect(201);
      expect(Number(done.body.downtime_hours)).toBeGreaterThanOrEqual(0);
      expect((await mm.get(`/maintenance/equipment/${eqId}`).expect(200)).body.status).toBe(
        'active',
      );
      const rel = await mm
        .get(`/maintenance/reports/reliability?from=${today.slice(0, 8)}01&to=${today}`)
        .expect(200);
      expect(rel.body.find((r: { code: string }) => r.code === 'EQ-T1').failures).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Service
  // ---------------------------------------------------------------------------

  describe('service', () => {
    let customerId: string;
    let productId: string;
    let assetId: string;
    let ticketId: string;
    let rmaId: string;

    beforeAll(async () => {
      customerId = (
        await t.db
          .insertInto('customers')
          .values({
            company_id: t.companyId,
            code: 'C-SVC',
            name: 'Service customer',
            billing_address: '{}',
            shipping_address: '{}',
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
      productId = (
        await (
          await as(t, ADMIN)
        )
          .post('/products')
          .send({
            sku: 'CTRL-1',
            name: 'LED controller',
            kind: 'component',
            brand: 'Acme',
            mpn: 'CTRL-1',
          })
          .expect(201)
      ).body.id;
      // Stock for a replacement unit.
      const ledger = t.app.get(LedgerService);
      await t.db.transaction().execute((trx) =>
        ledger.post(
          trx,
          {
            companyId: t.companyId,
            user: { id: t.adminId, email: ADMIN, displayName: 'Admin' },
          } as never,
          [
            {
              moveType: 'receipt',
              productId,
              toLocationId: loc['STOCK'] ?? Object.values(loc)[1],
              quantity: 2,
              unitCost: '1000',
              sourceType: 'test',
              sourceId: productId,
            },
          ],
        ),
      );
    });

    it('registers a unit with the 24-month warranty and opens a ticket against the SLA', async () => {
      const sm = await as(t, SM);
      const a = await sm
        .post('/service/assets')
        .send({ customerId, productId, serialNo: 'SN-0001', installedOn: today })
        .expect(201);
      assetId = a.body.id;
      expect(a.body.warranty_end.slice(0, 4)).toBe(String(Number(today.slice(0, 4)) + 2));
      const tk = await sm
        .post('/service/tickets')
        .send({
          serialNo: 'SN-0001',
          subject: 'Controller dead',
          priority: 'P1',
          assignedTo: ids.se,
        })
        .expect(201);
      ticketId = tk.body.id;
      expect(tk.body.coverage).toBe('warranty');
      expect(tk.body.customer.id).toBe(customerId);
      const hours =
        (new Date(tk.body.response_due).getTime() - new Date(tk.body.created_at).getTime()) /
        3_600_000;
      expect(Math.round(hours)).toBe(4);
      const se = await as(t, SE);
      await se
        .post(`/service/tickets/${ticketId}/notes`)
        .send({ body: 'We are on it', customerVisible: true })
        .expect(201);
      const after = await se.get(`/service/tickets/${ticketId}`).expect(200);
      expect(after.body.first_response_at).toBeTruthy();
      expect(after.body.response_breached).toBe(false);
      await se.patch(`/service/tickets/${ticketId}`).send({ coverage: 'chargeable' }).expect(403);
      await sm.post(`/service/tickets/${ticketId}/invoice`).send({ labourRate: '250' }).expect(409); // under warranty
    });

    it('replaces a unit only after the RMA is approved', async () => {
      const se = await as(t, SE);
      const r = await se
        .post('/service/rmas')
        .send({ ticketId, reason: 'Controller failed in warranty', resolution: 'replace' })
        .expect(201);
      rmaId = r.body.id;
      expect(r.body.estimated_value).toBe('1000.00');
      await se
        .post(`/service/rmas/${rmaId}/complete`)
        .send({
          outcome: 'replaced',
          replacement: { locationId: loc['STOCK'] ?? Object.values(loc)[1] },
        })
        .expect(409);
      await se.post(`/service/rmas/${rmaId}/submit`).expect(201);
      await approve(SM, rmaId);
      await se
        .post(`/service/rmas/${rmaId}/receive`)
        .send({ receivedOn: today, condition: 'No power' })
        .expect(201);
      const done = await se
        .post(`/service/rmas/${rmaId}/complete`)
        .send({
          outcome: 'replaced',
          replacement: { locationId: loc['STOCK'] ?? Object.values(loc)[1] },
        })
        .expect(201);
      expect(done.body.status).toBe('completed');
      const old = await (await as(t, SM)).get(`/service/assets/${assetId}`).expect(200);
      expect(old.body.status).toBe('replaced');
      const fresh = await (
        await as(t, SM)
      )
        .get(`/service/assets/${done.body.replacement_asset_id}`)
        .expect(200);
      expect(fresh.body.warranty_end).toBe(old.body.warranty_end);
      const gl = net(await glFor(rmaId));
      expect(gl['5500']).toBe(1000); // warranty cost, not cost of sales
    });
  });

  // ---------------------------------------------------------------------------
  // Governance
  // ---------------------------------------------------------------------------

  describe('governance', () => {
    it('blocks a conflicting role grant unless an exception is recorded', async () => {
      const admin = await as(t, ADMIN);
      const res = await admin
        .post(`/users/${ids.acc}/roles`)
        .send({ roleId: t.roleIds.procurement_manager })
        .expect(409);
      expect(JSON.stringify(res.body)).toContain('SOD-P2P-01');
      await admin
        .post(`/users/${ids.acc}/roles`)
        .send({
          roleId: t.roleIds.procurement_manager,
          sodOverride: {
            reason: 'Cover during leave',
            compensatingControl: 'CEO reviews supplier changes weekly',
            expiresOn: '2099-01-31',
          },
        })
        .expect(201);
      const x = await admin.get('/governance/sod/exceptions').expect(200);
      expect(x.body.map((e: { rule_code: string }) => e.rule_code)).toContain('SOD-P2P-01');
      const report = await admin.get('/governance/sod/report').expect(200);
      expect(report.body.users.find((u: { id: string }) => u.id === ids.acc)).toBeTruthy();
      const acc = report.body.users.find((u: { id: string }) => u.id === ids.acc);
      expect(
        acc.conflicts.find((c: { code: string }) => c.code === 'SOD-P2P-01').exception,
      ).toBeTruthy();
      // Holding salary changes and payments directly (seeded outside the grant check) shows as unresolved.
      const finhr = report.body.users.find((u: { id: string }) => u.id === ids.finhr);
      expect(
        finhr.conflicts.some(
          (c: { code: string; exception: unknown }) => c.code === 'SOD-HR-02' && !c.exception,
        ),
      ).toBe(true);
      await (
        await as(t, AUD)
      )
        .put('/governance/sod/rules/SOD-X')
        .send({
          name: 'x',
          risk: 'x',
          permissionsA: ['hr.self'],
          permissionsB: ['audit.read'],
          severity: 'warn',
        })
        .expect(403);
    });

    it('runs an access review: managers decide, revoked access is removed', async () => {
      const admin = await as(t, ADMIN);
      const r = await admin
        .post('/governance/access-reviews')
        .send({ title: 'Q review', dueDate: today })
        .expect(201);
      const mine = r.body.items.filter((i: { reviewer_id: string }) => i.reviewer_id === ids.mgr);
      expect(mine.map((i: { user_id: string }) => i.user_id)).toContain(ids.emp);
      const emp = await as(t, EMP);
      const own = r.body.items.find((i: { user_id: string }) => i.user_id === ids.emp);
      await emp
        .post(`/governance/access-reviews/${r.body.id}/decisions`)
        .send({ decisions: [{ itemId: own.id, decision: 'keep' }] })
        .expect(403);
      await (
        await as(t, MGR)
      )
        .post(`/governance/access-reviews/${r.body.id}/decisions`)
        .send({
          decisions: [{ itemId: own.id, decision: 'revoke', comment: 'Moved to another team' }],
        })
        .expect(201);
      await admin.post(`/governance/access-reviews/${r.body.id}/complete`).expect(422); // still pending items
      const rest = r.body.items.filter(
        (i: { id: string; user_id: string }) =>
          i.id !== own.id && i.user_id !== ids.mgr && i.user_id !== t.adminId,
      );
      await admin
        .post(`/governance/access-reviews/${r.body.id}/decisions`)
        .send({ decisions: rest.map((i: { id: string }) => ({ itemId: i.id, decision: 'keep' })) })
        .expect(201);
      const left = (
        await admin.get(`/governance/access-reviews/${r.body.id}`).expect(200)
      ).body.items.filter((i: { decision: string }) => i.decision === 'pending');
      // The administrator cannot review their own access; another person (the manager) does.
      for (const i of left) {
        const reviewer = i.user_id === t.adminId ? MGR : ADMIN;
        await (
          await as(t, reviewer)
        )
          .post(`/governance/access-reviews/${r.body.id}/decisions`)
          .send({ decisions: [{ itemId: i.id, decision: 'keep' }] })
          .expect(i.user_id === t.adminId ? 403 : 201);
      }
      const adminItem = left.find((i: { user_id: string }) => i.user_id === t.adminId);
      if (adminItem) {
        await t.db
          .updateTable('access_review_items')
          .set({ decision: 'keep', decided_by: ids.ceo, decided_at: new Date() })
          .where('id', '=', adminItem.id)
          .execute();
      }
      const done = await admin.post(`/governance/access-reviews/${r.body.id}/complete`).expect(201);
      expect(done.body.status).toBe('completed');
      const roles = await t.db
        .selectFrom('user_roles')
        .select('id')
        .where('user_id', '=', ids.emp)
        .execute();
      expect(roles).toHaveLength(0);
    });

    it('reminds and escalates overdue approvals, and reports the controls', async () => {
      // An overdue leave step (line manager, 48 h).
      const hrm = await as(t, HRM);
      const types = await hrm.get('/hr/leave-types').expect(200);
      const annual = types.body.find((x: { code: string }) => x.code === 'ANNUAL');
      const start = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
      const l = await hrm
        .post('/hr/leave')
        .send({
          employeeId: emp.mgr,
          leaveTypeId: annual.id,
          startDate: start,
          endDate: start,
          submit: true,
        })
        .expect(201);
      const req = await t.db
        .selectFrom('approval_requests')
        .select('id')
        .where('document_id', '=', l.body.id)
        .executeTakeFirstOrThrow();
      await t.db
        .updateTable('approval_request_steps')
        .set({ due_at: new Date(Date.now() - 100 * 3_600_000) })
        .where('request_id', '=', req.id)
        .where('status', '=', 'pending')
        .execute();
      const admin = await as(t, ADMIN);
      const run = await admin.post('/governance/jobs/approvals.reminders/run').expect(201);
      expect(run.body.result).toMatchObject({ reminded: 1, escalated: 1 });
      const notes = await t.db
        .selectFrom('notifications')
        .select(['user_id', 'type'])
        .where('type', 'in', ['approval.overdue', 'approval.escalated'])
        .execute();
      expect(notes.some((n) => n.type === 'approval.escalated')).toBe(true);
      const again = await admin.post('/governance/jobs/approvals.reminders/run').expect(201);
      expect(again.body.result).toMatchObject({ reminded: 0, escalated: 0 });

      const report = await (
        await as(t, AUD)
      )
        .get(`/governance/control-report?from=${today.slice(0, 4)}-01-01&to=${today}`)
        .expect(200);
      const byControl = Object.fromEntries(
        report.body.controls.map((c: { control: string; count: number }) => [c.control, c.count]),
      );
      expect(byControl['Salary changes']).toBeGreaterThanOrEqual(1);
      expect(byControl['Segregation-of-duties exceptions granted']).toBeGreaterThanOrEqual(1);
      expect(byControl['Overdue approvals escalated']).toBe(1);
      expect(report.body.exceptions.overdue_approvals.length).toBeGreaterThanOrEqual(1);
      expect(report.body.exceptions.self_approvals).toHaveLength(0);
      expect(report.body.scheduled_jobs.map((j: { job: string }) => j.job)).toEqual(
        expect.arrayContaining(['approvals.reminders', 'hr.document_expiry']),
      );
    });

    it('ships starter roles that do not conflict on their own, apart from the break-glass admin', async () => {
      const roles = await (await as(t, CEO)).get('/governance/sod/roles').expect(200);
      const codes = roles.body.map((r: { code: string }) => r.code);
      expect(codes).toContain('system_admin');
      for (const c of ['accountant', 'treasury', 'it_admin', 'hr_officer', 'buyer'])
        expect(codes).not.toContain(c);
    });
  });
});
