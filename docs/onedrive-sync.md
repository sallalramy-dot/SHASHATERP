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

## The spreadsheet inside the ERP

"Open sheet" (on a costing sheet, a project's master sheet and each workbook in
the project files) opens the OneDrive workbook as a real spreadsheet inside the
ERP: every tab, merged cells, fonts, fills, borders, number formats, column
widths, frozen panes and images.

- **Read-only** until the person clicks **Sign in with Microsoft to edit**.
- **Editing** goes straight into the OneDrive file through Excel itself
  (Microsoft Graph workbook API, a persistent workbook session): values,
  formulas, bold/italic/underline/strike, font size and colour, fill,
  alignment, wrap, and inserting or deleting rows and columns. Excel
  recalculates, and the sheet takes Excel's results back after each save.
  People with the file open in Excel online see the change at once, and
  OneDrive's version history records who changed what.
- **Live:** a save made elsewhere shows up in the open sheet within seconds.
- Adding, renaming or deleting tabs, merging cells and charts stay in Excel.
- Old `.xls` files open in Excel online instead (Graph cannot edit them).

Microsoft only allows the workbook API with a person's own sign-in, so the
app registration needs, once:

1. **Authentication → Add a platform → Single-page application**, redirect URI
   `<ERP address>/msal-redirect.html` (on the laptop:
   `http://localhost:5173/msal-redirect.html`).
2. **API permissions → Microsoft Graph → Delegated → Files.ReadWrite.All**,
   then **Grant admin consent**.

## One quotation, edited in either place

A costing sheet can be edited on the ERP's costing screen or in the
spreadsheet (inside the ERP or in Excel), and both stay one quotation:

- **Spreadsheet → ERP:** each save in the sheet or Excel comes back as the
  next revision of the costing sheet within seconds.
- **ERP → spreadsheet:** with the person signed in with Microsoft, _Save
  costing_ also writes the edit into the workbook through Excel: changed
  inputs (model, description, quantity, unit cost, discount, shipping,
  margin, USD rate) into their cells, removed lines deleted, new lines
  inserted inside the line block with the formulas of the line above. Excel
  recalculates and its saved figures come back as the next revision ("Saved
  in Excel, with the ERP edit of revision N"). Cells that are formulas in
  Excel are left to Excel and reported. If the workbook was changed since the
  revision being edited, nothing is written and the person is told to make
  the edit in the sheet.
- Without the Microsoft sign-in the edit is saved in the ERP only, and the
  screen says so.
