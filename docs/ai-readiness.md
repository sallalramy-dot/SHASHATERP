# AI readiness

The Scope of Work leaves AI out of this build, like MES. This page records
what is in place so an assistant can be added later without rework, and
the rules it must follow. **No AI is switched on and no data leaves the ERP.**

## In place

| Foundation                       | Where                                                                          | What it gives a future assistant                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Permission checks on every route | `PermissionsGuard`, `@RequirePermissions`                                      | The assistant acts through the same API as a person and can never see or do more than the person it acts for.                                         |
| API catalogue                    | `GET /api/v1/platform/catalogue`, `GET /api/v1/platform/openapi.json`          | A machine-readable list of every action and the permission it needs, built from the controllers at start-up so it cannot drift.                       |
| Business event feed              | `GET /api/v1/platform/events?after=<seq>&types=` on the `domain_events` outbox | Things that happened, in order, with a cursor. Also the feed for MES and integrations.                                                                |
| Event dispatcher                 | `EventsService.subscribe`, `EVENT_DISPATCH_ENABLED`                            | In-process handlers (alerts, MES link, assistant triggers) get each event once; failures retry up to 10 times.                                        |
| Reporting views                  | `reporting.*` schema (migration 0006)                                          | Clean, read-only figures (revenue, receivables, payables, pipeline, backlog) without reaching into module tables. The home dashboards use them today. |
| Global search                    | `GET /api/v1/home/search?q=`                                                   | Finds records only in areas the user may read.                                                                                                        |
| Actor type in the audit trail    | `audit_log.actor_type`                                                         | Every change says whether a person, a service account, the system or an assistant made it.                                                            |
| Command bar                      | Ctrl K in the web app                                                          | The place an assistant panel would open from.                                                                                                         |
| Requirements record              | `GET/PUT /opportunities/:id/requirements`, `POST …/confirm`                    | A structured, versioned record of what the customer needs. An assistant can draft it from an RFQ (marked as its draft); only a person confirms it.    |
| Costing engine as an API         | `POST /costing/preview`                                                        | Prices a draft quotation with the real engine, rates and defaults without saving, so an assistant can try options before proposing one.               |
| Proposal templates               | `GET /proposal-templates`, `GET /quotations/:id/proposal/:templateId`          | Technical and commercial proposal skeletons filled from data; an assistant writes the free-text parts, never prices or costs.                         |
| Drawings and files               | `/documents` on opportunities, quotations and projects                         | RFQs, drawings and datasheets with revisions: the inputs an assistant would read.                                                                     |
| Workbooks                        | `GET /workbooks/:id/values`                                                    | Spreadsheets kept with records, calculated on the server by the same formula engine as the browser.                                                   |
| Timeline and mentions            | `GET /timeline`, `POST /timeline/comments`                                     | Where an assistant would post what it drafted and ask a person to check it.                                                                           |

All `platform.*` routes need `platform.integrations.read` (System administrator
by default).

## Rules any assistant must follow

These are enforced by the API and business rules, not by the assistant.

1. **Acts as the person.** It calls the API with the person's token (or a
   delegated token carrying `actorType = 'assistant'`), so it has the same
   roles and company, never more.
2. **Drafts, never decides.** Approvals, postings, payments and payroll stay
   with people. The approval engine already refuses an approver who prepared
   the document; an assistant's draft counts as the person's.
3. **Leaves a trail.** Its actions are audited with `actor_type = 'assistant'`.
4. **Masks sensitive data.** Salary, bank details and personal IDs stay behind
   `hr.salary.read` and `hr.personal.read`, as for people.
5. **Stays in the UAE.** Data residency decides the model provider.
6. **Can be switched off.** One setting per company, off by default.

## Next steps (when AI is scoped)

- Scoped service accounts with their own tokens (for MES first).
- An assistant setting per company and a delegated-token flow that sets `actorType`.
- A document search index (drawings, RFQs, contracts) for question answering.
