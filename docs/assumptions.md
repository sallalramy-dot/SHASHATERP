# Assumptions to confirm

Development and piloting happen on a local machine first (local sign-in, local database, local files,
Mailpit for email). Microsoft 365 and Azure are switched on later by configuration; see
[configuration.md](configuration.md).

These were decided to keep Phase 1 moving. Each is easy to change; please
confirm or correct.

| #   | Assumption                                                                                                                                                                                        | Where                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| 1   | Users are provisioned by an administrator before they can sign in; first Microsoft 365 sign-in links by email. No self-registration.                                                              | `auth.service.ts`                       |
| 2   | MFA is enforced by an Entra Conditional Access policy on the ERP app. The API's own `amr` check is off by default (`AUTH_REQUIRE_MFA`) because not every tenant emits `amr` in access tokens.     | `token-verifier.ts`                     |
| 3   | Roles are defined once for the group and granted per company. Editing roles, granting group-wide roles and adding companies needs a group-level administrator.                                    | `roles.service.ts`, `users.service.ts`  |
| 4   | Starter roles: System administrator, CEO, Operations Director, Manager, Employee.                                                                                                                 | `seed.ts`                               |
| 5   | Starter DoA for quotations (AED): line manager always; Operations Director from 100,000; CEO from 500,000. Only a starting point: administrators change them in the app under **Approval rules**. | `seed.ts`, web **Approval rules**       |
| 6   | A document with no amount goes through every step of its policy, including thresholded ones.                                                                                                      | `policy-resolution.ts`                  |
| 7   | A policy step resolves approvers at the time the step becomes current for roles, but the line manager is fixed at submission.                                                                     | `approvals.service.ts`                  |
| 8   | One person cannot approve two steps of the same request (policy setting `distinct_approvers`, default on).                                                                                        | `approval_policies`                     |
| 9   | If no policy exists for a document type, submission fails instead of auto-approving. If thresholds leave no applicable step, the request is approved immediately.                                 | `approvals.service.ts`                  |
| 10  | Email goes through SMTP: Mailpit locally, Microsoft 365 or another relay later. An in-process worker sends them; a queue (BullMQ/Redis) comes when background work grows.                         | `email-sender.ts`, `delivery-worker.ts` |
| 11  | Blob Storage has soft delete and versioning on, and Defender for Storage scans uploads. The API blocks executable extensions and caps size at 50 MB.                                              | `storage.ts`, `documents.service.ts`    |
| 12  | Phase 1 document access is by `documents.*` permission within the company; record-level checks come with each module.                                                                             | `documents.controller.ts`               |
| 13  | The generic `POST /approvals/requests` endpoint is for integrations and testing. Business modules will call `ApprovalsService.submit()` with material fields computed on the server.              | `approvals.controller.ts`               |
| 14  | English UI first; Arabic legal names are stored for documents. Full Arabic UI is a later item.                                                                                                    | `companies.legal_name_ar`               |
| 15  | Document numbers look like `QT-2026-000001`, restart every year in the company time zone, and are gap-free unless a transaction rolls back.                                                       | `sequences.service.ts`                  |
