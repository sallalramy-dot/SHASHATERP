import { ALL_PERMISSIONS, type Permission } from '@shashat/shared';
import { sql } from 'kysely';
import type { Database } from './database';
import { syncPermissionCatalog } from '../modules/iam/permission-catalog';
import { SETTINGS_DEFAULTS } from '../modules/sales-settings/sales-settings.service';
import { seedDemoCommercial } from './demo-commercial';

/**
 * Starter data: system roles, the SHASHAT company, document numbering, an
 * administrator and an illustrative delegation-of-authority policy.
 * Idempotent: running it again changes nothing that already exists.
 *
 * ASSUMPTION: the role set and the DoA thresholds mirror the blueprint's
 * starter proposal (Initiator → Manager → Operations Director → CEO). They
 * are configuration and SHASHAT finance must confirm the real figures.
 */
export const SYSTEM_ROLES: {
  code: string;
  name: string;
  description: string;
  permissions: Permission[];
}[] = [
  {
    code: 'system_admin',
    name: 'System administrator',
    description: 'Full access, including users, roles and configuration',
    permissions: ALL_PERMISSIONS,
  },
  {
    code: 'ceo',
    name: 'CEO',
    description: 'Final approval level',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.policies.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'audit.read',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'crm.opportunities.read',
      'engineering.products.read',
      'engineering.boms.read',
      'sales.quotations.read',
      'sales.quotations.costing',
      'sales.orders.read',
    ],
  },
  {
    code: 'ops_director',
    name: 'Operations Director',
    description: 'Approves above the manager threshold; approves and releases BoMs',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.policies.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'crm.opportunities.read',
      'engineering.products.read',
      'engineering.products.manage',
      'engineering.boms.read',
      'engineering.boms.manage',
      'engineering.boms.release',
      'sales.quotations.read',
      'sales.quotations.costing',
      'sales.settings.manage',
      'sales.orders.read',
      'sales.orders.manage',
    ],
  },
  {
    code: 'manager',
    name: 'Manager',
    description: 'Line manager; first approval level',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'crm.customers.manage',
      'crm.opportunities.read',
      'crm.opportunities.manage',
      'engineering.products.read',
      'engineering.boms.read',
      'sales.quotations.read',
      'sales.quotations.manage',
      'sales.quotations.costing',
      'sales.orders.read',
      'sales.orders.manage',
    ],
  },
  {
    code: 'employee',
    name: 'Employee',
    description: 'Basic access: submit documents for approval',
    permissions: [
      'org.companies.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
    ],
  },
  {
    code: 'sales_engineer',
    name: 'Sales engineer',
    description: 'Customers, pipeline and quotations; sees selling prices, not costs or margins',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'crm.customers.manage',
      'crm.opportunities.read',
      'crm.opportunities.manage',
      'engineering.products.read',
      'sales.quotations.read',
      'sales.quotations.manage',
      'sales.orders.read',
      'sales.orders.manage',
    ],
  },
  {
    code: 'estimator',
    name: 'Estimator',
    description: 'Costs quotations: supplier costs, shipping estimates, margins',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'crm.opportunities.read',
      'engineering.products.read',
      'engineering.boms.read',
      'sales.quotations.read',
      'sales.quotations.manage',
      'sales.quotations.costing',
      'sales.orders.read',
    ],
  },
  {
    code: 'engineer',
    name: 'Design engineer',
    description: 'Maintains products and bills of material',
    permissions: [
      'org.companies.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'engineering.products.read',
      'engineering.products.manage',
      'engineering.boms.read',
      'engineering.boms.manage',
    ],
  },
];

// ASSUMPTION: quotations follow SHASHAT's existing numbering (SHA-QT-25-571:
// 2-digit year, restarting each year). Everything else keeps the default.
const SEQUENCES: {
  type: string;
  prefix: string;
  padding?: number;
  resetYearly?: boolean;
  yearDigits?: 2 | 4;
}[] = [
  { type: 'quotation', prefix: 'SHA-QT', padding: 3, yearDigits: 2 },
  { type: 'sales_order', prefix: 'SO' },
  { type: 'purchase_requisition', prefix: 'PR' },
  { type: 'purchase_order', prefix: 'PO' },
  { type: 'payment_voucher', prefix: 'PV' },
  { type: 'journal_entry', prefix: 'JV' },
  { type: 'customer', prefix: 'CUS', padding: 5, resetYearly: false },
  { type: 'opportunity', prefix: 'OPP', padding: 4 },
];

export interface SeedOptions {
  adminEmail: string;
  adminName?: string;
  companyCode?: string;
  companyName?: string;
  /** Add sample people (CEO, Operations Director, manager, sales engineer) to try approvals locally. */
  demoUsers?: boolean;
}

export const DEMO_USERS = [
  {
    email: 'ceo@shashat.local',
    name: 'Demo CEO',
    title: 'Chief Executive Officer',
    role: 'ceo',
    group: true,
  },
  {
    email: 'ops@shashat.local',
    name: 'Demo Operations Director',
    title: 'Operations Director',
    role: 'ops_director',
  },
  {
    email: 'manager@shashat.local',
    name: 'Demo Sales Manager',
    title: 'Sales Manager',
    role: 'manager',
  },
  {
    email: 'sales@shashat.local',
    name: 'Demo Sales Engineer',
    title: 'Sales Engineer',
    role: 'sales_engineer',
    reportsTo: 'manager@shashat.local',
  },
  {
    email: 'estimator@shashat.local',
    name: 'Demo Estimator',
    title: 'Estimation Engineer',
    role: 'estimator',
    reportsTo: 'manager@shashat.local',
  },
  {
    email: 'engineer@shashat.local',
    name: 'Demo Design Engineer',
    title: 'Design Engineer',
    role: 'engineer',
    reportsTo: 'ops@shashat.local',
  },
] as const;

export async function seed(db: Database, opts: SeedOptions) {
  await syncPermissionCatalog(db);
  return db.transaction().execute(async (trx) => {
    const roleIds: Record<string, string> = {};
    for (const r of SYSTEM_ROLES) {
      const row = await trx
        .insertInto('roles')
        .values({ code: r.code, name: r.name, description: r.description, is_system: true })
        .onConflict((oc) => oc.column('code').doUpdateSet({ is_system: true }))
        .returning('id')
        .executeTakeFirstOrThrow();
      roleIds[r.code] = row.id;
      await trx
        .insertInto('role_permissions')
        .values(r.permissions.map((p) => ({ role_id: row.id, permission_code: p })))
        .onConflict((oc) => oc.doNothing())
        .execute();
    }

    const code = opts.companyCode ?? 'SHASHAT';
    await trx
      .insertInto('companies')
      .values({
        code,
        legal_name: opts.companyName ?? 'SHASHAT',
        address: JSON.stringify({ city: 'Dubai', country: 'AE' }),
      })
      .onConflict((oc) => oc.column('code').doNothing())
      .execute();
    const company = await trx
      .selectFrom('companies')
      .select('id')
      .where('code', '=', code)
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('sites')
      .values({
        company_id: company.id,
        code: 'HQ',
        name: 'Head office',
        kind: 'office',
        address: '{}',
      })
      .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
      .execute();

    for (const sq of SEQUENCES) {
      await trx
        .insertInto('document_sequences')
        .values({
          company_id: company.id,
          document_type: sq.type,
          prefix: sq.prefix,
          padding: sq.padding ?? 6,
          reset_yearly: sq.resetYearly ?? true,
          year_digits: sq.yearDigits ?? 4,
        })
        .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
        .execute();
    }
    // Installs from Phase 1 have the old QT-2026-000001 format; switch it to
    // SHASHAT's format if no quotation number was ever issued.
    await trx
      .updateTable('document_sequences')
      .set({ prefix: 'SHA-QT', padding: 3, year_digits: 2 })
      .where('company_id', '=', company.id)
      .where('document_type', '=', 'quotation')
      .where('prefix', '=', 'QT')
      .where('current_year', 'is', null)
      .execute();

    await trx
      .insertInto('sales_settings')
      .values({
        company_id: company.id,
        ...SETTINGS_DEFAULTS,
        fx_rates: JSON.stringify(SETTINGS_DEFAULTS.fx_rates),
      })
      .onConflict((oc) => oc.column('company_id').doNothing())
      .execute();

    let admin = await trx
      .selectFrom('users')
      .select('id')
      .where(sql`lower(email)`, '=', opts.adminEmail.toLowerCase())
      .executeTakeFirst();
    if (!admin) {
      admin = await trx
        .insertInto('users')
        .values({ email: opts.adminEmail, display_name: opts.adminName ?? 'ERP Administrator' })
        .returning('id')
        .executeTakeFirstOrThrow();
    }
    await trx
      .insertInto('user_roles')
      .values({ user_id: admin.id, role_id: roleIds.system_admin, company_id: null })
      .onConflict((oc) => oc.doNothing())
      .execute();

    // Illustrative DoA for quotations (AED): line manager always,
    // Operations Director from 100,000, CEO from 500,000.
    const hasPolicy = await trx
      .selectFrom('approval_policies')
      .select('id')
      .where('company_id', '=', company.id)
      .where('document_type', '=', 'quotation')
      .executeTakeFirst();
    if (!hasPolicy) {
      const policy = await trx
        .insertInto('approval_policies')
        .values({
          company_id: company.id,
          document_type: 'quotation',
          name: 'Quotation approval (starter DoA)',
          created_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('approval_policy_steps')
        .values([
          {
            policy_id: policy.id,
            sequence: 10,
            name: 'Line manager',
            approver_kind: 'line_manager',
            min_amount: null,
          },
          {
            policy_id: policy.id,
            sequence: 20,
            name: 'Operations Director',
            approver_kind: 'role',
            approver_role_id: roleIds.ops_director,
            min_amount: '100000.00',
          },
          {
            policy_id: policy.id,
            sequence: 30,
            name: 'CEO',
            approver_kind: 'role',
            approver_role_id: roleIds.ceo,
            min_amount: '500000.00',
          },
        ])
        .execute();
    }

    // BoM review: a starter one-step rule (Operations Director). Edit it under
    // Approval rules, e.g. to add an engineering manager review before it.
    const hasBomPolicy = await trx
      .selectFrom('approval_policies')
      .select('id')
      .where('company_id', '=', company.id)
      .where('document_type', '=', 'bom')
      .executeTakeFirst();
    if (!hasBomPolicy) {
      const policy = await trx
        .insertInto('approval_policies')
        .values({
          company_id: company.id,
          document_type: 'bom',
          name: 'BoM review and approval (starter)',
          created_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('approval_policy_steps')
        .values({
          policy_id: policy.id,
          sequence: 10,
          name: 'Engineering approval (Operations Director)',
          approver_kind: 'role',
          approver_role_id: roleIds.ops_director,
        })
        .execute();
    }

    if (opts.demoUsers) {
      for (const d of DEMO_USERS) {
        const managerId =
          'reportsTo' in d
            ? ((
                await trx
                  .selectFrom('users')
                  .select('id')
                  .where('email', '=', d.reportsTo)
                  .executeTakeFirst()
              )?.id ?? null)
            : null;
        const user =
          (await trx
            .selectFrom('users')
            .select('id')
            .where('email', '=', d.email)
            .executeTakeFirst()) ??
          (await trx
            .insertInto('users')
            .values({
              email: d.email,
              display_name: d.name,
              job_title: d.title,
              manager_id: managerId,
            })
            .returning('id')
            .executeTakeFirstOrThrow());
        await trx
          .insertInto('user_roles')
          .values({
            user_id: user.id,
            role_id: roleIds[d.role],
            company_id: 'group' in d ? null : company.id,
          })
          .onConflict((oc) => oc.doNothing())
          .execute();
      }
    }

    if (opts.demoUsers) await seedDemoCommercial(trx, company.id, admin.id);

    return { companyId: company.id, adminId: admin.id, roleIds };
  });
}
