# OneDrive live sync (Excel online ↔ ERP)

SHASHAT edits its inquiry master sheets and costing workbooks in Excel online.
The ERP reads them straight from OneDrive through Microsoft Graph, so it does
not depend on any computer's synced folder.

## How it works

- **Connect** (Administration > Data migration > OneDrive): paste the folder's
  link. The ERP lists the folder once (`onedrive_items`), taking a Graph delta
  link first so nothing changed during the listing is missed.
- **Changes**: the ERP asks Graph for the changes since its stored delta link
  every `ONEDRIVE_POLL_SECONDS` (15 s). When `ONEDRIVE_NOTIFICATION_URL` is set
  (a public HTTPS address, i.e. on a server), Graph also notifies
  `POST /api/v1/onedrive/notifications` and the check runs at once. The delta
  link lives in the database, so after downtime the ERP catches up with every
  change; nothing is lost.
- **Costing workbooks**: a saved workbook that is a quotation's costing sheet
  (same path), or a new "Quote" workbook in a quote's inquiry folder, is read
  with the same rules as `tools/migration/costing.py`
  (`apps/api/src/modules/migration/costing-workbook.ts`) and saved as the next
  revision of the costing sheet. A save that changes no figure adds nothing; a
  save without any costing tab never wipes the sheet. Rates to AED added in the
  ERP are kept. Excel is the master: an edit made in the ERP stays on record as
  a revision, and the next save in Excel replaces it (noted on the revision).
- **Open in Excel**: every workbook with a OneDrive address gets _Open in Excel_
  (Excel online in a new tab) and a _desktop app_ link. Project files and
  originals are listed and downloaded from OneDrive.
- **Live pages**: open pages poll `GET /onedrive/changes` every 4 s and refresh
  (a costing sheet page moves to the new revision).

## Setup (once, by a Microsoft 365 admin)

1. entra.microsoft.com > App registrations > New registration: "SHASHAT ERP
   OneDrive", single tenant, no redirect URI.
2. API permissions > Microsoft Graph > Application permissions >
   `Files.Read.All` > Grant admin consent.
3. Certificates & secrets > New client secret.
4. API settings: `ONEDRIVE_TENANT_ID`, `ONEDRIVE_CLIENT_ID`,
   `ONEDRIVE_CLIENT_SECRET` (in Azure: Key Vault reference). Restart the API.

Writing back to Excel is not built; it would need `Files.ReadWrite.All`.
