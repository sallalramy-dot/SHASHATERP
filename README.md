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

Projects, finance and HR follow in later phases.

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

| Account                     | Use it to                                                                         |
| --------------------------- | --------------------------------------------------------------------------------- |
| `admin@shashat.local`       | configure everything, including approval rules                                    |
| `sales@shashat.local`       | sales engineer: CRM and quotations, **without** cost or margin                    |
| `estimator@shashat.local`   | estimator: quotations including costs, margins and costing sheets                 |
| `engineer@shashat.local`    | products and bills of material                                                    |
| `manager@shashat.local`     | first approval level                                                              |
| `ops@shashat.local`         | Operations Director level; also releases bills of material                        |
| `ceo@shashat.local`         | CEO level                                                                         |
| `procurement@shashat.local` | procurement manager: suppliers, RFQs, POs; approves the buyer's requisitions      |
| `buyer@shashat.local`       | buyer: requisitions, RFQs and purchase orders                                     |
| `warehouse@shashat.local`   | warehouse manager: locations, stock value, approves the storekeeper's adjustments |
| `stores@shashat.local`      | storekeeper: receiving, inspection, moves, counts (no stock values)               |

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

## Changing approval limits

Sign in as an administrator and open **Approval rules**. For each document type
you set the chain of steps, who approves each step (line manager, a role or a
named person) and the amount from which a step applies. Saving creates a new
version; requests already waiting keep the rule they started with. Only users
with the `approvals.policies.manage` permission can change rules, and every
change is in the audit log.

## Tests

```bash
pnpm --filter @shashat/api test        # unit + e2e; resets the shashat_erp_test database
```

Set `TEST_DATABASE_URL` to point the tests at another database. CI runs format,
lint, typecheck, tests and build on every pull request.

## API at a glance

All routes are under `/api/v1`, need `Authorization: Bearer <token>`, and most
need `X-Company-Id: <company uuid>`.

| Area          | Routes                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth          | `GET /auth/me`, `POST /auth/dev-login` (development only)                                                                                                                                                                                                                                                                                                                                |
| Users & roles | `/users`, `/users/:id/roles`, `/roles`, `/permissions`                                                                                                                                                                                                                                                                                                                                   |
| Organization  | `/companies`, `/company`, `/sites`, `/departments`, `/sequences/:type`                                                                                                                                                                                                                                                                                                                   |
| Approvals     | `/approvals/document-types`, `/approvals/approver-options`, `/approvals/policies/:type`, `/approvals/requests`, `/approvals/inbox`, `/approvals/check`, `/approvals/delegations`                                                                                                                                                                                                         |
| Audit         | `GET /audit`                                                                                                                                                                                                                                                                                                                                                                             |
| Notifications | `/notifications`, `/notifications/unread-count`                                                                                                                                                                                                                                                                                                                                          |
| Documents     | `/documents`, `/documents/:id/content`, `/documents/keys/:key/versions`                                                                                                                                                                                                                                                                                                                  |
| CRM           | `/customers`, `/customers/:id/contacts`, `/contacts/:id`, `/opportunities`, `/opportunities/pipeline`, `/activities`                                                                                                                                                                                                                                                                     |
| Engineering   | `/products`, `/products/:id/cost`, `/products/:id/boms`, `/boms/:id`, `/boms/:id/submit\|withdraw\|release`                                                                                                                                                                                                                                                                              |
| Sales         | `/sales/settings`, `/quotations`, `/quotations/:id/submit\|withdraw\|send\|revise\|decline\|cancel\|convert`, `/quotations/:id/pdf?variant=customer\|internal`, `/sales-orders`                                                                                                                                                                                                          |
| Procurement   | `/suppliers`, `/suppliers/:id/items`, `/purchase-requisitions` (+`/reorder-suggestions`, `/from-reorder`, `/:id/submit\|withdraw\|cancel\|purchase-order`), `/sales-orders/:id/material-demand\|requisition`, `/rfqs` (+`/:id/comparison\|sent\|award\|cancel`, `/:id/quotes/:supplierId`), `/purchase-orders` (+`/:id/pdf\|submit\|withdraw\|issue\|revise\|cancel\|close`)             |
| Inventory     | `/warehouses`, `/locations/:id`, `/reorder-rules`, `/stock`, `/stock/balances\|moves\|lots\|serials\|scan\|labels`, `/goods-receipts` (+`/:id/lines/:lineId/inspect\|return`), `/stock-transfers`, `/stock-reservations`, `/sales-orders/:id/reserve`, `/goods-issues`, `/stock-adjustments` (+`/:id/submit\|withdraw\|post\|cancel`), `/stock-counts` (+`/:id/lines\|complete\|cancel`) |
| Health        | `/health/live`, `/health/ready` (no token)                                                                                                                                                                                                                                                                                                                                               |
