import type { AccountType, TaxKind } from '../../database/schema';

/**
 * Starter chart of accounts for a UAE trading and project company (IFRS
 * presentation). Installed the first time a company posts or opens finance;
 * administrators then add, rename or deactivate accounts in the app.
 *
 * ASSUMPTION: SHASHAT's current chart and its auditor's mapping replace this
 * at migration; the account codes here are a sensible default only.
 */
export interface TemplateAccount {
  code: string;
  name: string;
  type: AccountType;
  subtype: string;
  parent?: string;
  header?: boolean;
}

export const CHART_TEMPLATE: TemplateAccount[] = [
  { code: '1000', name: 'Assets', type: 'asset', subtype: 'header', header: true },
  {
    code: '1100',
    name: 'Cash and bank',
    type: 'asset',
    subtype: 'bank',
    parent: '1000',
    header: true,
  },
  { code: '1110', name: 'Petty cash', type: 'asset', subtype: 'bank', parent: '1100' },
  {
    code: '1120',
    name: 'Bank: current account (AED)',
    type: 'asset',
    subtype: 'bank',
    parent: '1100',
  },
  { code: '1200', name: 'Trade receivables', type: 'asset', subtype: 'receivable', parent: '1000' },
  {
    code: '1210',
    name: 'Retention receivable',
    type: 'asset',
    subtype: 'current_asset',
    parent: '1000',
  },
  {
    code: '1220',
    name: 'Unbilled revenue (contract asset)',
    type: 'asset',
    subtype: 'current_asset',
    parent: '1000',
  },
  {
    code: '1250',
    name: 'Advances to suppliers',
    type: 'asset',
    subtype: 'current_asset',
    parent: '1000',
  },
  {
    code: '1260',
    name: 'Employee advances and loans',
    type: 'asset',
    subtype: 'current_asset',
    parent: '1000',
  },

  { code: '1300', name: 'Inventory', type: 'asset', subtype: 'inventory', parent: '1000' },
  {
    code: '1320',
    name: 'Work in progress (production)',
    type: 'asset',
    subtype: 'inventory',
    parent: '1000',
  },
  {
    code: '1400',
    name: 'VAT recoverable (input VAT)',
    type: 'asset',
    subtype: 'tax',
    parent: '1000',
  },
  { code: '1450', name: 'VAT refundable', type: 'asset', subtype: 'tax', parent: '1000' },
  {
    code: '1500',
    name: 'Prepayments and deposits',
    type: 'asset',
    subtype: 'current_asset',
    parent: '1000',
  },
  {
    code: '1600',
    name: 'Property, plant and equipment',
    type: 'asset',
    subtype: 'fixed_asset',
    parent: '1000',
    header: true,
  },
  {
    code: '1610',
    name: 'Plant and machinery',
    type: 'asset',
    subtype: 'fixed_asset',
    parent: '1600',
  },
  {
    code: '1620',
    name: 'Furniture and fittings',
    type: 'asset',
    subtype: 'fixed_asset',
    parent: '1600',
  },
  {
    code: '1630',
    name: 'Computers and IT equipment',
    type: 'asset',
    subtype: 'fixed_asset',
    parent: '1600',
  },
  { code: '1640', name: 'Motor vehicles', type: 'asset', subtype: 'fixed_asset', parent: '1600' },
  {
    code: '1690',
    name: 'Accumulated depreciation',
    type: 'asset',
    subtype: 'accumulated_depreciation',
    parent: '1600',
  },

  { code: '2000', name: 'Liabilities', type: 'liability', subtype: 'header', header: true },
  { code: '2100', name: 'Trade payables', type: 'liability', subtype: 'payable', parent: '2000' },
  {
    code: '2150',
    name: 'Goods received not invoiced',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  {
    code: '2160',
    name: 'Freight, duty and clearing accruals',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  { code: '2200', name: 'VAT output', type: 'liability', subtype: 'tax', parent: '2000' },
  { code: '2210', name: 'VAT payable to FTA', type: 'liability', subtype: 'tax', parent: '2000' },
  {
    code: '2300',
    name: 'Accrued expenses',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  {
    code: '2310',
    name: 'Salaries payable',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  {
    code: '2320',
    name: 'Employee expense claims payable',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  {
    code: '2330',
    name: 'Leave salary provision',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },

  {
    code: '2400',
    name: 'Customer advances',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  {
    code: '2410',
    name: 'Billing in advance (contract liability)',
    type: 'liability',
    subtype: 'current_liability',
    parent: '2000',
  },
  {
    code: '2500',
    name: 'End of service benefits provision',
    type: 'liability',
    subtype: 'non_current_liability',
    parent: '2000',
  },

  { code: '3000', name: 'Equity', type: 'equity', subtype: 'header', header: true },
  { code: '3100', name: 'Share capital', type: 'equity', subtype: 'equity', parent: '3000' },
  {
    code: '3200',
    name: 'Retained earnings',
    type: 'equity',
    subtype: 'retained_earnings',
    parent: '3000',
  },
  {
    code: '3900',
    name: 'Opening balance equity',
    type: 'equity',
    subtype: 'equity',
    parent: '3000',
  },

  { code: '4000', name: 'Revenue', type: 'revenue', subtype: 'header', header: true },
  {
    code: '4100',
    name: 'Sales: systems and projects',
    type: 'revenue',
    subtype: 'revenue',
    parent: '4000',
  },
  {
    code: '4200',
    name: 'Sales: services and maintenance',
    type: 'revenue',
    subtype: 'revenue',
    parent: '4000',
  },
  { code: '4900', name: 'Other income', type: 'revenue', subtype: 'other_income', parent: '4000' },
  {
    code: '4910',
    name: 'Foreign exchange gains',
    type: 'revenue',
    subtype: 'other_income',
    parent: '4000',
  },
  {
    code: '4920',
    name: 'Gain on disposal of assets',
    type: 'revenue',
    subtype: 'other_income',
    parent: '4000',
  },

  { code: '5000', name: 'Cost of sales', type: 'expense', subtype: 'header', header: true },
  {
    code: '5100',
    name: 'Cost of goods sold',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5200',
    name: 'Project costs: materials',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5210',
    name: 'Project costs: subcontract and services',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5220',
    name: 'Project costs: labour',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5230',
    name: 'Project costs: other',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5300',
    name: 'Stock write-offs and count differences',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5400',
    name: 'Purchase price variance',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },
  {
    code: '5500',
    name: 'Warranty and service costs',
    type: 'expense',
    subtype: 'cost_of_sales',
    parent: '5000',
  },

  { code: '6000', name: 'Operating expenses', type: 'expense', subtype: 'header', header: true },
  {
    code: '6100',
    name: 'Salaries and benefits',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6110',
    name: 'End of service benefits',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6120',
    name: 'Leave salary',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6130',
    name: 'Visa and government fees',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6140',
    name: 'Training and development',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6150',
    name: 'Repairs and maintenance',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },

  { code: '6200', name: 'Rent', type: 'expense', subtype: 'operating_expense', parent: '6000' },
  {
    code: '6300',
    name: 'Utilities and telecom',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6400',
    name: 'Depreciation',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6500',
    name: 'Bank charges',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6600',
    name: 'Professional fees',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6700',
    name: 'Travel and transport',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6800',
    name: 'Foreign exchange losses',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6850',
    name: 'Loss on disposal of assets',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
  {
    code: '6900',
    name: 'General and administrative expenses',
    type: 'expense',
    subtype: 'operating_expense',
    parent: '6000',
  },
];

/** Accounts the automatic postings use. Changed under Finance settings. */
export const MAPPING_KEYS = {
  receivable: { label: 'Trade receivables', code: '1200' },
  payable: { label: 'Trade payables', code: '2100' },
  inventory: { label: 'Inventory', code: '1300' },
  wip: { label: 'Work in progress (production orders)', code: '1320' },
  grni: { label: 'Goods received not invoiced', code: '2150' },
  landed_accrual: {
    label: 'Freight, duty and clearing accruals (landed costs at receipt)',
    code: '2160',
  },
  vat_output: { label: 'VAT output', code: '2200' },
  vat_input: { label: 'VAT recoverable', code: '1400' },
  vat_payable: { label: 'VAT payable to FTA (return settlement)', code: '2210' },
  vat_refundable: { label: 'VAT refundable (return settlement)', code: '1450' },
  revenue: { label: 'Default sales revenue', code: '4100' },
  billing_in_advance: {
    label: 'Billing in advance (milestones invoiced before delivery)',
    code: '2410',
  },
  retention_receivable: { label: 'Retention receivable (held by the customer)', code: '1210' },
  cogs: { label: 'Cost of goods sold (issues without a project)', code: '5100' },
  project_materials: { label: 'Project materials (issues to a project)', code: '5200' },
  project_services: { label: 'Project subcontract and services', code: '5210' },
  stock_adjustment: { label: 'Stock write-offs and count differences', code: '5300' },
  price_variance: { label: 'Purchase price variance (bill vs PO)', code: '5400' },
  default_expense: { label: 'Default expense for bills', code: '6900' },
  fx_gain: { label: 'Foreign exchange gains', code: '4910' },
  fx_loss: { label: 'Foreign exchange losses', code: '6800' },
  bank_charges: { label: 'Bank charges', code: '6500' },
  retained_earnings: { label: 'Retained earnings', code: '3200' },
  opening_equity: { label: 'Opening balance equity', code: '3900' },
  asset_disposal_gain: { label: 'Gain on disposal of assets', code: '4920' },
  asset_disposal_loss: { label: 'Loss on disposal of assets', code: '6850' },
  depreciation_expense: { label: 'Depreciation expense', code: '6400' },
  accumulated_depreciation: { label: 'Accumulated depreciation', code: '1690' },
  default_bank: { label: 'Main bank account', code: '1120' },
  // Phase 5: HR, maintenance and service
  salaries_expense: { label: 'Salaries and benefits (payroll)', code: '6100' },
  project_labour: {
    label: 'Project labour (salaries of staff charged to a project)',
    code: '5220',
  },
  salaries_payable: { label: 'Salaries payable (net pay until paid)', code: '2310' },
  employee_claims: { label: 'Employee expense claims payable', code: '2320' },
  employee_advances: {
    label: 'Employee advances and loans (recovered through payroll)',
    code: '1260',
  },
  gratuity_expense: { label: 'End of service benefits expense', code: '6110' },
  gratuity_provision: { label: 'End of service benefits provision', code: '2500' },
  leave_expense: { label: 'Leave salary expense', code: '6120' },
  leave_provision: { label: 'Leave salary provision', code: '2330' },
  maintenance_expense: { label: 'Repairs and maintenance (spare parts used)', code: '6150' },
  warranty_expense: {
    label: 'Warranty and service costs (parts used under warranty)',
    code: '5500',
  },
  service_revenue: { label: 'Service revenue (chargeable service)', code: '4200' },
} as const;

export type MappingKey = keyof typeof MAPPING_KEYS;

export const TAX_TEMPLATE: {
  code: string;
  name: string;
  direction: 'output' | 'input';
  kind: TaxKind;
  rate: string;
}[] = [
  {
    code: 'SR',
    name: 'Standard rated supply 5%',
    direction: 'output',
    kind: 'standard',
    rate: '5.00',
  },
  {
    code: 'ZR',
    name: 'Zero-rated supply (exports, qualifying)',
    direction: 'output',
    kind: 'zero',
    rate: '0.00',
  },
  { code: 'EX', name: 'Exempt supply', direction: 'output', kind: 'exempt', rate: '0.00' },
  {
    code: 'OS',
    name: 'Out of scope (sales)',
    direction: 'output',
    kind: 'out_of_scope',
    rate: '0.00',
  },
  {
    code: 'SR-P',
    name: 'Standard rated purchase 5% (recoverable)',
    direction: 'input',
    kind: 'standard',
    rate: '5.00',
  },
  {
    code: 'RC-P',
    name: 'Imported services, reverse charge 5%',
    direction: 'input',
    kind: 'reverse_charge',
    rate: '5.00',
  },
  {
    code: 'IM-P',
    name: 'Goods imported through UAE customs, reverse charge 5%',
    direction: 'input',
    kind: 'import',
    rate: '5.00',
  },
  {
    code: 'ZR-P',
    name: 'Zero-rated or exempt purchase',
    direction: 'input',
    kind: 'zero',
    rate: '0.00',
  },
  {
    code: 'OS-P',
    name: 'Out of scope (purchases, salaries)',
    direction: 'input',
    kind: 'out_of_scope',
    rate: '0.00',
  },
];

export const EMIRATES = [
  'abu_dhabi',
  'dubai',
  'sharjah',
  'ajman',
  'umm_al_quwain',
  'ras_al_khaimah',
  'fujairah',
] as const;

/** Numbering for the finance and project documents (created if missing). */
export const FINANCE_SEQUENCES: {
  type: string;
  prefix: string;
  padding?: number;
  resetYearly?: boolean;
  yearDigits?: 2 | 4;
}[] = [
  { type: 'journal_entry', prefix: 'JV' },
  // SHA-INV-26-691-070: deal ID when the invoice has one (docs/standards.md).
  { type: 'customer_invoice', prefix: 'SHA-INV', padding: 3, yearDigits: 2 },
  { type: 'credit_note', prefix: 'SHA-CN', padding: 3, yearDigits: 2 },
  { type: 'vendor_bill', prefix: 'BILL' },
  { type: 'payment_voucher', prefix: 'PV' },
  { type: 'receipt_voucher', prefix: 'RV' },
  { type: 'fixed_asset', prefix: 'FA', padding: 5, resetYearly: false },
  { type: 'project', prefix: 'PRJ', padding: 4 },
];

/** Default expense account (by code) for each expense claim category. */
export const CLAIM_CATEGORY_ACCOUNTS: Record<string, string> = {
  travel: '6700',
  accommodation: '6700',
  fuel: '6700',
  meals: '6900',
  telecom: '6300',
  office: '6900',
  training: '6140',
  visa_fees: '6130',
  site_expenses: '6900',
  other: '6900',
};
