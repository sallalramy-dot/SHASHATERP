# ADR 0001: Foundation stack

Status: accepted (2026-11-28, confirmed with the Phase 0 blueprint)

## Decision

- TypeScript modular monolith on NestJS 11, Node.js 22.
- PostgreSQL 16 with Kysely and hand-written SQL migrations.
- Microsoft Entra ID sign-in with MFA; dev tokens only outside production.
- Azure UAE North for hosting, Azure Blob Storage for files.
- pnpm monorepo: `apps/api`, `apps/web`, `packages/shared`.

## Why

- One language across API and web, a large hiring pool in the UAE, and strong typing for a long-lived system.
- A modular monolith is far simpler to run than microservices for a team of 6–8, while module boundaries
  keep the code organised.
- Plain SQL migrations let us use database features the ERP relies on (append-only triggers, partial
  unique indexes, check constraints) and are easy for reviewers and DBAs to read.
- Kysely gives type-checked queries without hiding SQL or needing a code-generation engine.
- Entra ID is already where SHASHAT staff accounts live (Microsoft 365), so leavers lose ERP access when
  their account is disabled.

## Consequences

- Kysely table types in `src/database/schema.ts` must be updated with each migration.
- NestJS decorators need decorator metadata, so local dev runs through SWC (`@swc-node/register`) and tests
  through `@swc/jest`.
