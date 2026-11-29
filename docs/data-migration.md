# Data migration from pre-ERP files

Before the ERP, SHASHAT kept its records in OneDrive: quotation folders,
customer POs, tax invoices, supplier POs, VAT filings and Excel registers.
This is how they move into the ERP without retyping and without bypassing
its controls.

## Flow

1. **Extract.** `tools/migration/extract.py` walks a copy of the folder,
   reads the PDFs with `pdftotext` and writes a batch file (JSON). It only
   reads the source. Every record keeps the path of its file, a confidence
   score and review flags (VAT not 5%, a total that does not add up, a
   missing TRN, a cancelled file, two files with one number, an ambiguous
   date, a scanned PDF with no text).
2. **Stage.** Upload the batch on _Administration › Data migration_
   (`POST /api/v1/migration/batches`, permission `migration.load`).
   Nothing reaches customers, suppliers or the archive yet.
3. **Review.** A reviewer (`migration.review`) approves, corrects or rejects
   each record. Flagged records and rejections need a note. _Approve all
   without flags_ clears the clean ones in one go.
4. **Load.** `migration.load` loads the approved records, parties first.
   Customers and suppliers are matched by TRN, then by name, and otherwise
   created through the CRM and procurement services (normal codes, audit).
   Quotations, customer POs, invoices and supplier POs go into
   `legacy_documents`, a read-only archive linked to the party, shown under
   _Legacy archive_. A record that fails is marked with the reason; fix it,
   approve it again and load again.

Every step writes to the audit log (`migration.*`).

## Source folders (SHASHAT naming)

| Folder                                                  | Contents                                                  | Document numbers                     |
| ------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------ |
| `Inquires/SHA-QT-YY-NNN …`                              | one folder per quotation, YY = year                       | `SHA-QT-25-550`                      |
| `P-IN/PO YY`                                            | purchase orders received from customers                   | customer's own numbers               |
| `P-IN/Invoices/…`                                       | tax invoices and proformas                                | `SHA-INV-25-036`, `SHA-P-INV-25-013` |
| `P-OUT/PO's/Purchase Orders (SHA-YY-…)`                 | one folder per supplier PO with PI, CI, packing list, AWB | `SHA-25-016`                         |
| `P-OUT/VAT Filling YYYY`, `SHASHAT Audit`, `Petty Cash` | finance history                                           | kept as documents                    |

"In" and "Out" mean money in and out, not stock.

## Cut-over (to agree)

1. Master data: customers and suppliers (this tool).
2. Opening balances at a month-end cut-over date: unpaid customer invoices,
   unpaid supplier bills and the trial balance from the accountant. Not yet
   built; they will post through the finance module so the GL stays
   balanced.
3. Open documents: live quotations, open sales orders and open POs entered
   as normal ERP documents, so they follow the approval chain from then on.
4. History: this archive.
5. Stock on hand: later, from a physical count, as one opening adjustment.

Real customer data never goes into the repository or the demo seed.
