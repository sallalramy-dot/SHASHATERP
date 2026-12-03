# SHASHAT ERP codes and standards

The codes and numbering rules agreed with Rami, one area at a time.
Each entry says what was agreed and when. The ERP follows this file.

## 1. Customer-facing document numbers (agreed 2026-12-03)

Pattern: `SHA-<TYPE>-<YY>-<DEAL>-<NNN>`

| Part | Meaning                                                              |
| ---- | -------------------------------------------------------------------- |
| SHA  | SHASHAT                                                              |
| TYPE | INV invoice, CN credit note, DN delivery note                        |
| YY   | Two-digit year the document is issued (26 = 2026)                    |
| DEAL | The deal ID: the quotation running number (690 in SHA-QT-26-690)     |
| NNN  | Running number for that document type, restarts at 001 every January |

Examples: `SHA-INV-26-690-070`, `SHA-CN-26-690-001`, `SHA-DN-26-690-012`.

Rules:

- The deal ID never restarts, so every document of a deal can be recognised
  by it. The running number restarts every year.
- The running number is last, like quotations. Lists and the VAT register
  sort by date, so grouping by deal when sorting by number is fine.
- Invoices in 2026 continue after the archive: the last archived invoice is
  SHA-INV-26-069, so the next is running number 070.
- Year plus running number is unique and in issue order, which UAE VAT
  needs for tax invoices.

Unchanged:

- Quotation `SHA-QT-<YY>-<NNN>`: the running number never restarts, only YY
  changes (QT-20-339 … QT-26-690). Agreed 2026-11-30.
- Tender `SHA-TND-<YY>-<NNN>`, restarts every year.

## 1a. Deal ID and quotations under a deal (proposed 2026-12-03, awaiting Rami)

Rami: one deal ID per end-user requirement. Under it SHASHAT issues several
quotations, for several options and to several bidders (integrators).

- Deal ID: own running number that never restarts; continues the quotation
  counter (next 691) so it never clashes with archived quote numbers.
  Replaces the separate tender number (SHA-TND).
- Quotation: `SHA-QT-<YY>-<DEAL>-<bidder letter><option>`, e.g.
  `SHA-QT-26-691-B2` (integrator B, option 2); revision adds `-R1`.
- Archived quotes keep their printed numbers; each counts as its own deal.
- Bidder letters were withdrawn (they tell an integrator we quote others).
  Proposed instead: `SHA-QT-<YY>-<DEAL>-<NN>` (next quote under the deal),
  revision `-R1`; integrator and option are fields, not part of the number.
- Pipeline: one deal = one entry (winning quote, else the one marked likely,
  else highest/lowest, TBD). Quotes never add to the pipeline themselves.
- Won: the user marks the deal won by picking the winning quote and option.
  Its other options close as not chosen, other integrators' quotes as lost
  (with a reason). The sales order is created from that quote and option.

Open: sales order format (proposed `SHA-SO-<YY>-<DEAL>-<NNN>`, same pattern).
