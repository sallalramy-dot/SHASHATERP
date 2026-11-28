# Assumptions to confirm

Development and piloting happen on a local machine first (local sign-in, local database, local files,
Mailpit for email). Microsoft 365 and Azure are switched on later by configuration; see
[configuration.md](configuration.md).

These were decided to keep Phases 1 and 2 moving. Each is easy to change; please
confirm or correct.

| #   | Assumption                                                                                                                                                                                                                     | Where                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| 1   | Users are provisioned by an administrator before they can sign in; first Microsoft 365 sign-in links by email. No self-registration.                                                                                           | `auth.service.ts`                       |
| 2   | MFA is enforced by an Entra Conditional Access policy on the ERP app. The API's own `amr` check is off by default (`AUTH_REQUIRE_MFA`) because not every tenant emits `amr` in access tokens.                                  | `token-verifier.ts`                     |
| 3   | Roles are defined once for the group and granted per company. Editing roles, granting group-wide roles and adding companies needs a group-level administrator.                                                                 | `roles.service.ts`, `users.service.ts`  |
| 4   | Starter roles: System administrator, CEO, Operations Director, Manager, Employee.                                                                                                                                              | `seed.ts`                               |
| 5   | Starter DoA for quotations (AED): line manager always; Operations Director from 100,000; CEO from 500,000. Only a starting point: administrators change them in the app under **Approval rules**.                              | `seed.ts`, web **Approval rules**       |
| 6   | A document with no amount goes through every step of its policy, including thresholded ones.                                                                                                                                   | `policy-resolution.ts`                  |
| 7   | A policy step resolves approvers at the time the step becomes current for roles, but the line manager is fixed at submission.                                                                                                  | `approvals.service.ts`                  |
| 8   | One person cannot approve two steps of the same request (policy setting `distinct_approvers`, default on).                                                                                                                     | `approval_policies`                     |
| 9   | If no policy exists for a document type, submission fails instead of auto-approving. If thresholds leave no applicable step, the request is approved immediately.                                                              | `approvals.service.ts`                  |
| 10  | Email goes through SMTP: Mailpit locally, Microsoft 365 or another relay later. An in-process worker sends them; a queue (BullMQ/Redis) comes when background work grows.                                                      | `email-sender.ts`, `delivery-worker.ts` |
| 11  | Blob Storage has soft delete and versioning on, and Defender for Storage scans uploads. The API blocks executable extensions and caps size at 50 MB.                                                                           | `storage.ts`, `documents.service.ts`    |
| 12  | Phase 1 document access is by `documents.*` permission within the company; record-level checks come with each module.                                                                                                          | `documents.controller.ts`               |
| 13  | The generic `POST /approvals/requests` endpoint is for integrations and testing. Business modules will call `ApprovalsService.submit()` with material fields computed on the server.                                           | `approvals.controller.ts`               |
| 14  | English UI first; Arabic legal names are stored for documents. Full Arabic UI is a later item.                                                                                                                                 | `companies.legal_name_ar`               |
| 15  | Document numbers look like `SO-2026-000001` (quotations `SHA-QT-25-571`, customers `CUS-00001`, opportunities `OPP-2026-0001`), restart every year in the company time zone, and are gap-free unless a transaction rolls back. | `sequences.service.ts`                  |

## Phase 2 (commercial)

Modelled on the QT-571 costing sheet. Where the sheet and the scope of work differ, the sheet wins.

| #   | Assumption                                                                                                                                                                                               | Where                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| 16  | Margin is a margin on price, as in the sheet: price = cost ÷ (1 − margin). Default 52%, a warning below 30%.                                                                                             | `costing.ts`, settings    |
| 17  | No separate labour or overhead lines by default: like the sheet, overhead is covered by the margin. Labour, installation or engineering can be added as free-text lines with their own cost.             | `costing.ts`              |
| 18  | Landed cost = purchase cost × (1 − supplier discount) × (1 + shipping & duty %). Default shipping & duty 20%, per line.                                                                                  | `costing.ts`              |
| 19  | Costs are converted to AED at the rate stored on the quotation (default USD 3.685, from the sheet, not the 3.6725 peg). Changing the rate on an approved quotation needs re-approval.                    | settings, `quotations`    |
| 20  | A warranty extension is a line costed at 9% of the option's COGS per extra year, at 15% margin. A free warranty year (as in QT-571) is a discount wording only; its cost is not added to COGS.           | settings, `costing.ts`    |
| 21  | Line totals are rounded to 2 decimals; the project discount, VAT 5% and totals are computed on the rounded subtotal.                                                                                     | `costing.ts`              |
| 22  | The approval amount is the highest option's total before VAT.                                                                                                                                            | `quotations.service.ts`   |
| 23  | Cost, margin and exchange rates are visible only with `sales.quotations.costing` (estimator, manager, Ops Director, CEO, admin). Sales engineers edit descriptions, quantities and prices but not costs. | `seed.ts`, `redact()`     |
| 24  | Re-approval: any change to customer-facing content (prices, quantities, descriptions, terms, options) or to costs returns an approved quotation to draft. Internal notes and the salesperson do not.     | `materialFields()`        |
| 25  | A quotation can become one live sales order. Cancelling the order frees the quotation again.                                                                                                             | `sales-orders.service.ts` |
| 26  | Bills of material: one released revision per product; a new revision starts as a copy of the released one; release needs an approved BoM (starter rule: Operations Director) and no loops.               | `engineering.service.ts`  |
| 27  | Default opportunity probabilities: lead 10%, qualified 25%, proposal 50%, negotiation 75%, won 100%, lost 0%. Editable per opportunity.                                                                  | `crm.service.ts`          |
| 28  | The sheet's spare parts line is labelled 10% but uses 20% of the LED cost; the demo keeps the 20% amount and says so in the description.                                                                 | `demo-commercial.ts`      |
