# Architecture (Phases 1 to 4)

## Shape

One deployable API (a modular monolith) and one PostgreSQL database. Each
business area is a NestJS module under `apps/api/src/modules/` that owns its
tables and exposes services. Modules call each other's services, not each
other's tables. This keeps one simple deployment now and leaves room to split
an area out later.

```
Web (React) ──► API (NestJS) ──► PostgreSQL
                    │
                    ├──► Azure Blob Storage (documents)
                    └──► Email via outbox worker (Microsoft Graph, later)
Sign-in: Web ──MSAL──► Microsoft Entra ID ──access token──► API
```

## Request pipeline

1. `requestIdMiddleware` gives every request an id (returned as `x-request-id`, stored in the audit log).
2. `AuthGuard` (global) verifies the bearer token and loads the ERP user. Routes opt out with `@Public()`.
3. `PermissionsGuard` (global) reads `X-Company-Id`, checks the company is active and the user has a role in
   it, loads the user's permissions there and enforces `@RequirePermissions(...)`.
4. The controller validates the body with zod and calls a service, passing the request context.
5. Services make the change and write the audit row in the same transaction.

## Identity and access

- **Users** are group-wide. A person has one account even if they work for several SHASHAT companies.
- **Sign-in** is Microsoft 365 (Entra ID). An administrator creates the user first; on first sign-in the
  account is linked to the Entra object id by email, then matched by object id only. Unknown or inactive
  users are refused.
- **Permissions** are defined in code (`packages/shared/src/permissions.ts`) and synced to the database at
  startup. Adding a permission is a reviewed code change.
- **Roles** bundle permissions and are configured by administrators. A role is granted either for one
  company or group-wide. Group-wide grants, role definitions and new companies need a group-level
  administrator, so a company administrator cannot raise their own access.

## Approval engine

Configuration:

- One active **policy** per company and document type. Saving creates a new version; requests already in
  progress keep their steps.
- A policy is an ordered list of **steps**. A step's approver is a role, a named user, or the initiator's
  line manager. A step with a minimum amount only applies at or above it, which expresses the delegation
  of authority (e.g. Operations Director from AED 100,000, CEO from AED 500,000).

Runtime:

- A document module calls `ApprovalsService.submit()` with the document id, **revision**, amount and its
  **material fields** (price, quantity, terms, totals...). The engine stores a SHA-256 of the material
  fields with the request.
- Steps run one at a time. Approve moves to the next step; reject or return ends the request and needs a
  comment. Initiator and next approvers are notified.
- Before a document takes effect (sent, issued, posted) the module calls `ApprovalsService.check()` with
  the document's current material fields. If the hash differs from the approved one the answer is
  `changed_since_approval`, and the document must be resubmitted as a new revision. Submitting a new
  revision supersedes the earlier request.
- Segregation of duties: the initiator can never approve their own request, and by default one person
  cannot approve two steps of the same request.
- Delegation: a user can hand their approvals to a colleague for a period. Actions record both who acted
  and on whose behalf.
- A submission is refused up front if any step would have no approver other than the initiator, so
  configuration gaps show up immediately instead of leaving a request stuck.

## Audit trail

`audit_log` is append-only: a database trigger rejects `UPDATE`, `DELETE` and `TRUNCATE`. Rows record the
actor, company, action, entity, before/after values of changed fields and the request id. Audit rows are
written in the same transaction as the change they describe.

## Notifications

In-app notifications plus an email **outbox** (`notification_deliveries`). Business transactions only
insert rows; a worker sends them, retrying with backoff, so a mail outage never blocks an approval.

## Documents

File metadata in PostgreSQL, bytes in Blob Storage under a random key. Each upload records size and
SHA-256. Uploading against an existing document key creates a new version; older versions stay.
Deleting archives (hides) the file instead of removing it. Downloads are audited.

## Commercial modules (Phase 2)

`crm`, `engineering`, `sales-settings` and `sales` are ordinary modules on top
of the platform. They write through the audit service, allocate numbers from
`document_sequences`, and use the approval engine for BoMs and quotations.

**Bills of material.** `products` is the item master (finished goods,
assemblies, components, raw materials, services). `boms` holds one row per
revision with a status of draft, in review, approved, released or obsolete;
a partial unique index allows one released revision per product. Lines point
at component products, so a component with its own released BoM makes the
structure multi-level. Explosion and cost roll-up walk released revisions;
saving checks for loops. Submitting a BoM uses approval document type `bom`;
releasing makes the previous release obsolete.

**Costing engine.** `sales/costing.ts` is a pure function, unit-tested
against the QT-571 sheet. Per line: cost in its currency → AED at the
quotation's rate → less supplier discount → plus shipping & duty → price at
`cost ÷ (1 − margin)`, unless a price override is set. Lines can also be
costed as a percentage of the option's COGS (warranty extensions). Option
totals: rounded line totals → subtotal → project discount → VAT → total, plus
COGS ex works and delivered and the margin after discount. Results are stored
on the lines and options so lists and PDFs need no recalculation.

**Quotations.** One row per revision (`number` + `revision`), with options →
sections → lines underneath. Lifecycle: draft → pending approval → approved →
sent → accepted (converted) or declined; a withdrawn or returned quotation goes back to
draft. The approval submission carries the customer-facing content plus a hash
of the cost inputs as its material fields, so the engine's snapshot never
holds costs but still detects a cost change. Editing an approved quotation
compares material fields: if they changed it returns to draft. The approval
engine calls back into the quotation (`onOutcome`) inside the same
transaction as the final decision. A new revision copies the tree and marks
the old one superseded.

**Hiding costs.** Without `sales.quotations.costing`, the API strips cost
fields, margins and exchange rates from every response (`redact()`), ignores
cost fields on save and keeps the stored values, and refuses the internal PDF
and cost endpoints. The customer PDF never contains costs, hidden lines or
internal notes.

**PDF.** `quotation-pdf.ts` renders with pdfkit, following the SHASHAT
quotation layout: company block, customer and project, terms, sections with a
lump-sum or itemised price, discount wording, VAT and totals, notes. Draft and
pending quotations carry a watermark. When sent, the PDF is stored through the
documents service against the quotation.

**Sales orders.** Conversion copies the accepted option's lines (hidden ones
included, for procurement), totals and terms, links the approval request, and
marks the quotation accepted and the opportunity won.

## Supply chain (Phase 3)

Two modules: `procurement` (suppliers, requisitions, RFQs, purchase orders)
and `inventory` (warehouses, the stock ledger, receipts, movements,
adjustments and counts). A global `InventoryCoreModule` provides the ledger and
warehouse services so that procurement and inventory can both use them
without a circular import.

**Stock ledger.** Every quantity change is a row in `stock_moves`: product,
optional lot and serial, from-location, to-location (null from = stock comes
in, null to = stock goes out), quantity, unit cost and the source document. A
database trigger refuses UPDATE, DELETE and TRUNCATE, so the ledger is
append-only; mistakes are corrected with an adjustment. `LedgerService.post()`
is the only writer. In one transaction it checks tracking (lot and serial
items must say which), checks serial locations, refuses negative stock,
updates the cached `stock_balances` (one row per product, location and lot)
and the weighted average cost in `stock_valuation` (per company and product),
then inserts the moves.

**Locations.** Each warehouse gets RECV (receiving), QC (quarantine), REJ
(rejected) and STOCK when it is created, and as many bins as needed. Location
kinds decide availability: receiving, storage and shipping stock is
available; quarantine and rejected stock is not. Available = on hand in
available locations − active reservations.

**Purchasing chain.** A requisition (approval `purchase_requisition`) feeds
POs directly or through an RFQ. Requisition lines keep `ordered_qty`,
recomputed from live POs, so cancelling a PO frees the requisition again.
Sales order demand explodes released bills of material to purchased leaves
and subtracts stock already reserved and quantities already requested. A PO
(approval `purchase_order`) uses the same material-field hash as quotations:
changing supplier, currency, rate, prices or quantities after approval sends
it back to draft. Issuing stores the PDF in the documents service; revising
bumps the revision and needs approval again.

**Receiving and cost.** A receipt cannot exceed the open PO quantity. Landed
costs are shared over the lines by value (the last line takes the rounding
remainder). Unit cost = PO price × the PO's exchange rate + landed share.
Inspection items land in QC; inspection moves accepted stock to storage and
rejects to REJ; a return to supplier takes stock out at the receipt cost and
reopens the PO line.

**Cost visibility.** Costs, values and landed costs are removed from API
responses unless the user has `inventory.valuation.read`. Storekeepers see
quantities only.

**Adjustments and counts.** An adjustment is valued at the moving average
(or a given cost for gains) and approved (`stock_adjustment`) on the absolute
value of gains plus losses before it posts. A count snapshots the system
quantities of its locations; completing it turns differences into an
adjustment and submits it.

**Labels.** QR payloads are `LOC-<warehouse>-<location>`, `SKU:<sku>` (or the
product barcode), `LOT:<sku>:<lot>` and `SN:<sku>:<serial>`. The web app
renders QR labels for browser printing; `?format=zpl` returns ZPL for Zebra
printers. `GET /stock/scan` resolves any of these codes.

## Projects and finance (Phase 4)

Two modules: `projects` (projects, WBS, milestones, budgets and cost
reports) and `finance` (chart of accounts, journals, receivables, payables,
payments, banking, fixed assets, VAT and statements). A global
`FinanceCoreModule` provides `PostingService`, the only writer of the general
ledger, so that inventory, procurement and finance can all post without
circular imports.

**General ledger.** A posted journal is a header in `journals` and its lines
in `gl_entries` (account, debit or credit in AED, original currency amount
and rate, party, project, WBS, department, tax code, VAT flag, cost
category). A trigger makes `gl_entries` append-only; a deferred constraint
trigger checks at commit that every journal balances. Corrections are
reversing journals. `PostingService.post()` resolves accounts (by id or by a
mapping key such as `receivable`), rounds to 2 decimals, refuses headers and
inactive accounts, and refuses dates on or before the lock date, in a closed
period, or (for VAT lines) inside a filed VAT return. Postings for the same
source document in the same database transaction are appended to one journal,
so a receipt with five lines is one journal, not five.

**Set-up on first use.** The first finance call for a company installs the
starter UAE chart (1000 to 6900), the posting account mappings, the VAT codes
(SR, ZR, EX, OS for sales; SR-P, RC-P, IM-P, ZR-P, OS-P for purchases),
finance settings and numbering (SHA-INV, SHA-CN, BILL, PV, RV, JV, FA, PRJ).
Fiscal periods are created per year as postings arrive. Everything is editable
under **Finance settings**.

**Automatic postings.**

| Event                                 | Debit                                                | Credit                                      |
| ------------------------------------- | ---------------------------------------------------- | ------------------------------------------- |
| Goods receipt (stock item)            | Inventory                                            | Goods received not invoiced; landed accrual |
| Goods receipt (service line)          | Project services or default expense                  | Goods received not invoiced                 |
| Issue to a sales order or project     | Project materials (tagged to the project)            | Inventory                                   |
| Issue without a project               | Cost of goods sold                                   | Inventory                                   |
| Adjustment loss / gain                | Stock write-offs / Inventory                         | Inventory / Stock write-offs                |
| Return to supplier                    | Goods received not invoiced                          | Inventory                                   |
| Supplier bill (against a PO)          | GRNI (price difference to price variance); input VAT | Payables                                    |
| Supplier bill (reverse charge/import) | Expense or GRNI; input VAT                           | Payables; output VAT (self-assessed)        |
| Customer invoice                      | Receivables                                          | Revenue (tagged to the project); output VAT |
| Credit note                           | Revenue; output VAT                                  | Receivables                                 |
| Receipt / supplier payment            | Bank / Payables                                      | Receivables / Bank; FX gain or loss         |
| Depreciation run                      | Depreciation expense                                 | Accumulated depreciation                    |
| VAT return filed                      | Output VAT                                           | Input VAT; VAT payable (or refundable)      |

Transfers and inspections move stock between locations and post nothing.

**Projects.** A project's code is the `project_reference` that requisitions,
POs, receipts and issues already carry, so Phase 3 documents find their
project by code (or by sales order). Creating a project from a sales order
adds a starter WBS (materials budget = the order's cost) and two billing
milestones. The budget goes through approval (`project_budget`) and becomes
the baseline; changing it later needs a new approval. The cost report reads
actual cost from the ledger (expense lines tagged to the project), committed
cost from open PO lines, and computes forecast = max(baseline, actual +
committed), cost-to-cost progress, earned revenue and unbilled revenue
(contract asset or liability, IFRS 15). Budget and cost fields need
`projects.costs.read`.

**Receivables.** Invoices are drafts until posted; posting gives the number,
posts, stores the tax invoice PDF (both TRNs, VAT per line, AED totals for
foreign currency) and updates the sales order's invoiced quantity. Invoices
come from a sales order (delivered or ordered, minus what is already
invoiced, with the order discount pro rata), from an achieved milestone, or
by hand. Credit notes need approval (`credit_note`) and are applied to their
invoice automatically.

**Payables.** Bills from a PO take the received but not yet billed quantity
at the PO price. Posting checks the three-way match (quantity not above
received minus billed, price within the tolerance in settings, same supplier
and currency); a finance manager can accept a price variance. The supplier
invoice number must be unique per supplier. A posted bill without payments
can be voided, which reverses its journal and un-bills the PO quantities.

**Payments.** Customer receipts post directly; supplier payments need
approval (`payment_voucher`) first. A payment can be allocated to several
invoices or bills; any rest stays as an advance that can be allocated later.
Exchange differences between the document rate and the payment rate post to
FX gain or loss. Voiding reverses the journal and the allocations.

**Banking.** Statements are imported from CSV (date, description, reference,
amount, or separate debit and credit columns). Auto-match pairs a line with
one unmatched bank entry of the same amount within 7 days, preferring a
matching reference. Lines can also be matched to several entries, booked
directly to an account (fees, interest) or ignored.

**Fixed assets.** Straight line, monthly, on cost less residual value from the
in-service month. Activation posts the cost against a chosen account (or
nothing if it came in through a bill). A depreciation run per month end posts
one journal. Disposal removes cost and accumulated depreciation and posts the
gain or loss.

**VAT 201.** Computed from the ledger: net amounts by tax code and emirate
(box 1 uses the invoice's place of supply), reverse charge and imports in
both outputs and inputs, standard rated expenses from recoverable VAT. Filing
freezes the boxes, posts the settlement to VAT payable or refundable and
stops further VAT postings dated in the period.

**Statements.** Trial balance, profit and loss (any range, optionally for one
project), balance sheet (with the current year's result as a line, since
there are no year-end closing journals), receivables and payables ageing by
due date, and an account ledger with running balance.

## MES readiness

- Every record has a UUID primary key that can be shared with other systems without collisions.
- Companies, sites (`kind = factory`, etc.), departments and document numbers have stable, human codes
  unique per company, which a future MES can reference.
- All times are stored in UTC (`timestamptz`); document-number years follow the company time zone.
- The approval engine and audit log are generic over `document_type`/`entity_type`, so production orders
  or work orders can use them without changes.
- Stock changes go through one ledger API (`LedgerService.post`) with source type and id, so material
  issues to and finished goods from a production order are just new move types.
- `domain_events` is an outbox: receipts, returns, transfers, issues, adjustments and PO issue or cancel write events
  (`goods_receipt.posted`, `goods_issue.posted`…) in the same transaction, ready for an MES or a message bus
  to read.
- `production_orders` exists as a placeholder table (number, product, BoM, quantity, status, sales order)
  so that requisitions, reservations and issues can point at it later.
- `serial_genealogy` records which serials went into which assembled serial.
- Requisition and PO lines carry `sales_order_line_id`, `bom_id` and `project_reference` for traceability.
- Every ledger line can carry a project, WBS element and cost category, so labour and machine time booked by an
  MES later post to the same project cost report.

## Conventions

- Migrations: plain SQL in `apps/api/migrations`, forward-only, applied in name order, each in a
  transaction. Undo with a new migration.
- Money: `numeric(18,2)` in the database, decimal strings in the API. Never floats.
- API input is camelCase; responses currently return database column names (snake_case).
