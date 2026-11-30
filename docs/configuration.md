# Configuration: local now, Microsoft later

Everything that differs between a local machine and production is a setting
in `apps/api/.env` (locally) or the App Service settings (Azure). No code
changes are needed to move. Business rules such as approval limits are not
settings files at all: administrators change them in the app.

## What is configured where

| What                                                                                                      | Where it is changed                                                                     | Who                                    |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------- |
| Approval chains and limits                                                                                | In the app: **Approval rules**                                                          | Users with `approvals.policies.manage` |
| Company details (TRN, currency, time zone, fiscal year)                                                   | API: `PATCH /company` (screen to come)                                                  | `org.companies.manage`                 |
| Document numbering (prefix, digits, yearly reset)                                                         | API: `PUT /sequences/:type` (screen to come)                                            | `org.sequences.manage`                 |
| Users, roles, permissions                                                                                 | API: `/users`, `/roles` (screens to come)                                               | `iam.*`                                |
| Sign-in method, database, storage, email                                                                  | `apps/api/.env` / Azure settings                                                        | IT administrator                       |
| HR rules (weekend, overtime rates, leave, payroll mode, WPS employer details, document alerts, retention) | In the app: **HR rules**                                                                | `hr.settings.manage`                   |
| Grades and salary bands, leave types, public holidays                                                     | In the app: **HR rules**                                                                | `hr.settings.manage`                   |
| SLAs and warranty policies                                                                                | API: `PUT /service/slas/:code`, `PUT /service/warranty-policies/:code` (screen to come) | `service.settings.manage`              |
| Segregation-of-duties rules                                                                               | In the app: **Segregation of duties**                                                   | `governance.manage`                    |
| Scheduled controls (on or off, interval)                                                                  | `SCHEDULER_ENABLED`, `SCHEDULER_INTERVAL_MINUTES` in `apps/api/.env`                    | IT administrator                       |

## Local defaults

| Setting                  | Local value                                             | Meaning                                                                                                                                                                                                         |
| ------------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_MODE`              | `dev`                                                   | Sign in by choosing a user's email. Refused when `NODE_ENV=production`.                                                                                                                                         |
| `DATABASE_URL`           | `postgres://shashat:shashat@localhost:5432/shashat_erp` | PostgreSQL from docker-compose                                                                                                                                                                                  |
| `STORAGE_DRIVER`         | `local`                                                 | Files under `apps/api/storage/`                                                                                                                                                                                 |
| `EMAIL_DRIVER`           | `smtp` → Mailpit on port 1025                           | Emails captured at http://localhost:8025                                                                                                                                                                        |
| `SCHEDULER_ENABLED`      | `false`                                                 | Approval reminders, SLA breaches, document expiry, preventive maintenance and calibration checks run every `SCHEDULER_INTERVAL_MINUTES` (default 60) when `true`. Run one by hand under **Scheduled controls**. |
| `EVENT_DISPATCH_ENABLED` | `false`                                                 | Delivers business events from the outbox to in-process subscribers. The pull feed at `/api/v1/platform/events` works either way.                                                                                |

## Switching on Microsoft 365 sign-in

1. In the Microsoft Entra admin center create two app registrations:
   - **SHASHAT ERP API**: Expose an API, set the Application ID URI (e.g. `api://shashat-erp`) and add a
     scope `access_as_user`.
   - **SHASHAT ERP Web**: platform _Single-page application_, redirect URI = the web address (e.g.
     `https://erp.shashat.ae`, and `http://localhost:5173` for testing). Add the API permission
     `access_as_user`.
2. Add a Conditional Access policy that requires MFA for both apps.
3. Set on the API:

   ```
   AUTH_MODE=entra
   ENTRA_TENANT_ID=<directory (tenant) id>
   ENTRA_API_AUDIENCE=api://shashat-erp
   ENTRA_WEB_CLIENT_ID=<SHASHAT ERP Web application (client) id>
   ENTRA_API_SCOPE=api://shashat-erp/access_as_user
   ```

4. Restart the API. The web app reads these from `GET /api/v1/auth/config` and shows
   **Sign in with Microsoft 365**; it does not need rebuilding.
5. Users who already exist in the ERP are linked to their Microsoft account by email on their first
   sign-in. Use real company email addresses for users (not `@shashat.local`).

Switching back to local sign-in is `AUTH_MODE=dev` plus a `DEV_AUTH_SECRET`, on non-production only.

## Switching to Azure storage and email

```
STORAGE_DRIVER=azure
AZURE_STORAGE_CONNECTION_STRING=<from the storage account, or a Key Vault reference>
AZURE_STORAGE_CONTAINER=documents

EMAIL_DRIVER=smtp
SMTP_HOST=smtp.office365.com
SMTP_PORT=587
SMTP_USER=erp@shashat.ae
SMTP_PASSWORD=<Key Vault reference>
EMAIL_FROM=SHASHAT ERP <erp@shashat.ae>
```

Files already stored locally are copied to the storage account once (a small migration script will be
provided at that point). The database moves with `pg_dump` / `pg_restore` to Azure Database for
PostgreSQL.
