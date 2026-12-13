# SHASHAT ERP codes and standards

The codes and numbering rules agreed with Rami, one area at a time. Each
section says when it was agreed. The ERP follows this file.

Guiding rule (Rami, 2026-12-03): strong enough for a corporate, easy to use.
Numbers stay short and only identify (deal + sequence). Everything else
(integrator, option, part, project stage) is a field you can filter on.

## 1. The deal and the full cycle (accepted for now, 2026-12-03)

### Deal ID

- A deal is one end-user requirement. It has one deal ID that never
  restarts. It continues the old quotation counter (next is 691), so it
  never clashes with archived quote numbers.
- There is no tender and no separate opportunity: only the deal. Under the
  deal, quotes go to one customer (direct) or to several bidders. The
  ERP's tenders and opportunities are folded into deals; existing records
  (including the go-live tenders) are converted, not lost. SHA-TND is
  dropped.
- One won deal is one project. The project uses the deal ID
  ("Project 691"); there is no separate project number.

### Number pattern

`SHA-<TYPE>-<YY>-<DEAL>-<NNN>`

| Part | Meaning                                                  |
| ---- | -------------------------------------------------------- |
| SHA  | SHASHAT                                                  |
| TYPE | QT, SO, PO, DN, INV, CN                                  |
| YY   | Two-digit year the document is issued (26 = 2026)        |
| DEAL | The deal ID, never restarts                              |
| NNN  | Running number per document type, restarts every January |

- A document with no deal drops the deal part and takes the next number
  from the same running sequence: `SHA-PO-26-014`.
- The running number is last (Rami's choice). Lists and the VAT register
  sort by date.
- Year + running number is unique and in issue order, as UAE VAT needs.
- 2026 invoices continue after the archive (last SHA-INV-26-069 → 070).
- The deal on a document is filled from its source document (SO → DN →
  INV), never typed, because a tax invoice number cannot change once issued.

### Quotations

- `SHA-QT-<YY>-<DEAL>-<NN>`: the next quote under the deal, e.g.
  `SHA-QT-26-691-01` to integrator A, `-02` to integrator B. Revision adds
  `-R1`.
- No integrator letters or codes in the number: they would tell an
  integrator that we quote others. Integrator and option are fields.
- Options (1, 2, 3) stay inside one quotation.
- Archived quotes keep their printed numbers (SHA-QT-YY-NNN); each counts as
  its own deal.

### Pipeline and won/lost

- One deal = one pipeline entry, with one stage and one probability. Value:
  the winning quote if won, else the quote marked likely, else the lowest
  quote. Quotes never add to the pipeline themselves. Win rate counts deals.
- Mark won: pick the winning quote and option. Its other options close as
  not chosen, other integrators' quotes as lost. A lost reason is required
  (price, spec, timing, integrator lost the main contract, other).
- The sales order is created from the winning quote and option.

### Full cycle (example deal 691)

| Step                  | Document / number                                   |
| --------------------- | --------------------------------------------------- |
| Requirement           | Deal 691                                            |
| Quotes                | SHA-QT-26-691-01, -02                               |
| Won                   | quote -02, option 2                                 |
| Sales order           | SHA-SO-26-691-001                                   |
| Project SHA-26-691    | stages 1–9, see below                               |
| Supplier PO           | SHA-PO-26-691-013 (stock: SHA-PO-26-014)            |
| Goods received        | GRN-26-0001 (deal in a field)                       |
| Supplier invoice      | BILL-26-0001                                        |
| Delivery note         | SHA-DN-26-691-012                                   |
| Invoice / credit note | SHA-INV-26-691-070 / SHA-CN-26-691-001              |
| Customer receipt      | RV-26-0001, linked to the invoice and deal          |
| Deal page 691         | all documents, % complete, invoiced vs paid, profit |

### Project reference (Rami, 2026-12-04)

- The project reference is `SHA-YY-DEAL`, e.g. `SHA-26-735`. YY is the year
  the deal opened (for a deal made from archived quotes, the year of its first
  quote: SHA-QT-25-547 → SHA-25-547). It never changes.
- Documents under the deal are `SHA-<TYPE>-YY-DEAL-NNN`, where YY is the
  year the document is issued: the project reference follows the type. A deal
  opened in 2025 and invoiced in 2026 gives project `SHA-25-547` and invoice
  `SHA-INV-26-547-001`. The deal number ties them together; the year shows
  when each document was actually issued (Rami confirmed 2026-12-04).

### Deals carried over from before the ERP (Rami, 2026-12-04)

- Every carried-over deal runs as a live record, not a legacy one. Deals of
  2025–26 went live on 2 Dec; the older ones (2020–24) are live too, closed
  as won (sales order, project, invoices, receipts) or lost.
- Those older years were settled outside the ERP: nothing of them reaches
  the ledger. An invoice the archive still shows open is marked "settled
  before the ERP" and listed for review.
- Orders and receipts carried over take the number of the year they were
  issued: `SHA-SO-YY-DEAL-NNN` with NNN running within that year, and
  `RV-YYYY-NNNNNN` by the date received. This year's counters are not touched
  by earlier years. Supplier POs keep their
  printed number and become closed purchase orders on their project.
- Each quote carries the real lines of its costing workbook and is edited in
  the ERP, which is the master record (QUO-1, agreed 3 Dec 2026). Every save
  writes the ERP's costing copy into the deal's OneDrive folder. A save in
  Excel waits on the quote until someone compares it and imports it (a draft
  takes it, an approved quote goes back to draft, a sent quote gets a new
  draft revision) or keeps the ERP's figures. Accepted quotes are not changed
  from Excel. SHASHAT's old workbooks stay as they are, as the archive.

### Project stages and billing milestones

| Stage                      | Done when                     | Default milestone |
| -------------------------- | ----------------------------- | ----------------- |
| 1 Kick-off / PO received   | customer PO + advance terms   | M1 Advance 30%    |
| 2 Engineering / submittals | submittal approved            |                   |
| 3 Procurement              | supplier POs placed, received |                   |
| 4 Production / assembly    | QC passed                     |                   |
| 5 Delivery                 | DN signed                     | M2 Delivery 60%   |
| 6 Installation + T&C       | T&C certificate signed        | M3 T&C 5%         |
| 7 Handover                 | handover certificate          | M4 Handover 5%    |
| 8 Warranty / DLP           | DLP period ends               | retention release |
| 9 Closed                   | all invoiced and paid         |                   |

- Stage 2 is done when the customer approves the shop drawings on the
  project's submittal register (codes A approved or B approved as noted);
  production orders for the project wait for the same approval, unless the
  project manager records that the project needs none (built 2026-12-13,
  PRJ-4 and MFG-4).
- An invoice is raised only from a milestone marked done, with its proof
  attached. Amount = milestone % of the contract. An exception needs a
  manager's approval.
- Milestones follow the winning quote's payment terms (e.g. QT-571: 50 %
  advance on PO, 50 % before pickup), each mapped to the stage that earns it.
  When the terms can't be read as percentages adding up to 100, the project
  starts from the 30/60/5/5 template. Templates (30/60/5/5, 30/60/10 supply
  only, 50/50, 100 % advance) can be applied on the project page.

## 2. Internal document numbers (proposed, 2026-12-03)

- Internal-only documents: `<PREFIX>-<YY>-<NNNN>`, restart every January,
  e.g. GRN-26-0001, GI, TRF, ADJ, CNT, MO, JV, PV, RV, BILL, PR, LV, OT, EXP,
  MR, WO, ST, RMA, and for quality NCR, CAPA, SE (supplier evaluation), AUD
  (audit). The deal is a field.
- Quality masters: certificates CERT-0001; controlled documents by type
  QM-001, POL-001, QP-001, WI-001, F-001, SPEC-001, PLN-001, EXT-001 with
  revision letters A, B, C.
- Supplier-facing: `SHA-RFQ-…` and `SHA-PO-…` follow section 1.
- Master records never restart: EMP-0001, FA-00001, IB-00001.

## 3. Customer and supplier codes (agreed 2026-12-03)

- Customers `SHA-CUS-0001`, suppliers `SHA-SUP-0001`. Plain running numbers
  that never restart; past 9999 the number simply grows to 5 digits.
- Existing CUS-00001 / SUP-00001 codes are renamed to the new format.
- One record per legal entity: TRN unique. Branches and sites are addresses
  under the customer. A company that is both customer and supplier is one
  company with two roles. The role on a deal (end user, integrator,
  consultant, contractor) is set per deal.

## Project stage notes (Rami, 2026-12-03)

- Installation and T&C (stage 6) apply only when the deal's terms include
  installation; otherwise the project skips it.
- BoQ / BoM is prepared by the pre-sales engineers before the quote, under
  the deal. Stage 2 after award covers submittals and final engineering.

## 4. Product codes (agreed in part, 2026-12-03)

- Every item has an ERP item code `SHA-ITM-00001` (never restarts, never
  changes). Stock, BoMs and costing link to it.
- Bought-in items: brand + manufacturer part number, unique together; this
  is what prints on quotations.
- SHASHAT's own products have a SHASHAT part number (Rami):
  `<FAMILY>-<NNNN>-<REV>`, e.g. `LAWN-0012-A`. The model name
  (LawnLED-P1.8S-IN-COB-H) stays as the sales name. The revision letter
  moves A → B on an engineering change. Sub-assemblies and modules get part
  numbers too.
- Family codes are 4 letters, readable as the series name (Rami: SAHM,
  not SH). Families are an extendable list in settings (Rami may add new series):

  | Family | Product line                            |
  | ------ | --------------------------------------- |
  | LAWN   | LawnLED: LED displays                   |
  | SAHM   | SAHM: video wall controllers and IP KVM |
  | BVMS   | BarqVMS: software                       |
  | BCMS   | BarqCMS: software                       |

- Software part numbers name the licence type (e.g. `BVMS-0001` server
  licence); the software version (2.0) is a field, not a revision letter.
- Category and unit of measure are fixed lists (pcs, m, m², set, lot, hour,
  day).

- The part number prints on quotations next to the model name (agreed).

Area 4 agreed 2026-12-03. Built in Phase 1 (ENG-1, migration 0037): item
codes, brand + part number, families, part numbers, units and categories as
lists, duplicates; see docs/assumptions.md, "Phase 1 build".

## 5. Chart of accounts (agreed 2026-12-03)

SHASHAT has no existing chart (only the receivables sheet and invoices), so
the ERP's starter chart is the standard, with these additions.

- 4-digit codes: 1xxx assets, 2xxx liabilities, 3xxx equity, 4xxx revenue,
  5xxx cost of sales, 6xxx operating expenses, 7xxx tax.
- Added:
  - 1130+ one account per bank and currency (e.g. ADIB AED, ADIB USD)
  - 1210 Retention receivable
  - 1220 Unbilled revenue (contract asset)
  - 1470 Deferred tax asset
  - 2410 Billing in advance (contract liability)
  - 2600 Corporate tax payable
  - 2650 Deferred tax liability
  - 7100 Corporate tax expense, 7200 Deferred tax expense
- Revenue stays a few accounts (systems and projects, services and
  maintenance, other). Profit by product family, project/deal and
  department comes from dimensions on each posting, not extra accounts.
- Before go-live the external accountant/auditor reviews the chart once.

## 6. VAT codes (agreed 2026-12-03)

- Codes as in the ERP: SR, ZR, EX, OS (sales); SR-P, RC-P, IM-P, ZR-P, OS-P
  (purchases).
- The ERP proposes the code instead of the user choosing: SR for a UAE
  mainland customer, ZR for an export with proof of export, IM-P on import
  bills, SR-P on local purchases.
- Designated-zone sales (Rami: be prepared). A customer delivery address
  can be flagged as inside a designated zone (FTA list, e.g. JAFZA, KIZAD).
  Goods delivered there can be outside the scope of VAT (OS); services are
  still 5% (SR); a free zone that is not a designated zone is treated like
  the mainland. The ERP proposes OS on goods lines and SR on service lines
  and asks for the evidence: the customer's zone licence and the delivery
  note signed at the zone address. The accountant confirms the first such
  invoice.
- The accountant (VAT) and auditor (corporate tax) review the chart and
  codes before go-live.

## 7. Warehouses and locations (proposed 2026-12-03)

Rami: the store is inside the factory; SHASHAT has demo and rental units.

| Warehouse | What it holds                                               |
| --------- | ----------------------------------------------------------- |
| MAIN      | The store in the factory (A-01-03 rack-shelf-bin locations) |
| PROD      | Production floor: material issued to a production order     |
| DEMO      | Demo units, each serial-numbered                            |
| RENT      | Rental fleet when in the store                              |
| SITE-691  | Per deal: delivered to site, not yet installed or returned  |

- Demo and rental units are serial-numbered so each unit's history (where,
  which customer, condition) is known. A unit out on rental moves to the
  customer's site location and back.
- Rental agreement: `SHA-RNT-<YY>-<DEAL>-<NNN>`, same pattern as section 1.
- Rental is its own deal type (agreed). SHASHAT's LED rental is event-style
  (Rami): priced per day, no deposit, SHASHAT usually operates the screens.
  - Quote = units x days x daily rate + crew/operator days + setup and
    dismantle + transport.
  - Units are reserved by date range, so the same unit can't be booked
    twice; the calendar shows what's free.
  - Flow: quote, confirm, reserve units, dispatch (units move to the event
    site), event, return check (condition, missing parts), invoice.
  - One invoice per rental, not monthly. Proposed: payment in advance or
    before the event for one-off customers, since there is no deposit.
- Default: demo and rental units are fixed assets (depreciated), as a
  setting that can be switched to inventory.

## Open for the auditor/accountant before go-live

Rami does not want to involve them yet; nothing is blocked. The review
doc lists the questions (chart, VAT, designated zones, demo/rental units).

## 8. Deal stages (agreed 2026-12-03)

| Stage               | Means                                 | Default chance |
| ------------------- | ------------------------------------- | -------------- |
| New requirement     | End user need received                | 10%            |
| Pre-sales           | Engineers preparing BoQ/BoM           | 20%            |
| Quoted              | Quote(s) sent                         | 40%            |
| Negotiation         | Price or spec discussion, shortlisted | 60%            |
| Won                 | PO received; becomes a project        | 100%           |
| Lost                | Reason required                       | 0%             |
| On hold / Cancelled | End user paused or dropped it         | —              |

- A quoted deal with no PO becomes Lost automatically (reason: expired) 1
  year after its last activity (new quote or revision, logged follow-up,
  call or meeting), not after the first quote. Long deals stay alive while
  they are worked on. The owner is warned 30 days before expiry and can
  extend it with a reason and a new expected date.
- Rental: payment before the event is the default for new or one-off
  customers; regular customers can be on credit (agreed).

## Not decided yet

- Timesheets (engineers' hours to project cost): not in the first build
  unless Rami asks.
