import { ALL_PERMISSIONS, type Permission } from '@shashat/shared';
import { sql } from 'kysely';
import type { Database } from './database';
import { syncPermissionCatalog } from '../modules/iam/permission-catalog';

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
    ],
  },
  {
    code: 'ops_director',
    name: 'Operations Director',
    description: 'Approves above the manager threshold',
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
];

const SEQUENCES = [
  ['quotation', 'QT'],
  ['sales_order', 'SO'],
  ['purchase_requisition', 'PR'],
  ['purchase_order', 'PO'],
  ['payment_voucher', 'PV'],
  ['journal_entry', 'JV'],
] as const;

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
    role: 'employee',
    reportsTo: 'manager@shashat.local',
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

    for (const [type, prefix] of SEQUENCES) {
      await trx
        .insertInto('document_sequences')
        .values({ company_id: company.id, document_type: type, prefix })
        .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
        .execute();
    }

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

    return { companyId: company.id, adminId: admin.id, roleIds };
  });
}
