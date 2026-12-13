import { lazy, Suspense, useCallback, useEffect, useState, type ComponentType } from 'react';
import {
  api,
  currentCompany,
  hasToken,
  setCompany,
  setCurrentUserId,
  setDevToken,
  setPermissions,
} from './api';
import { FeedbackHost } from './feedback';
import {
  loadSignInConfig,
  signInWithMicrosoft,
  signOutOfMicrosoft,
  type SignInConfig,
} from './auth';
import { CommandBar } from './CommandBar';
import { Icon, type IconName } from './icons';
import { applyPrefs, currentLang, initialTheme, t, type Lang, type Theme } from './i18n';

/**
 * Screens load on first use, one file per module, so the first page opens
 * fast and each module downloads only when someone opens it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyScreen = ComponentType<any>;
function lazyScreen<M extends Record<K, AnyScreen>, K extends keyof M>(
  load: () => Promise<M>,
  name: K,
) {
  return lazy(() => load().then((m) => ({ default: m[name] as M[K] })));
}
const FxRatesPage = lazyScreen(() => import('./Controls'), 'FxRatesPage');
const WorkbookPage = lazyScreen(() => import('./Workbook'), 'WorkbookPage');
const ExceptionsPage = lazyScreen(() => import('./Timeline'), 'ExceptionsPage');
const ProposalPage = lazyScreen(() => import('./Presales'), 'ProposalPage');
const ProposalTemplatesPage = lazyScreen(() => import('./Presales'), 'ProposalTemplatesPage');
const Home = lazyScreen(() => import('./Home'), 'Home');
const CompanySettings = lazyScreen(() => import('./Admin'), 'CompanySettings');
const SalesSettingsPage = lazyScreen(() => import('./Admin'), 'SalesSettingsPage');
const Users = lazyScreen(() => import('./Admin'), 'Users');
const CustomerList = lazyScreen(() => import('./Customers'), 'CustomerList');
const CustomerPage = lazyScreen(() => import('./Customers'), 'CustomerPage');
const Inbox = lazyScreen(() => import('./Inbox'), 'Inbox');
const OpportunityPage = lazyScreen(() => import('./Pipeline'), 'OpportunityPage');
const Pipeline = lazyScreen(() => import('./Pipeline'), 'Pipeline');
const Tenders = lazyScreen(() => import('./Tenders'), 'Tenders');
const TenderPage = lazyScreen(() => import('./Tenders'), 'TenderPage');
const Policies = lazyScreen(() => import('./Policies'), 'Policies');
const SheetPage = lazyScreen(() => import('./ExcelSheet'), 'SheetPage');
const LegacyDocumentPage = lazyScreen(() => import('./Legacy'), 'LegacyDocumentPage');
const LegacyDocuments = lazyScreen(() => import('./Migration'), 'LegacyDocuments');
const MigrationBatchPage = lazyScreen(() => import('./Migration'), 'MigrationBatchPage');
const MigrationBatches = lazyScreen(() => import('./Migration'), 'MigrationBatches');
const BomPage = lazyScreen(() => import('./Products'), 'BomPage');
const ProductList = lazyScreen(() => import('./Products'), 'ProductList');
const ProductPage = lazyScreen(() => import('./Products'), 'ProductPage');
const QuotationList = lazyScreen(() => import('./Quotations'), 'QuotationList');
const QuotationPage = lazyScreen(() => import('./Quotations'), 'QuotationPage');
const PurchaseOrderList = lazyScreen(() => import('./Procurement'), 'PurchaseOrderList');
const PurchaseOrderPage = lazyScreen(() => import('./Procurement'), 'PurchaseOrderPage');
const RequisitionList = lazyScreen(() => import('./Procurement'), 'RequisitionList');
const RequisitionPage = lazyScreen(() => import('./Procurement'), 'RequisitionPage');
const RfqList = lazyScreen(() => import('./Procurement'), 'RfqList');
const RfqPage = lazyScreen(() => import('./Procurement'), 'RfqPage');
const SupplierList = lazyScreen(() => import('./Procurement'), 'SupplierList');
const SupplierPage = lazyScreen(() => import('./Procurement'), 'SupplierPage');
const PurchasingRules = lazyScreen(() => import('./Procurement'), 'PurchasingRules');
const ItemMasterSettings = lazyScreen(() => import('./Products'), 'ItemMasterSettings');
const AssetPage = lazyScreen(() => import('./Finance'), 'AssetPage');
const AssetsPage = lazyScreen(() => import('./Finance'), 'AssetsPage');
const BankingPage = lazyScreen(() => import('./Finance'), 'BankingPage');
const BillList = lazyScreen(() => import('./Finance'), 'BillList');
const BillPage = lazyScreen(() => import('./Finance'), 'BillPage');
const FinanceHome = lazyScreen(() => import('./Finance'), 'FinanceHome');
const FinanceSettings = lazyScreen(() => import('./Finance'), 'FinanceSettings');
const InvoiceList = lazyScreen(() => import('./Finance'), 'InvoiceList');
const InvoicePage = lazyScreen(() => import('./Finance'), 'InvoicePage');
const JournalList = lazyScreen(() => import('./Finance'), 'JournalList');
const JournalPage = lazyScreen(() => import('./Finance'), 'JournalPage');
const PaymentList = lazyScreen(() => import('./Finance'), 'PaymentList');
const PaymentPage = lazyScreen(() => import('./Finance'), 'PaymentPage');
const ReportsPage = lazyScreen(() => import('./Finance'), 'ReportsPage');
const VatPage = lazyScreen(() => import('./Finance'), 'VatPage');
const StatementPage = lazyScreen(() => import('./Receivables'), 'StatementPage');
const ChequesPage = lazyScreen(() => import('./Receivables'), 'ChequesPage');
const AccessReviewPage = lazyScreen(() => import('./Governance'), 'AccessReviewPage');
const AccessReviews = lazyScreen(() => import('./Governance'), 'AccessReviews');
const ControlReport = lazyScreen(() => import('./Governance'), 'ControlReport');
const JobsPage = lazyScreen(() => import('./Governance'), 'JobsPage');
const SodPage = lazyScreen(() => import('./Governance'), 'SodPage');
const ClaimPage = lazyScreen(() => import('./HR'), 'ClaimPage');
const EmployeeList = lazyScreen(() => import('./HR'), 'EmployeeList');
const EmployeePage = lazyScreen(() => import('./HR'), 'EmployeePage');
const HrSettingsPage = lazyScreen(() => import('./HR'), 'HrSettingsPage');
const LeaveDesk = lazyScreen(() => import('./HR'), 'LeaveDesk');
const MyHr = lazyScreen(() => import('./HR'), 'MyHr');
const PayrollList = lazyScreen(() => import('./HR'), 'PayrollList');
const PayrollPage = lazyScreen(() => import('./HR'), 'PayrollPage');
const EquipmentList = lazyScreen(() => import('./Maintenance'), 'EquipmentList');
const EquipmentPage = lazyScreen(() => import('./Maintenance'), 'EquipmentPage');
const ReliabilityPage = lazyScreen(() => import('./Maintenance'), 'ReliabilityPage');
const QualityOverview = lazyScreen(() => import('./Quality'), 'QualityOverview');
const QualityDocuments = lazyScreen(() => import('./Quality'), 'QualityDocuments');
const QualityDocumentPage = lazyScreen(() => import('./Quality'), 'QualityDocumentPage');
const NcrList = lazyScreen(() => import('./Quality'), 'NcrList');
const NcrPage = lazyScreen(() => import('./Quality'), 'NcrPage');
const CapaList = lazyScreen(() => import('./Quality'), 'CapaList');
const CapaPage = lazyScreen(() => import('./Quality'), 'CapaPage');
const CertificateList = lazyScreen(() => import('./Quality'), 'CertificateList');
const CertificatePage = lazyScreen(() => import('./Quality'), 'CertificatePage');
const AuditList = lazyScreen(() => import('./Quality'), 'AuditList');
const AuditPage = lazyScreen(() => import('./Quality'), 'AuditPage');
const SupplierRatings = lazyScreen(() => import('./Quality'), 'SupplierRatings');
const QualitySettingsPage = lazyScreen(() => import('./Quality'), 'QualitySettingsPage');
const WorkOrderList = lazyScreen(() => import('./Maintenance'), 'WorkOrderList');
const WorkOrderPage = lazyScreen(() => import('./Maintenance'), 'WorkOrderPage');
const ProjectList = lazyScreen(() => import('./Projects'), 'ProjectList');
const ProjectPage = lazyScreen(() => import('./Projects'), 'ProjectPage');
const InstalledAssetPage = lazyScreen(() => import('./Service'), 'AssetPage');
const InstalledBase = lazyScreen(() => import('./Service'), 'InstalledBase');
const RmaList = lazyScreen(() => import('./Service'), 'RmaList');
const RmaPage = lazyScreen(() => import('./Service'), 'RmaPage');
const SlaReportPage = lazyScreen(() => import('./Service'), 'SlaReportPage');
const TicketList = lazyScreen(() => import('./Service'), 'TicketList');
const TicketPage = lazyScreen(() => import('./Service'), 'TicketPage');
const SalesOrderList = lazyScreen(() => import('./SalesOrders'), 'SalesOrderList');
const SalesOrderPage = lazyScreen(() => import('./SalesOrders'), 'SalesOrderPage');
const AdjustmentList = lazyScreen(() => import('./Stores'), 'AdjustmentList');
const AdjustmentPage = lazyScreen(() => import('./Stores'), 'AdjustmentPage');
const CountList = lazyScreen(() => import('./Stores'), 'CountList');
const CountPage = lazyScreen(() => import('./Stores'), 'CountPage');
const LabelsPage = lazyScreen(() => import('./Stores'), 'LabelsPage');
const MovementsPage = lazyScreen(() => import('./Stores'), 'MovementsPage');
const NewReceipt = lazyScreen(() => import('./Stores'), 'NewReceipt');
const ReceiptList = lazyScreen(() => import('./Stores'), 'ReceiptList');
const ReceiptPage = lazyScreen(() => import('./Stores'), 'ReceiptPage');
const ProductionList = lazyScreen(() => import('./Production'), 'ProductionList');
const ProductionPage = lazyScreen(() => import('./Production'), 'ProductionPage');
const StockPage = lazyScreen(() => import('./Stores'), 'StockPage');
const WarehousesPage = lazyScreen(() => import('./Stores'), 'WarehousesPage');

interface Company {
  id: string;
  code: string;
  legal_name: string;
  permissions: string[];
}
interface Me {
  user: { id: string; email: string; displayName: string };
  companies: Company[];
}

interface NavItem {
  path: string;
  label: string;
  show: boolean;
}
interface Module {
  key: string;
  zone: 'work' | 'modules' | 'control';
  label: string;
  icon: IconName;
  badge?: number;
  items: NavItem[];
}

/** The current hash route, e.g. "#/quotations/123" → ["quotations", "123"]. */
function useRoute() {
  const read = () =>
    window.location.hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => {
      setRoute(read());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export function App() {
  const [signIn, setSignIn] = useState<SignInConfig | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const route = useRoute();
  const [{ lang, theme }, setPrefsState] = useState(() => {
    const p = { lang: currentLang(), theme: initialTheme() };
    applyPrefs(p);
    return p;
  });
  const setPrefs = (p: { lang: Lang; theme: Theme }) => {
    applyPrefs(p);
    setPrefsState(p);
  };
  const [rail, setRailState] = useState(() => localStorage.getItem('erp.rail') === '1');
  const setRail = (v: boolean) => {
    localStorage.setItem('erp.rail', v ? '1' : '0');
    setRailState(v);
  };
  const [navOpen, setNavOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [launcher, setLauncher] = useState(false);
  const [account, setAccount] = useState(false);
  const [areaMenu, setAreaMenu] = useState(false);
  const [lastArea, setLastAreaState] = useState(() => localStorage.getItem('erp.area') ?? '');
  const setLastArea = (v: string) => {
    localStorage.setItem('erp.area', v);
    setLastAreaState(v);
  };
  const [inboxCount, setInboxCount] = useState(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLauncher(false);
        setAreaMenu(false);
        setAccount(false);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    setNavOpen(false);
    setLauncher(false);
    setAreaMenu(false);
    setAccount(false);
  }, [route]);

  const load = useCallback(async () => {
    if (!(await hasToken())) return;
    try {
      const m = await api<Me>('/auth/me');
      if (!m.companies.some((c) => c.id === currentCompany()))
        setCompany(m.companies[0]?.id ?? null);
      setCurrentUserId(m.user.id);
      setMe(m);
    } catch (e) {
      setDevToken(null);
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    loadSignInConfig().then(
      (c) => {
        setSignIn(c);
        void load();
      },
      (e) => setError(e.message),
    );
  }, [load]);

  const canAct = !!me?.companies
    .find((c) => c.id === currentCompany())
    ?.permissions.includes('approvals.requests.act');
  useEffect(() => {
    if (!canAct) return setInboxCount(0);
    api<unknown[]>('/approvals/inbox').then(
      (r) => setInboxCount(r.length),
      () => setInboxCount(0),
    );
  }, [canAct, route]);

  if (!signIn)
    return (
      <div className="signin-page">
        <p className="signin">{error ?? 'Loading…'}</p>
      </div>
    );
  if (!me) return <SignIn config={signIn} onSignedIn={load} error={error} />;

  const company = me.companies.find((c) => c.id === currentCompany()) ?? me.companies[0];
  setPermissions(company?.permissions ?? []);
  const can = (p: string) => !!company?.permissions.includes(p);
  const modules: Module[] = [
    {
      key: 'home',
      zone: 'work',
      label: 'Home',
      icon: 'home',
      items: [{ path: 'home', label: 'Home', show: true }],
    },
    {
      key: 'inbox',
      zone: 'work',
      label: 'My approvals',
      icon: 'approvals',
      badge: inboxCount,
      items: [{ path: 'inbox', label: 'My approvals', show: can('approvals.requests.act') }],
    },
    {
      key: 'attention',
      zone: 'work',
      label: 'Needs attention',
      icon: 'bell',
      items: [{ path: 'attention', label: 'Needs attention', show: true }],
    },
    {
      key: 'my-hr',
      zone: 'work',
      label: 'My HR',
      icon: 'me',
      items: [{ path: 'my-hr', label: 'My HR', show: can('hr.self') }],
    },
    {
      key: 'sales',
      zone: 'modules',
      label: 'Sales & CRM',
      icon: 'sales',
      items: [
        { path: 'pipeline', label: 'Pipeline', show: can('crm.opportunities.read') },
        {
          path: 'tenders',
          label: 'Deals',
          show: can('crm.opportunities.read') || can('sales.quotations.read'),
        },
        { path: 'customers', label: 'Customers', show: can('crm.customers.read') },
        { path: 'quotations', label: 'Quotations', show: can('sales.quotations.read') },
        { path: 'sales-orders', label: 'Sales orders', show: can('sales.orders.read') },
      ],
    },
    {
      key: 'engineering',
      zone: 'modules',
      label: 'Engineering',
      icon: 'engineering',
      items: [
        { path: 'products', label: 'Products & BoMs', show: can('engineering.products.read') },
        {
          path: 'item-master',
          label: 'Item master settings',
          show: can('engineering.products.read'),
        },
        {
          path: 'production-orders',
          label: 'Production orders',
          show: can('production.orders.read'),
        },
      ],
    },
    {
      key: 'purchasing',
      zone: 'modules',
      label: 'Purchasing',
      icon: 'purchasing',
      items: [
        {
          path: 'purchase-requisitions',
          label: 'Requisitions',
          show: can('procurement.requisitions.read'),
        },
        { path: 'rfqs', label: 'RFQs', show: can('procurement.rfqs.read') },
        { path: 'purchase-orders', label: 'Purchase orders', show: can('procurement.orders.read') },
        { path: 'suppliers', label: 'Suppliers', show: can('procurement.suppliers.read') },
        {
          path: 'purchasing-rules',
          label: 'Purchasing rules',
          show: can('procurement.orders.read'),
        },
      ],
    },
    {
      key: 'stores',
      zone: 'modules',
      label: 'Stores',
      icon: 'stores',
      items: [
        { path: 'stock', label: 'Stock', show: can('inventory.stock.read') },
        { path: 'goods-receipts', label: 'Receiving', show: can('inventory.stock.read') },
        { path: 'stock-movements', label: 'Movements', show: can('inventory.stock.read') },
        { path: 'stock-adjustments', label: 'Adjustments', show: can('inventory.stock.read') },
        { path: 'stock-counts', label: 'Counts', show: can('inventory.stock.read') },
        { path: 'warehouses', label: 'Warehouses', show: can('inventory.stock.read') },
      ],
    },
    {
      key: 'projects',
      zone: 'modules',
      label: 'Projects',
      icon: 'projects',
      items: [{ path: 'projects', label: 'Projects', show: can('projects.read') }],
    },
    {
      key: 'finance',
      zone: 'modules',
      label: 'Finance',
      icon: 'finance',
      items: [
        { path: 'finance', label: 'Overview', show: can('finance.read') },
        { path: 'invoices', label: 'Customer invoices', show: can('finance.read') },
        { path: 'bills', label: 'Supplier bills', show: can('finance.read') },
        { path: 'payments', label: 'Payments', show: can('finance.read') },
        { path: 'statements', label: 'Customer statements', show: can('finance.read') },
        { path: 'cheques', label: 'Post-dated cheques', show: can('finance.read') },
        { path: 'journals', label: 'Journals', show: can('finance.read') },
        { path: 'banking', label: 'Bank reconciliation', show: can('finance.read') },
        { path: 'assets', label: 'Fixed assets', show: can('finance.read') },
        { path: 'vat', label: 'VAT returns', show: can('finance.read') },
        { path: 'fx-rates', label: 'Exchange rates', show: can('finance.read') },
        { path: 'finance-reports', label: 'Reports', show: can('finance.reports.read') },
        { path: 'finance-settings', label: 'Settings', show: can('finance.read') },
      ],
    },
    {
      key: 'people',
      zone: 'modules',
      label: 'People',
      icon: 'people',
      items: [
        { path: 'employees', label: 'Employees', show: can('hr.employees.read') },
        { path: 'leave-desk', label: 'Leave & attendance', show: can('hr.leave.manage') },
        { path: 'payroll', label: 'Payroll', show: can('hr.salary.read') },
        { path: 'hr-settings', label: 'HR rules', show: can('hr.employees.read') },
      ],
    },
    {
      key: 'service',
      zone: 'modules',
      label: 'Service',
      icon: 'service',
      items: [
        { path: 'service-tickets', label: 'Tickets', show: can('service.read') },
        { path: 'installed-base', label: 'Installed base', show: can('service.read') },
        { path: 'rmas', label: 'Returns (RMA)', show: can('service.read') },
        { path: 'sla-report', label: 'SLA performance', show: can('service.read') },
      ],
    },
    {
      key: 'maintenance',
      zone: 'modules',
      label: 'Maintenance',
      icon: 'maintenance',
      items: [
        { path: 'equipment', label: 'Equipment', show: can('maintenance.request') },
        { path: 'work-orders', label: 'Work orders', show: can('maintenance.read') },
        { path: 'reliability', label: 'Reliability', show: can('maintenance.read') },
      ],
    },
    {
      key: 'quality',
      zone: 'modules',
      label: 'Quality',
      icon: 'quality',
      items: [
        { path: 'quality', label: 'Overview', show: can('quality.read') },
        { path: 'ncrs', label: 'Nonconformances (NCR)', show: can('quality.read') },
        { path: 'capas', label: 'Corrective actions (CAPA)', show: can('quality.read') },
        { path: 'quality-documents', label: 'Controlled documents', show: can('quality.read') },
        { path: 'quality-audits', label: 'Audits', show: can('quality.read') },
        { path: 'certificates', label: 'Certificates', show: can('quality.read') },
        { path: 'supplier-ratings', label: 'Supplier evaluation', show: can('quality.read') },
        { path: 'quality-settings', label: 'Settings', show: can('quality.read') },
      ],
    },
    {
      key: 'governance',
      zone: 'control',
      label: 'Governance',
      icon: 'governance',
      items: [
        { path: 'governance', label: 'Control report', show: can('governance.read') },
        { path: 'sod', label: 'Segregation of duties', show: can('governance.read') },
        { path: 'access-reviews', label: 'Access reviews', show: can('governance.read') },
        { path: 'jobs', label: 'Scheduled controls', show: can('governance.read') },
      ],
    },
    {
      key: 'admin',
      zone: 'control',
      label: 'Administration',
      icon: 'admin',
      items: [
        { path: 'users', label: 'Users', show: can('iam.users.read') },
        { path: 'company', label: 'Company', show: can('org.companies.read') },
        { path: 'sales-settings', label: 'Quotation defaults', show: can('sales.settings.manage') },
        {
          path: 'proposal-templates',
          label: 'Proposal templates',
          show: can('sales.settings.manage'),
        },
        { path: 'policies', label: 'Approval rules', show: can('approvals.policies.read') },
        { path: 'migration', label: 'Data migration', show: can('migration.read') },
      ],
    },
  ];
  const visible = modules
    .map((m) => ({ ...m, items: m.items.filter((i) => i.show) }))
    .filter((m) => m.items.length);
  const [page = 'home', id] = route;
  const allowed = visible.flatMap((m) => m.items.map((i) => i.path));
  const section =
    (
      {
        opportunities: 'pipeline',
        boms: 'products',
        labels: 'warehouses',
        'hr-claims': 'my-hr',
        'legacy-documents': 'migration',
      } as Record<string, string>
    )[page ?? ''] ?? page;
  const current = visible.find((m) => m.items.some((i) => i.path === section));
  const commands = visible.flatMap((m) =>
    m.items.map((i) => ({
      path: i.path,
      label: t(i.label),
      where: m.items.length > 1 || i.label !== m.label ? t(m.label) : '',
    })),
  );

  const screen = () => {
    // Reviewers reach an access review from their notification without governance access.
    if (page === 'governance' && id === 'access-reviews' && route[2] && can('hr.self'))
      return (
        <AccessReviewPage
          id={route[2]}
          userId={me.user.id}
          canManage={can('governance.manage')}
          canComplete={can('governance.manage') && can('iam.roles.manage')}
        />
      );
    // Workbooks check access against the record they belong to (on the server).
    // A legacy document checks its own type's permission on the server.
    if (
      !['home', 'workbooks', 'proposals', 'legacy', 'sheet'].includes(section) &&
      !allowed.includes(section)
    )
      return <p className="error">{t('You do not have access to this page.')}</p>;
    switch (page) {
      case 'home':
        return <Home can={can} companyName={company?.code || company?.legal_name || ''} />;
      case 'inbox':
        return <Inbox />;
      case 'attention':
        return <ExceptionsPage />;
      case 'migration':
        return id ? (
          <MigrationBatchPage
            id={id}
            canReview={can('migration.review')}
            canLoad={can('migration.load')}
          />
        ) : (
          <MigrationBatches canLoad={can('migration.load')} />
        );
      case 'legacy':
        return id ? <LegacyDocumentPage id={id} /> : null;
      case 'sheet':
        return <SheetPage key={window.location.hash} />;
      case 'legacy-documents':
        return <LegacyDocuments />;
      case 'policies':
        return <Policies canEdit={can('approvals.policies.manage')} />;
      case 'pipeline':
        return <Pipeline canEdit={can('crm.opportunities.manage')} />;
      case 'tenders':
        return id ? (
          <TenderPage
            id={id}
            canEdit={can('crm.opportunities.manage') || can('sales.quotations.manage')}
          />
        ) : (
          <Tenders />
        );
      case 'opportunities':
        return id ? (
          <OpportunityPage id={id} canQuote={can('sales.quotations.read')} />
        ) : (
          <Pipeline canEdit={can('crm.opportunities.manage')} />
        );
      case 'customers':
        return id ? (
          <CustomerPage
            id={id}
            canEdit={can('crm.customers.manage')}
            canQuote={can('sales.quotations.read')}
          />
        ) : (
          <CustomerList canEdit={can('crm.customers.manage')} />
        );
      case 'quotations':
        return id ? (
          <QuotationPage
            id={id}
            canManage={can('sales.quotations.manage')}
            canConvert={can('sales.orders.manage') && can('sales.orders.review')}
          />
        ) : (
          <QuotationList canCreate={can('sales.quotations.manage')} />
        );
      case 'sales-orders':
        return id ? (
          <SalesOrderPage
            id={id}
            canManage={can('sales.orders.manage')}
            canRequisition={can('procurement.requisitions.manage')}
            canReserve={can('inventory.movements.manage')}
            canProject={can('projects.manage')}
            canInvoice={can('finance.invoices.manage')}
          />
        ) : (
          <SalesOrderList />
        );
      case 'products':
        return id ? (
          <ProductPage
            id={id}
            canEdit={can('engineering.products.manage')}
            canBom={can('engineering.boms.read')}
          />
        ) : (
          <ProductList canEdit={can('engineering.products.manage')} />
        );
      case 'boms':
        return id && can('engineering.boms.read') ? (
          <BomPage
            id={id}
            canEdit={can('engineering.boms.manage')}
            canRelease={can('engineering.boms.release')}
          />
        ) : (
          <ProductList canEdit={can('engineering.products.manage')} />
        );
      case 'suppliers':
        return id ? (
          <SupplierPage
            id={id}
            canEdit={can('procurement.suppliers.manage')}
            canVerifyBank={can('finance.settings.manage')}
            canApprove={can('procurement.suppliers.approve')}
          />
        ) : (
          <SupplierList canEdit={can('procurement.suppliers.manage')} />
        );
      case 'purchase-requisitions':
        return id ? (
          <RequisitionPage
            id={id}
            canManage={can('procurement.requisitions.manage')}
            canOrder={can('procurement.orders.manage')}
            canRfq={can('procurement.rfqs.manage')}
          />
        ) : (
          <RequisitionList
            canCreate={can('procurement.requisitions.manage')}
            canStock={can('inventory.stock.read')}
          />
        );
      case 'rfqs':
        return id ? <RfqPage id={id} canManage={can('procurement.rfqs.manage')} /> : <RfqList />;
      case 'purchasing-rules':
        return <PurchasingRules canManage={can('procurement.settings.manage')} />;
      case 'item-master':
        return <ItemMasterSettings canManage={can('engineering.settings.manage')} />;
      case 'purchase-orders':
        return id ? (
          <PurchaseOrderPage
            id={id}
            canManage={can('procurement.orders.manage')}
            canReceive={can('inventory.receipts.manage')}
          />
        ) : (
          <PurchaseOrderList canCreate={can('procurement.orders.manage')} />
        );
      case 'projects':
        return id ? (
          <ProjectPage
            id={id}
            canManage={can('projects.manage')}
            canInvoice={can('finance.invoices.manage')}
          />
        ) : (
          <ProjectList canCreate={can('projects.manage')} />
        );
      case 'finance':
        return <FinanceHome />;
      case 'invoices':
        return id ? (
          <InvoicePage id={id} canManage={can('finance.invoices.manage')} />
        ) : (
          <InvoiceList canManage={can('finance.invoices.manage')} />
        );
      case 'bills':
        return id ? (
          <BillPage
            id={id}
            canManage={can('finance.bills.manage')}
            canAcceptVariance={can('finance.settings.manage')}
          />
        ) : (
          <BillList canManage={can('finance.bills.manage')} />
        );
      case 'payments':
        return id ? (
          <PaymentPage id={id} canManage={can('finance.payments.manage')} />
        ) : (
          <PaymentList canManage={can('finance.payments.manage')} />
        );
      case 'statements':
        return <StatementPage customerId={id} canSend={can('finance.invoices.manage')} />;
      case 'cheques':
        return <ChequesPage canManage={can('finance.payments.manage')} />;
      case 'journals':
        return id ? (
          <JournalPage id={id} canManage={can('finance.journals.manage')} />
        ) : (
          <JournalList canManage={can('finance.journals.manage')} />
        );
      case 'banking':
        return <BankingPage id={id} canManage={can('finance.banking.manage')} />;
      case 'assets':
        return id ? (
          <AssetPage id={id} canManage={can('finance.assets.manage')} />
        ) : (
          <AssetsPage canManage={can('finance.assets.manage')} />
        );
      case 'vat':
        return <VatPage canManage={can('finance.vat.manage')} />;
      case 'fx-rates':
        return <FxRatesPage />;
      case 'workbooks':
        return id ? <WorkbookPage id={id} /> : null;
      case 'proposals':
        return id && route[2] ? <ProposalPage quotationId={id} templateId={route[2]} /> : null;
      case 'proposal-templates':
        return <ProposalTemplatesPage canManage={can('sales.settings.manage')} />;
      case 'finance-reports':
        return <ReportsPage />;
      case 'finance-settings':
        return <FinanceSettings canManage={can('finance.settings.manage')} />;
      case 'production-orders':
        return id ? (
          <ProductionPage
            id={id}
            canManage={can('production.orders.manage')}
            canFat={can('production.fat.manage')}
          />
        ) : (
          <ProductionList canManage={can('production.orders.manage')} />
        );
      case 'stock':
        return <StockPage />;
      case 'goods-receipts':
        if (id === 'new' && route[2] && can('inventory.receipts.manage'))
          return <NewReceipt poId={route[2]} />;
        return id ? (
          <ReceiptPage
            id={id}
            canInspect={can('inventory.inspections.manage')}
            canReturn={can('inventory.receipts.manage')}
          />
        ) : (
          <ReceiptList
            canReceive={can('inventory.receipts.manage') && can('procurement.orders.read')}
          />
        );
      case 'stock-movements':
        return <MovementsPage canMove={can('inventory.movements.manage')} />;
      case 'stock-adjustments':
        return id ? (
          <AdjustmentPage id={id} canManage={can('inventory.adjustments.manage')} />
        ) : (
          <AdjustmentList canManage={can('inventory.adjustments.manage')} />
        );
      case 'stock-counts':
        return id ? (
          <CountPage id={id} canManage={can('inventory.adjustments.manage')} />
        ) : (
          <CountList canManage={can('inventory.adjustments.manage')} />
        );
      case 'warehouses':
        return <WarehousesPage canManage={can('inventory.warehouses.manage')} />;
      case 'labels':
        return id && route[2] ? <LabelsPage type={id} ids={route[2]} /> : null;
      case 'users':
        return <Users canManage={can('iam.users.manage')} canAssign={can('iam.roles.manage')} />;
      case 'company':
        return (
          <CompanySettings
            canManage={can('org.companies.manage')}
            canSequences={can('org.sequences.manage')}
          />
        );
      case 'sales-settings':
        return <SalesSettingsPage canManage={can('sales.settings.manage')} />;
      case 'my-hr':
        return <MyHr />;
      case 'hr-claims':
        return id ? <ClaimPage id={id} canPost={can('finance.expenses.manage')} /> : <MyHr />;
      case 'employees':
        return id ? (
          <EmployeePage
            id={id}
            canManage={can('hr.employees.manage')}
            canSalary={can('hr.salary.manage')}
          />
        ) : (
          <EmployeeList canCreate={can('hr.employees.manage')} />
        );
      case 'leave-desk':
        return <LeaveDesk />;
      case 'payroll':
        return id ? (
          <PayrollPage
            id={id}
            canManage={can('hr.payroll.manage')}
            canPay={can('finance.payments.manage')}
          />
        ) : (
          <PayrollList canManage={can('hr.payroll.manage')} />
        );
      case 'hr-settings':
        return <HrSettingsPage canManage={can('hr.settings.manage')} />;
      case 'equipment':
        return id && can('maintenance.read') ? (
          <EquipmentPage
            id={id}
            canManage={can('maintenance.manage')}
            canCalibrate={can('maintenance.calibration.manage')}
          />
        ) : (
          <EquipmentList canManage={can('maintenance.manage')} />
        );
      case 'work-orders':
        return id ? (
          <WorkOrderPage id={id} canManage={can('maintenance.manage')} />
        ) : (
          <WorkOrderList canManage={can('maintenance.manage')} />
        );
      case 'reliability':
        return <ReliabilityPage />;
      case 'quality':
        return <QualityOverview />;
      case 'quality-documents':
        return id ? (
          <QualityDocumentPage id={id} canManage={can('quality.manage')} />
        ) : (
          <QualityDocuments canManage={can('quality.manage')} />
        );
      case 'ncrs':
        return id ? <NcrPage id={id} canManage={can('quality.manage')} /> : <NcrList />;
      case 'capas':
        return id ? (
          <CapaPage id={id} canManage={can('quality.manage')} />
        ) : (
          <CapaList canManage={can('quality.manage')} />
        );
      case 'certificates':
        return id ? (
          <CertificatePage id={id} canManage={can('quality.manage')} />
        ) : (
          <CertificateList canManage={can('quality.manage')} />
        );
      case 'quality-audits':
        return id ? (
          <AuditPage id={id} canManage={can('quality.manage')} />
        ) : (
          <AuditList canManage={can('quality.manage')} />
        );
      case 'supplier-ratings':
        return <SupplierRatings canEvaluate={can('quality.suppliers.evaluate')} />;
      case 'quality-settings':
        return <QualitySettingsPage canManage={can('quality.manage')} />;
      case 'service-tickets':
        return id ? (
          <TicketPage
            id={id}
            canManage={can('service.manage')}
            canRma={can('service.rma.manage')}
          />
        ) : (
          <TicketList canManage={can('service.manage')} />
        );
      case 'installed-base':
        return id ? (
          <InstalledAssetPage id={id} />
        ) : (
          <InstalledBase canManage={can('service.manage')} />
        );
      case 'rmas':
        return id ? <RmaPage id={id} canManage={can('service.rma.manage')} /> : <RmaList />;
      case 'sla-report':
        return <SlaReportPage />;
      case 'governance':
        return <ControlReport />;
      case 'sod':
        return <SodPage canManage={can('governance.manage')} />;
      case 'access-reviews':
        return <AccessReviews canManage={can('governance.manage')} />;
      case 'jobs':
        return <JobsPage canManage={can('governance.manage')} />;
      default:
        return <p className="error">{t('Page not found.')}</p>;
    }
  };

  const initials = me.user.displayName
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
  const zone = (z: Module['zone']) => visible.filter((m) => m.zone === z);
  // Business areas (Sales, Purchasing, Finance …) are switched like Dynamics 365
  // areas: the site map shows the pages of one area at a time.
  const areas = visible.filter((m) => m.zone !== 'work');
  const area =
    (current && current.zone !== 'work' ? current : undefined) ??
    areas.find((m) => m.key === lastArea) ??
    areas[0];
  const pageLink = (i: NavItem, icon: IconName, badge?: number) => (
    <a
      key={i.path}
      href={`#/${i.path}`}
      className={section === i.path ? 'active' : ''}
      aria-current={section === i.path ? 'page' : undefined}
      title={rail ? t(i.label) : undefined}
      onClick={() => setNavOpen(false)}
    >
      <Icon name={icon} className={icon === 'sales' ? 'flip' : undefined} />
      <span className="nav-label">{t(i.label)}</span>
      {!!badge && <span className="badge">{badge}</span>}
    </a>
  );
  const signOut = () => {
    setDevToken(null);
    setMe(null);
    if (signIn.mode === 'entra') void signOutOfMicrosoft();
  };

  return (
    <div className={`shell${rail ? ' rail' : ''}${navOpen ? ' open' : ''}`}>
      <header className="appbar">
        <button
          type="button"
          className="appbar-btn menu"
          aria-label={t('Open menu')}
          onClick={() => setNavOpen(true)}
        >
          <Icon name="menu" />
        </button>
        <button
          type="button"
          className="appbar-btn waffle"
          aria-label={t('All modules')}
          title={t('All modules')}
          aria-expanded={launcher}
          onClick={() => setLauncher(!launcher)}
        >
          <Icon name="waffle" size={16} />
        </button>
        <a className="appname" href="#/home" aria-label={`SHASHAT ${t('Home')}`}>
          <img src="/brand/shashat-mark-white.png" alt="" width="22" height="22" />
          <b>SHASHAT</b>
          <span className="product">ERP</span>
        </a>
        {current && current.zone !== 'work' && (
          <span className="appbar-area">{t(current.label)}</span>
        )}
        <span className="grow" />
        <button type="button" className="searchbox" onClick={() => setPalette(true)}>
          <Icon name="search" size={16} />
          <span>{t('Search')}</span>
          <kbd>Ctrl K</kbd>
        </button>
        <span className="grow" />
        {can('approvals.requests.act') && (
          <a
            className="appbar-btn"
            href="#/inbox"
            aria-label={t('My approvals')}
            title={t('My approvals')}
          >
            <Icon name="bell" />
            {!!inboxCount && <span className="dot-count">{inboxCount}</span>}
          </a>
        )}
        <button
          type="button"
          className="appbar-btn"
          aria-label={theme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
          title={theme === 'dark' ? t('Switch to light theme') : t('Switch to dark theme')}
          onClick={() => setPrefs({ lang, theme: theme === 'dark' ? 'light' : 'dark' })}
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
        </button>
        <button
          type="button"
          className="appbar-btn lang"
          lang={lang === 'ar' ? 'en' : 'ar'}
          onClick={() => setPrefs({ theme, lang: lang === 'ar' ? 'en' : 'ar' })}
        >
          {lang === 'ar' ? 'EN' : 'ع'}
        </button>
        <div className="pop-wrap">
          <button
            type="button"
            className="appbar-btn account"
            aria-label={me.user.displayName}
            title={me.user.displayName}
            aria-expanded={account}
            onClick={() => setAccount(!account)}
          >
            <span className="avatar">{initials}</span>
          </button>
          {account && (
            <>
              <div className="click-away" onClick={() => setAccount(false)} />
              <div className="account-card" role="dialog" aria-label={me.user.displayName}>
                <div className="account-head">
                  <span className="avatar lg">{initials}</span>
                  <div>
                    <b>{me.user.displayName}</b>
                    <small>{me.user.email}</small>
                    <small>{company?.legal_name}</small>
                  </div>
                </div>
                {me.companies.length > 1 && (
                  <label className="field">
                    <span>{t('Company')}</span>
                    <select
                      value={company?.id}
                      onChange={(e) => {
                        setCompany(e.target.value);
                        setAccount(false);
                        void load();
                      }}
                    >
                      {me.companies.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code} · {c.legal_name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button type="button" className="link" onClick={signOut}>
                  <Icon name="logout" className="flip" size={16} /> {t('Sign out')}
                </button>
              </div>
            </>
          )}
        </div>
      </header>
      <div className="frame">
        <aside className="sitemap">
          <button
            type="button"
            className="nav-toggle"
            onClick={() => setRail(!rail)}
            aria-label={rail ? t('Expand menu') : t('Collapse menu')}
            title={rail ? t('Expand menu') : t('Collapse menu')}
          >
            <Icon name="menu" />
          </button>
          <nav aria-label={t('Site map')}>
            {zone('work').map((m) => pageLink(m.items[0]!, m.icon, m.badge))}
            {area && (
              <>
                {rail ? <div className="divider" /> : <div className="group">{t(area.label)}</div>}
                {area.items.map((i) => pageLink(i, pageIcon[i.path] ?? area.icon))}
              </>
            )}
          </nav>
          {area && (
            <div className="area-switch">
              {areaMenu && (
                <>
                  <div className="click-away" onClick={() => setAreaMenu(false)} />
                  <div className="area-menu" role="menu">
                    {areas.map((m) => (
                      <a
                        key={m.key}
                        role="menuitem"
                        href={`#/${m.items[0]!.path}`}
                        className={m.key === area.key ? 'active' : ''}
                        onClick={() => {
                          setLastArea(m.key);
                          setAreaMenu(false);
                          setNavOpen(false);
                        }}
                      >
                        <span className={`area-tile tile-${m.key}`}>
                          <Icon
                            name={m.icon}
                            size={14}
                            className={m.icon === 'sales' ? 'flip' : undefined}
                          />
                        </span>
                        <span className="nav-label">{t(m.label)}</span>
                        {m.key === area.key && <Icon name="check" size={16} />}
                      </a>
                    ))}
                  </div>
                </>
              )}
              <button
                type="button"
                className="area-btn"
                aria-haspopup="menu"
                aria-expanded={areaMenu}
                title={rail ? t('Change area') : undefined}
                onClick={() => setAreaMenu(!areaMenu)}
              >
                <span className={`area-tile tile-${area.key}`}>
                  <Icon
                    name={area.icon}
                    size={14}
                    className={area.icon === 'sales' ? 'flip' : undefined}
                  />
                </span>
                <span className="nav-label">{t(area.label)}</span>
                <Icon name="updown" size={16} />
              </button>
            </div>
          )}
        </aside>
        <div className="scrim" onClick={() => setNavOpen(false)} />
        <div className="workspace">
          <main key={`${company?.id}-${lang}`}>
            <Suspense fallback={<PageLoading />}>{screen()}</Suspense>
          </main>
        </div>
      </div>
      {launcher && (
        <div className="launcher-backdrop" onClick={() => setLauncher(false)}>
          <div
            className="launcher"
            role="dialog"
            aria-label={t('All modules')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="launcher-head">
              <h3>{t('All modules')}</h3>
              <button
                type="button"
                className="icon ghost"
                aria-label={t('Close')}
                onClick={() => setLauncher(false)}
              >
                <Icon name="x" />
              </button>
            </div>
            <div className="launcher-grid">
              {areas.map((m) => (
                <section key={m.key}>
                  <a
                    className="launcher-area"
                    href={`#/${m.items[0]!.path}`}
                    onClick={() => {
                      setLastArea(m.key);
                      setLauncher(false);
                    }}
                  >
                    <span className={`area-tile tile-${m.key}`}>
                      <Icon
                        name={m.icon}
                        size={16}
                        className={m.icon === 'sales' ? 'flip' : undefined}
                      />
                    </span>
                    {t(m.label)}
                  </a>
                  {m.items.length > 1 && (
                    <ul>
                      {m.items.map((i) => (
                        <li key={i.path}>
                          <a
                            href={`#/${i.path}`}
                            onClick={() => {
                              setLastArea(m.key);
                              setLauncher(false);
                            }}
                          >
                            {t(i.label)}
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
            </div>
          </div>
        </div>
      )}
      {palette && <CommandBar commands={commands} can={can} onClose={() => setPalette(false)} />}
      <FeedbackHost />
    </div>
  );
}

/** Site-map icon of each page (Dynamics 365 shows one per sub-area). */
const pageIcon: Record<string, IconName> = {
  pipeline: 'sales',
  tenders: 'clipboard',
  customers: 'building',
  quotations: 'doc',
  'sales-orders': 'list',
  products: 'engineering',
  'purchase-requisitions': 'clipboard',
  rfqs: 'chat',
  'purchase-orders': 'purchasing',
  suppliers: 'building',
  'purchasing-rules': 'settings',
  'item-master': 'settings',
  stock: 'stores',
  'goods-receipts': 'truck',
  'production-orders': 'engineering',
  'stock-movements': 'swap',
  'stock-adjustments': 'admin',
  'stock-counts': 'list',
  warehouses: 'building',
  projects: 'projects',
  finance: 'chart',
  invoices: 'receipt',
  bills: 'receipt',
  payments: 'finance',
  journals: 'list',
  banking: 'bank',
  assets: 'stores',
  vat: 'percent',
  'fx-rates': 'swap',
  'finance-reports': 'chart',
  'finance-settings': 'settings',
  employees: 'people',
  'leave-desk': 'calendar',
  payroll: 'finance',
  'hr-settings': 'settings',
  'service-tickets': 'chat',
  'installed-base': 'stores',
  rmas: 'undo',
  'sla-report': 'chart',
  equipment: 'maintenance',
  'work-orders': 'clipboard',
  reliability: 'chart',
  quality: 'quality',
  ncrs: 'x',
  capas: 'check',
  'quality-documents': 'doc',
  'quality-audits': 'clipboard',
  certificates: 'star',
  'supplier-ratings': 'purchasing',
  'quality-settings': 'settings',
  governance: 'governance',
  sod: 'people',
  'access-reviews': 'approvals',
  jobs: 'calendar',
  users: 'people',
  company: 'building',
  'sales-settings': 'settings',
  'proposal-templates': 'doc',
  policies: 'approvals',
  migration: 'upload',
};

function SignIn({
  config,
  onSignedIn,
  error,
}: {
  config: SignInConfig;
  onSignedIn: () => void;
  error: string | null;
}) {
  const [email, setEmail] = useState('admin@shashat.local');
  const [message, setMessage] = useState(error);

  if (config.mode === 'entra') {
    return (
      <div className="signin-page">
        <div className="signin">
          <Brand />
          <h1>Sign in</h1>
          <p>Use your SHASHAT Microsoft 365 account.</p>
          <button className="primary" onClick={() => void signInWithMicrosoft()}>
            Sign in with Microsoft 365
          </button>
          {message && <p className="error">{message}</p>}
        </div>
      </div>
    );
  }
  return (
    <div className="signin-page">
      <form
        className="signin"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            const { accessToken } = await api<{ accessToken: string }>('/auth/dev-login', {
              method: 'POST',
              body: JSON.stringify({ email }),
            });
            setDevToken(accessToken);
            onSignedIn();
          } catch (err) {
            setMessage((err as Error).message);
          }
        }}
      >
        <Brand />
        <h1>Sign in</h1>
        <p>Development sign-in. Set AUTH_MODE=entra on the server to use Microsoft 365.</p>
        <label className="field">
          <span>Email</span>
          <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
        </label>
        <button type="submit" className="primary">
          Sign in
        </button>
        {message && <p className="error">{message}</p>}
      </form>
    </div>
  );
}

function Brand() {
  return (
    <div className="brandmark">
      <img
        className="on-light"
        src="/brand/shashat-logo-dark.png"
        alt="SHASHAT, Illuminating the future"
        width="220"
        height="57"
      />
      <img
        className="on-dark"
        src="/brand/shashat-logo-white.png"
        alt="SHASHAT, Illuminating the future"
        width="220"
        height="57"
      />
    </div>
  );
}

function PageLoading() {
  return (
    <div className="page-loading" aria-busy="true" aria-label={t('Loading…')}>
      <span className="sk sk-title" />
      <span className="sk sk-bar" />
      <span className="sk sk-block" />
    </div>
  );
}
