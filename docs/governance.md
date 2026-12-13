# Governance and internal control

How the ERP supports SHASHAT's governance: who may do what, how decisions
are approved, how the controls are evidenced, and what management and the
auditors review. The design follows the three lines model (operations own
the controls, finance and governance monitor them, the auditors test them)
and the control objectives an external auditor uses for an ERP:
authorisation, segregation of duties, completeness and accuracy, and
audit trail.

The wider expert review of the ERP (what it should be, where SHASHAT ERP
stands and what to adjust before go-live) is in the project's Claude Doc
"SHASHAT ERP: expert review and governance model".

## Principles

1. **One way in.** Every change to money, stock or people goes through an
   ERP document with a number, a status and an owner. There is no
   back-door edit: the ledger and stock ledger are append-only, corrections
   are reversals.
2. **Rules in the app, not in code.** Approval chains and limits, SoD rules,
   HR rules, SLAs, tolerances and numbering are data, edited by the people
   who own them, and every change to them is audited.
3. **Least privilege.** Roles are built from fine-grained permissions;
   sensitive data (salaries, personal data, costs) has its own read
   permission. Everyone gets self-service (their own HR record, reporting a
   fault) and nothing more by default.
4. **Four eyes on anything material.** The person who prepares a document
   never approves it; people with a conflict of interest are skipped as
   approvers; incompatible duties are kept apart.
5. **Evidence by default.** Controls leave records (audit log, approval
   history, job runs, review decisions) that can be shown to an auditor
   without extra work.

## Delegation of authority

The approval engine holds the delegation of authority matrix. The starter
matrix follows the scope of work (Initiator → Manager → Operations Director →
CEO) and is edited under **Approval rules**. Each step has a deadline; the
document cannot be posted while an approval is pending, and changing a
material field after approval asks again.

| Document                     | Starter chain                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------- |
| Quotation                    | Line manager; Operations Director from AED 100,000; CEO from AED 500,000          |
| Purchase requisition / PO    | Line manager; Operations Director from AED 50,000; CEO from AED 250,000           |
| Stock adjustment / write-off | Line manager; Operations Director from AED 5,000; CEO from AED 25,000             |
| Supplier payment             | Finance Manager; Operations Director from AED 50,000; CEO from AED 250,000        |
| Credit note                  | Finance Manager; Operations Director from AED 50,000                              |
| Manual journal               | Finance Manager                                                                   |
| Project budget               | Operations Director; CEO from AED 1,000,000                                       |
| Leave                        | Line manager; HR Manager from 10 days                                             |
| Overtime                     | Line manager                                                                      |
| Expense claim                | Line manager; Finance Manager from AED 2,000; Operations Director from AED 10,000 |
| Payroll run                  | Finance Manager, then CEO (HR prepares, does not approve)                         |
| RMA                          | Service Manager; Operations Director from AED 20,000                              |

**Controls built into the engine**

- **No self-approval.** The initiator is never an approver of their own
  document; the control report lists any approval acted on by the initiator
  (expected: none).
- **Conflicted approvers.** For a payroll run, anyone who changed a salary
  or bank detail since the last run is skipped as approver.
- **Delegations** (holiday cover) are time-limited and audited.
- **Nothing is approved by default.** When no step of a rule applies (every
  step has a threshold the document does not reach), one independent
  reviewer still approves it: the line manager, else an Operations Director,
  else the CEO. The event `approval.no_rule_matched` shows on the control
  report, so a gap in the matrix is noticed and fixed.
- **Deadlines and escalation.** At a step's deadline the approvers are
  reminded once; after a second period the step is escalated to their
  managers (or the governance managers). Escalation informs; it never
  reassigns or approves.

## Segregation of duties

Rules pair two sets of permissions that one person should not hold
together. They are checked whenever a role is granted, and reported for
everyone who already holds a conflict.

| Code       | Conflict                                      | Starter severity |
| ---------- | --------------------------------------------- | ---------------- |
| SOD-P2P-01 | Supplier master data vs supplier payments     | Block            |
| SOD-P2P-02 | Purchase orders vs goods receipts             | Warn             |
| SOD-P2P-03 | Supplier bills vs payments                    | Warn             |
| SOD-HR-01  | Salary changes vs payroll preparation         | Warn             |
| SOD-HR-02  | Payroll vs bank payments                      | Block            |
| SOD-ACC-01 | Access administration vs transactions         | Warn             |
| SOD-GL-01  | Ledger configuration vs journals              | Warn             |
| SOD-INV-01 | Stock custody vs stock adjustments            | Warn             |
| SOD-SAL-01 | Customer master vs invoicing and credit notes | Warn             |
| SOD-GOV-01 | Approval rules vs approving                   | Warn             |

A **blocking** rule stops the grant unless a user with
`governance.sod.override` records an exception: the reason, a compensating
control (for example "CEO reviews the payment run weekly") and an end date.
Exceptions expire on their own and can be revoked. **Warning** rules are
allowed and shown on the SoD page and the control report, so the small
team that SHASHAT is today can operate while the risk stays visible.

The SoD page also lists **roles that are a conflict on their own**. After
the review adjustments (below) these are:

- **System administrator**, kept as a break-glass role for set-up and
  emergencies; day-to-day administration uses the **IT administrator**
  role (users, roles, companies, numbering; no business transactions).
- **Warehouse manager and storekeeper** (receipts and adjustments,
  SOD-INV-01): accepted, because every write-off of AED 1,000 or more needs
  the Finance Manager's approval.
- **Finance manager** (bills and payments, ledger settings and journals):
  accepted for a small finance team, because payments and journals go
  through approval and nobody approves their own document. Review when the
  team grows.

## Access management

- Users are created by an administrator and sign in with Microsoft 365
  (MFA enforced by Entra ID); leavers are disabled in Entra and in the ERP.
- Role grants and revocations are audited (`user.role_assigned`,
  `user.role_revoked`) and checked against SoD.
- **Access reviews** (suggested quarterly): a governance manager starts a
  review; every role assignment becomes a line for the user's line manager
  to keep or revoke; nobody reviews their own access; lines with no manager
  go to the governance managers. Completing the review (governance manager
  with `iam.roles.manage`) applies the revocations and is audited.
- The **auditor** role reads every module but not employees' personal data.

## Data protection (UAE PDPL)

- Personal data (passport, Emirates ID, IBAN, address, date of birth) needs
  `hr.personal.read`; salaries need `hr.salary.read`. Others see the record
  without those fields.
- Viewing personal data is logged (`hr.personal_data_viewed`).
- Leavers' personal data is anonymised after the retention period (HR
  settings, default 5 years); payroll and ledger figures are kept.
- Documents are stored in the company's storage account (Azure UAE North in
  production), with access through the ERP only.

## Monitoring

**Control report** (Governance → Control report), for a period:

- counts of control events from the audit log: role changes, SoD
  exceptions, access reviews, approval rule changes, no-rule-matched reviews,
  escalations, delegations, manual journals and reversals, period close and
  reopen, supplier changes, salary and bank detail changes, payroll posted
  and adjusted, personal data viewed, anonymisation, stock adjustments,
  calibration failures, SLA breaches, HR rule changes;
- open exceptions today: blocking SoD conflicts without exception, overdue
  approvals, self-approvals, employee documents expiring in 30 days,
  equipment out of calibration, open tickets past SLA;
- whether each scheduled control ran in the period and how often it failed.

**Scheduled controls** (Governance → Scheduled controls), with every run
kept as evidence:

| Control                                  | Frequency                   |
| ---------------------------------------- | --------------------------- |
| Approval reminders and escalation        | Every pass (default hourly) |
| Service SLA breaches                     | Every pass                  |
| Employee document and certificate expiry | Daily                       |
| Preventive maintenance work orders       | Daily                       |
| Lapsed calibration                       | Daily                       |

They run when `SCHEDULER_ENABLED=true` on the server; a governance manager
can also run one by hand.

## Suggested governance calendar

| When      | Who                               | What                                                                                |
| --------- | --------------------------------- | ----------------------------------------------------------------------------------- |
| Weekly    | Finance Manager                   | Overdue approvals, payment run review, bank reconciliation                          |
| Monthly   | Finance Manager, HR Manager       | Control report; payroll provider reconciliation; period close; document expiry list |
| Monthly   | Operations Director               | SLA performance, reliability report, PM compliance                                  |
| Quarterly | Governance manager, line managers | Access review; SoD exceptions renewed or revoked; approval matrix check             |
| Yearly    | CEO, auditors                     | Approval matrix and SoD rules signed off; public holidays updated; retention run    |

## Review notes on the starter set-up

Adjusted after the Phase 5 review (December 2026):

1. **System administrator** is now break-glass only; the new **IT
   administrator** role covers user and configuration administration
   without business permissions.
2. **Accountant** no longer pays; the new **treasury** role prepares and
   posts payments and receipts, so booking a bill and paying it are in
   different hands.
3. **Stock write-offs** of AED 1,000 or more need the Finance Manager, as
   well as the line manager (and the Operations Director from 5,000, the
   CEO from 25,000).
4. **Supplier bank details**: any new or changed bank details are held as
   unverified until someone in finance other than the person who entered
   them verifies them (a call-back on a number already on file, with a
   note). The supplier cannot be paid meanwhile; the control report lists
   unverified changes.

Still to do by SHASHAT:

5. **Approval coverage.** Review the "no rule step matched" count on the
   control report after the first month; every document type with money
   should have a rule with at least one step that always applies.
6. **Existing databases** keep their approval rules: add the Finance
   Manager step to the stock adjustment rule under **Approval rules**, and
   assign the treasury role to whoever pays, since accountants lose the
   payment permission when the update is installed.
