# SHASHAT ERP

Custom ERP for SHASHAT. This repository holds the Phase 1 platform foundation:
sign-in, users, roles and permissions, company configuration, the approval
engine, the audit trail, notifications and document storage. Business modules
(CRM, engineering/BoM, quotations, procurement, warehouse, projects, finance,
HR) are built on top of it in later phases.

See [docs/architecture.md](docs/architecture.md) for how it fits together and
[docs/assumptions.md](docs/assumptions.md) for decisions that still need
confirmation.

## Stack

| Layer          | Choice                                                             |
| -------------- | ------------------------------------------------------------------ |
| API            | TypeScript, NestJS 11 (modular monolith), Node.js 22               |
| Database       | PostgreSQL 16, Kysely query builder, plain SQL migrations          |
| Sign-in        | Microsoft Entra ID (Microsoft 365) with MFA via Conditional Access |
| Files          | Azure Blob Storage (local disk in development)                     |
| Web            | React 19 + Vite (shell only for now)                               |
| Hosting target | Azure UAE North                                                    |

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

## Running locally

Requirements: Node.js 22, pnpm 10, PostgreSQL 16 (or Docker).

```bash
docker compose up -d postgres          # or use a local PostgreSQL
pnpm install
cp apps/api/.env.example apps/api/.env # then set DEV_AUTH_SECRET
pnpm --filter @shashat/shared build
pnpm db:migrate
pnpm db:seed                           # SHASHAT company, roles, admin@shashat.local
pnpm dev:api                           # http://localhost:3000
pnpm dev:web                           # http://localhost:5173, sign in as admin@shashat.local
```

## Tests

```bash
createdb shashat_erp_test              # once
pnpm --filter @shashat/api test        # unit + e2e; resets the test database
```

Set `TEST_DATABASE_URL` to point the tests at another database. CI runs format,
lint, typecheck, tests and build on every pull request.

## API at a glance

All routes are under `/api/v1`, need `Authorization: Bearer <token>`, and most
need `X-Company-Id: <company uuid>`.

| Area          | Routes                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Auth          | `GET /auth/me`, `POST /auth/dev-login` (development only)                                                            |
| Users & roles | `/users`, `/users/:id/roles`, `/roles`, `/permissions`                                                               |
| Organization  | `/companies`, `/company`, `/sites`, `/departments`, `/sequences/:type`                                               |
| Approvals     | `/approvals/policies/:type`, `/approvals/requests`, `/approvals/inbox`, `/approvals/check`, `/approvals/delegations` |
| Audit         | `GET /audit`                                                                                                         |
| Notifications | `/notifications`, `/notifications/unread-count`                                                                      |
| Documents     | `/documents`, `/documents/:id/content`, `/documents/keys/:key/versions`                                              |
| Health        | `/health/live`, `/health/ready` (no token)                                                                           |
