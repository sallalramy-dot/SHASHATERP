-- Phase 5 enterprise services: HR (employees, personal documents with
-- expiry alerts, leave, attendance, overtime, expense claims, payroll with
-- WPS and end-of-service / leave salary accruals), maintenance (equipment,
-- preventive and calibration plans, work orders, calibration certificates),
-- service (installed base, warranty policies, SLAs, tickets, visits, RMAs,
-- repairs) and governance (segregation-of-duties rules and exceptions,
-- access reviews, approval deadlines, conflicted approvers, scheduled
-- control jobs).
--
-- Money is numeric(18,2) in AED unless stated.

-- ---------------------------------------------------------------------------
-- Approval engine: deadlines, escalation and conflicted approvers
-- ---------------------------------------------------------------------------

-- Hours an approver has for the step before a reminder; at twice the time
-- the step escalates to the approver's line manager.
ALTER TABLE approval_policy_steps ADD COLUMN due_hours integer CHECK (due_hours > 0);
ALTER TABLE approval_request_steps
  ADD COLUMN due_hours    integer,
  ADD COLUMN due_at       timestamptz,
  ADD COLUMN reminded_at  timestamptz,
  ADD COLUMN escalated_at timestamptz,
  ADD COLUMN activated_at timestamptz;
-- People who may not approve this request because they changed something it
-- covers (for example the bank details of an employee in a payroll run).
ALTER TABLE approval_requests
  ADD COLUMN conflicted_user_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN conflict_note       text;

-- ---------------------------------------------------------------------------
-- HR
-- ---------------------------------------------------------------------------

CREATE TABLE hr_settings (
  company_id                 uuid PRIMARY KEY REFERENCES companies(id),
  -- JavaScript day numbers (0 = Sunday ... 6 = Saturday).
  weekend_days               smallint[] NOT NULL DEFAULT '{0,6}',
  hours_per_day              numeric(4,2) NOT NULL DEFAULT 8 CHECK (hours_per_day > 0),
  -- Divisor for the daily wage (monthly / 30), used for deductions,
  -- overtime, leave encashment and gratuity.
  daily_rate_divisor         numeric(5,2) NOT NULL DEFAULT 30 CHECK (daily_rate_divisor > 0),
  ot_rate_normal             numeric(4,2) NOT NULL DEFAULT 1.25,
  ot_rate_night              numeric(4,2) NOT NULL DEFAULT 1.50,
  ot_rate_rest_day           numeric(4,2) NOT NULL DEFAULT 1.50,
  -- 'calendar': every day between start and end counts; 'working': weekends
  -- and public holidays inside the leave do not.
  annual_leave_basis         text NOT NULL DEFAULT 'calendar' CHECK (annual_leave_basis IN ('calendar', 'working')),
  max_carry_forward_days     numeric(5,1) NOT NULL DEFAULT 15,
  probation_months           smallint NOT NULL DEFAULT 6,
  -- 'provider': an external payroll provider or bank also calculates and
  -- pays; its results are imported and reconciled. 'in_house': the ERP's
  -- calculation is final.
  payroll_mode               text NOT NULL DEFAULT 'provider' CHECK (payroll_mode IN ('provider', 'in_house')),
  provider_tolerance         numeric(10,2) NOT NULL DEFAULT 1.00,
  leave_accrual_basis        text NOT NULL DEFAULT 'basic' CHECK (leave_accrual_basis IN ('basic', 'gross')),
  salary_change_alert_pct    numeric(5,2) NOT NULL DEFAULT 10,
  -- WPS (Wage Protection System) employer details for the SIF file.
  wps_employer_id            text,
  wps_bank_routing           text,
  wps_employer_reference     text,
  document_alert_days        integer NOT NULL DEFAULT 60,
  -- Personal data of leavers is anonymised this many years after exit.
  retention_years_after_exit integer NOT NULL DEFAULT 5 CHECK (retention_years_after_exit >= 2),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hr_grades (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  code        text NOT NULL,
  name        text NOT NULL,
  min_salary  numeric(18,2),
  max_salary  numeric(18,2),
  is_active   boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code)
);

CREATE TABLE public_holidays (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  holiday     date NOT NULL,
  name        text NOT NULL,
  UNIQUE (company_id, holiday)
);

CREATE TABLE leave_types (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id),
  code               text NOT NULL,
  name               text NOT NULL,
  -- statutory_annual: accrues per UAE law (2 days a month after 6 months,
  -- 30 days a year after one year); yearly: a fixed allowance per calendar
  -- year; none: no balance (unpaid, ad hoc).
  accrual            text NOT NULL CHECK (accrual IN ('statutory_annual', 'yearly', 'none')),
  days_per_year      numeric(5,1) NOT NULL DEFAULT 0,
  -- Pay tiers within a calendar year, e.g. sick leave
  -- [{"days":15,"pct":100},{"days":30,"pct":50},{"days":45,"pct":0}].
  pay_tiers          jsonb NOT NULL DEFAULT '[{"days":9999,"pct":100}]',
  day_basis          text NOT NULL DEFAULT 'working' CHECK (day_basis IN ('calendar', 'working')),
  requires_document  boolean NOT NULL DEFAULT false,
  unpaid_in_probation boolean NOT NULL DEFAULT false,
  gender             text CHECK (gender IN ('female', 'male')),
  is_active          boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code)
);

CREATE TABLE employees (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  employee_no           text NOT NULL,
  user_id               uuid REFERENCES users(id),
  first_name            text NOT NULL,
  last_name             text NOT NULL,
  full_name_ar          text,
  work_email            text,
  personal_email        text,
  phone                 text,
  nationality           char(2),
  gender                text CHECK (gender IN ('female', 'male')),
  date_of_birth         date,
  marital_status        text,
  home_address          text,
  emergency_contact     text,
  department_id         uuid REFERENCES departments(id),
  site_id               uuid REFERENCES sites(id),
  job_title             text,
  grade_id              uuid REFERENCES hr_grades(id),
  manager_id            uuid REFERENCES employees(id),
  join_date             date NOT NULL,
  probation_end         date,
  contract_type         text NOT NULL DEFAULT 'limited'
                        CHECK (contract_type IN ('limited', 'unlimited', 'part_time', 'temporary')),
  contract_end          date,
  status                text NOT NULL DEFAULT 'active'
                        CHECK (status IN ('onboarding', 'active', 'on_notice', 'terminated')),
  exit_reason           text CHECK (exit_reason IN ('resignation', 'termination', 'end_of_contract', 'retirement', 'death', 'other')),
  last_working_day      date,
  -- Current salary (the history is in employee_salary_history).
  basic_salary          numeric(18,2) NOT NULL DEFAULT 0 CHECK (basic_salary >= 0),
  housing_allowance     numeric(18,2) NOT NULL DEFAULT 0 CHECK (housing_allowance >= 0),
  transport_allowance   numeric(18,2) NOT NULL DEFAULT 0 CHECK (transport_allowance >= 0),
  other_allowance       numeric(18,2) NOT NULL DEFAULT 0 CHECK (other_allowance >= 0),
  payment_method        text NOT NULL DEFAULT 'wps_bank'
                        CHECK (payment_method IN ('wps_bank', 'wps_exchange', 'cash', 'non_wps')),
  bank_name             text,
  iban                  text,
  wps_routing_code      text,
  -- MOHRE personal number (14 digits) used in WPS files.
  mol_person_id         text,
  work_permit_no        text,
  -- Project the salary cost is charged to (labour), if any.
  cost_project_id       uuid REFERENCES projects(id),
  notes                 text,
  anonymised_at         timestamptz,
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, employee_no),
  CHECK (manager_id IS DISTINCT FROM id)
);
CREATE UNIQUE INDEX employees_one_per_user ON employees (company_id, user_id) WHERE user_id IS NOT NULL;

-- Salary changes, effective dated. Rows are never updated.
CREATE TABLE employee_salary_history (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  employee_id         uuid NOT NULL REFERENCES employees(id),
  effective_date      date NOT NULL,
  basic_salary        numeric(18,2) NOT NULL,
  housing_allowance   numeric(18,2) NOT NULL,
  transport_allowance numeric(18,2) NOT NULL,
  other_allowance     numeric(18,2) NOT NULL,
  reason              text,
  changed_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX employee_salary_history_idx ON employee_salary_history (employee_id, effective_date);

-- Passports, visas, Emirates ID, labour cards, medical insurance...
CREATE TABLE employee_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  employee_id     uuid NOT NULL REFERENCES employees(id),
  doc_type        text NOT NULL CHECK (doc_type IN ('passport', 'visa', 'emirates_id', 'labour_card', 'work_permit', 'medical_insurance', 'driving_licence', 'contract', 'certificate', 'other')),
  number          text,
  issue_date      date,
  expiry_date     date,
  issuing_country char(2),
  document_id     uuid REFERENCES documents(id),
  notes           text,
  alerted_at      timestamptz,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX employee_documents_expiry_idx ON employee_documents (company_id, expiry_date);

CREATE TABLE attendance_records (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  employee_id   uuid NOT NULL REFERENCES employees(id),
  work_date     date NOT NULL,
  check_in      timestamptz,
  check_out     timestamptz,
  hours_worked  numeric(5,2) NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'present'
                CHECK (status IN ('present', 'absent', 'late', 'leave', 'holiday', 'weekend')),
  source        text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'device', 'import')),
  notes         text,
  updated_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, work_date),
  CHECK (check_out IS NULL OR check_in IS NULL OR check_out >= check_in)
);

CREATE TABLE leave_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  employee_id         uuid NOT NULL REFERENCES employees(id),
  leave_type_id       uuid NOT NULL REFERENCES leave_types(id),
  start_date          date NOT NULL,
  end_date            date NOT NULL,
  half_day            boolean NOT NULL DEFAULT false,
  days                numeric(5,1) NOT NULL CHECK (days > 0),
  reason              text,
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'cancelled')),
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  document_id         uuid REFERENCES documents(id),
  cancel_reason       text,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  CHECK (end_date >= start_date)
);
CREATE INDEX leave_requests_employee_idx ON leave_requests (employee_id, start_date);

-- Opening balances, manual corrections, carry-forward expiry and
-- encashment. Append-only: a mistake is corrected with another row.
CREATE TABLE leave_adjustments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  employee_id    uuid NOT NULL REFERENCES employees(id),
  leave_type_id  uuid NOT NULL REFERENCES leave_types(id),
  days           numeric(6,1) NOT NULL CHECK (days <> 0),
  kind           text NOT NULL CHECK (kind IN ('opening', 'adjustment', 'carry_forward_expiry', 'encashment')),
  effective_date date NOT NULL,
  reason         text NOT NULL,
  payroll_run_id uuid,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE overtime_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  employee_id         uuid NOT NULL REFERENCES employees(id),
  work_date           date NOT NULL,
  hours               numeric(5,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  kind                text NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'night', 'rest_day')),
  reason              text,
  project_id          uuid REFERENCES projects(id),
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'cancelled')),
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  payroll_run_id      uuid,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE expense_claims (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  employee_id         uuid NOT NULL REFERENCES employees(id),
  claim_date          date NOT NULL DEFAULT CURRENT_DATE,
  title               text NOT NULL,
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'posted', 'paid', 'cancelled')),
  total               numeric(18,2) NOT NULL DEFAULT 0,
  vat_total           numeric(18,2) NOT NULL DEFAULT 0,
  -- payroll: reimbursed with the next payroll run; finance: paid separately.
  pay_via             text NOT NULL DEFAULT 'payroll' CHECK (pay_via IN ('payroll', 'finance')),
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  journal_id          uuid REFERENCES journals(id),
  payroll_run_id      uuid,
  notes               text,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE expense_claim_lines (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id            uuid NOT NULL REFERENCES expense_claims(id) ON DELETE CASCADE,
  line_no             integer NOT NULL,
  expense_date        date NOT NULL,
  category            text NOT NULL CHECK (category IN ('travel', 'accommodation', 'meals', 'fuel', 'telecom', 'office', 'training', 'visa_fees', 'site_expenses', 'other')),
  description         text NOT NULL,
  -- Amount paid, including VAT.
  amount              numeric(18,2) NOT NULL CHECK (amount > 0),
  vat_amount          numeric(18,2) NOT NULL DEFAULT 0 CHECK (vat_amount >= 0),
  account_id          uuid REFERENCES accounts(id),
  project_id          uuid REFERENCES projects(id),
  receipt_document_id uuid REFERENCES documents(id),
  UNIQUE (claim_id, line_no),
  CHECK (vat_amount < amount)
);

-- One-off payroll inputs for a month: bonus, commission, advance
-- recovery, fines, arrears...
CREATE TABLE payroll_adjustments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  employee_id    uuid NOT NULL REFERENCES employees(id),
  period_year    integer NOT NULL,
  period_month   smallint NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  kind           text NOT NULL CHECK (kind IN ('earning', 'deduction')),
  code           text NOT NULL CHECK (code IN ('bonus', 'commission', 'arrears', 'allowance', 'notice_pay', 'advance_recovery', 'loan_recovery', 'fine', 'other')),
  description    text NOT NULL,
  amount         numeric(18,2) NOT NULL CHECK (amount > 0),
  payroll_run_id uuid,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payroll_runs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  period_year         integer NOT NULL,
  period_month        smallint NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  period_start        date NOT NULL,
  period_end          date NOT NULL,
  status              text NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'pending_approval', 'approved', 'posted', 'paid', 'cancelled')),
  employee_count      integer NOT NULL DEFAULT 0,
  gross_total         numeric(18,2) NOT NULL DEFAULT 0,
  deductions_total    numeric(18,2) NOT NULL DEFAULT 0,
  net_total           numeric(18,2) NOT NULL DEFAULT 0,
  gratuity_accrual    numeric(18,2) NOT NULL DEFAULT 0,
  leave_accrual       numeric(18,2) NOT NULL DEFAULT 0,
  calculated_at       timestamptz,
  provider_imported_at timestamptz,
  -- Items approvers must see: joiners, leavers, salary and bank changes,
  -- provider differences, missing WPS details.
  exceptions          jsonb NOT NULL DEFAULT '[]',
  approval_round      integer NOT NULL DEFAULT 0,
  approval_request_id uuid REFERENCES approval_requests(id),
  journal_id          uuid REFERENCES journals(id),
  payment_journal_id  uuid REFERENCES journals(id),
  payment_date        date,
  sif_document_id     uuid REFERENCES documents(id),
  posted_at           timestamptz,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE UNIQUE INDEX payroll_runs_one_per_month
  ON payroll_runs (company_id, period_year, period_month) WHERE status <> 'cancelled';

CREATE TABLE payroll_lines (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                uuid NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id           uuid NOT NULL REFERENCES employees(id),
  days_in_period        integer NOT NULL,
  days_paid             numeric(5,1) NOT NULL,
  unpaid_days           numeric(5,1) NOT NULL DEFAULT 0,
  leave_days            numeric(5,1) NOT NULL DEFAULT 0,
  basic                 numeric(18,2) NOT NULL DEFAULT 0,
  housing               numeric(18,2) NOT NULL DEFAULT 0,
  transport             numeric(18,2) NOT NULL DEFAULT 0,
  other_allowance       numeric(18,2) NOT NULL DEFAULT 0,
  overtime_hours        numeric(6,2) NOT NULL DEFAULT 0,
  overtime_amount       numeric(18,2) NOT NULL DEFAULT 0,
  other_earnings        numeric(18,2) NOT NULL DEFAULT 0,
  reimbursements        numeric(18,2) NOT NULL DEFAULT 0,
  gratuity_paid         numeric(18,2) NOT NULL DEFAULT 0,
  leave_encashment      numeric(18,2) NOT NULL DEFAULT 0,
  leave_deduction       numeric(18,2) NOT NULL DEFAULT 0,
  other_deductions      numeric(18,2) NOT NULL DEFAULT 0,
  advance_recovery      numeric(18,2) NOT NULL DEFAULT 0,
  gross                 numeric(18,2) NOT NULL DEFAULT 0,
  total_deductions      numeric(18,2) NOT NULL DEFAULT 0,
  net                   numeric(18,2) NOT NULL DEFAULT 0,
  -- WPS split of the net pay.
  fixed_component       numeric(18,2) NOT NULL DEFAULT 0,
  variable_component    numeric(18,2) NOT NULL DEFAULT 0,
  -- Liabilities at period end, for the accrual journal.
  gratuity_liability    numeric(18,2) NOT NULL DEFAULT 0,
  leave_balance_days    numeric(6,1) NOT NULL DEFAULT 0,
  leave_liability       numeric(18,2) NOT NULL DEFAULT 0,
  provider_gross        numeric(18,2),
  provider_net          numeric(18,2),
  variance              numeric(18,2),
  variance_note         text,
  payment_method        text NOT NULL,
  iban                  text,
  wps_routing_code      text,
  mol_person_id         text,
  is_final_settlement   boolean NOT NULL DEFAULT false,
  details               jsonb NOT NULL DEFAULT '{}',
  UNIQUE (run_id, employee_id)
);

CREATE TABLE training_records (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              uuid NOT NULL REFERENCES companies(id),
  employee_id             uuid NOT NULL REFERENCES employees(id),
  course                  text NOT NULL,
  provider                text,
  start_date              date NOT NULL,
  end_date                date,
  hours                   numeric(6,1),
  result                  text,
  expiry_date             date,
  cost                    numeric(18,2),
  certificate_document_id uuid REFERENCES documents(id),
  created_by              uuid REFERENCES users(id),
  created_at              timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Maintenance
-- ---------------------------------------------------------------------------

CREATE TABLE equipment (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  code                 text NOT NULL,
  name                 text NOT NULL,
  category             text NOT NULL CHECK (category IN ('machine', 'tool', 'instrument', 'vehicle', 'facility', 'it', 'other')),
  site_id              uuid REFERENCES sites(id),
  location             text,
  fixed_asset_id       uuid REFERENCES fixed_assets(id),
  manufacturer         text,
  model                text,
  serial_no            text,
  criticality          char(1) NOT NULL DEFAULT 'B' CHECK (criticality IN ('A', 'B', 'C')),
  status               text NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active', 'down', 'out_of_calibration', 'retired')),
  requires_calibration boolean NOT NULL DEFAULT false,
  calibration_due      date,
  last_calibrated      date,
  meter_unit           text,
  meter_reading        numeric(14,2),
  commissioned_on      date,
  -- Reserved for the future MES (machine / work centre id there).
  mes_resource_id      text,
  notes                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE maintenance_plans (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  equipment_id      uuid NOT NULL REFERENCES equipment(id),
  title             text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('preventive', 'calibration', 'inspection')),
  interval_days     integer CHECK (interval_days > 0),
  interval_meter    numeric(14,2) CHECK (interval_meter > 0),
  -- fixed: the next date follows the schedule; floating: it counts from
  -- when the work was actually done.
  schedule_basis    text NOT NULL DEFAULT 'fixed' CHECK (schedule_basis IN ('fixed', 'floating')),
  next_due          date,
  next_due_meter    numeric(14,2),
  lead_days         integer NOT NULL DEFAULT 7 CHECK (lead_days >= 0),
  checklist         jsonb NOT NULL DEFAULT '[]',
  assigned_to       uuid REFERENCES users(id),
  estimated_hours   numeric(6,2),
  tolerance         text,
  reference_standard text,
  external_provider text,
  last_done         date,
  is_active         boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (interval_days IS NOT NULL OR interval_meter IS NOT NULL)
);

CREATE TABLE maintenance_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  number          text NOT NULL,
  equipment_id    uuid NOT NULL REFERENCES equipment(id),
  description     text NOT NULL,
  priority        text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  machine_down    boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'converted', 'rejected')),
  work_order_id   uuid,
  reject_reason   text,
  reported_by     uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE work_orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES companies(id),
  number           text NOT NULL,
  equipment_id     uuid NOT NULL REFERENCES equipment(id),
  plan_id          uuid REFERENCES maintenance_plans(id),
  request_id       uuid REFERENCES maintenance_requests(id),
  kind             text NOT NULL CHECK (kind IN ('preventive', 'corrective', 'calibration', 'inspection')),
  priority         text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status           text NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'in_progress', 'on_hold', 'completed', 'closed', 'cancelled')),
  title            text NOT NULL,
  description      text,
  assigned_to      uuid REFERENCES users(id),
  due_date         date,
  started_at       timestamptz,
  completed_at     timestamptz,
  downtime_start   timestamptz,
  downtime_end     timestamptz,
  downtime_hours   numeric(8,2) NOT NULL DEFAULT 0,
  failure_code     text,
  cause            text,
  remedy           text,
  checklist        jsonb NOT NULL DEFAULT '[]',
  completion_notes text,
  meter_reading    numeric(14,2),
  labour_hours     numeric(8,2) NOT NULL DEFAULT 0,
  labour_cost      numeric(18,2) NOT NULL DEFAULT 0,
  parts_cost       numeric(18,2) NOT NULL DEFAULT 0,
  closed_by        uuid REFERENCES users(id),
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
-- One open preventive work order per plan.
CREATE UNIQUE INDEX work_orders_one_open_per_plan ON work_orders (plan_id)
  WHERE plan_id IS NOT NULL AND status IN ('open', 'in_progress', 'on_hold');

CREATE TABLE work_order_labour (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id uuid NOT NULL REFERENCES work_orders(id),
  user_id       uuid REFERENCES users(id),
  work_date     date NOT NULL,
  hours         numeric(6,2) NOT NULL CHECK (hours > 0),
  rate          numeric(10,2) NOT NULL DEFAULT 0,
  cost          numeric(18,2) NOT NULL DEFAULT 0,
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Spare parts used, issued from stock through the ledger (source
-- 'work_order'). Also used by service tickets and repairs (source_type).
CREATE TABLE parts_consumption (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  source_type   text NOT NULL CHECK (source_type IN ('work_order', 'service_ticket', 'rma')),
  source_id     uuid NOT NULL,
  product_id    uuid NOT NULL REFERENCES products(id),
  location_id   uuid NOT NULL REFERENCES locations(id),
  lot_id        uuid REFERENCES lots(id),
  serial_id     uuid REFERENCES serials(id),
  quantity      numeric(14,4) NOT NULL CHECK (quantity > 0),
  unit_cost     numeric(18,6) NOT NULL,
  value         numeric(18,2) NOT NULL,
  chargeable    boolean NOT NULL DEFAULT false,
  stock_move_id uuid REFERENCES stock_moves(id),
  created_by    uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX parts_consumption_source_idx ON parts_consumption (source_type, source_id);

CREATE TABLE calibration_records (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid NOT NULL REFERENCES companies(id),
  equipment_id   uuid NOT NULL REFERENCES equipment(id),
  work_order_id  uuid REFERENCES work_orders(id),
  calibrated_on  date NOT NULL,
  valid_until    date,
  result         text NOT NULL CHECK (result IN ('pass', 'adjusted', 'fail')),
  certificate_no text,
  performed_by   text,
  reference_standard text,
  as_found       text,
  as_left        text,
  document_id    uuid REFERENCES documents(id),
  notes          text,
  created_by     uuid REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Service
-- ---------------------------------------------------------------------------

CREATE TABLE service_slas (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  code        text NOT NULL,
  name        text NOT NULL,
  -- {"P1":{"response":4,"resolution":24},...} in hours.
  targets     jsonb NOT NULL,
  -- true: only the hours of working days count (weekends from HR settings).
  working_days_only boolean NOT NULL DEFAULT false,
  is_active   boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code)
);

CREATE TABLE warranty_policies (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  code          text NOT NULL,
  name          text NOT NULL,
  months        integer NOT NULL CHECK (months >= 0),
  covers_parts  boolean NOT NULL DEFAULT true,
  covers_labour boolean NOT NULL DEFAULT true,
  covers_onsite boolean NOT NULL DEFAULT true,
  sla_id        uuid REFERENCES service_slas(id),
  is_default    boolean NOT NULL DEFAULT false,
  is_active     boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code)
);
CREATE UNIQUE INDEX warranty_policies_one_default ON warranty_policies (company_id) WHERE is_default;

CREATE TABLE installed_assets (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  number                text NOT NULL,
  customer_id           uuid NOT NULL REFERENCES customers(id),
  product_id            uuid NOT NULL REFERENCES products(id),
  serial_id             uuid REFERENCES serials(id),
  serial_no             text,
  quantity              numeric(14,4) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  sales_order_id        uuid REFERENCES sales_orders(id),
  project_id            uuid REFERENCES projects(id),
  site_name             text,
  site_address          text,
  installed_on          date,
  warranty_policy_id    uuid REFERENCES warranty_policies(id),
  warranty_start        date,
  warranty_end          date,
  extended_warranty_end date,
  sla_id                uuid REFERENCES service_slas(id),
  status                text NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'under_repair', 'replaced', 'decommissioned')),
  replaced_by_id        uuid REFERENCES installed_assets(id),
  notes                 text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE UNIQUE INDEX installed_assets_one_per_serial ON installed_assets (serial_id)
  WHERE serial_id IS NOT NULL AND status <> 'replaced';

CREATE TABLE service_tickets (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES companies(id),
  number              text NOT NULL,
  customer_id         uuid NOT NULL REFERENCES customers(id),
  installed_asset_id  uuid REFERENCES installed_assets(id),
  contact_name        text,
  contact_phone       text,
  contact_email       text,
  channel             text NOT NULL DEFAULT 'phone' CHECK (channel IN ('phone', 'email', 'portal', 'site', 'whatsapp', 'other')),
  category            text NOT NULL DEFAULT 'fault' CHECK (category IN ('fault', 'installation', 'maintenance', 'training', 'inquiry', 'complaint')),
  priority            text NOT NULL DEFAULT 'P3' CHECK (priority IN ('P1', 'P2', 'P3', 'P4')),
  subject             text NOT NULL,
  description         text,
  status              text NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'assigned', 'in_progress', 'waiting_customer', 'waiting_parts', 'resolved', 'closed', 'cancelled')),
  coverage            text NOT NULL CHECK (coverage IN ('warranty', 'extended_warranty', 'chargeable', 'goodwill')),
  sla_id              uuid REFERENCES service_slas(id),
  response_due        timestamptz,
  resolution_due      timestamptz,
  first_response_at   timestamptz,
  resolved_at         timestamptz,
  closed_at           timestamptz,
  response_breached   boolean NOT NULL DEFAULT false,
  resolution_breached boolean NOT NULL DEFAULT false,
  assigned_to         uuid REFERENCES users(id),
  resolution          text,
  root_cause          text,
  invoice_id          uuid REFERENCES customer_invoices(id),
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX service_tickets_open_idx ON service_tickets (company_id, status);

CREATE TABLE service_ticket_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   uuid NOT NULL REFERENCES service_tickets(id),
  author_id   uuid REFERENCES users(id),
  body        text NOT NULL,
  customer_visible boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE service_visits (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES companies(id),
  ticket_id         uuid NOT NULL REFERENCES service_tickets(id),
  engineer_id       uuid REFERENCES users(id),
  scheduled_start   timestamptz NOT NULL,
  scheduled_end     timestamptz,
  check_in          timestamptz,
  check_out         timestamptz,
  labour_hours      numeric(6,2) NOT NULL DEFAULT 0,
  work_done         text,
  customer_signoff  text,
  status            text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled')),
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rmas (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid NOT NULL REFERENCES companies(id),
  number                text NOT NULL,
  ticket_id             uuid REFERENCES service_tickets(id),
  customer_id           uuid NOT NULL REFERENCES customers(id),
  installed_asset_id    uuid REFERENCES installed_assets(id),
  product_id            uuid NOT NULL REFERENCES products(id),
  serial_no             text,
  quantity              numeric(14,4) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  reason                text NOT NULL,
  coverage              text NOT NULL CHECK (coverage IN ('warranty', 'extended_warranty', 'chargeable', 'goodwill')),
  -- What SHASHAT will do with the returned unit.
  resolution            text NOT NULL CHECK (resolution IN ('repair', 'replace', 'credit', 'reject')),
  estimated_value       numeric(18,2) NOT NULL DEFAULT 0,
  status                text NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'received', 'in_repair', 'completed', 'closed', 'cancelled')),
  outcome               text CHECK (outcome IN ('repaired', 'replaced', 'credited', 'no_fault_found', 'beyond_repair', 'returned_unrepaired')),
  approval_round        integer NOT NULL DEFAULT 0,
  approval_request_id   uuid REFERENCES approval_requests(id),
  received_on           date,
  received_condition    text,
  -- Customer-owned units are held off the books while with SHASHAT.
  custody_location      text,
  supplier_id           uuid REFERENCES suppliers(id),
  supplier_rma_ref      text,
  replacement_serial_id uuid REFERENCES serials(id),
  replacement_asset_id  uuid REFERENCES installed_assets(id),
  credit_note_id        uuid REFERENCES customer_invoices(id),
  shipped_back_on       date,
  created_by            uuid REFERENCES users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE repair_records (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  rma_id          uuid NOT NULL REFERENCES rmas(id),
  technician_id   uuid REFERENCES users(id),
  diagnosis       text NOT NULL,
  work_performed  text,
  labour_hours    numeric(6,2) NOT NULL DEFAULT 0,
  result          text NOT NULL CHECK (result IN ('repaired', 'no_fault_found', 'beyond_repair')),
  test_passed     boolean,
  completed_on    date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Governance
-- ---------------------------------------------------------------------------

-- Segregation of duties: holding any permission of set A together with any
-- of set B in the same company is a conflict. Group-wide rules.
CREATE TABLE sod_rules (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code           text NOT NULL UNIQUE,
  name           text NOT NULL,
  risk           text NOT NULL,
  permissions_a  text[] NOT NULL,
  permissions_b  text[] NOT NULL,
  -- block: role grants creating the conflict are refused unless an
  -- exception is recorded; warn: allowed, reported.
  severity       text NOT NULL DEFAULT 'warn' CHECK (severity IN ('block', 'warn')),
  is_active      boolean NOT NULL DEFAULT true,
  updated_by     uuid REFERENCES users(id),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(permissions_a) > 0 AND cardinality(permissions_b) > 0)
);

-- Accepted conflicts, with the compensating control and an end date.
CREATE TABLE sod_exceptions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES companies(id),
  user_id              uuid NOT NULL REFERENCES users(id),
  rule_id              uuid NOT NULL REFERENCES sod_rules(id),
  reason               text NOT NULL,
  compensating_control text NOT NULL,
  expires_on           date NOT NULL,
  approved_by          uuid NOT NULL REFERENCES users(id),
  revoked_at           timestamptz,
  revoked_by           uuid REFERENCES users(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by <> user_id)
);

-- Periodic user access recertification.
CREATE TABLE access_reviews (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  title         text NOT NULL,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
  due_date      date NOT NULL,
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_by  uuid REFERENCES users(id),
  completed_at  timestamptz
);

CREATE TABLE access_review_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id      uuid NOT NULL REFERENCES access_reviews(id),
  user_id        uuid NOT NULL REFERENCES users(id),
  assignment_id  uuid NOT NULL,
  role_id        uuid NOT NULL REFERENCES roles(id),
  role_scope     text NOT NULL CHECK (role_scope IN ('company', 'group')),
  reviewer_id    uuid REFERENCES users(id),
  decision       text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'keep', 'revoke')),
  comment        text,
  decided_by     uuid REFERENCES users(id),
  decided_at     timestamptz,
  applied_at     timestamptz,
  UNIQUE (review_id, assignment_id)
);

-- Evidence that the scheduled controls ran (expiry alerts, PM generation,
-- approval reminders, SLA checks).
CREATE TABLE scheduled_job_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job          text NOT NULL,
  company_id   uuid REFERENCES companies(id),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  result       jsonb NOT NULL DEFAULT '{}',
  triggered_by uuid REFERENCES users(id)
);
CREATE INDEX scheduled_job_runs_idx ON scheduled_job_runs (job, started_at DESC);
