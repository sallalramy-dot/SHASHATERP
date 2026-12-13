import { ALL_PERMISSIONS, type Permission } from '@shashat/shared';
import { sql } from 'kysely';
import type { Database } from './database';
import { syncPermissionCatalog } from '../modules/iam/permission-catalog';
import { SETTINGS_DEFAULTS } from '../modules/sales-settings/sales-settings.service';
import { HR_SEQUENCES } from '../modules/hr/hr-setup.service';
import { QUALITY_SEQUENCES } from '../modules/quality/quality-settings';
import { seedItemMaster } from '../modules/engineering/item-master';
import { seedDemoCommercial } from './demo-commercial';
import { seedDemoEnterprise } from './demo-enterprise';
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
    name: 'System administrator (break-glass)',
    description:
      'Full access to everything. For initial set-up and emergencies only; day-to-day administration uses the IT administrator role',
    permissions: ALL_PERMISSIONS,
  },
  {
    code: 'it_admin',
    name: 'IT administrator',
    description:
      'Users, roles, companies and numbering, with read access to settings and the audit log; no business transactions',
    permissions: [
      'iam.users.read',
      'iam.users.manage',
      'iam.roles.read',
      'iam.roles.manage',
      'org.companies.read',
      'org.companies.manage',
      'org.sequences.manage',
      'approvals.policies.read',
      'audit.read',
      'governance.read',
    ],
  },
  {
    code: 'ceo',
    name: 'CEO',
    description: 'Final approval level',
    permissions: [
      'crm.deals.decide_bid',
      'sales.orders.review',
      'production.orders.read',

      'sales.credit.override',
      'sales.credit.release_overdue',
      'procurement.suppliers.approve',
      'hr.employees.read',
      'hr.salary.read',
      'maintenance.read',
      'service.read',
      'governance.read',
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
      'crm.deals.decide_bid',
      'sales.orders.review',
      'production.orders.read',
      'production.orders.manage',
      'production.fat.manage',

      'hr.employees.read',
      'maintenance.read',
      'service.read',
      'governance.read',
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
      // Acting for Manufacturing until it has a role of its own.
      'engineering.standard_cost.manage',
      'engineering.settings.manage',
      'engineering.boms.read',
      'engineering.boms.manage',
      'engineering.boms.release',
      'projects.submittals.manage',
      'sales.quotations.read',
      'sales.quotations.costing',
      'sales.settings.manage',
      'sales.orders.read',
      'sales.orders.manage',
      'sales.credit.override',
      'sales.credit.release_overdue',
      'procurement.suppliers.read',
      'procurement.requisitions.read',
      'procurement.rfqs.read',
      'procurement.orders.read',
      'inventory.stock.read',
      'inventory.valuation.read',
      'procurement.suppliers.manage',
      'procurement.suppliers.approve',
      'procurement.settings.manage',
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
      'crm.deals.decide_bid',
      'sales.orders.review',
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
      'production.orders.read',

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
      'production.orders.read',
      'production.fat.manage',

      'org.companies.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'engineering.products.read',
      'engineering.products.manage',
      'engineering.boms.read',
      'engineering.boms.manage',
      'projects.read',
      'projects.submittals.manage',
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
      'production.orders.read',
      'production.orders.manage',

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
      'production.orders.read',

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
      'sales.credit.override',
      'procurement.suppliers.approve',
      'procurement.settings.manage',
      'migration.read',
      'migration.review',
      'hr.salary.read',
      'finance.expenses.manage',
      'maintenance.read',
      'service.read',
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
      'Invoices, supplier bills, journals, bank reconciliation and fixed assets (payments are treasury)',
    permissions: [
      'finance.expenses.manage',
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
      'finance.journals.manage',
      'finance.banking.manage',
      'finance.assets.manage',
    ],
  },
  {
    code: 'treasury',
    name: 'Treasury',
    description:
      'Prepares and posts supplier payments and customer receipts; cannot book bills or change suppliers',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'documents.read',
      'documents.upload',
      'approvals.requests.submit',
      'crm.customers.read',
      'procurement.suppliers.read',
      'finance.read',
      'finance.reports.read',
      'finance.payments.manage',
    ],
  },
  {
    code: 'project_manager',
    name: 'Project manager',
    description: 'Runs projects: WBS, budgets, milestones and project costs; raises requisitions',
    permissions: [
      'production.orders.read',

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
      'projects.submittals.manage',
      'projects.costs.read',
    ],
  },
  {
    code: 'hr_manager',
    name: 'HR manager',
    description:
      'Employee records, salaries and bank details, leave rules and HR settings; does not run payroll',
    permissions: [
      'org.companies.read',
      'iam.users.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'approvals.delegations.manage',
      'documents.read',
      'documents.upload',
      'hr.employees.read',
      'hr.employees.manage',
      'hr.personal.read',
      'hr.salary.read',
      'hr.salary.manage',
      'hr.leave.manage',
      'hr.settings.manage',
    ],
  },
  {
    code: 'hr_officer',
    name: 'HR officer (payroll)',
    description:
      'Day-to-day HR: records, documents, attendance and leave; prepares payroll and the WPS file. Cannot change salaries',
    permissions: [
      'org.companies.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'hr.employees.read',
      'hr.employees.manage',
      'hr.personal.read',
      'hr.salary.read',
      'hr.leave.manage',
      'hr.payroll.manage',
    ],
  },
  {
    code: 'maintenance_manager',
    name: 'Maintenance manager',
    description: 'Equipment register, preventive plans, work orders and calibration',
    permissions: [
      'org.companies.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'documents.read',
      'documents.upload',
      'inventory.stock.read',
      'maintenance.read',
      'maintenance.manage',
      'maintenance.work',
      'maintenance.calibration.manage',
    ],
  },
  {
    code: 'maintenance_technician',
    name: 'Maintenance technician',
    description: 'Works assigned work orders: checklist, hours, spare parts, completion',
    permissions: [
      'org.companies.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'inventory.stock.read',
      'maintenance.read',
      'maintenance.work',
    ],
  },
  {
    code: 'service_manager',
    name: 'Service manager',
    description:
      'After-sales: installed base and warranty, tickets and SLAs, RMAs; raises draft invoices for chargeable work',
    permissions: [
      'org.companies.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'sales.orders.read',
      'inventory.stock.read',
      'service.read',
      'service.manage',
      'service.rma.manage',
      'service.settings.manage',
    ],
  },
  {
    code: 'service_engineer',
    name: 'Service engineer',
    description: 'Works assigned tickets: visits, notes, spare parts, repairs',
    permissions: [
      'org.companies.read',
      'approvals.requests.submit',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'inventory.stock.read',
      'service.read',
      'service.rma.manage',
    ],
  },
  {
    code: 'quality_manager',
    name: 'Quality Manager',
    description:
      'Owns the quality system (ISO 9001): controlled documents, NCR and CAPA, audits, certificates and supplier approval',
    permissions: [
      'org.companies.read',
      'approvals.requests.read',
      'approvals.requests.submit',
      'approvals.requests.act',
      'documents.read',
      'documents.upload',
      'crm.customers.read',
      'crm.opportunities.read',
      'engineering.products.read',
      'sales.orders.read',
      'procurement.suppliers.read',
      'procurement.orders.read',
      'inventory.stock.read',
      'projects.read',
      'maintenance.read',
      'service.read',
      'quality.read',
      'quality.manage',
      'quality.suppliers.evaluate',
    ],
  },
  {
    code: 'read_only_auditor',
    name: 'Auditor (read only)',
    description:
      'Reads every record, ledger and report, including the audit trail; changes nothing',
    // ASSUMPTION (PDPL data minimisation): the auditor reads salaries to
    // audit payroll but not employees' private personal data.
    permissions: [
      ...ALL_PERMISSIONS.filter((p) => p.endsWith('.read') && p !== 'hr.personal.read'),
      'hr.self',
    ],
  },
];

/** Every role's holder is also an employee: self-service and fault reporting. */
const SELF_SERVICE: Permission[] = [
  'hr.self',
  'maintenance.request',
  // ISO 9001: anyone can report a nonconformance and read the documents in force.
  'quality.ncr.raise',
  'quality.read',
];

/**
 * Starter segregation-of-duties rules (group-wide, editable under
 * Governance). "block" refuses a role grant that creates the conflict
 * unless an exception with a compensating control is recorded; "warn"
 * allows it and lists it on the SoD report.
 */
export const SOD_RULES: {
  code: string;
  name: string;
  risk: string;
  a: Permission[];
  b: Permission[];
  severity: 'block' | 'warn';
}[] = [
  {
    code: 'SOD-P2P-01',
    name: 'Supplier master vs supplier payments',
    risk: 'A fictitious supplier or changed bank details could be created and then paid by the same person.',
    a: ['procurement.suppliers.manage'],
    b: ['finance.payments.manage', 'finance.bills.manage'],
    severity: 'block',
  },
  {
    code: 'SOD-P2P-02',
    name: 'Purchase orders vs goods receipts',
    risk: 'Goods that never arrived could be ordered and received by one person.',
    a: ['procurement.orders.manage'],
    b: ['inventory.receipts.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-P2P-03',
    name: 'Supplier bills vs payments',
    risk: 'One person could book and pay a bill without an independent check.',
    a: ['finance.bills.manage'],
    b: ['finance.payments.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-HR-01',
    name: 'Salary changes vs payroll preparation',
    risk: 'Pay could be raised and paid out in the same hands.',
    a: ['hr.salary.manage'],
    b: ['hr.payroll.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-HR-02',
    name: 'Payroll vs bank payments',
    risk: 'Payroll could be prepared and the transfer released by the same person.',
    a: ['hr.payroll.manage', 'hr.salary.manage'],
    b: ['finance.payments.manage', 'finance.banking.manage'],
    severity: 'block',
  },
  {
    code: 'SOD-ACC-01',
    name: 'Access administration vs transactions',
    risk: 'An administrator could give themselves access, post and remove the trace of it.',
    a: ['iam.roles.manage'],
    b: ['finance.journals.manage', 'finance.payments.manage', 'hr.payroll.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-GL-01',
    name: 'Ledger configuration vs journals',
    risk: 'Accounts, mappings or periods could be changed to hide a journal.',
    a: ['finance.settings.manage'],
    b: ['finance.journals.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-INV-01',
    name: 'Stock custody vs stock adjustments',
    risk: 'Stock could be taken and the difference written off by its custodian.',
    a: ['inventory.receipts.manage', 'inventory.movements.manage'],
    b: ['inventory.adjustments.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-SAL-01',
    name: 'Customer master vs invoicing and credit notes',
    risk: 'A customer could be set up with terms or credit and invoiced or credited by the same person.',
    a: ['crm.customers.manage'],
    b: ['finance.invoices.manage'],
    severity: 'warn',
  },
  {
    code: 'SOD-GOV-01',
    name: 'Approval rules vs approving',
    risk: 'Someone could lower an approval threshold and approve under it.',
    a: ['approvals.policies.manage'],
    b: ['approvals.requests.act'],
    severity: 'warn',
  },
];

// Quotations follow SHASHAT's existing numbering (SHA-QT-25-571): a 2-digit
// year in the number, but one running number that never restarts (confirmed
// by Rami, 2026-11-30). Everything else keeps the default.
const SEQUENCES: {
  type: string;
  prefix: string;
  padding?: number;
  resetYearly?: boolean;
  /** Year in the number; defaults to resetYearly. */
  showYear?: boolean;
  yearDigits?: 2 | 4;
}[] = [
  {
    type: 'quotation',
    prefix: 'SHA-QT',
    padding: 3,
    yearDigits: 2,
    resetYearly: false,
    showYear: true,
  },
  // Customer-facing documents: SHA-<TYPE>-YY[-DEAL]-NNN (docs/standards.md).
  { type: 'sales_order', prefix: 'SHA-SO', padding: 3, yearDigits: 2 },
  { type: 'delivery_note', prefix: 'SHA-DN', padding: 3, yearDigits: 2 },
  { type: 'purchase_requisition', prefix: 'PR' },
  { type: 'purchase_order', prefix: 'SHA-PO', padding: 3, yearDigits: 2 },
  { type: 'variation_order', prefix: 'SHA-VO', padding: 3, yearDigits: 2 },
  { type: 'submittal', prefix: 'SHA-SUB', padding: 3, yearDigits: 2 },
  { type: 'payment_voucher', prefix: 'PV' },
  { type: 'journal_entry', prefix: 'JV' },
  { type: 'customer', prefix: 'SHA-CUS', padding: 4, resetYearly: false },
  // Item codes SHA-ITM-00001: one counter that never restarts (docs/standards.md §4).
  { type: 'item', prefix: 'SHA-ITM', padding: 5, resetYearly: false, showYear: false },
  // Deal ID: one counter that never restarts, continuing the quote numbers.
  { type: 'deal', prefix: 'DEAL', padding: 1, resetYearly: false },
  { type: 'opportunity', prefix: 'OPP', padding: 4 },
  { type: 'tender', prefix: 'SHA-TND', padding: 3, yearDigits: 2 },
  { type: 'supplier', prefix: 'SHA-SUP', padding: 4, resetYearly: false },
  { type: 'rfq', prefix: 'RFQ' },
  { type: 'goods_receipt', prefix: 'GRN' },
  { type: 'goods_issue', prefix: 'GI' },
  { type: 'stock_transfer', prefix: 'TRF' },
  { type: 'stock_adjustment', prefix: 'ADJ' },
  { type: 'count_session', prefix: 'CNT' },
  { type: 'production_order', prefix: 'MO' },
  ...HR_SEQUENCES,
  ...QUALITY_SEQUENCES,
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
    email: 'hr@shashat.local',
    name: 'Demo HR Manager',
    title: 'HR Manager',
    role: 'hr_manager',
    reportsTo: 'ceo@shashat.local',
  },
  {
    email: 'hrofficer@shashat.local',
    name: 'Demo HR Officer',
    title: 'HR & Payroll Officer',
    role: 'hr_officer',
    reportsTo: 'hr@shashat.local',
  },
  {
    email: 'maintenance@shashat.local',
    name: 'Demo Maintenance Manager',
    title: 'Maintenance Manager',
    role: 'maintenance_manager',
    reportsTo: 'ops@shashat.local',
  },
  {
    email: 'technician@shashat.local',
    name: 'Demo Technician',
    title: 'Maintenance Technician',
    role: 'maintenance_technician',
    reportsTo: 'maintenance@shashat.local',
  },
  {
    email: 'quality@shashat.local',
    name: 'Demo Quality Manager',
    title: 'Quality Manager',
    role: 'quality_manager',
    reportsTo: 'ops@shashat.local',
  },
  {
    email: 'service@shashat.local',
    name: 'Demo Service Manager',
    title: 'Service Manager',
    role: 'service_manager',
    reportsTo: 'ops@shashat.local',
  },
  {
    email: 'serviceeng@shashat.local',
    name: 'Demo Service Engineer',
    title: 'Service Engineer',
    role: 'service_engineer',
    reportsTo: 'service@shashat.local',
  },
  {
    email: 'treasury@shashat.local',
    name: 'Demo Treasury Officer',
    title: 'Treasury Officer',
    role: 'treasury',
    reportsTo: 'finance@shashat.local',
  },
  {
    email: 'it@shashat.local',
    name: 'Demo IT Administrator',
    title: 'IT Administrator',
    role: 'it_admin',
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
        .values(
          [...new Set([...r.permissions, ...SELF_SERVICE])].map((p) => ({
            role_id: row.id,
            permission_code: p,
          })),
        )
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
          padding: sq.padding ?? 4,
          reset_yearly: sq.resetYearly ?? true,
          show_year: sq.showYear ?? sq.resetYearly ?? true,
          year_digits: sq.yearDigits ?? 2,
        })
        .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
        .execute();
    }
    await seedItemMaster(trx, company.id);
    // Installs from Phase 1 have the old QT-2026-000001 format; switch it to
    // SHASHAT's format if no quotation number was ever issued.
    await trx
      .updateTable('document_sequences')
      .set({ prefix: 'SHA-QT', padding: 3, year_digits: 2, reset_yearly: false, show_year: true })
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

    // Starter DoA for quotations (AED, agreed placeholders 2026-12-03): line
    // manager always; Operations Director from 250,000 or a margin under
    // 50 %; CEO from 1,000,000 or a margin under 40 %.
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
            min_amount: '250000.00',
            below_margin_pct: '50',
          },
          {
            policy_id: policy.id,
            sequence: 30,
            name: 'CEO',
            approver_kind: 'role',
            approver_role_id: roleIds.ceo,
            min_amount: '1000000.00',
            below_margin_pct: '40',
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
    const lineManager = () => ({
      sequence: 10,
      name: 'Line manager',
      approver_kind: 'line_manager' as const,
      min_amount: null,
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
        due_hours?: number;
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
        // Finance sees every write-off of AED 1,000 or more: the
        // compensating control for stock custodians who also adjust.
        steps: [
          ...chain('5000.00', '25000.00'),
          role(15, 'Finance Manager', 'finance_manager', '1000.00'),
        ],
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
      // Phase 5 (starter, editable). Leave: days; claims and RMAs: AED;
      // payroll: net pay. Payroll is approved by finance and the CEO, not by
      // HR, who change salaries (and are then conflicted).
      {
        type: 'leave_request',
        name: 'Leave approval (starter)',
        steps: [
          { ...lineManager(), due_hours: 48 },
          { ...role(20, 'HR Manager', 'hr_manager', '10.00'), due_hours: 48 },
        ],
      },
      {
        type: 'overtime_request',
        name: 'Overtime approval (starter)',
        steps: [{ ...lineManager(), due_hours: 48 }],
      },
      {
        type: 'expense_claim',
        name: 'Expense claim approval (starter DoA)',
        steps: [
          { ...lineManager(), due_hours: 72 },
          { ...role(20, 'Finance Manager', 'finance_manager', '2000.00'), due_hours: 72 },
          { ...role(30, 'Operations Director', 'ops_director', '10000.00'), due_hours: 72 },
        ],
      },
      {
        type: 'payroll_run',
        name: 'Payroll approval (starter)',
        steps: [
          { ...role(10, 'Finance Manager', 'finance_manager', null), due_hours: 24 },
          { ...role(20, 'CEO', 'ceo', null), due_hours: 24 },
        ],
      },
      {
        type: 'rma',
        name: 'Return / replacement approval (starter DoA)',
        steps: [
          { ...role(10, 'Service Manager', 'service_manager', null), due_hours: 48 },
          { ...role(20, 'Operations Director', 'ops_director', '20000.00'), due_hours: 48 },
        ],
      },
      // Controlled documents (ISO 9001 7.5): the Quality Manager approves.
      // A document the Quality Manager wrote needs another approver: add a
      // second Quality Manager or put the Operations Director on this rule.
      {
        type: 'controlled_document',
        name: 'Controlled document approval (starter)',
        steps: [{ ...role(10, 'Quality Manager', 'quality_manager', null), due_hours: 72 }],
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

    for (const r of SOD_RULES)
      await trx
        .insertInto('sod_rules')
        .values({
          code: r.code,
          name: r.name,
          risk: r.risk,
          permissions_a: r.a,
          permissions_b: r.b,
          severity: r.severity,
        })
        .onConflict((oc) => oc.column('code').doNothing())
        .execute();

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
    if (opts.demoUsers) await seedDemoEnterprise(trx, company.id, admin.id);

    return { companyId: company.id, adminId: admin.id, roleIds };
  });
}
