# SHASHAT ERP

Custom ERP for SHASHAT.

- **Phase 1, platform foundation:** sign-in, users, roles and permissions,
  company configuration, the approval engine, the audit trail, notifications
  and document storage.
- **Phase 2, commercial:** CRM (customers, contacts, opportunity pipeline,
  activities), the product master with multi-level bills of material and
  revisions (Draft → Review → Approved → Released), the costing engine,
  quotations with options, revisions, approval and PDF, and conversion to
  sales orders. Admin screens for users, company details and quotation
  defaults.

- **Phase 3, supply chain:** suppliers and the approved vendor list with
  price lists and performance, purchase requisitions (manual, from a sales
  order's bill of material, or from reorder levels), RFQs with bid comparison
  and award, purchase orders with approval, PDF, revisions and closing,
  goods receipt with landed costs and incoming inspection, warehouses and bin
  locations, an append-only stock ledger at weighted average cost, lots and
  serial numbers, transfers, reservations, issues to sales orders and
  projects, approved write-offs and adjustments, stock counts, and QR / ZPL
  labels with a scan box.

- **Phase 4, projects and finance:** projects with a work breakdown
  structure, billing milestones, budget approval and a cost report (budget,
  actual, committed, forecast, cost-to-cost progress and unbilled revenue);
  a double-entry general ledger with a starter UAE chart of accounts, into
  which receipts, stock issues and adjustments now post automatically;
  customer invoices (UAE tax invoice PDF) and credit notes; supplier bills
  with three-way match; receipts and approved supplier payments; manual
  journals; bank statement import and reconciliation; fixed assets and
  monthly depreciation; the VAT 201 return; trial balance, profit and loss,
  balance sheet and ageing.

HR and payroll, maintenance and service follow in later phases.

See [docs/architecture.md](docs/architecture.md) for how it fits together and
[docs/assumptions.md](docs/assumptions.md) for decisions that still need
confirmation.

## Stack

| Layer          | Choice                                                                       |
| -------------- | ---------------------------------------------------------------------------- |
| API            | TypeScript, NestJS 11 (modular monolith), Node.js 22                         |
| Database       | PostgreSQL 16, Kysely query builder, plain SQL migrations                    |
| Sign-in        | Local sign-in now; Microsoft 365 (Entra ID) with MFA later, by configuration |
| Files          | Azure Blob Storage (local disk in development)                               |
| Web            | React 19 + Vite (shell only for now)                                         |
| Hosting target | Azure UAE North                                                              |

## Repository layout

```
apps/api            NestJS API
  migrations/       SQL migrations, applied in order
  src/modules/      one folder per business area
  test/             end-to-end tests against PostgreSQL
apps/web            React web app
packages/shared     code shared by API and web (permission catalog, types)
docs/               architecture notes, assumptions, decision records
```

## Run it on your own computer

SHASHAT ERP runs fully on one machine, with no Microsoft or Azure account.
Sign-in, database, file storage and email all work locally; moving to
Microsoft 365 and Azure later is a settings change (see
[docs/configuration.md](docs/configuration.md)).

**Install once:** [Node.js 22](https://nodejs.org), pnpm (`npm install -g pnpm`)
and [Docker Desktop](https://www.docker.com/products/docker-desktop/).

```bash
git clone https://github.com/sallalramy-dot/shashaterp.git
cd shashaterp
pnpm install
pnpm setup:local     # database, email inbox, starter data (safe to re-run)
pnpm dev             # starts the API and the web app
```

Then open:

| What        | Where                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------- |
| The ERP     | http://localhost:5173                                                                        |
| Email inbox | http://localhost:8025 (every email the ERP sends lands here; nothing reaches real mailboxes) |

Sign in by email, no password:

| Account                     | Use it to                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------- |
| `admin@shashat.local`       | configure everything, including approval rules                                      |
| `sales@shashat.local`       | sales engineer: CRM and quotations, **without** cost or margin                      |
| `estimator@shashat.local`   | estimator: quotations including costs, margins and costing sheets                   |
| `engineer@shashat.local`    | products and bills of material                                                      |
| `manager@shashat.local`     | first approval level                                                                |
| `ops@shashat.local`         | Operations Director level; also releases bills of material                          |
| `ceo@shashat.local`         | CEO level                                                                           |
| `procurement@shashat.local` | procurement manager: suppliers, RFQs, POs; approves the buyer's requisitions        |
| `buyer@shashat.local`       | buyer: requisitions, RFQs and purchase orders                                       |
| `warehouse@shashat.local`   | warehouse manager: locations, stock value, approves the storekeeper's adjustments   |
| `stores@shashat.local`      | storekeeper: receiving, inspection, moves, counts (no stock values)                 |
| `finance@shashat.local`     | finance manager: ledger, settings, VAT; approves journals, payments, credit notes   |
| `accountant@shashat.local`  | accountant: invoices, bills, journals, bank reconciliation, assets (not payments)   |
| `pm@shashat.local`          | project manager: projects, WBS, budgets, milestones and project costs               |
| `auditor@shashat.local`     | auditor: reads everything incl. ledger and audit trail (not personal data)          |
| `treasury@shashat.local`    | treasury: supplier payments and customer receipts                                   |
| `it@shashat.local`          | IT administrator: users, roles and settings, no business transactions               |
| `hr@shashat.local`          | HR manager: employees, salaries, leave, HR rules; approves long leave               |
| `hrofficer@shashat.local`   | HR officer: employee records, attendance, prepares payroll (cannot change salaries) |
| `maintenance@shashat.local` | maintenance manager: equipment, plans, work orders, calibration                     |
| `technician@shashat.local`  | maintenance technician: own work orders, hours and spare parts                      |
| `service@shashat.local`     | service manager: tickets, installed base, warranty, RMA approval, service invoices  |
| `serviceeng@shashat.local`  | service engineer: tickets, visits and repairs                                       |

The demo data includes quotation **SHA-QT-25-571**, rebuilt from the QT-571
costing sheet (customer and contact anonymised): two options, the hidden spare
parts line, the 10% project discount and the free warranty year. Open it as
`estimator@` to see the costing, and as `sales@` to see what a user without
the costing permission sees.

Local sign-in has no passwords, so keep it on your own computer and do not
expose it on a network. The API refuses to start in local sign-in mode when
`NODE_ENV=production`.

No Docker? Use your own PostgreSQL 16: create the databases `shashat_erp` and
`shashat_erp_test`, set `DATABASE_URL` in `apps/api/.env`, and run
`pnpm setup:local -- --no-docker`. Emails are then printed in the API log.

Data lives in the Docker volume `pgdata` and in `apps/api/storage/`. To start
from scratch: `docker compose down -v`, delete `apps/api/storage`, run `pnpm setup:local` again.

## Look and feel

- **Home**: each person lands on a dashboard of the figures their role may see (revenue, pipeline, backlog, receivables, purchasing, stock, service, maintenance), the approvals waiting for them and the controls needing attention. Switch between Executive, Operations, Finance and Sales views.
- **Navigation**: one sidebar entry per module; the pages of a module are tabs along the top. Collapse the sidebar to icons with the button at its foot. On a phone it opens from the menu button.
- **Ctrl K**: search customers, quotations, orders, suppliers, products, projects, invoices and employees you have access to, or jump to any page.
- **Dark theme and Arabic**: the moon and عربي buttons in the top bar. Arabic mirrors the layout right to left; see assumption 83 for what is translated so far.
- **Approval trail**: documents under approval show each step, who acted and the controls that apply.
- **Smart lists**: customers, quotations, sales orders, purchase orders, suppliers, products, invoices, bills, employees, service tickets and My approvals share one list. Search (press `/`), filter chips, sort by any column, group with subtotals, choose columns, compact rows, and export what you see to Excel. Ready-made views (for example _Overdue_ invoices or _Late deliveries_) sit above each list; **Save view** keeps your own, and you can share it with the company or copy its link.
- **Excel import**: customers, suppliers and products import from an Excel sheet with a template, a preview, and a file of rows to fix. Quotation sections take lines pasted straight from Excel.
- **Sheet mode**: the **Sheet** button on the products, customers and suppliers lists turns plain fields into cells you edit like Excel: Enter moves down, Ctrl+D copies the cell above, and a block pasted from Excel fills across and down. Each cell saves on its own through the same checks as the record page. Quotation lines work the same way, and rows pasted past the last line become new lines.
- **Workbooks**: quotations, opportunities, projects and customers carry their own spreadsheets with formulas (=SUM, =IF, =VLOOKUP, $ references, fill down and right, copy and paste with Excel, undo). **Costing workbook** starts one laid out like SHASHAT's costing sheet, with exchange rates taken from Finance. Open and save .xlsx files, formulas included.
- **Timeline**: the main records (quotations, orders, customers, suppliers, purchase orders, projects, invoices, bills, products, tickets) show comments next to their history. Type @ to mention a colleague; they are notified with a link.
- **Needs attention**: one list of what went wrong or is about to (mentions, overdue invoices and bills, late deliveries, expiring quotations, low stock, missed SLAs, calibrations, failed jobs), filtered to what you may see.
- **Requirements, files and proposals**: an opportunity holds the customer's requirements (scope, site, sizes, pixel pitch, deadline, budget), confirmed by a person, plus its drawings and RFQs with revisions. On a quotation, **Proposal** fills a technical or commercial template (Administration › Proposal templates) and prints it or saves it as PDF.
- **Bulk actions**: select several approvals and approve, return or reject them together.
- **Phones**: on a narrow screen each list row becomes a card.
- **Exchange rates** (Finance › Exchange rates): one rate per currency per day; documents take the latest rate on or before their date.
- **Credit control**: the customer page shows the credit limit, open receivables, overdue amount and what is available. An order that fails the check is blocked until finance releases credit for it.
- **Away?** (My approvals): hand your approvals to a colleague for your leave dates; it ends by itself and the trail shows who acted for whom.

AI is not part of this build. The foundations for adding it later safely are described in [docs/ai-readiness.md](docs/ai-readiness.md).

## Quotation flow

1. Create the customer and an opportunity (**Pipeline**), then **New quotation**
   on the opportunity. Terms, validity and exchange rates come from
   **Quotation defaults**.
2. Add sections and lines. Each line has a unit cost and currency, supplier
   discount, shipping & duty %, and margin %; the price is
   `cost ÷ (1 − margin)`. A section prints one price (lump sum) or a price per
   line. Lines set to **Hide** are charged but not printed (spare parts).
   **Copy as new option** makes Option 2.
3. **Submit for approval**. The amount used for the approval chain is the
   highest option before VAT. After approval, any change to prices,
   quantities, descriptions, terms or costs sends the quotation back to draft;
   internal notes do not.
4. **PDF** prints the customer quotation; **Costing sheet** prints the internal
   version with costs. **Mark as sent** stores the PDF that was sent.
5. **Convert to sales order** with the option the customer accepted and the
   PO number. **New revision** starts Rev 1, Rev 2… from any sent, approved,
   rejected or declined quotation.

## Purchasing and stores flow

1. **Requisitions**: raise one by hand, from a sales order (**Requisition
   materials** explodes the released bill of material and subtracts stock that
   is already reserved or requested), or from **Below reorder level**.
   Submit it for approval (estimated value in AED).
2. From an approved requisition, either **Create purchase order** (each line's
   preferred supplier) or **Request quotations (RFQ)** from several suppliers.
   On the RFQ, type in each quote; the bid comparison converts to AED and
   highlights the cheapest line. Award everything to one supplier or line by
   line: draft POs are created at the quoted prices.
3. **Purchase orders** need an approved supplier and go through approval on
   the AED value before VAT. **Issue to supplier** stores the PDF. An issued PO
   can be **revised** (Rev 1, back to approval) or **closed** short.
4. **Receiving**: **Receive** an expected delivery, enter lots or serial
   numbers and any freight, duty or clearance (added to the stock cost).
   Items flagged for inspection go to quarantine (QC) until someone records
   the inspection; rejects go to REJ and can be **returned to supplier**.
5. **Movements**: put away from the receiving dock to bins, transfer, reserve
   stock for a sales order, and issue to an order or a project.
6. **Adjustments** (write-offs, found stock) are approved by value before they
   post. **Counts** freeze the system quantity, take counted quantities and
   turn differences into an adjustment.
7. **Warehouses**: add bin locations, print QR labels (or download ZPL for a
   label printer), and set reorder levels. The **Stock** page scan box reads
   location, product, lot and serial codes.

Try it: sign in as `buyer@`, raise a requisition, approve it as
`procurement@` (**My approvals**), create the PO, approve and issue it, then
receive it as `stores@`. The demo supplier with the cheapest power supply is
still “prospective”, so a PO to it is refused until it is approved.

## Projects and finance flow

1. **Projects**: on a sales order, **Create project** (or create one under
   **Projects**). It starts with a WBS whose materials budget is the order's
   cost, and two billing milestones. Adjust the WBS and milestones, then
   **Submit budget for approval**; once approved the budget is the baseline.
   Requisitions, POs and stock issues for the order are charged to the
   project automatically.
2. **Receiving now posts to the ledger**: Dr inventory, Cr goods received not
   invoiced. Issues to the order post Dr project materials, tagged to the
   project.
3. **Supplier bills**: **New bill** against a PO takes what was received and
   not yet billed. **Post bill** checks quantities and prices against the PO
   (a finance manager can accept a price difference).
4. **Supplier payments** go for approval (Finance Manager, then Operations
   Director and CEO above the limits) and are posted after. **Customer
   receipts** post directly. Allocate to one or more invoices or bills; any
   rest stays as an advance.
5. **Customer invoices**: **Draft invoice** on a sales order (delivered or
   ordered) or on an achieved milestone; **Post invoice** numbers it and makes
   the tax invoice PDF. **Credit note** needs approval.
6. **Bank reconciliation**: paste the CSV statement from online banking;
   lines match automatically, the rest you match, book (fees) or ignore.
7. **Month end**: **Fixed assets → Run depreciation**, review **Reports**,
   then close the month under **Finance settings → Periods**. For the VAT
   quarter, **VAT returns → Create draft return**, check the boxes, and **Mark
   as filed** once submitted on the FTA portal.

Try it: the demo data has a bank account with an opening balance and the
draft project **PRJ-DEMO-001**. Sign in as `pm@`, submit its budget, approve
it as `ops@`, then mark the advance milestone achieved and draft its invoice
as `accountant@`.

Already ran an earlier phase? Pull, then run `pnpm setup:local` again (or
`pnpm db:migrate` and `pnpm --filter @shashat/api db:seed -- --demo`). Your
data stays; the new tables, roles, demo users and demo finance data are added.
Stock received before this update has no ledger postings; the demo opening
journal brings the stock value in once.

## Changing approval limits

Sign in as an administrator and open **Approval rules**. For each document type
you set the chain of steps, who approves each step (line manager, a role or a
named person) and the amount from which a step applies. Saving creates a new
version; requests already waiting keep the rule they started with. Only users
with the `approvals.policies.manage` permission can change rules, and every
change is in the audit log.

## Bringing in records from before the ERP

Run `tools/migration/extract.py` on a copy of the old OneDrive folders to get
a batch file, upload it under **Administration › Data migration**, review the
records (flagged ones need a note) and load the approved ones. Customers and
suppliers are matched or created; old quotations, POs and invoices go into a
read-only **Legacy archive** linked to each file. See
[docs/data-migration.md](docs/data-migration.md).

## Tests

```bash
pnpm --filter @shashat/api test        # unit + e2e; resets the shashat_erp_test database
```

Set `TEST_DATABASE_URL` to point the tests at another database. CI runs format,
lint, typecheck, tests and build on every pull request.

## API at a glance

All routes are under `/api/v1`, need `Authorization: Bearer <token>`, and most
need `X-Company-Id: <company uuid>`.

| Area          | Routes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth          | `GET /auth/me`, `POST /auth/dev-login` (development only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Users & roles | `/users`, `/users/:id/roles`, `/roles`, `/permissions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Organization  | `/companies`, `/company`, `/sites`, `/departments`, `/sequences/:type`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Approvals     | `/approvals/document-types`, `/approvals/approver-options`, `/approvals/policies/:type`, `/approvals/requests`, `/approvals/inbox`, `/approvals/check`, `/approvals/delegations`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Audit         | `GET /audit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Notifications | `/notifications`, `/notifications/unread-count`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Documents     | `/documents`, `/documents/:id/content`, `/documents/keys/:key/versions`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| CRM           | `/customers`, `/customers/:id/contacts`, `/contacts/:id`, `/opportunities`, `/opportunities/pipeline`, `/activities`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Engineering   | `/products`, `/products/:id/cost`, `/products/:id/boms`, `/boms/:id`, `/boms/:id/submit\|withdraw\|release`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Sales         | `/sales/settings`, `/quotations`, `/quotations/:id/submit\|withdraw\|send\|revise\|decline\|cancel\|convert`, `/quotations/:id/pdf?variant=customer\|internal`, `/sales-orders`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Procurement   | `/suppliers`, `/suppliers/:id/items`, `/purchase-requisitions` (+`/reorder-suggestions`, `/from-reorder`, `/:id/submit\|withdraw\|cancel\|purchase-order`), `/sales-orders/:id/material-demand\|requisition`, `/rfqs` (+`/:id/comparison\|sent\|award\|cancel`, `/:id/quotes/:supplierId`), `/purchase-orders` (+`/:id/pdf\|submit\|withdraw\|issue\|revise\|cancel\|close`)                                                                                                                                                                                                                                                                                                                              |
| Inventory     | `/warehouses`, `/locations/:id`, `/reorder-rules`, `/stock`, `/stock/balances\|moves\|lots\|serials\|scan\|labels`, `/goods-receipts` (+`/:id/lines/:lineId/inspect\|return`), `/stock-transfers`, `/stock-reservations`, `/sales-orders/:id/reserve`, `/goods-issues`, `/stock-adjustments` (+`/:id/submit\|withdraw\|post\|cancel`), `/stock-counts` (+`/:id/lines\|complete\|cancel`)                                                                                                                                                                                                                                                                                                                  |
| Projects      | `/projects` (+`/from-sales-order/:salesOrderId`, `/:id/wbs\|milestones\|submit\|withdraw\|status\|costs\|ledger`, `/:id/milestones/:mid/achieve`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Finance       | `/finance/dashboard`, `/finance/accounts\|mappings\|tax-codes\|periods\|settings`, `/finance/bank-accounts` (+`/:id/statements\|auto-match\|reconciliation`), `/finance/statement-lines/:id/match\|unmatch\|ignore\|book`, `/finance/journals`, `/finance/invoices` (+`/from-sales-order/:id`, `/from-milestone/:id`, `/:id/credit-note\|submit\|post\|pdf`), `/finance/bills` (+`/from-purchase-order/:id`, `/:id/match\|post\|cancel`), `/finance/payments` (+`/:id/submit\|post\|allocations\|cancel`), `/finance/assets` (+`/depreciation-runs`), `/finance/vat-returns` (+`/preview`, `/:id/file`), `/finance/reports/trial-balance\|profit-and-loss\|balance-sheet\|aging/:kind\|ledger/:accountId` |
| Health        | `/health/live`, `/health/ready` (no token)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
