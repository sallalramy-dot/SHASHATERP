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
  'crm.opportunities.read': 'View the sales pipeline',
  'crm.opportunities.manage': 'Create opportunities and move them through the pipeline',

  // Engineering
  'engineering.products.read': 'View products (SKUs)',
  'engineering.products.manage': 'Create and edit products (SKUs)',
  'engineering.boms.read': 'View bills of material',
  'engineering.boms.manage': 'Create and edit BoM revisions and submit them for review',
  'engineering.boms.release': 'Release approved BoM revisions',

  // Sales
  'sales.quotations.read': 'View quotations (selling prices only)',
  'sales.quotations.manage': 'Create, edit, revise and send quotations',
  'sales.quotations.costing': 'See and edit costs and margins on quotations',
  'sales.settings.manage': 'Edit costing defaults, exchange rates and quotation terms',
  'sales.orders.read': 'View sales orders',
  'sales.orders.manage': 'Convert quotations to sales orders and update orders',

  // Procurement
  'procurement.suppliers.read': 'View suppliers and their price lists',
  'procurement.suppliers.manage':
    'Create and edit suppliers, approve vendors, maintain price lists',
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
} as const;

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
