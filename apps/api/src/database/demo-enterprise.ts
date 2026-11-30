import type { Kysely } from 'kysely';
import { HrSetupService } from '../modules/hr/hr-setup.service';
import { AuditService } from '../modules/audit/audit.service';
import { SequencesService } from '../modules/organization/sequences.service';
import { addMonthsSimple } from '../modules/hr/employees.service';
import type { Database } from './database';
import type { DB } from './schema';

/**
 * Sample Phase 5 data: an employee record for each demo user (invented
 * names, salaries and document numbers; no real person), public holidays,
 * a few pieces of equipment with preventive and calibration plans, and an
 * SLA and warranty for the service desk. Runs only with demo users, once.
 */
export async function seedDemoEnterprise(trx: Kysely<DB>, companyId: string, adminId: string) {
  const exists = await trx
    .selectFrom('equipment')
    .select('id')
    .where('company_id', '=', companyId)
    .where('code', '=', 'EQ-FORK-01')
    .executeTakeFirst();
  if (exists) return;
  const audit = new AuditService(trx as Database);
  const sequences = new SequencesService(trx as Database, audit);
  const setup = new HrSetupService(trx as Database, audit);
  await setup.ensure(trx, companyId);

  const year = new Date().getUTCFullYear();
  // ASSUMPTION: indicative UAE public holidays; Islamic dates move with the
  // moon sighting, so HR confirms and edits them each year.
  await trx
    .insertInto('public_holidays')
    .values(
      [
        [`${year}-01-01`, "New Year's Day"],
        [`${year}-12-02`, 'National Day'],
        [`${year}-12-03`, 'National Day holiday'],
      ].map(([holiday, name]) => ({ company_id: companyId, holiday, name })),
    )
    .onConflict((oc) => oc.columns(['company_id', 'holiday']).doNothing())
    .execute();

  for (const [code, name, min, max] of [
    ['G1', 'Staff', '3000', '9000'],
    ['G2', 'Professional', '8000', '20000'],
    ['G3', 'Manager', '18000', '40000'],
    ['G4', 'Director', '35000', '90000'],
  ])
    await trx
      .insertInto('hr_grades')
      .values({ company_id: companyId, code, name, min_salary: min, max_salary: max })
      .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
      .execute();
  const grades = Object.fromEntries(
    (
      await trx
        .selectFrom('hr_grades')
        .select(['id', 'code'])
        .where('company_id', '=', companyId)
        .execute()
    ).map((g) => [g.code, g.id]),
  );

  // Invented salaries (AED a month): basic, housing, transport.
  const people: [string, string, string, string, string, string, string][] = [
    ['ceo@shashat.local', 'G4', '45000', '20000', '3000', '2019-03-01', 'Chief Executive Officer'],
    ['ops@shashat.local', 'G4', '35000', '15000', '2500', '2019-06-01', 'Operations Director'],
    ['finance@shashat.local', 'G3', '22000', '9000', '2000', '2020-01-15', 'Finance Manager'],
    ['hr@shashat.local', 'G3', '18000', '7500', '1500', '2021-02-01', 'HR Manager'],
    ['hrofficer@shashat.local', 'G2', '8000', '3500', '1000', '2023-04-02', 'HR & Payroll Officer'],
    ['manager@shashat.local', 'G3', '20000', '8000', '2000', '2020-09-01', 'Sales Manager'],
    ['sales@shashat.local', 'G2', '10000', '4000', '1500', '2024-01-07', 'Sales Engineer'],
    [
      'maintenance@shashat.local',
      'G3',
      '15000',
      '6000',
      '1500',
      '2021-11-01',
      'Maintenance Manager',
    ],
    [
      'technician@shashat.local',
      'G1',
      '4500',
      '2000',
      '800',
      `${year - 1}-08-01`,
      'Maintenance Technician',
    ],
    ['service@shashat.local', 'G3', '16000', '6500', '1500', '2022-03-01', 'Service Manager'],
    ['serviceeng@shashat.local', 'G2', '8500', '3500', '1200', `${year}-01-05`, 'Service Engineer'],
    ['warehouse@shashat.local', 'G2', '9000', '3500', '1000', '2022-05-15', 'Warehouse Manager'],
  ];
  const ids: Record<string, string> = {};
  let n = 0;
  for (const [email, grade, basic, housing, transport, join, title] of people) {
    const user = await trx
      .selectFrom('users')
      .select(['id', 'display_name', 'manager_id'])
      .where('email', '=', email)
      .executeTakeFirst();
    if (!user) continue;
    n += 1;
    const [first, ...rest] = user.display_name.split(' ');
    const e = await trx
      .insertInto('employees')
      .values({
        company_id: companyId,
        employee_no: await sequences.next(trx, companyId, 'employee'),
        user_id: user.id,
        first_name: first,
        last_name: rest.join(' ') || 'Employee',
        work_email: email,
        job_title: title,
        grade_id: grades[grade],
        join_date: join,
        probation_end: addMonthsSimple(join, 6),
        contract_type: 'unlimited',
        basic_salary: basic,
        housing_allowance: housing,
        transport_allowance: transport,
        payment_method: 'wps_bank',
        bank_name: 'Demo Bank PJSC',
        // Invented, structurally valid identifiers (not real accounts or people).
        iban: `AE07033${String(1234567890123 + n).padStart(16, '0')}`,
        wps_routing_code: '803320101',
        mol_person_id: String(10000000000000 + n),
        created_by: adminId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ids[user.id] = e.id;
    await trx
      .insertInto('employee_salary_history')
      .values({
        company_id: companyId,
        employee_id: e.id,
        effective_date: join,
        basic_salary: basic,
        housing_allowance: housing,
        transport_allowance: transport,
        other_allowance: '0',
        reason: 'Joining salary (demo)',
        changed_by: adminId,
      })
      .execute();
    await trx
      .insertInto('employee_documents')
      .values([
        {
          company_id: companyId,
          employee_id: e.id,
          doc_type: 'passport',
          number: `DEMO${String(n).padStart(6, '0')}`,
          expiry_date: `${year + 4}-06-30`,
          created_by: adminId,
        },
        // One residence visa close to expiry so the alert shows.
        {
          company_id: companyId,
          employee_id: e.id,
          doc_type: 'visa',
          number: `784-DEMO-${n}`,
          expiry_date:
            n === 9
              ? addMonthsSimple(new Date().toISOString().slice(0, 10), 1)
              : `${year + 1}-12-31`,
          created_by: adminId,
        },
      ])
      .execute();
  }
  // Employee reporting lines follow the users'.
  for (const [userId, employeeId] of Object.entries(ids)) {
    const u = await trx
      .selectFrom('users')
      .select('manager_id')
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    if (u.manager_id && ids[u.manager_id])
      await trx
        .updateTable('employees')
        .set({ manager_id: ids[u.manager_id] })
        .where('id', '=', employeeId)
        .execute();
  }
  await trx
    .updateTable('hr_settings')
    .set({ wps_employer_id: '0000000000001', wps_bank_routing: '803320101' })
    .where('company_id', '=', companyId)
    .execute();

  // Maintenance: equipment register with plans.
  const tech = await trx
    .selectFrom('users')
    .select('id')
    .where('email', '=', 'technician@shashat.local')
    .executeTakeFirst();
  const today = new Date().toISOString().slice(0, 10);
  const equipment: {
    code: string;
    name: string;
    category: 'machine' | 'tool' | 'instrument' | 'vehicle';
    criticality: 'A' | 'B' | 'C';
    requires_calibration?: boolean;
    meter_unit?: string;
    meter_reading?: string;
    plan: {
      title: string;
      kind: 'preventive' | 'calibration';
      interval_days?: number;
      interval_meter?: string;
      checklist: string[];
    };
  }[] = [
    {
      code: 'EQ-FORK-01',
      name: 'Forklift 2.5 t (warehouse)',
      category: 'vehicle',
      criticality: 'A',
      meter_unit: 'h',
      meter_reading: '1180',
      plan: {
        title: 'Forklift 250-hour service',
        kind: 'preventive',
        interval_meter: '250',
        checklist: [
          'Engine oil and filter',
          'Hydraulic oil level',
          'Brakes and horn',
          'Forks and chains inspection',
        ],
      },
    },
    {
      code: 'EQ-LEDTEST-01',
      name: 'LED module test bench',
      category: 'machine',
      criticality: 'B',
      plan: {
        title: 'Test bench quarterly maintenance',
        kind: 'preventive',
        interval_days: 90,
        checklist: ['Clean fans and filters', 'Check PSU voltages', 'Firmware up to date'],
      },
    },
    {
      code: 'EQ-COLOR-01',
      name: 'Colorimeter / spectroradiometer',
      category: 'instrument',
      criticality: 'A',
      requires_calibration: true,
      plan: {
        title: 'Annual calibration (external lab)',
        kind: 'calibration',
        interval_days: 365,
        checklist: ['Send to accredited lab', 'Check certificate and uncertainty'],
      },
    },
    {
      code: 'EQ-MM-01',
      name: 'Digital multimeter',
      category: 'instrument',
      criticality: 'C',
      requires_calibration: true,
      plan: {
        title: 'Annual calibration',
        kind: 'calibration',
        interval_days: 365,
        checklist: ['Calibrate against reference'],
      },
    },
  ];
  for (const eq of equipment) {
    const row = await trx
      .insertInto('equipment')
      .values({
        company_id: companyId,
        code: eq.code,
        name: eq.name,
        category: eq.category,
        criticality: eq.criticality,
        requires_calibration: eq.requires_calibration ?? false,
        meter_unit: eq.meter_unit ?? null,
        meter_reading: eq.meter_reading ?? null,
        calibration_due: eq.requires_calibration ? addMonthsSimple(today, 2) : null,
        commissioned_on: `${year - 2}-01-10`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('maintenance_plans')
      .values({
        company_id: companyId,
        equipment_id: row.id,
        title: eq.plan.title,
        kind: eq.plan.kind,
        interval_days: eq.plan.interval_days ?? null,
        interval_meter: eq.plan.interval_meter ?? null,
        next_due: eq.plan.interval_days
          ? addMonthsSimple(today, eq.plan.kind === 'calibration' ? 2 : 0)
          : null,
        next_due_meter: eq.plan.interval_meter ? '1250' : null,
        checklist: JSON.stringify(eq.plan.checklist.map((item) => ({ item }))),
        assigned_to: tech?.id ?? null,
        external_provider:
          eq.plan.kind === 'calibration' ? 'Accredited calibration lab (to be chosen)' : null,
      })
      .execute();
  }
}
