/**
 * Permission catalog. This is the single source of truth for permission codes.
 * The API syncs this list into the `permissions` table at startup, so adding a
 * permission is a code change reviewed in a pull request, while assigning
 * permissions to roles is configuration done by administrators.
 *
 * Naming: <module>.<resource>.<action>
 */
export const PERMISSIONS = {
  // Identity & access
  'iam.users.read': 'View users',
  'iam.users.manage': 'Create, edit and deactivate users',
  'iam.roles.read': 'View roles and permissions',
  'iam.roles.manage': 'Create and edit roles, assign roles to users',

  // Organization
  'org.companies.read': 'View companies, sites and departments',
  'org.companies.manage': 'Edit company configuration, sites and departments',
  'org.sequences.manage': 'Configure document numbering',

  // Approval engine
  'approvals.policies.read': 'View approval policies',
  'approvals.policies.manage': 'Configure approval policies and thresholds',
  'approvals.requests.read': 'View all approval requests in the company',
  'approvals.requests.submit': 'Submit documents for approval',
  'approvals.requests.act': 'Approve, reject or return requests assigned to you',
  'approvals.delegations.manage': 'Delegate your approvals to another user',

  // Audit
  'audit.read': 'View the audit log',

  // Documents
  'documents.read': 'View and download attached documents',
  'documents.upload': 'Upload documents',
  'documents.delete': 'Delete (archive) documents',

  // CRM
  'crm.customers.read': 'View customers, contacts and activities',
  'crm.customers.manage': 'Create and edit customers, contacts and activities',
  'crm.opportunities.read': 'View the sales pipeline: deals, and opportunities kept as history',
  'crm.opportunities.manage': 'Create and edit deals and move them through the pipeline',
  'crm.deals.decide_bid': 'Decide bid or no-bid on a new deal (gate G1, Sales Manager)',

  // Engineering
  'engineering.products.read': 'View the item master (products)',
  'engineering.products.manage':
    'Create and edit items: codes, brand and part numbers, purchase prices; mark duplicates',
  'engineering.standard_cost.manage':
    'Set the standard cost of own products (Manufacturing; Finance reviews)',
  'engineering.settings.manage': 'Edit the item master lists: product families and categories',
  'engineering.boms.read': 'View bills of material',
  'engineering.boms.manage': 'Create and edit BoM revisions and submit them for review',
  'engineering.boms.release': 'Release approved BoM revisions',

  // Sales
  'sales.quotations.read': 'View quotations (selling prices only)',
  'sales.quotations.manage': 'Create, edit, revise and send quotations',
  'sales.quotations.costing': 'See and edit costs and margins on quotations',
  'sales.settings.manage': 'Edit costing defaults, exchange rates and quotation terms',
  'sales.orders.read': 'View sales orders',
  'sales.orders.manage': 'Update sales orders (with order review: convert quotations to orders)',
  'sales.orders.review':
    'Review a customer PO against the quote and create the sales order (gate G3, Sales Manager)',
  'sales.credit.override':
    'Release a sales order that fails the credit check (credit limit or credit hold), with a reason',
  'sales.credit.release_overdue':
    'Release an order for a customer with overdue invoices (Operations Director, order review G3)',

  // Procurement
  'procurement.suppliers.read': 'View suppliers and their price lists',
  'procurement.suppliers.manage': 'Create and edit suppliers and maintain their price lists',
  'procurement.suppliers.approve': 'Approve suppliers onto the approved vendor list (Finance)',
  'procurement.settings.manage': 'Set the purchasing rules, such as quotes needed from an amount',
  'procurement.requisitions.read': 'View purchase requisitions',
  'procurement.requisitions.manage': 'Raise purchase requisitions and submit them for approval',
  'procurement.rfqs.read': 'View requests for quotation and supplier quotes',
  'procurement.rfqs.manage': 'Create RFQs, record supplier quotes and award them',
  'procurement.orders.read': 'View purchase orders',
  'procurement.orders.manage': 'Create, submit, issue and revise purchase orders',

  // Inventory
  'inventory.stock.read': 'View stock levels, locations, lots, serials and stock movements',
  'inventory.valuation.read': 'See stock values and unit costs',
  'inventory.warehouses.manage': 'Configure warehouses, locations and reorder rules',
  'inventory.receipts.manage':
    'Receive goods against purchase orders and return rejects to suppliers',
  'inventory.inspections.manage': 'Record incoming inspection results',
  'inventory.movements.manage': 'Transfer stock, reserve it and issue it to sales orders',
  'inventory.adjustments.manage': 'Run stock counts, prepare and post stock adjustments',

  // Production (light production orders; MES-ready)
  'production.orders.read': 'View production orders',
  'production.orders.manage': 'Plan, release, issue materials to and complete production orders',
  'production.fat.manage': 'Record factory acceptance tests (FAT) of production orders',
  // Projects
  'projects.read': 'View projects, WBS, milestones and progress',
  'projects.manage':
    'Create and edit projects, budgets and milestones; submit budgets for approval',
  'projects.costs.read': 'See project budgets, actual and committed costs and margins',
  'projects.submittals.manage':
    'Keep the submittal register: drawings and documents sent to the customer and their replies',

  // Finance
  'finance.read': 'View invoices, bills, payments, journals and the chart of accounts',
  'finance.reports.read': 'Financial statements, trial balance, ageing and the VAT return',
  'finance.invoices.manage': 'Prepare and post customer invoices and credit notes',
  'finance.bills.manage': 'Enter and post supplier bills',
  'finance.payments.manage': 'Record customer receipts and prepare supplier payments',
  'finance.journals.manage': 'Prepare manual journals and reverse posted journals',
  'finance.banking.manage': 'Bank accounts, statement import and bank reconciliation',
  'finance.assets.manage': 'Fixed asset register, depreciation runs and disposals',
  'finance.vat.manage': 'Prepare and file VAT returns',
  'finance.settings.manage':
    'Chart of accounts, account mappings, tax codes, fiscal periods and finance settings',

  // HR (Phase 5). Personal data and salary are separate permissions (PDPL,
  // payroll confidentiality); reading them is logged.
  'hr.self': 'Self-service: own HR record, leave, overtime and expense claims',
  'hr.employees.read': 'Employee directory: names, departments, job titles, managers',
  'hr.employees.manage': 'Hire, edit and exit employees; personal documents and training',
  'hr.personal.read':
    'See personal data: date of birth, ID and passport numbers, address, bank details',
  'hr.salary.read': 'See salaries, payroll lines and accrual values',
  'hr.salary.manage': 'Change salaries and bank details',
  'hr.leave.manage': 'Record leave, attendance and overtime for others; adjust leave balances',
  'hr.payroll.manage': 'Prepare payroll runs, import provider results, export WPS files',
  'hr.settings.manage': 'HR settings: leave types, grades, public holidays, WPS details',
  'finance.expenses.manage': 'Post approved expense claims to the ledger',

  // Maintenance (Phase 5)
  'maintenance.read': 'View equipment, maintenance plans, work orders and calibration',
  'maintenance.request': 'Report a breakdown or maintenance need',
  'maintenance.manage':
    'Equipment register, maintenance and calibration plans, work order planning',
  'maintenance.work': 'Carry out work orders: checklist, labour, parts, completion',
  'maintenance.calibration.manage': 'Record calibration results and certificates',

  // Service (Phase 5)
  'service.read': 'View installed base, service tickets, visits and RMAs',
  'service.manage': 'Log and work service tickets and visits; maintain the installed base',
  'service.rma.manage': 'Raise and process RMAs and repairs',
  'service.settings.manage': 'Warranty policies and service levels (SLAs)',

  // Quality (ISO 9001)
  'quality.read':
    'View the quality system: documents, NCRs, CAPAs, audits, certificates, supplier ratings',
  'quality.ncr.raise': 'Report a nonconformance (NCR)',
  'quality.manage':
    'Run the quality system: NCR decisions, CAPAs, audits, certificates, document register, settings',
  'quality.suppliers.evaluate': 'Evaluate and approve suppliers for quality',

  // Governance (Phase 5)
  'governance.read': 'Segregation-of-duties report, control report, access reviews and job runs',
  'governance.manage': 'Edit segregation-of-duties rules, start access reviews, run data retention',
  'governance.sod.override': 'Grant a role despite a blocking conflict, recording an exception',

  // Data migration from pre-ERP files
  'migration.read': 'View import batches, staged records and the legacy document archive',
  'migration.review': 'Approve, correct or reject staged import records',
  'migration.load': 'Upload import batches and load approved records into the ERP',

  // Platform (integrations, MES and future assistants)
  'platform.integrations.read':
    'Read the API catalogue and the business event feed, for integrations and MES links',
} as const;

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
