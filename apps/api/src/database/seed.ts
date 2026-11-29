import { ALL_PERMISSIONS, type Permission } from '@shashat/shared';
import { sql } from 'kysely';
import type { Database } from './database';
import { syncPermissionCatalog } from '../modules/iam/permission-catalog';
import { SETTINGS_DEFAULTS } from '../modules/sales-settings/sales-settings.service';
import { seedDemoCommercial } from './demo-commercial';
import { seedDemoFinance } from './demo-finance';
import { ensureMainWarehouse, seedDemoSupplyChain } from './demo-supply-chain';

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
      'procurement.suppliers.read',
      'procurement.requisitions.read',
      'procurement.rfqs.read',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.valuation.read',
      'projects.read',
      'projects.costs.read',
      'finance.read',
      'finance.reports.read',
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
      'procurement.suppliers.read',
      'procurement.requisitions.read',
      'procurement.rfqs.read',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.valuation.read',
      'procurement.suppliers.manage',
      'inventory.warehouses.manage',
      'projects.read',
      'projects.manage',
      'projects.costs.read',
      'finance.read',
      'finance.reports.read',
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
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'procurement.orders.read',
      'inventory.stock.read',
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
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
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
      'inventory.stock.read',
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
      'procurement.suppliers.read',
      'inventory.stock.read',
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
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'inventory.stock.read',
    ],
  },
  {
    code: 'procurement_manager',
    name: 'Procurement manager',
    description:
      'Runs purchasing: approved vendor list, RFQs, purchase orders; approves as line manager of buyers',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'documents.read',
      'documents.upload',
      'engineering.products.read',
      'sales.orders.read',
      'procurement.suppliers.read',
      'procurement.suppliers.manage',
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'procurement.rfqs.read',
      'procurement.rfqs.manage',
      'procurement.orders.read',
      'procurement.orders.manage',
      'inventory.stock.read',
      'inventory.valuation.read',
    ],
  },
  {
    code: 'buyer',
    name: 'Buyer',
    description: 'Suppliers and price lists, requisitions, RFQs and purchase orders',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'engineering.products.read',
      'sales.orders.read',
      'procurement.suppliers.read',
      'procurement.suppliers.manage',
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'procurement.rfqs.read',
      'procurement.rfqs.manage',
      'procurement.orders.read',
      'procurement.orders.manage',
      'inventory.stock.read',
      'inventory.valuation.read',
    ],
  },
  {
    code: 'warehouse_manager',
    name: 'Warehouse manager',
    description:
      'Warehouses, locations and reorder rules, all stock movements; approves stock adjustments',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'documents.read',
      'documents.upload',
      'engineering.products.read',
      'sales.orders.read',
      'procurement.suppliers.read',
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.valuation.read',
      'inventory.warehouses.manage',
      'inventory.receipts.manage',
      'inventory.inspections.manage',
      'inventory.movements.manage',
      'inventory.adjustments.manage',
    ],
  },
  {
    code: 'storekeeper',
    name: 'Storekeeper',
    description:
      'Receives and inspects goods, moves and issues stock, runs counts (no stock values)',
    permissions: [
      'org.companies.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'engineering.products.read',
      'sales.orders.read',
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.receipts.manage',
      'inventory.inspections.manage',
      'inventory.movements.manage',
      'inventory.adjustments.manage',
    ],
  },
  {
    code: 'finance_manager',
    name: 'Finance manager',
    description:
      'Owns the ledger: chart of accounts, periods, VAT returns; approves journals, supplier payments and credit notes',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'documents.read',
      'documents.upload',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'audit.read',
      'crm.customers.read',
      'sales.orders.read',
      'procurement.suppliers.read',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.valuation.read',
      'projects.read',
      'projects.costs.read',
      'finance.read',
      'finance.reports.read',
      'finance.invoices.manage',
      'finance.bills.manage',
      'finance.payments.manage',
      'finance.journals.manage',
      'finance.banking.manage',
      'finance.assets.manage',
      'finance.vat.manage',
      'finance.settings.manage',
    ],
  },
  {
    code: 'accountant',
    name: 'Accountant',
    description:
      'Invoices, supplier bills, payments, journals, bank reconciliation and fixed assets',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'documents.read',
      'documents.upload',
      'approvals.requests.submit',
      'crm.customers.read',
      'sales.orders.read',
      'procurement.suppliers.read',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.valuation.read',
      'projects.read',
      'projects.costs.read',
      'finance.read',
      'finance.reports.read',
      'finance.invoices.manage',
      'finance.bills.manage',
      'finance.payments.manage',
      'finance.journals.manage',
      'finance.banking.manage',
      'finance.assets.manage',
    ],
  },
  {
    code: 'project_manager',
    name: 'Project manager',
    description: 'Runs projects: WBS, budgets, milestones and project costs; raises requisitions',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'documents.read',
      'documents.upload',
      'approvals.requests.submit',
      'approvals.requests.act',
      'crm.customers.read',
      'engineering.products.read',
      'engineering.boms.read',
      'sales.orders.read',
      'procurement.requisitions.read',
      'procurement.requisitions.manage',
      'procurement.orders.read',
      'inventory.stock.read',
      'projects.read',
      'projects.manage',
      'projects.costs.read',
    ],
  },
  {
    code: 'read_only_auditor',
    name: 'Auditor (read only)',
    description:
      'Reads every record, ledger and report, including the audit trail; changes nothing',
    permissions: ALL_PERMISSIONS.filter((p) => p.endsWith('.read')),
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
  { type: 'supplier', prefix: 'SUP', padding: 5, resetYearly: false },
  { type: 'rfq', prefix: 'RFQ' },
  { type: 'goods_receipt', prefix: 'GRN' },
  { type: 'goods_issue', prefix: 'GI' },
  { type: 'stock_transfer', prefix: 'TRF' },
  { type: 'stock_adjustment', prefix: 'ADJ' },
  { type: 'count_session', prefix: 'CNT' },
  { type: 'production_order', prefix: 'MO' },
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
  {
    email: 'procurement@shashat.local',
    name: 'Demo Procurement Manager',
    title: 'Procurement Manager',
    role: 'procurement_manager',
    reportsTo: 'ops@shashat.local',
  },
  {
    email: 'buyer@shashat.local',
    name: 'Demo Buyer',
    title: 'Buyer',
    role: 'buyer',
    reportsTo: 'procurement@shashat.local',
  },
  {
    email: 'warehouse@shashat.local',
    name: 'Demo Warehouse Manager',
    title: 'Warehouse Manager',
    role: 'warehouse_manager',
    reportsTo: 'ops@shashat.local',
  },
  {
    email: 'stores@shashat.local',
    name: 'Demo Storekeeper',
    title: 'Storekeeper',
    role: 'storekeeper',
    reportsTo: 'warehouse@shashat.local',
  },
  {
    email: 'finance@shashat.local',
    name: 'Demo Finance Manager',
    title: 'Finance Manager',
    role: 'finance_manager',
    reportsTo: 'ceo@shashat.local',
  },
  {
    email: 'accountant@shashat.local',
    name: 'Demo Accountant',
    title: 'Accountant',
    role: 'accountant',
    reportsTo: 'finance@shashat.local',
  },
  {
    email: 'pm@shashat.local',
    name: 'Demo Project Manager',
    title: 'Project Manager',
    role: 'project_manager',
    reportsTo: 'ops@shashat.local',
  },
  {
    email: 'auditor@shashat.local',
    name: 'Demo Auditor',
    title: 'Internal Auditor',
    role: 'read_only_auditor',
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

    // Supply chain DoA (blueprint starter figures, AED, editable under
    // Approval rules): requisitions and purchase orders: line manager,
    // Operations Director from 50,000, CEO from 250,000. Stock adjustments
    // and write-offs: line manager, Operations Director from 5,000, CEO from
    // 25,000.
    const chain = (od: string, ceo: string) => [
      {
        sequence: 10,
        name: 'Line manager',
        approver_kind: 'line_manager' as const,
        min_amount: null,
      },
      {
        sequence: 20,
        name: 'Operations Director',
        approver_kind: 'role' as const,
        approver_role_id: roleIds.ops_director,
        min_amount: od,
      },
      {
        sequence: 30,
        name: 'CEO',
        approver_kind: 'role' as const,
        approver_role_id: roleIds.ceo,
        min_amount: ceo,
      },
    ];
    const role = (sequence: number, name: string, code: string, min: string | null) => ({
      sequence,
      name,
      approver_kind: 'role' as const,
      approver_role_id: roleIds[code],
      min_amount: min,
    });
    const starterPolicies: {
      type: string;
      name: string;
      steps: {
        sequence: number;
        name: string;
        approver_kind: 'line_manager' | 'role';
        approver_role_id?: string;
        min_amount: string | null;
      }[];
    }[] = [
      {
        type: 'purchase_requisition',
        name: 'Purchase requisition approval (starter DoA)',
        steps: chain('50000.00', '250000.00'),
      },
      {
        type: 'purchase_order',
        name: 'Purchase order approval (starter DoA)',
        steps: chain('50000.00', '250000.00'),
      },
      {
        type: 'stock_adjustment',
        name: 'Stock adjustment / write-off approval (starter DoA)',
        steps: chain('5000.00', '25000.00'),
      },
      // Finance DoA (starter figures, AED, editable under Approval rules).
      {
        type: 'journal_entry',
        name: 'Manual journal approval (starter)',
        steps: [role(10, 'Finance Manager', 'finance_manager', null)],
      },
      {
        type: 'payment_voucher',
        name: 'Supplier payment approval (starter DoA)',
        steps: [
          role(10, 'Finance Manager', 'finance_manager', null),
          role(20, 'Operations Director', 'ops_director', '50000.00'),
          role(30, 'CEO', 'ceo', '250000.00'),
        ],
      },
      {
        type: 'credit_note',
        name: 'Credit note approval (starter DoA)',
        steps: [
          role(10, 'Finance Manager', 'finance_manager', null),
          role(20, 'Operations Director', 'ops_director', '50000.00'),
        ],
      },
      {
        type: 'project_budget',
        name: 'Project budget approval (starter DoA)',
        steps: [
          role(10, 'Operations Director', 'ops_director', null),
          role(20, 'CEO', 'ceo', '1000000.00'),
        ],
      },
    ];
    for (const sp of starterPolicies) {
      const exists = await trx
        .selectFrom('approval_policies')
        .select('id')
        .where('company_id', '=', company.id)
        .where('document_type', '=', sp.type)
        .executeTakeFirst();
      if (exists) continue;
      const policy = await trx
        .insertInto('approval_policies')
        .values({
          company_id: company.id,
          document_type: sp.type,
          name: sp.name,
          created_by: admin.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('approval_policy_steps')
        .values(sp.steps.map((st) => ({ policy_id: policy.id, ...st })))
        .execute();
    }

    // Every company starts with one warehouse so receipts have somewhere to go.
    await ensureMainWarehouse(trx, company.id);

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
    if (opts.demoUsers) await seedDemoSupplyChain(trx, company.id, admin.id);
    if (opts.demoUsers) await seedDemoFinance(trx, company.id, admin.id);

    return { companyId: company.id, adminId: admin.id, roleIds };
  });
}
