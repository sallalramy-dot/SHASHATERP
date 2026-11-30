import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { ChecklistItem, DB, Priority, WorkOrderKind } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { usersWithPermission } from '../../common/permission-users';
import { emitEvent } from '../../common/domain-events';
import { AuditService } from '../audit/audit.service';
import { LedgerService } from '../inventory/ledger.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PostingService } from '../finance/posting.service';
import { SequencesService } from '../organization/sequences.service';
import { HrSetupService } from '../hr/hr-setup.service';
import { addDays } from '../hr/uae-labour';
import { isDue, nextDueDate, nextDueMeter, reliability } from './schedule';

export interface EquipmentInput {
  code?: string;
  name?: string;
  category?: 'machine' | 'tool' | 'instrument' | 'vehicle' | 'facility' | 'it' | 'other';
  siteId?: string | null;
  location?: string | null;
  fixedAssetId?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  serialNo?: string | null;
  criticality?: 'A' | 'B' | 'C';
  requiresCalibration?: boolean;
  meterUnit?: string | null;
  commissionedOn?: string | null;
  mesResourceId?: string | null;
  notes?: string | null;
  status?: 'active' | 'retired';
}
const EQUIPMENT_COLUMNS: Record<keyof EquipmentInput, string> = {
  code: 'code',
  name: 'name',
  category: 'category',
  siteId: 'site_id',
  location: 'location',
  fixedAssetId: 'fixed_asset_id',
  manufacturer: 'manufacturer',
  model: 'model',
  serialNo: 'serial_no',
  criticality: 'criticality',
  requiresCalibration: 'requires_calibration',
  meterUnit: 'meter_unit',
  commissionedOn: 'commissioned_on',
  mesResourceId: 'mes_resource_id',
  notes: 'notes',
  status: 'status',
};

export interface PlanInput {
  equipmentId: string;
  title: string;
  kind: 'preventive' | 'calibration' | 'inspection';
  intervalDays?: number | null;
  intervalMeter?: string | null;
  scheduleBasis?: 'fixed' | 'floating';
  nextDue?: string | null;
  nextDueMeter?: string | null;
  leadDays?: number;
  checklist?: string[];
  assignedTo?: string | null;
  estimatedHours?: string | null;
  tolerance?: string | null;
  referenceStandard?: string | null;
  externalProvider?: string | null;
  isActive?: boolean;
}

export interface PartInput {
  productId: string;
  locationId: string;
  lotId?: string | null;
  serialId?: string | null;
  quantity: string;
  chargeable?: boolean;
}

const OPEN = ['open', 'in_progress', 'on_hold'] as const;

/**
 * Maintenance and calibration of SHASHAT's own equipment (machines, tools,
 * test instruments, vehicles).
 *
 * - Preventive and calibration plans run on a calendar interval (fixed or
 *   floating) and/or a meter; the scheduler opens a work order when a plan
 *   comes within its lead time (one open work order per plan).
 * - Anyone can raise a maintenance request; the maintenance team turns it
 *   into a corrective work order. Downtime is recorded and drives MTBF,
 *   MTTR and availability.
 * - Spare parts are issued from stock through the ledger and expensed to
 *   maintenance. Technician hours are recorded with a rate for cost
 *   reporting; they are not posted (salaries are already expensed).
 * - A failed calibration takes the instrument out of service (status
 *   out_of_calibration) until it passes again; an overdue calibration is
 *   flagged by the scheduler.
 */
@Injectable()
export class MaintenanceService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly ledger: LedgerService,
    private readonly posting: PostingService,
    private readonly notifications: NotificationsService,
    private readonly hr: HrSetupService,
  ) {}

  // -------------------------------------------------------------------------
  // Equipment
  // -------------------------------------------------------------------------

  async equipmentList(
    ctx: RequestContext,
    f: { status?: string; search?: string; category?: string },
  ) {
    let q = this.db
      .selectFrom('equipment as e')
      .leftJoin('sites as s', 's.id', 'e.site_id')
      .selectAll('e')
      .select([
        's.name as site_name',
        (eb) =>
          eb
            .selectFrom('work_orders as w')
            .select(sql<string>`count(*)`.as('n'))
            .whereRef('w.equipment_id', '=', 'e.id')
            .where('w.status', 'in', [...OPEN])
            .as('open_work_orders'),
      ])
      .where('e.company_id', '=', ctx.companyId!)
      .orderBy('e.code');
    if (f.status) q = q.where('e.status', '=', f.status as never);
    if (f.category) q = q.where('e.category', '=', f.category as never);
    if (f.search)
      q = q.where((eb) =>
        eb.or([
          eb('e.code', 'ilike', `%${f.search}%`),
          eb('e.name', 'ilike', `%${f.search}%`),
          eb('e.serial_no', 'ilike', `%${f.search}%`),
        ]),
      );
    return q.execute();
  }

  async equipment(ctx: RequestContext, id: string) {
    const e = await this.findEquipment(this.db, ctx.companyId!, id);
    const [plans, workOrders, calibrations] = await Promise.all([
      this.db
        .selectFrom('maintenance_plans')
        .selectAll()
        .where('equipment_id', '=', id)
        .orderBy('next_due')
        .execute(),
      this.db
        .selectFrom('work_orders')
        .selectAll()
        .where('equipment_id', '=', id)
        .orderBy('created_at', 'desc')
        .limit(50)
        .execute(),
      this.db
        .selectFrom('calibration_records')
        .selectAll()
        .where('equipment_id', '=', id)
        .orderBy('calibrated_on', 'desc')
        .execute(),
    ]);
    return { ...e, plans, work_orders: workOrders, calibrations };
  }

  async createEquipment(
    ctx: RequestContext,
    input: EquipmentInput & { code: string; name: string; category: string },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const clash = await trx
        .selectFrom('equipment')
        .select('id')
        .where('company_id', '=', companyId)
        .where('code', '=', input.code)
        .executeTakeFirst();
      if (clash) throw new ConflictException(`Equipment ${input.code} already exists`);
      await this.checkRefs(trx, companyId, input);
      const row = await trx
        .insertInto('equipment')
        .values({ ...(this.columns(input) as object), company_id: companyId } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'equipment.created',
        entityType: 'equipment',
        entityId: row.id,
        after: row,
      });
      return row;
    });
  }

  async updateEquipment(ctx: RequestContext, id: string, input: EquipmentInput) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const before = await this.findEquipment(trx, companyId, id, true);
      await this.checkRefs(trx, companyId, input);
      const set = this.columns(input);
      if (input.status === 'active' && before.status !== 'active')
        throw new ConflictException(
          'Equipment returns to service by completing its work order or calibration',
        );
      const row = await trx
        .updateTable('equipment')
        .set({ ...(set as object), updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'equipment.updated',
        entityType: 'equipment',
        entityId: id,
        before,
        after: row,
      });
      return row;
    });
  }

  /** Record a meter reading (hours, km, cycles) and open any usage-based work that is now due. */
  async meter(ctx: RequestContext, id: string, reading: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const e = await this.findEquipment(trx, companyId, id, true);
      if (e.meter_reading !== null && new Decimal(reading).lt(e.meter_reading))
        throw new UnprocessableEntityException(
          `The reading is below the last one (${e.meter_reading})`,
        );
      await trx
        .updateTable('equipment')
        .set({ meter_reading: reading, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'equipment.meter_recorded',
        entityType: 'equipment',
        entityId: id,
        before: { meter_reading: e.meter_reading },
        after: { meter_reading: reading },
      });
    });
    await this.generatePreventive(ctx, { equipmentId: id });
    return this.equipment(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Plans
  // -------------------------------------------------------------------------

  async plans(ctx: RequestContext, f: { equipmentId?: string; dueBefore?: string }) {
    let q = this.db
      .selectFrom('maintenance_plans as p')
      .innerJoin('equipment as e', 'e.id', 'p.equipment_id')
      .selectAll('p')
      .select([
        'e.code as equipment_code',
        'e.name as equipment_name',
        'e.meter_reading',
        'e.meter_unit',
      ])
      .where('p.company_id', '=', ctx.companyId!)
      .orderBy('p.next_due');
    if (f.equipmentId) q = q.where('p.equipment_id', '=', f.equipmentId);
    if (f.dueBefore) q = q.where('p.next_due', '<=', f.dueBefore);
    return q.execute();
  }

  async savePlan(ctx: RequestContext, id: string | null, input: PlanInput) {
    const companyId = ctx.companyId!;
    if (!input.intervalDays && !input.intervalMeter)
      throw new UnprocessableEntityException('Give an interval in days or on the meter');
    return this.db.transaction().execute(async (trx) => {
      const e = await this.findEquipment(trx, companyId, input.equipmentId);
      if (input.intervalMeter && !e.meter_unit)
        throw new UnprocessableEntityException(`${e.code} has no meter`);
      if (input.kind === 'calibration' && !e.requires_calibration)
        await trx
          .updateTable('equipment')
          .set({ requires_calibration: true })
          .where('id', '=', e.id)
          .execute();
      const values = {
        equipment_id: input.equipmentId,
        title: input.title,
        kind: input.kind,
        interval_days: input.intervalDays ?? null,
        interval_meter: input.intervalMeter ?? null,
        schedule_basis: input.scheduleBasis ?? 'fixed',
        next_due:
          input.nextDue ??
          (input.intervalDays
            ? addDays(await this.posting.today(trx, companyId), input.intervalDays)
            : null),
        next_due_meter:
          input.nextDueMeter ??
          (input.intervalMeter
            ? (nextDueMeter(
                Number(input.intervalMeter),
                Number(e.meter_reading ?? 0),
              )?.toString() ?? null)
            : null),
        lead_days: input.leadDays ?? 7,
        checklist: JSON.stringify((input.checklist ?? []).map((item) => ({ item }))),
        assigned_to: input.assignedTo ?? null,
        estimated_hours: input.estimatedHours ?? null,
        tolerance: input.tolerance ?? null,
        reference_standard: input.referenceStandard ?? null,
        external_provider: input.externalProvider ?? null,
        is_active: input.isActive ?? true,
      };
      let row;
      if (id) {
        const before = await trx
          .selectFrom('maintenance_plans')
          .selectAll()
          .where('id', '=', id)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!before) throw new NotFoundException('Plan not found');
        row = await trx
          .updateTable('maintenance_plans')
          .set({ ...values, updated_at: new Date() })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'maintenance_plan.updated',
          entityType: 'maintenance_plan',
          entityId: id,
          before,
          after: row,
        });
      } else {
        row = await trx
          .insertInto('maintenance_plans')
          .values({ ...values, company_id: companyId })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'maintenance_plan.created',
          entityType: 'maintenance_plan',
          entityId: row.id,
          after: row,
        });
      }
      return row;
    });
  }

  /**
   * Open work orders for every active plan that is due (within its lead
   * time, or its meter reached) and has no open work order. Run by the
   * scheduler daily and on demand.
   */
  async generatePreventive(ctx: RequestContext, f: { equipmentId?: string; asOf?: string } = {}) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const today = f.asOf ?? (await this.posting.today(trx, companyId));
      let q = trx
        .selectFrom('maintenance_plans as p')
        .innerJoin('equipment as e', 'e.id', 'p.equipment_id')
        .selectAll('p')
        .select(['e.meter_reading', 'e.code as equipment_code', 'e.status as equipment_status'])
        .where('p.company_id', '=', companyId)
        .where('p.is_active', '=', true)
        .where('e.status', '!=', 'retired')
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('work_orders as w')
                .select(sql.lit(1).as('one'))
                .whereRef('w.plan_id', '=', 'p.id')
                .where('w.status', 'in', [...OPEN]),
            ),
          ),
        );
      if (f.equipmentId) q = q.where('p.equipment_id', '=', f.equipmentId);
      const plans = await q.forUpdate().execute();
      const created: { number: string; plan_id: string }[] = [];
      for (const p of plans) {
        if (!isDue(p, today, p.meter_reading)) continue;
        const number = await this.sequences.next(trx, companyId, 'work_order');
        const wo = await trx
          .insertInto('work_orders')
          .values({
            company_id: companyId,
            number,
            equipment_id: p.equipment_id,
            plan_id: p.id,
            kind: p.kind as WorkOrderKind,
            priority: 'normal',
            title: p.title,
            assigned_to: p.assigned_to,
            due_date: p.next_due ?? today,
            checklist: JSON.stringify(p.checklist),
            created_by: ctx.user?.id ?? null,
          })
          .returning(['id', 'number'])
          .executeTakeFirstOrThrow();
        created.push({ number: wo.number, plan_id: p.id });
        await this.audit.record(trx, ctx, {
          action: 'work_order.generated',
          entityType: 'work_order',
          entityId: wo.id,
          after: { number, plan: p.title, equipment: p.equipment_code, due: p.next_due },
        });
        if (p.assigned_to)
          await this.notifications.notify(trx, {
            userIds: [p.assigned_to],
            companyId,
            type: 'maintenance.work_order_due',
            title: `${number}: ${p.title} (${p.equipment_code}) due ${p.next_due ?? 'now'}`,
            link: `/maintenance/work-orders/${wo.id}`,
          });
      }
      return { created };
    });
  }

  // -------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------

  async requests(ctx: RequestContext, f: { status?: string }) {
    let q = this.db
      .selectFrom('maintenance_requests as r')
      .innerJoin('equipment as e', 'e.id', 'r.equipment_id')
      .leftJoin('users as u', 'u.id', 'r.reported_by')
      .selectAll('r')
      .select([
        'e.code as equipment_code',
        'e.name as equipment_name',
        'u.display_name as reported_by_name',
      ])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.created_at', 'desc');
    if (f.status) q = q.where('r.status', '=', f.status as never);
    return q.execute();
  }

  /** Report a fault. Anyone with maintenance.request; a machine-down report marks the equipment down. */
  async createRequest(
    ctx: RequestContext,
    input: { equipmentId: string; description: string; priority?: Priority; machineDown?: boolean },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      await this.hr.ensure(trx, companyId);
      const e = await this.findEquipment(trx, companyId, input.equipmentId, true);
      if (e.status === 'retired') throw new ConflictException(`${e.code} is retired`);
      const number = await this.sequences.next(trx, companyId, 'maintenance_request');
      const row = await trx
        .insertInto('maintenance_requests')
        .values({
          company_id: companyId,
          number,
          equipment_id: e.id,
          description: input.description,
          priority: input.machineDown ? 'urgent' : (input.priority ?? 'normal'),
          machine_down: !!input.machineDown,
          reported_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (input.machineDown)
        await trx
          .updateTable('equipment')
          .set({ status: 'down', updated_at: new Date() })
          .where('id', '=', e.id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'maintenance_request.created',
        entityType: 'maintenance_request',
        entityId: row.id,
        after: row,
      });
      await this.notifications.notify(trx, {
        userIds: await usersWithPermission(trx, companyId, 'maintenance.manage'),
        companyId,
        type: 'maintenance.request',
        title: `${number}: ${e.code} ${input.machineDown ? 'is DOWN' : 'fault reported'}`,
        body: input.description,
        link: '/maintenance',
      });
      return row;
    });
  }

  async convertRequest(
    ctx: RequestContext,
    id: string,
    input: { assignedTo?: string | null; dueDate?: string | null; title?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const woId = await this.db.transaction().execute(async (trx) => {
      const r = await trx
        .selectFrom('maintenance_requests')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw new NotFoundException('Request not found');
      if (r.status !== 'open') throw new ConflictException(`The request is ${r.status}`);
      const number = await this.sequences.next(trx, companyId, 'work_order');
      const wo = await trx
        .insertInto('work_orders')
        .values({
          company_id: companyId,
          number,
          equipment_id: r.equipment_id,
          request_id: r.id,
          kind: 'corrective',
          priority: r.priority,
          title: input.title ?? r.description.slice(0, 120),
          description: r.description,
          assigned_to: input.assignedTo ?? null,
          due_date: input.dueDate ?? null,
          downtime_start: r.machine_down ? r.created_at : null,
          created_by: ctx.user!.id,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('maintenance_requests')
        .set({ status: 'converted', work_order_id: wo.id })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'maintenance_request.converted',
        entityType: 'maintenance_request',
        entityId: id,
        after: { work_order: number },
      });
      if (input.assignedTo)
        await this.notifications.notify(trx, {
          userIds: [input.assignedTo],
          companyId,
          type: 'maintenance.work_order_assigned',
          title: `${number} assigned to you`,
          link: `/maintenance/work-orders/${wo.id}`,
        });
      return wo.id;
    });
    return this.workOrder(ctx, woId);
  }

  async rejectRequest(ctx: RequestContext, id: string, reason: string) {
    await this.db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('maintenance_requests')
        .set({ status: 'rejected', reject_reason: reason })
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .where('status', '=', 'open')
        .returning(['equipment_id', 'machine_down'])
        .executeTakeFirst();
      if (!r) throw new ConflictException('Only an open request can be rejected');
      await this.audit.record(trx, ctx, {
        action: 'maintenance_request.rejected',
        entityType: 'maintenance_request',
        entityId: id,
        after: { reason },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Work orders
  // -------------------------------------------------------------------------

  async workOrders(
    ctx: RequestContext,
    f: { status?: string; equipmentId?: string; assignedTo?: string; open?: boolean },
  ) {
    let q = this.db
      .selectFrom('work_orders as w')
      .innerJoin('equipment as e', 'e.id', 'w.equipment_id')
      .leftJoin('users as u', 'u.id', 'w.assigned_to')
      .selectAll('w')
      .select([
        'e.code as equipment_code',
        'e.name as equipment_name',
        'u.display_name as assigned_to_name',
      ])
      .where('w.company_id', '=', ctx.companyId!)
      .orderBy('w.due_date')
      .orderBy('w.created_at', 'desc');
    if (f.status) q = q.where('w.status', '=', f.status as never);
    if (f.open) q = q.where('w.status', 'in', [...OPEN]);
    if (f.equipmentId) q = q.where('w.equipment_id', '=', f.equipmentId);
    if (f.assignedTo) q = q.where('w.assigned_to', '=', f.assignedTo);
    return q.execute();
  }

  async workOrder(ctx: RequestContext, id: string) {
    const w = await this.findWo(this.db, ctx.companyId!, id);
    const [labour, parts, equipment] = await Promise.all([
      this.db
        .selectFrom('work_order_labour as l')
        .leftJoin('users as u', 'u.id', 'l.user_id')
        .selectAll('l')
        .select('u.display_name')
        .where('l.work_order_id', '=', id)
        .orderBy('l.work_date')
        .execute(),
      this.parts('work_order', id),
      this.db
        .selectFrom('equipment')
        .select(['code', 'name', 'status', 'meter_unit', 'meter_reading'])
        .where('id', '=', w.equipment_id)
        .executeTakeFirst(),
    ]);
    return { ...w, equipment, labour, parts };
  }

  async createWorkOrder(
    ctx: RequestContext,
    input: {
      equipmentId: string;
      kind: WorkOrderKind;
      title: string;
      description?: string | null;
      priority?: Priority;
      assignedTo?: string | null;
      dueDate?: string | null;
      checklist?: string[];
      machineDown?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      await this.hr.ensure(trx, companyId);
      const e = await this.findEquipment(trx, companyId, input.equipmentId, true);
      if (e.status === 'retired') throw new ConflictException(`${e.code} is retired`);
      const number = await this.sequences.next(trx, companyId, 'work_order');
      const wo = await trx
        .insertInto('work_orders')
        .values({
          company_id: companyId,
          number,
          equipment_id: e.id,
          kind: input.kind,
          title: input.title,
          description: input.description ?? null,
          priority: input.priority ?? 'normal',
          assigned_to: input.assignedTo ?? null,
          due_date: input.dueDate ?? null,
          checklist: JSON.stringify((input.checklist ?? []).map((item) => ({ item }))),
          downtime_start: input.machineDown ? new Date() : null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (input.machineDown)
        await trx
          .updateTable('equipment')
          .set({ status: 'down', updated_at: new Date() })
          .where('id', '=', e.id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'work_order.created',
        entityType: 'work_order',
        entityId: wo.id,
        after: { number, ...input },
      });
      return wo.id;
    });
    return this.workOrder(ctx, id);
  }

  /** Progress: status changes, checklist, findings. Technicians work their own; managers any. */
  async updateWorkOrder(
    ctx: RequestContext,
    id: string,
    input: {
      status?: 'open' | 'in_progress' | 'on_hold';
      assignedTo?: string | null;
      dueDate?: string | null;
      priority?: Priority;
      checklist?: ChecklistItem[];
      failureCode?: string | null;
      cause?: string | null;
      remedy?: string | null;
      downtimeStart?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const w = await this.lockWo(trx, companyId, id);
      this.assertWorker(ctx, w);
      if (!OPEN.includes(w.status as (typeof OPEN)[number]))
        throw new ConflictException(`${w.number} is ${w.status}`);
      if (
        (input.assignedTo !== undefined || input.priority || input.dueDate !== undefined) &&
        !ctx.permissions?.has('maintenance.manage')
      )
        throw new ForbiddenException('Only the maintenance manager reassigns or reschedules work');
      const set: Record<string, unknown> = { updated_at: new Date() };
      if (input.status) {
        set.status = input.status;
        if (input.status === 'in_progress' && !w.started_at) set.started_at = new Date();
      }
      if (input.assignedTo !== undefined) set.assigned_to = input.assignedTo;
      if (input.dueDate !== undefined) set.due_date = input.dueDate;
      if (input.priority) set.priority = input.priority;
      if (input.checklist) set.checklist = JSON.stringify(input.checklist);
      if (input.failureCode !== undefined) set.failure_code = input.failureCode;
      if (input.cause !== undefined) set.cause = input.cause;
      if (input.remedy !== undefined) set.remedy = input.remedy;
      if (input.downtimeStart !== undefined)
        set.downtime_start = input.downtimeStart ? new Date(input.downtimeStart) : null;
      await trx.updateTable('work_orders').set(set).where('id', '=', id).execute();
      await this.audit.record(trx, ctx, {
        action: 'work_order.updated',
        entityType: 'work_order',
        entityId: id,
        after: input,
      });
    });
    return this.workOrder(ctx, id);
  }

  async addLabour(
    ctx: RequestContext,
    id: string,
    input: {
      userId?: string | null;
      workDate: string;
      hours: string;
      rate?: string | null;
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const w = await this.lockWo(trx, companyId, id);
      this.assertWorker(ctx, w);
      if (!OPEN.includes(w.status as (typeof OPEN)[number]))
        throw new ConflictException(`${w.number} is ${w.status}`);
      const userId = input.userId ?? ctx.user!.id;
      if (userId !== ctx.user!.id && !ctx.permissions?.has('maintenance.manage'))
        throw new ForbiddenException('You can only book your own hours');
      const rate = new Decimal(input.rate ?? (await this.labourRate(trx, companyId, userId)));
      const cost = rate.times(input.hours).toDecimalPlaces(2);
      await trx
        .insertInto('work_order_labour')
        .values({
          work_order_id: id,
          user_id: userId,
          work_date: input.workDate,
          hours: input.hours,
          rate: rate.toFixed(2),
          cost: cost.toFixed(2),
          notes: input.notes ?? null,
        })
        .execute();
      await trx
        .updateTable('work_orders')
        .set({
          labour_hours: sql`labour_hours + ${input.hours}::numeric`,
          labour_cost: sql`labour_cost + ${cost.toFixed(2)}::numeric`,
          status: w.status === 'open' ? 'in_progress' : w.status,
          started_at: w.started_at ?? new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'work_order.labour_added',
        entityType: 'work_order',
        entityId: id,
        after: { ...input, user_id: userId, cost: cost.toFixed(2) },
      });
    });
    return this.workOrder(ctx, id);
  }

  /**
   * Hourly cost of a technician: the employee's basic + allowances / (30 ×
   * hours per day), when the user is linked to an employee; else 0.
   */
  private async labourRate(executor: Kysely<DB>, companyId: string, userId: string) {
    const e = await executor
      .selectFrom('employees')
      .select(['basic_salary', 'housing_allowance', 'transport_allowance', 'other_allowance'])
      .where('company_id', '=', companyId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (!e) return '0';
    const s = await this.hr.settings(executor, companyId);
    return new Decimal(e.basic_salary)
      .plus(e.housing_allowance)
      .plus(e.transport_allowance)
      .plus(e.other_allowance)
      .div(new Decimal(s.daily_rate_divisor).times(s.hours_per_day))
      .toDecimalPlaces(2)
      .toString();
  }

  async addParts(ctx: RequestContext, id: string, parts: PartInput[]) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const w = await this.lockWo(trx, companyId, id);
      this.assertWorker(ctx, w);
      if (!OPEN.includes(w.status as (typeof OPEN)[number]))
        throw new ConflictException(`${w.number} is ${w.status}`);
      const total = await this.issueParts(
        trx,
        ctx,
        {
          sourceType: 'work_order',
          sourceId: id,
          sourceNumber: w.number,
          expenseKey: 'maintenance_expense',
        },
        parts,
      );
      await trx
        .updateTable('work_orders')
        .set({ parts_cost: sql`parts_cost + ${total.toFixed(2)}::numeric`, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
    });
    return this.workOrder(ctx, id);
  }

  /** Issue spare parts from stock (shared with service tickets and RMA repairs). */
  async issueParts(
    trx: Kysely<DB>,
    ctx: RequestContext,
    source: {
      sourceType: 'work_order' | 'service_ticket' | 'rma';
      sourceId: string;
      sourceNumber: string;
      expenseKey: 'maintenance_expense' | 'warranty_expense' | 'cogs';
      chargeableKey?: 'cogs';
    },
    parts: PartInput[],
  ) {
    const companyId = ctx.companyId!;
    let total = new Decimal(0);
    for (const p of parts) {
      const [move] = await this.ledger.post(trx, ctx, [
        {
          moveType: 'issue',
          productId: p.productId,
          lotId: p.lotId ?? null,
          serialId: p.serialId ?? null,
          fromLocationId: p.locationId,
          toLocationId: null,
          quantity: p.quantity,
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          sourceNumber: source.sourceNumber,
          reason: `Spare parts for ${source.sourceNumber}`,
          expenseKey: p.chargeable ? (source.chargeableKey ?? 'cogs') : source.expenseKey,
        },
      ]);
      total = total.plus(move.value);
      await trx
        .insertInto('parts_consumption')
        .values({
          company_id: companyId,
          source_type: source.sourceType,
          source_id: source.sourceId,
          product_id: p.productId,
          location_id: p.locationId,
          lot_id: p.lotId ?? null,
          serial_id: p.serialId ?? null,
          quantity: p.quantity,
          unit_cost: move.unit_cost,
          value: move.value,
          chargeable: !!p.chargeable,
          stock_move_id: move.id,
          created_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: `${source.sourceType}.parts_issued`,
        entityType: source.sourceType,
        entityId: source.sourceId,
        after: { ...p, value: move.value },
      });
    }
    return total;
  }

  async parts(sourceType: 'work_order' | 'service_ticket' | 'rma', sourceId: string) {
    return this.db
      .selectFrom('parts_consumption as c')
      .innerJoin('products as p', 'p.id', 'c.product_id')
      .leftJoin('serials as s', 's.id', 'c.serial_id')
      .selectAll('c')
      .select(['p.sku', 'p.name as product_name', 's.serial_no'])
      .where('c.source_type', '=', sourceType)
      .where('c.source_id', '=', sourceId)
      .orderBy('c.created_at')
      .execute();
  }

  /**
   * Complete the work: closes downtime, returns the equipment to service,
   * rolls the plan forward (date and meter) and, for calibration work,
   * records the certificate.
   */
  async complete(
    ctx: RequestContext,
    id: string,
    input: {
      completionNotes?: string | null;
      meterReading?: string | null;
      downtimeEnd?: string | null;
      completedOn?: string | null;
      calibration?: CalibrationInput | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const w = await this.lockWo(trx, companyId, id);
      this.assertWorker(ctx, w);
      if (!OPEN.includes(w.status as (typeof OPEN)[number]))
        throw new ConflictException(`${w.number} is ${w.status}`);
      const checklist = (w.checklist as ChecklistItem[]) ?? [];
      const open = checklist.filter((c) => !c.done);
      if (open.length)
        throw new UnprocessableEntityException(
          `Tick off the checklist first: ${open.map((c) => c.item).join(', ')}`,
        );
      if (w.kind === 'calibration' && !input.calibration)
        throw new UnprocessableEntityException('Record the calibration result');
      if (w.kind === 'corrective' && !w.remedy && !input.completionNotes)
        throw new UnprocessableEntityException('Say what was done to fix it');
      const now = new Date();
      const today = input.completedOn ?? (await this.posting.today(trx, companyId));
      const downtimeEnd = w.downtime_start
        ? input.downtimeEnd
          ? new Date(input.downtimeEnd)
          : now
        : null;
      const downtime =
        w.downtime_start && downtimeEnd
          ? Math.max(0, (downtimeEnd.getTime() - new Date(w.downtime_start).getTime()) / 3_600_000)
          : 0;
      await trx
        .updateTable('work_orders')
        .set({
          status: 'completed',
          completed_at: now,
          started_at: w.started_at ?? now,
          downtime_end: downtimeEnd,
          downtime_hours: downtime.toFixed(2),
          completion_notes: input.completionNotes ?? null,
          meter_reading: input.meterReading ?? null,
          updated_at: now,
        })
        .where('id', '=', id)
        .execute();
      const e = await this.findEquipment(trx, companyId, w.equipment_id, true);
      if (input.meterReading)
        await trx
          .updateTable('equipment')
          .set({ meter_reading: input.meterReading })
          .where('id', '=', e.id)
          .execute();
      if (w.kind === 'calibration')
        await this.recordCalibration(trx, ctx, e.id, { ...input.calibration!, workOrderId: id });
      else if (e.status === 'down') {
        const otherDown = await trx
          .selectFrom('work_orders')
          .select('id')
          .where('equipment_id', '=', e.id)
          .where('id', '!=', id)
          .where('status', 'in', [...OPEN])
          .where('downtime_start', 'is not', null)
          .executeTakeFirst();
        if (!otherDown)
          await trx
            .updateTable('equipment')
            .set({ status: 'active', updated_at: now })
            .where('id', '=', e.id)
            .execute();
      }
      if (w.plan_id) {
        const plan = await trx
          .selectFrom('maintenance_plans')
          .selectAll()
          .where('id', '=', w.plan_id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const reading = input.meterReading ?? e.meter_reading;
        await trx
          .updateTable('maintenance_plans')
          .set({
            last_done: today,
            next_due: nextDueDate(plan, today),
            next_due_meter: plan.interval_meter
              ? (nextDueMeter(
                  Number(plan.interval_meter),
                  reading === null ? null : Number(reading),
                )?.toString() ?? null)
              : null,
            updated_at: now,
          })
          .where('id', '=', plan.id)
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action: 'work_order.completed',
        entityType: 'work_order',
        entityId: id,
        after: { downtime_hours: downtime.toFixed(2), notes: input.completionNotes ?? null },
      });
      await emitEvent(trx, {
        companyId,
        type: 'work_order.completed',
        aggregateType: 'work_order',
        aggregateId: id,
        payload: {
          number: w.number,
          equipment_id: w.equipment_id,
          mes_resource_id: e.mes_resource_id,
          downtime_hours: downtime,
        },
      });
    });
    return this.workOrder(ctx, id);
  }

  /** The manager reviews completed work and closes it (no further bookings). */
  async close(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const w = await this.lockWo(trx, ctx.companyId!, id);
      if (w.status !== 'completed')
        throw new ConflictException('Only completed work can be closed');
      await trx
        .updateTable('work_orders')
        .set({ status: 'closed', closed_by: ctx.user!.id, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'work_order.closed',
        entityType: 'work_order',
        entityId: id,
      });
    });
    return this.workOrder(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string, reason: string) {
    await this.db.transaction().execute(async (trx) => {
      const w = await this.lockWo(trx, ctx.companyId!, id);
      if (!OPEN.includes(w.status as (typeof OPEN)[number]))
        throw new ConflictException(`${w.number} is ${w.status}`);
      const parts = await trx
        .selectFrom('parts_consumption')
        .select('id')
        .where('source_type', '=', 'work_order')
        .where('source_id', '=', id)
        .executeTakeFirst();
      if (parts)
        throw new ConflictException('Parts were issued to this work order; complete it instead');
      await trx
        .updateTable('work_orders')
        .set({ status: 'cancelled', completion_notes: reason, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'work_order.cancelled',
        entityType: 'work_order',
        entityId: id,
        after: { reason },
      });
    });
    return this.workOrder(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Calibration
  // -------------------------------------------------------------------------

  async addCalibration(ctx: RequestContext, equipmentId: string, input: CalibrationInput) {
    await this.db.transaction().execute(async (trx) => {
      await this.findEquipment(trx, ctx.companyId!, equipmentId, true);
      await this.recordCalibration(trx, ctx, equipmentId, input);
    });
    return this.equipment(ctx, equipmentId);
  }

  private async recordCalibration(
    trx: Kysely<DB>,
    ctx: RequestContext,
    equipmentId: string,
    input: CalibrationInput & { workOrderId?: string },
  ) {
    const companyId = ctx.companyId!;
    const plan = await trx
      .selectFrom('maintenance_plans')
      .select(['interval_days'])
      .where('equipment_id', '=', equipmentId)
      .where('kind', '=', 'calibration')
      .where('is_active', '=', true)
      .executeTakeFirst();
    const validUntil =
      input.result === 'fail'
        ? null
        : (input.validUntil ??
          (plan?.interval_days
            ? addDays(input.calibratedOn, plan.interval_days)
            : addDays(input.calibratedOn, 365)));
    const row = await trx
      .insertInto('calibration_records')
      .values({
        company_id: companyId,
        equipment_id: equipmentId,
        work_order_id: input.workOrderId ?? null,
        calibrated_on: input.calibratedOn,
        valid_until: validUntil,
        result: input.result,
        certificate_no: input.certificateNo ?? null,
        performed_by: input.performedBy ?? null,
        reference_standard: input.referenceStandard ?? null,
        as_found: input.asFound ?? null,
        as_left: input.asLeft ?? null,
        document_id: input.documentId ?? null,
        notes: input.notes ?? null,
        created_by: ctx.user!.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('equipment')
      .set({
        status: input.result === 'fail' ? 'out_of_calibration' : 'active',
        last_calibrated: input.calibratedOn,
        calibration_due: validUntil,
        requires_calibration: true,
        updated_at: new Date(),
      })
      .where('id', '=', equipmentId)
      .execute();
    await this.audit.record(trx, ctx, {
      action: input.result === 'fail' ? 'equipment.calibration_failed' : 'equipment.calibrated',
      entityType: 'equipment',
      entityId: equipmentId,
      after: row,
    });
    if (input.result === 'fail')
      await this.notifications.notify(trx, {
        userIds: await usersWithPermission(trx, companyId, 'maintenance.manage'),
        companyId,
        type: 'maintenance.calibration_failed',
        title: 'An instrument failed calibration and is out of service',
        body: input.asFound ?? undefined,
        link: `/maintenance/equipment/${equipmentId}`,
      });
    return row;
  }

  /** Instruments whose calibration has lapsed: flagged out of calibration (scheduler). */
  async flagOverdueCalibration(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const today = await this.posting.today(trx, companyId);
      const rows = await trx
        .updateTable('equipment')
        .set({ status: 'out_of_calibration', updated_at: new Date() })
        .where('company_id', '=', companyId)
        .where('requires_calibration', '=', true)
        .where('status', '=', 'active')
        .where('calibration_due', '<', today)
        .returning(['id', 'code', 'calibration_due'])
        .execute();
      for (const r of rows)
        await this.audit.record(trx, ctx, {
          action: 'equipment.calibration_lapsed',
          entityType: 'equipment',
          entityId: r.id,
          after: r,
        });
      if (rows.length)
        await this.notifications.notify(trx, {
          userIds: await usersWithPermission(trx, companyId, 'maintenance.manage'),
          companyId,
          type: 'maintenance.calibration_lapsed',
          title: `${rows.length} instrument(s) out of calibration: ${rows.map((r) => r.code).join(', ')}`,
          link: '/maintenance',
        });
      return { flagged: rows.map((r) => r.code) };
    });
  }

  // -------------------------------------------------------------------------
  // Reports
  // -------------------------------------------------------------------------

  /** MTBF, MTTR, availability, preventive compliance and cost per equipment. */
  async reliabilityReport(ctx: RequestContext, from: string, to: string) {
    const companyId = ctx.companyId!;
    const hours =
      (new Date(`${to}T23:59:59Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 3_600_000;
    const equipment = await this.db
      .selectFrom('equipment')
      .select(['id', 'code', 'name', 'criticality', 'status'])
      .where('company_id', '=', companyId)
      .where('status', '!=', 'retired')
      .orderBy('code')
      .execute();
    const wos = await this.db
      .selectFrom('work_orders')
      .select([
        'equipment_id',
        'kind',
        'status',
        'downtime_hours',
        'due_date',
        'completed_at',
        'labour_cost',
        'parts_cost',
      ])
      .where('company_id', '=', companyId)
      .where('status', '!=', 'cancelled')
      .where((eb) =>
        eb.or([
          eb.and([
            eb('completed_at', '>=', new Date(`${from}T00:00:00+04:00`)),
            eb('completed_at', '<=', new Date(`${to}T23:59:59+04:00`)),
          ]),
          eb.and([eb('due_date', '>=', from), eb('due_date', '<=', to)]),
        ]),
      )
      .execute();
    const gst = (d: Date | null) =>
      d ? new Date(d.getTime() + 4 * 3_600_000).toISOString().slice(0, 10) : null;
    return equipment.map((e) => {
      const mine = wos.filter((w) => w.equipment_id === e.id);
      const r = reliability(
        hours,
        mine
          .filter((w) => w.kind === 'corrective' && w.completed_at)
          .map((w) => ({ downtime_hours: Number(w.downtime_hours) })),
        mine
          .filter((w) => w.kind !== 'corrective' && w.due_date && w.due_date <= to)
          .map((w) => ({ due_date: w.due_date, completed_on: gst(w.completed_at) })),
      );
      const cost = mine.reduce((s, w) => s.plus(w.labour_cost).plus(w.parts_cost), new Decimal(0));
      return { ...e, ...r, maintenance_cost: cost.toFixed(2) };
    });
  }

  // -------------------------------------------------------------------------

  private columns(input: EquipmentInput) {
    const out: Record<string, unknown> = {};
    for (const [k, col] of Object.entries(EQUIPMENT_COLUMNS)) {
      const v = input[k as keyof EquipmentInput];
      if (v !== undefined) out[col] = v;
    }
    return out;
  }

  private async checkRefs(trx: Kysely<DB>, companyId: string, input: EquipmentInput) {
    if (input.siteId) {
      const s = await trx
        .selectFrom('sites')
        .select('id')
        .where('id', '=', input.siteId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!s) throw new UnprocessableEntityException('Unknown site');
    }
    if (input.fixedAssetId) {
      const a = await trx
        .selectFrom('fixed_assets')
        .select('id')
        .where('id', '=', input.fixedAssetId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!a) throw new UnprocessableEntityException('Unknown fixed asset');
    }
  }

  private assertWorker(ctx: RequestContext, w: { assigned_to: string | null; number: string }) {
    if (ctx.permissions?.has('maintenance.manage')) return;
    if (w.assigned_to !== ctx.user!.id)
      throw new ForbiddenException(`${w.number} is not assigned to you`);
  }

  private async findEquipment(executor: Kysely<DB>, companyId: string, id: string, lock = false) {
    let q = executor
      .selectFrom('equipment')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId);
    if (lock) q = q.forUpdate();
    const e = await q.executeTakeFirst();
    if (!e) throw new NotFoundException('Equipment not found');
    return e;
  }

  private async findWo(executor: Kysely<DB>, companyId: string, id: string) {
    const w = await executor
      .selectFrom('work_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!w) throw new NotFoundException('Work order not found');
    return w;
  }

  private async lockWo(trx: Kysely<DB>, companyId: string, id: string) {
    const w = await trx
      .selectFrom('work_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!w) throw new NotFoundException('Work order not found');
    return w;
  }
}

export interface CalibrationInput {
  calibratedOn: string;
  validUntil?: string | null;
  result: 'pass' | 'adjusted' | 'fail';
  certificateNo?: string | null;
  performedBy?: string | null;
  referenceStandard?: string | null;
  asFound?: string | null;
  asLeft?: string | null;
  documentId?: string | null;
  notes?: string | null;
}
