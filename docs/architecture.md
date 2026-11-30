# Architecture (Phase 1 foundation)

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

## MES readiness

- Every record has a UUID primary key that can be shared with other systems without collisions.
- Companies, sites (`kind = factory`, etc.), departments and document numbers have stable, human codes
  unique per company, which a future MES can reference.
- All times are stored in UTC (`timestamptz`); document-number years follow the company time zone.
- The approval engine and audit log are generic over `document_type`/`entity_type`, so production orders
  or work orders can use them without changes.

## Conventions

- Migrations: plain SQL in `apps/api/migrations`, forward-only, applied in name order, each in a
  transaction. Undo with a new migration.
- Money: `numeric(18,2)` in the database, decimal strings in the API. Never floats.
- API input is camelCase; responses currently return database column names (snake_case).
