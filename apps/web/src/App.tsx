import { useCallback, useEffect, useState } from 'react';
import { api, currentCompany, hasToken, setCompany, setDevToken } from './api';
import {
  loadSignInConfig,
  signInWithMicrosoft,
  signOutOfMicrosoft,
  type SignInConfig,
} from './auth';
import { CompanySettings, SalesSettingsPage, Users } from './Admin';
import { CustomerList, CustomerPage } from './Customers';
import { Inbox } from './Inbox';
import { OpportunityPage, Pipeline } from './Pipeline';
import { Policies } from './Policies';
import { BomPage, ProductList, ProductPage } from './Products';
import { QuotationList, QuotationPage } from './Quotations';
import {
  PurchaseOrderList,
  PurchaseOrderPage,
  RequisitionList,
  RequisitionPage,
  RfqList,
  RfqPage,
  SupplierList,
  SupplierPage,
} from './Procurement';
import {
  AssetPage,
  AssetsPage,
  BankingPage,
  BillList,
  BillPage,
  FinanceHome,
  FinanceSettings,
  InvoiceList,
  InvoicePage,
  JournalList,
  JournalPage,
  PaymentList,
  PaymentPage,
  ReportsPage,
  VatPage,
} from './Finance';
import { AccessReviewPage, AccessReviews, ControlReport, JobsPage, SodPage } from './Governance';
import {
  ClaimPage,
  EmployeeList,
  EmployeePage,
  HrSettingsPage,
  LeaveDesk,
  MyHr,
  PayrollList,
  PayrollPage,
} from './HR';
import {
  EquipmentList,
  EquipmentPage,
  ReliabilityPage,
  WorkOrderList,
  WorkOrderPage,
} from './Maintenance';
import { ProjectList, ProjectPage } from './Projects';
import {
  AssetPage as InstalledAssetPage,
  InstalledBase,
  RmaList,
  RmaPage,
  SlaReportPage,
  TicketList,
  TicketPage,
} from './Service';
import { SalesOrderList, SalesOrderPage } from './SalesOrders';
import {
  AdjustmentList,
  AdjustmentPage,
  CountList,
  CountPage,
  LabelsPage,
  MovementsPage,
  NewReceipt,
  ReceiptList,
  ReceiptPage,
  StockPage,
  WarehousesPage,
} from './Stores';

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

/** The current hash route, e.g. "#/quotations/123" → ["quotations", "123"]. */
function useRoute() {
  const read = () => window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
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

  const load = useCallback(async () => {
    if (!(await hasToken())) return;
    try {
      const m = await api<Me>('/auth/me');
      if (!m.companies.some((c) => c.id === currentCompany()))
        setCompany(m.companies[0]?.id ?? null);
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

  if (!signIn) return <p className="signin">{error ?? 'Loading…'}</p>;
  if (!me) return <SignIn config={signIn} onSignedIn={load} error={error} />;

  const company = me.companies.find((c) => c.id === currentCompany()) ?? me.companies[0];
  const can = (p: string) => !!company?.permissions.includes(p);
  const groups: { label: string; items: NavItem[] }[] = [
    {
      label: 'Work',
      items: [
        { path: 'inbox', label: 'My approvals', show: can('approvals.requests.act') },
        { path: 'my-hr', label: 'My HR', show: can('hr.self') },
      ],
    },
    {
      label: 'Sales',
      items: [
        { path: 'pipeline', label: 'Pipeline', show: can('crm.opportunities.read') },
        { path: 'customers', label: 'Customers', show: can('crm.customers.read') },
        { path: 'quotations', label: 'Quotations', show: can('sales.quotations.read') },
        { path: 'sales-orders', label: 'Sales orders', show: can('sales.orders.read') },
      ],
    },
    {
      label: 'Engineering',
      items: [
        { path: 'products', label: 'Products & BoMs', show: can('engineering.products.read') },
      ],
    },
    {
      label: 'Purchasing',
      items: [
        {
          path: 'purchase-requisitions',
          label: 'Requisitions',
          show: can('procurement.requisitions.read'),
        },
        { path: 'rfqs', label: 'RFQs', show: can('procurement.rfqs.read') },
        { path: 'purchase-orders', label: 'Purchase orders', show: can('procurement.orders.read') },
        { path: 'suppliers', label: 'Suppliers', show: can('procurement.suppliers.read') },
      ],
    },
    {
      label: 'Stores',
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
      label: 'Service',
      items: [
        { path: 'service-tickets', label: 'Tickets', show: can('service.read') },
        { path: 'installed-base', label: 'Installed base', show: can('service.read') },
        { path: 'rmas', label: 'Returns (RMA)', show: can('service.read') },
        { path: 'sla-report', label: 'SLA performance', show: can('service.read') },
      ],
    },
    {
      label: 'Maintenance',
      items: [
        { path: 'equipment', label: 'Equipment', show: can('maintenance.request') },
        { path: 'work-orders', label: 'Work orders', show: can('maintenance.read') },
        { path: 'reliability', label: 'Reliability', show: can('maintenance.read') },
      ],
    },
    {
      label: 'People',
      items: [
        { path: 'employees', label: 'Employees', show: can('hr.employees.read') },
        { path: 'leave-desk', label: 'Leave & attendance', show: can('hr.leave.manage') },
        { path: 'payroll', label: 'Payroll', show: can('hr.salary.read') },
        { path: 'hr-settings', label: 'HR rules', show: can('hr.employees.read') },
      ],
    },
    {
      label: 'Projects',
      items: [{ path: 'projects', label: 'Projects', show: can('projects.read') }],
    },
    {
      label: 'Finance',
      items: [
        { path: 'finance', label: 'Overview', show: can('finance.read') },
        { path: 'invoices', label: 'Customer invoices', show: can('finance.read') },
        { path: 'bills', label: 'Supplier bills', show: can('finance.read') },
        { path: 'payments', label: 'Payments', show: can('finance.read') },
        { path: 'journals', label: 'Journals', show: can('finance.read') },
        { path: 'banking', label: 'Bank reconciliation', show: can('finance.read') },
        { path: 'assets', label: 'Fixed assets', show: can('finance.read') },
        { path: 'vat', label: 'VAT returns', show: can('finance.read') },
        { path: 'finance-reports', label: 'Reports', show: can('finance.reports.read') },
        { path: 'finance-settings', label: 'Settings', show: can('finance.read') },
      ],
    },
    {
      label: 'Admin',
      items: [
        { path: 'users', label: 'Users', show: can('iam.users.read') },
        { path: 'company', label: 'Company', show: can('org.companies.read') },
        { path: 'sales-settings', label: 'Quotation defaults', show: can('sales.settings.manage') },
        { path: 'policies', label: 'Approval rules', show: can('approvals.policies.read') },
      ],
    },
    {
      label: 'Governance',
      items: [
        { path: 'governance', label: 'Control report', show: can('governance.read') },
        { path: 'sod', label: 'Segregation of duties', show: can('governance.read') },
        { path: 'access-reviews', label: 'Access reviews', show: can('governance.read') },
        { path: 'jobs', label: 'Scheduled controls', show: can('governance.read') },
      ],
    },
  ];
  const visible = groups
    .map((g) => ({ ...g, items: g.items.filter((i) => i.show) }))
    .filter((g) => g.items.length);
  const first = visible[0]?.items[0]?.path;
  const [page = first, id] = route;
  const allowed = visible.flatMap((g) => g.items.map((i) => i.path));
  const section =
    (
      {
        opportunities: 'pipeline',
        boms: 'products',
        labels: 'warehouses',
        'hr-claims': 'my-hr',
      } as Record<string, string>
    )[page ?? ''] ?? page;

  const screen = () => {
    if (!page) return <p>Welcome. You have no modules yet; ask an administrator for a role.</p>;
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
    if (!allowed.includes(section))
      return <p className="error">You do not have access to this page.</p>;
    switch (page) {
      case 'inbox':
        return <Inbox />;
      case 'policies':
        return <Policies canEdit={can('approvals.policies.manage')} />;
      case 'pipeline':
        return <Pipeline canEdit={can('crm.opportunities.manage')} />;
      case 'opportunities':
        return id ? (
          <OpportunityPage
            id={id}
            canEdit={can('crm.opportunities.manage')}
            canQuote={can('sales.quotations.read')}
            canCreateQuote={can('sales.quotations.manage')}
          />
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
            canConvert={can('sales.orders.manage')}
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
          <SupplierPage id={id} canEdit={can('procurement.suppliers.manage')} />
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
      case 'finance-reports':
        return <ReportsPage />;
      case 'finance-settings':
        return <FinanceSettings canManage={can('finance.settings.manage')} />;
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
        return <p className="error">Page not found.</p>;
    }
  };

  return (
    <div className="shell">
      <header>
        <strong>SHASHAT ERP</strong>
        <select
          value={company?.id}
          onChange={(e) => {
            setCompany(e.target.value);
            void load();
          }}
        >
          {me.companies.map((c) => (
            <option key={c.id} value={c.id}>
              {c.code}
            </option>
          ))}
        </select>
        <span className="grow" />
        <span>{me.user.displayName}</span>
        <button
          onClick={() => {
            setDevToken(null);
            setMe(null);
            if (signIn.mode === 'entra') void signOutOfMicrosoft();
          }}
        >
          Sign out
        </button>
      </header>
      <div className="layout">
        <nav className="sidebar">
          {visible.map((g) => (
            <div key={g.label}>
              <h4>{g.label}</h4>
              {g.items.map((i) => (
                <a key={i.path} href={`#/${i.path}`} className={section === i.path ? 'active' : ''}>
                  {i.label}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <main key={company?.id}>{screen()}</main>
      </div>
    </div>
  );
}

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
      <div className="signin">
        <h1>SHASHAT ERP</h1>
        <button onClick={() => void signInWithMicrosoft()}>Sign in with Microsoft 365</button>
        {message && <p className="error">{message}</p>}
      </div>
    );
  }
  return (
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
      <h1>SHASHAT ERP</h1>
      <p>Development sign-in. Set AUTH_MODE=entra on the server to use Microsoft 365.</p>
      <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" required />
      <button type="submit">Sign in</button>
      {message && <p className="error">{message}</p>}
    </form>
  );
}
