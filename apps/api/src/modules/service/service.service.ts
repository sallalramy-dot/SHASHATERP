import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { Coverage, DB, SlaTargets, TicketPriority, TicketStatus } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid } from '../../common/columns';
import { emitEvent } from '../../common/domain-events';
import { usersWithPermission } from '../../common/permission-users';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { InvoicesService } from '../finance/invoices.service';
import { PostingService } from '../finance/posting.service';
import { HrSetupService } from '../hr/hr-setup.service';
import { LedgerService } from '../inventory/ledger.service';
import { MaintenanceService, type PartInput } from '../maintenance/maintenance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SequencesService } from '../organization/sequences.service';
import { ProjectsService } from '../projects/projects.service';
import { addMonths, coverageOn, slaDueDates } from './sla';

const OPEN_TICKET: TicketStatus[] = [
  'new',
  'assigned',
  'in_progress',
  'waiting_customer',
  'waiting_parts',
];
const FREE: Coverage[] = ['warranty', 'extended_warranty', 'goodwill'];
const gstDate = (d: Date) => new Date(d.getTime() + 4 * 3_600_000).toISOString().slice(0, 10);

/** Starter SLA and warranty (QT-571 terms: 24 months). Editable under service settings. */
const STARTER_SLA = {
  code: 'STD',
  name: 'Standard support',
  targets: {
    P1: { response: 4, resolution: 24 },
    P2: { response: 8, resolution: 48 },
    P3: { response: 24, resolution: 120 },
    P4: { response: 48, resolution: 240 },
  } as SlaTargets,
};
const STARTER_WARRANTY = { code: 'STD24', name: 'Standard warranty, 24 months', months: 24 };

/**
 * After-sales service: the installed base (what was delivered to whom, with
 * serial numbers and warranty), service tickets against an SLA, site
 * visits, spare parts, chargeable work, and returns (RMA) with repair.
 *
 * Money: parts used under warranty, extended warranty or goodwill are
 * expensed to warranty cost; chargeable parts and labour are invoiced (a
 * draft invoice for finance to post). Replacing or crediting a returned
 * unit needs the 'rma' approval. Units the customer returns stay theirs and
 * are held off the books while with SHASHAT.
 */
@Injectable()
export class ServiceService implements OnModuleInit {
  private ready = new Set<string>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly ledger: LedgerService,
    private readonly invoices: InvoicesService,
    private readonly maintenance: MaintenanceService,
    private readonly notifications: NotificationsService,
    private readonly hr: HrSetupService,
    private readonly projects: ProjectsService,
  ) {}

  onModuleInit() {
    // G20: the installed base is registered at handover from what was
    // delivered; the warranty runs at least to the end of the DLP.
    this.projects.onStage(async (trx, ctx, p, to) => {
      if (!p.sales_order_id) return;
      if (to >= 7) {
        const today = await this.posting.today(trx, ctx.companyId!);
        await this.registerDelivered(trx, ctx, p.sales_order_id, {
          installedOn: today,
          warrantyStart: today,
        });
      }
      if (to >= 8 && p.dlp_ends_on)
        await trx
          .updateTable('installed_assets')
          .set({
            warranty_end: sql`GREATEST(coalesce(warranty_end, ${p.dlp_ends_on}::date), ${p.dlp_ends_on}::date)`,
            warranty_start: sql`coalesce(warranty_start, installed_on)`,
            updated_at: new Date(),
          })
          .where('sales_order_id', '=', p.sales_order_id)
          .where('status', '=', 'active')
          .execute();
    });

    this.approvals.onOutcome('rma', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const r = await trx
        .selectFrom('rmas')
        .select(['id', 'status', 'approval_round', 'number'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!r || r.approval_round !== outcome.revision || r.status !== 'pending_approval') return;
      await trx
        .updateTable('rmas')
        .set({
          status: outcome.status === 'approved' ? 'approved' : 'rejected',
          updated_at: new Date(),
        })
        .where('id', '=', r.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `rma.${outcome.status}`,
        entityType: 'rma',
        entityId: r.id,
        after: { number: r.number, comment: outcome.comment },
      });
    });
  }

  private async ensure(executor: Kysely<DB>, companyId: string) {
    if (this.ready.has(companyId)) return;
    await this.hr.ensure(executor, companyId);
    const sla = await executor
      .insertInto('service_slas')
      .values({
        company_id: companyId,
        code: STARTER_SLA.code,
        name: STARTER_SLA.name,
        targets: JSON.stringify(STARTER_SLA.targets),
      })
      .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
      .returning('id')
      .executeTakeFirst();
    const anyPolicy = await executor
      .selectFrom('warranty_policies')
      .select('id')
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!anyPolicy) {
      const slaId =
        sla?.id ??
        (
          await executor
            .selectFrom('service_slas')
            .select('id')
            .where('company_id', '=', companyId)
            .where('code', '=', STARTER_SLA.code)
            .executeTakeFirstOrThrow()
        ).id;
      await executor
        .insertInto('warranty_policies')
        .values({ company_id: companyId, ...STARTER_WARRANTY, sla_id: slaId, is_default: true })
        .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
        .execute();
    }
    this.ready.add(companyId);
  }

  // -------------------------------------------------------------------------
  // Settings: SLAs and warranty policies
  // -------------------------------------------------------------------------

  async slas(ctx: RequestContext) {
    await this.ensure(this.db, ctx.companyId!);
    return this.db
      .selectFrom('service_slas')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .orderBy('code')
      .execute();
  }

  async saveSla(
    ctx: RequestContext,
    code: string,
    input: { name: string; targets: SlaTargets; workingDaysOnly?: boolean; isActive?: boolean },
  ) {
    for (const [p, t] of Object.entries(input.targets))
      if (t && t.resolution < t.response)
        throw new UnprocessableEntityException(`${p}: resolution must not be sooner than response`);
    return this.db.transaction().execute(async (trx) => {
      await this.ensure(trx, ctx.companyId!);
      const values = {
        name: input.name,
        targets: JSON.stringify(input.targets),
        working_days_only: input.workingDaysOnly ?? false,
        is_active: input.isActive ?? true,
      };
      const row = await trx
        .insertInto('service_slas')
        .values({ company_id: ctx.companyId!, code, ...values })
        .onConflict((oc) => oc.columns(['company_id', 'code']).doUpdateSet(values))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'service.sla_saved',
        entityType: 'service_sla',
        entityId: row.id,
        after: row,
      });
      return row;
    });
  }

  async warrantyPolicies(ctx: RequestContext) {
    await this.ensure(this.db, ctx.companyId!);
    return this.db
      .selectFrom('warranty_policies')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .orderBy('code')
      .execute();
  }

  async saveWarrantyPolicy(
    ctx: RequestContext,
    code: string,
    input: {
      name: string;
      months: number;
      coversParts?: boolean;
      coversLabour?: boolean;
      coversOnsite?: boolean;
      slaId?: string | null;
      isDefault?: boolean;
      isActive?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      await this.ensure(trx, companyId);
      if (input.isDefault)
        await trx
          .updateTable('warranty_policies')
          .set({ is_default: false })
          .where('company_id', '=', companyId)
          .where('code', '!=', code)
          .execute();
      const values = {
        name: input.name,
        months: input.months,
        covers_parts: input.coversParts ?? true,
        covers_labour: input.coversLabour ?? true,
        covers_onsite: input.coversOnsite ?? true,
        sla_id: input.slaId ?? null,
        is_default: input.isDefault ?? false,
        is_active: input.isActive ?? true,
      };
      const row = await trx
        .insertInto('warranty_policies')
        .values({ company_id: companyId, code, ...values })
        .onConflict((oc) => oc.columns(['company_id', 'code']).doUpdateSet(values))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'service.warranty_policy_saved',
        entityType: 'warranty_policy',
        entityId: row.id,
        after: row,
      });
      return row;
    });
  }

  // -------------------------------------------------------------------------
  // Installed base
  // -------------------------------------------------------------------------

  async assets(
    ctx: RequestContext,
    f: {
      customerId?: string;
      search?: string;
      status?: string;
      warranty?: 'active' | 'expiring' | 'expired';
    },
  ) {
    const today = await this.posting.today(this.db, ctx.companyId!);
    let q = this.db
      .selectFrom('installed_assets as a')
      .innerJoin('customers as c', 'c.id', 'a.customer_id')
      .innerJoin('products as p', 'p.id', 'a.product_id')
      .leftJoin('sales_orders as so', 'so.id', 'a.sales_order_id')
      .selectAll('a')
      .select([
        'c.name as customer_name',
        'p.sku',
        'p.name as product_name',
        'so.number as sales_order_number',
      ])
      .where('a.company_id', '=', ctx.companyId!)
      .orderBy('a.number', 'desc');
    if (f.customerId) q = q.where('a.customer_id', '=', f.customerId);
    if (f.status) q = q.where('a.status', '=', f.status as never);
    if (f.search)
      q = q.where((eb) =>
        eb.or([
          eb('a.serial_no', 'ilike', `%${f.search}%`),
          eb('a.number', 'ilike', `%${f.search}%`),
          eb('p.sku', 'ilike', `%${f.search}%`),
          eb('c.name', 'ilike', `%${f.search}%`),
        ]),
      );
    const end = sql<string>`coalesce(a.extended_warranty_end, a.warranty_end)`;
    if (f.warranty === 'active') q = q.where(end, '>=', today);
    if (f.warranty === 'expired') q = q.where(end, '<', today);
    if (f.warranty === 'expiring')
      q = q.where(end, '>=', today).where(end, '<=', addMonths(today, 2));
    const rows = await q.execute();
    return rows.map((r) => ({ ...r, coverage_today: coverageOn(r, today) }));
  }

  async asset(ctx: RequestContext, id: string) {
    const a = await this.findAsset(this.db, ctx.companyId!, id);
    const [tickets, rmas] = await Promise.all([
      this.db
        .selectFrom('service_tickets')
        .select(['id', 'number', 'subject', 'status', 'priority', 'coverage', 'created_at'])
        .where('installed_asset_id', '=', id)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('rmas')
        .select(['id', 'number', 'status', 'resolution', 'outcome', 'created_at'])
        .where('installed_asset_id', '=', id)
        .orderBy('created_at', 'desc')
        .execute(),
    ]);
    const today = await this.posting.today(this.db, ctx.companyId!);
    return { ...a, coverage_today: coverageOn(a, today), tickets, rmas };
  }

  async createAsset(
    ctx: RequestContext,
    input: {
      customerId: string;
      productId: string;
      serialId?: string | null;
      serialNo?: string | null;
      quantity?: string;
      salesOrderId?: string | null;
      projectId?: string | null;
      siteName?: string | null;
      siteAddress?: string | null;
      installedOn?: string | null;
      warrantyPolicyId?: string | null;
      warrantyStart?: string | null;
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      await this.ensure(trx, companyId);
      const customer = await trx
        .selectFrom('customers')
        .select('id')
        .where('id', '=', input.customerId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!customer) throw new UnprocessableEntityException('Unknown customer');
      return this.insertAsset(trx, ctx, input);
    });
  }

  private async insertAsset(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: {
      customerId: string;
      productId: string;
      serialId?: string | null;
      serialNo?: string | null;
      quantity?: string;
      salesOrderId?: string | null;
      projectId?: string | null;
      siteName?: string | null;
      siteAddress?: string | null;
      installedOn?: string | null;
      warrantyPolicyId?: string | null;
      warrantyStart?: string | null;
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const policy = input.warrantyPolicyId
      ? await trx
          .selectFrom('warranty_policies')
          .selectAll()
          .where('id', '=', input.warrantyPolicyId)
          .where('company_id', '=', companyId)
          .executeTakeFirst()
      : await trx
          .selectFrom('warranty_policies')
          .selectAll()
          .where('company_id', '=', companyId)
          .where('is_default', '=', true)
          .executeTakeFirst();
    if (input.warrantyPolicyId && !policy)
      throw new UnprocessableEntityException('Unknown warranty policy');
    let serialNo = input.serialNo ?? null;
    if (input.serialId) {
      const s = await trx
        .selectFrom('serials')
        .select(['serial_no', 'product_id'])
        .where('id', '=', input.serialId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!s || s.product_id !== input.productId)
        throw new UnprocessableEntityException('The serial number is not of this product');
      serialNo = s.serial_no;
      const taken = await trx
        .selectFrom('installed_assets')
        .select('number')
        .where('serial_id', '=', input.serialId)
        .where('status', '!=', 'replaced')
        .executeTakeFirst();
      if (taken) throw new ConflictException(`Serial ${serialNo} is already ${taken.number}`);
    }
    const start =
      input.warrantyStart ?? input.installedOn ?? (await this.posting.today(trx, companyId));
    const number = await this.sequences.next(trx, companyId, 'installed_asset');
    const row = await trx
      .insertInto('installed_assets')
      .values({
        company_id: companyId,
        number,
        customer_id: input.customerId,
        product_id: input.productId,
        serial_id: input.serialId ?? null,
        serial_no: serialNo,
        quantity: input.quantity ?? '1',
        sales_order_id: input.salesOrderId ?? null,
        project_id: input.projectId ?? null,
        site_name: input.siteName ?? null,
        site_address: input.siteAddress ?? null,
        installed_on: input.installedOn ?? null,
        warranty_policy_id: policy?.id ?? null,
        warranty_start: policy ? start : null,
        warranty_end: policy ? addMonths(start, policy.months) : null,
        sla_id: policy?.sla_id ?? null,
        notes: input.notes ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, ctx, {
      action: 'installed_asset.created',
      entityType: 'installed_asset',
      entityId: row.id,
      after: row,
    });
    return row;
  }

  /**
   * Register what a sales order delivered: one record per serial number
   * issued to it, and one per product (with its quantity) for untracked
   * items. Warranty runs from the delivery date unless an installation date
   * is given. Already registered serials are skipped, so it can be re-run
   * after each delivery.
   */
  async fromSalesOrder(
    ctx: RequestContext,
    salesOrderId: string,
    input: {
      installedOn?: string | null;
      siteName?: string | null;
      siteAddress?: string | null;
      warrantyPolicyId?: string | null;
    },
  ) {
    return this.db
      .transaction()
      .execute((trx) => this.registerDelivered(trx, ctx, salesOrderId, input, true));
  }

  /** Register what was delivered on an order (inside the caller's transaction). */
  async registerDelivered(
    trx: Kysely<DB>,
    ctx: RequestContext,
    salesOrderId: string,
    input: {
      installedOn?: string | null;
      warrantyStart?: string | null;
      siteName?: string | null;
      siteAddress?: string | null;
      warrantyPolicyId?: string | null;
    },
    strict = false,
  ) {
    const companyId = ctx.companyId!;
    {
      await this.ensure(trx, companyId);
      const so = await trx
        .selectFrom('sales_orders')
        .select(['id', 'customer_id', 'number', 'project_name'])
        .where('id', '=', salesOrderId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!so) throw new NotFoundException('Sales order not found');
      const project = await trx
        .selectFrom('projects')
        .select('id')
        .where('sales_order_id', '=', so.id)
        .executeTakeFirst();
      const moves = await trx
        .selectFrom('stock_moves as m')
        .innerJoin('products as p', 'p.id', 'm.product_id')
        .select(['m.product_id', 'm.serial_id', 'm.quantity', 'm.moved_at', 'p.tracking', 'p.kind'])
        .where('m.company_id', '=', companyId)
        .where('m.sales_order_id', '=', so.id)
        .where('m.move_type', '=', 'issue')
        .where('m.to_location_id', 'is', null)
        .orderBy('m.moved_at')
        .execute();
      if (!moves.length) {
        if (strict)
          throw new UnprocessableEntityException(`Nothing has been delivered on ${so.number} yet`);
        return { created: [] as string[] };
      }
      const existing = await trx
        .selectFrom('installed_assets')
        .select(['serial_id', 'product_id'])
        .where('sales_order_id', '=', so.id)
        .execute();
      const haveSerial = new Set(existing.map((e) => e.serial_id).filter(Boolean));
      const haveProduct = new Set(existing.filter((e) => !e.serial_id).map((e) => e.product_id));
      const created: string[] = [];
      const bulk = new Map<string, { qty: Decimal; at: Date }>();
      for (const m of moves) {
        if (m.serial_id) {
          if (haveSerial.has(m.serial_id)) continue;
          const a = await this.insertAsset(trx, ctx, {
            customerId: so.customer_id,
            productId: m.product_id,
            serialId: m.serial_id,
            salesOrderId: so.id,
            projectId: project?.id ?? null,
            siteName: input.siteName ?? so.project_name,
            siteAddress: input.siteAddress ?? null,
            installedOn: input.installedOn ?? null,
            warrantyStart: input.warrantyStart ?? input.installedOn ?? gstDate(m.moved_at),
            warrantyPolicyId: input.warrantyPolicyId ?? null,
          });
          created.push(a.number);
        } else if (!haveProduct.has(m.product_id)) {
          const b = bulk.get(m.product_id) ?? { qty: new Decimal(0), at: m.moved_at };
          bulk.set(m.product_id, {
            qty: b.qty.plus(m.quantity),
            at: m.moved_at > b.at ? m.moved_at : b.at,
          });
        }
      }
      for (const [productId, b] of bulk) {
        const a = await this.insertAsset(trx, ctx, {
          customerId: so.customer_id,
          productId,
          quantity: b.qty.toString(),
          salesOrderId: so.id,
          projectId: project?.id ?? null,
          siteName: input.siteName ?? so.project_name,
          siteAddress: input.siteAddress ?? null,
          installedOn: input.installedOn ?? null,
          warrantyStart: input.warrantyStart ?? input.installedOn ?? gstDate(b.at),
          warrantyPolicyId: input.warrantyPolicyId ?? null,
        });
        created.push(a.number);
      }
      return { created };
    }
  }

  async updateAsset(
    ctx: RequestContext,
    id: string,
    input: {
      siteName?: string | null;
      siteAddress?: string | null;
      installedOn?: string | null;
      extendedWarrantyEnd?: string | null;
      slaId?: string | null;
      status?: 'active' | 'decommissioned';
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const before = await this.findAsset(trx, companyId, id);
      if (
        input.extendedWarrantyEnd &&
        before.warranty_end &&
        input.extendedWarrantyEnd < before.warranty_end
      )
        throw new UnprocessableEntityException(
          'An extended warranty ends after the standard warranty',
        );
      const set: Record<string, unknown> = { updated_at: new Date() };
      const map = {
        siteName: 'site_name',
        siteAddress: 'site_address',
        installedOn: 'installed_on',
        extendedWarrantyEnd: 'extended_warranty_end',
        slaId: 'sla_id',
        status: 'status',
        notes: 'notes',
      } as const;
      for (const [k, col] of Object.entries(map)) {
        const v = input[k as keyof typeof input];
        if (v !== undefined) set[col] = v;
      }
      const row = await trx
        .updateTable('installed_assets')
        .set(set)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action:
          input.extendedWarrantyEnd !== undefined &&
          input.extendedWarrantyEnd !== before.extended_warranty_end
            ? 'installed_asset.warranty_extended'
            : 'installed_asset.updated',
        entityType: 'installed_asset',
        entityId: id,
        before,
        after: row,
      });
      return row;
    });
  }

  // -------------------------------------------------------------------------
  // Tickets
  // -------------------------------------------------------------------------

  async tickets(
    ctx: RequestContext,
    f: {
      status?: string;
      open?: boolean;
      customerId?: string;
      assignedTo?: string;
      breached?: boolean;
      mine?: boolean;
    },
  ) {
    let q = this.db
      .selectFrom('service_tickets as t')
      .innerJoin('customers as c', 'c.id', 't.customer_id')
      .leftJoin('installed_assets as a', 'a.id', 't.installed_asset_id')
      .leftJoin('users as u', 'u.id', 't.assigned_to')
      .selectAll('t')
      .select([
        'c.name as customer_name',
        'a.number as asset_number',
        'a.serial_no',
        'u.display_name as assigned_to_name',
      ])
      .where('t.company_id', '=', ctx.companyId!)
      .orderBy('t.resolution_due')
      .orderBy('t.created_at', 'desc');
    if (f.status) q = q.where('t.status', '=', f.status as never);
    if (f.open) q = q.where('t.status', 'in', OPEN_TICKET);
    if (f.customerId) q = q.where('t.customer_id', '=', f.customerId);
    if (f.assignedTo) q = q.where('t.assigned_to', '=', f.assignedTo);
    if (f.mine) q = q.where('t.assigned_to', '=', ctx.user!.id);
    if (f.breached)
      q = q.where((eb) =>
        eb.or([eb('t.response_breached', '=', true), eb('t.resolution_breached', '=', true)]),
      );
    return q.execute();
  }

  async ticket(ctx: RequestContext, id: string) {
    const t = await this.findTicket(this.db, ctx.companyId!, id);
    const [notes, visits, parts, rmas, asset, customer, invoice] = await Promise.all([
      this.db
        .selectFrom('service_ticket_notes as n')
        .leftJoin('users as u', 'u.id', 'n.author_id')
        .selectAll('n')
        .select('u.display_name as author_name')
        .where('n.ticket_id', '=', id)
        .orderBy('n.created_at')
        .execute(),
      this.db
        .selectFrom('service_visits as v')
        .leftJoin('users as u', 'u.id', 'v.engineer_id')
        .selectAll('v')
        .select('u.display_name as engineer_name')
        .where('v.ticket_id', '=', id)
        .orderBy('v.scheduled_start')
        .execute(),
      this.maintenance.parts('service_ticket', id),
      this.db
        .selectFrom('rmas')
        .select(['id', 'number', 'status', 'resolution', 'outcome'])
        .where('ticket_id', '=', id)
        .execute(),
      t.installed_asset_id
        ? this.db
            .selectFrom('installed_assets')
            .selectAll()
            .where('id', '=', t.installed_asset_id)
            .executeTakeFirst()
        : null,
      this.db
        .selectFrom('customers')
        .select(['id', 'name', 'code'])
        .where('id', '=', t.customer_id)
        .executeTakeFirst(),
      t.invoice_id
        ? this.db
            .selectFrom('customer_invoices')
            .select(['id', 'number', 'status', 'total'])
            .where('id', '=', t.invoice_id)
            .executeTakeFirst()
        : null,
    ]);
    return { ...t, customer, asset, notes, visits, parts, rmas, invoice };
  }

  async createTicket(
    ctx: RequestContext,
    input: {
      customerId?: string | null;
      installedAssetId?: string | null;
      serialNo?: string | null;
      contactName?: string | null;
      contactPhone?: string | null;
      contactEmail?: string | null;
      channel?: 'phone' | 'email' | 'portal' | 'site' | 'whatsapp' | 'other';
      category?: 'fault' | 'installation' | 'maintenance' | 'training' | 'inquiry' | 'complaint';
      priority?: TicketPriority;
      subject: string;
      description?: string | null;
      coverage?: Coverage | null;
      assignedTo?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      await this.ensure(trx, companyId);
      let asset = input.installedAssetId
        ? await this.findAsset(trx, companyId, input.installedAssetId)
        : null;
      if (!asset && input.serialNo)
        asset =
          (await trx
            .selectFrom('installed_assets')
            .selectAll()
            .where('company_id', '=', companyId)
            .where('serial_no', '=', input.serialNo)
            .where('status', '!=', 'replaced')
            .executeTakeFirst()) ?? null;
      const customerId = asset?.customer_id ?? input.customerId;
      if (!customerId)
        throw new UnprocessableEntityException('Give the customer or the serial number');
      if (asset && input.customerId && asset.customer_id !== input.customerId)
        throw new UnprocessableEntityException('That unit belongs to another customer');
      const today = await this.posting.today(trx, companyId);
      const covered = coverageOn(asset, today);
      // Goodwill (free outside warranty) is a manager's decision.
      if (input.coverage && input.coverage !== covered) {
        if (!ctx.permissions?.has('service.manage'))
          throw new ForbiddenException('Only the service manager can change the cover');
        if (
          FREE.includes(input.coverage) &&
          input.coverage !== 'goodwill' &&
          covered === 'chargeable'
        )
          throw new UnprocessableEntityException(
            'The unit is out of warranty: chargeable or goodwill',
          );
      }
      const coverage = input.coverage ?? covered;
      const slaId =
        asset?.sla_id ??
        (
          await trx
            .selectFrom('service_slas')
            .select('id')
            .where('company_id', '=', companyId)
            .where('code', '=', STARTER_SLA.code)
            .executeTakeFirst()
        )?.id ??
        null;
      const sla = slaId
        ? await trx
            .selectFrom('service_slas')
            .selectAll()
            .where('id', '=', slaId)
            .executeTakeFirst()
        : null;
      const settings = await this.hr.settings(trx, companyId);
      const now = new Date();
      const priority = input.priority ?? 'P3';
      const due = slaDueDates(
        now,
        priority,
        sla?.targets as SlaTargets,
        sla?.working_days_only ?? false,
        settings.weekend_days,
      );
      const number = await this.sequences.next(trx, companyId, 'service_ticket');
      const row = await trx
        .insertInto('service_tickets')
        .values({
          company_id: companyId,
          number,
          customer_id: customerId,
          installed_asset_id: asset?.id ?? null,
          contact_name: input.contactName ?? null,
          contact_phone: input.contactPhone ?? null,
          contact_email: input.contactEmail ?? null,
          channel: input.channel ?? 'phone',
          category: input.category ?? 'fault',
          priority,
          subject: input.subject,
          description: input.description ?? null,
          status: input.assignedTo ? 'assigned' : 'new',
          coverage,
          sla_id: slaId,
          response_due: due.responseDue,
          resolution_due: due.resolutionDue,
          assigned_to: input.assignedTo ?? null,
          created_by: ctx.user!.id,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'service_ticket.created',
        entityType: 'service_ticket',
        entityId: row.id,
        after: { number, coverage, priority, asset: asset?.number ?? null },
      });
      await this.notifications.notify(trx, {
        userIds: input.assignedTo
          ? [input.assignedTo]
          : await usersWithPermission(trx, companyId, 'service.manage'),
        companyId,
        type: 'service.ticket',
        title: `${number} (${priority}): ${input.subject}`,
        link: `/service/tickets/${row.id}`,
      });
      return row.id;
    });
    return this.ticket(ctx, id);
  }

  /** Status, assignment, priority (which re-times the SLA) and the resolution. */
  async updateTicket(
    ctx: RequestContext,
    id: string,
    input: {
      status?: TicketStatus;
      assignedTo?: string | null;
      priority?: TicketPriority;
      resolution?: string | null;
      rootCause?: string | null;
      coverage?: Coverage;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lockTicket(trx, companyId, id);
      this.assertEngineer(ctx, t);
      if (['closed', 'cancelled'].includes(t.status))
        throw new ConflictException(`${t.number} is ${t.status}`);
      const manager = !!ctx.permissions?.has('service.manage');
      if (
        (input.assignedTo !== undefined ||
          input.priority ||
          input.coverage ||
          input.status === 'cancelled' ||
          input.status === 'closed') &&
        !manager
      )
        throw new ForbiddenException(
          'Only the service manager assigns, re-prioritises, changes cover, closes or cancels tickets',
        );
      const now = new Date();
      const set: Record<string, unknown> = { updated_at: now };
      if (input.assignedTo !== undefined) {
        set.assigned_to = input.assignedTo;
        if (t.status === 'new' && input.assignedTo) set.status = 'assigned';
      }
      if (input.status) {
        if (input.status === 'resolved' && !(input.resolution ?? t.resolution))
          throw new UnprocessableEntityException('Describe the resolution');
        if (input.status === 'closed' && t.status !== 'resolved')
          throw new ConflictException('Resolve the ticket before closing it');
        set.status = input.status;
        if (input.status === 'resolved') set.resolved_at = now;
        if (input.status === 'closed') set.closed_at = now;
        if (OPEN_TICKET.includes(input.status) && t.resolved_at) set.resolved_at = null;
      }
      if (
        !t.first_response_at &&
        input.status &&
        !['new', 'assigned', 'cancelled'].includes(input.status)
      )
        set.first_response_at = now;
      if (input.resolution !== undefined) set.resolution = input.resolution;
      if (input.rootCause !== undefined) set.root_cause = input.rootCause;
      if (input.coverage) set.coverage = input.coverage;
      if (input.priority && input.priority !== t.priority) {
        const sla = t.sla_id
          ? await trx
              .selectFrom('service_slas')
              .selectAll()
              .where('id', '=', t.sla_id)
              .executeTakeFirst()
          : null;
        const settings = await this.hr.settings(trx, companyId);
        const due = slaDueDates(
          t.created_at,
          input.priority,
          sla?.targets as SlaTargets,
          sla?.working_days_only ?? false,
          settings.weekend_days,
        );
        set.priority = input.priority;
        set.response_due = due.responseDue;
        set.resolution_due = due.resolutionDue;
      }
      if (set.status === 'resolved' && t.resolution_due && now > t.resolution_due)
        set.resolution_breached = true;
      if (set.first_response_at && t.response_due && now > t.response_due)
        set.response_breached = true;
      await trx.updateTable('service_tickets').set(set).where('id', '=', id).execute();
      await this.audit.record(trx, ctx, {
        action: 'service_ticket.updated',
        entityType: 'service_ticket',
        entityId: id,
        before: {
          status: t.status,
          priority: t.priority,
          assigned_to: t.assigned_to,
          coverage: t.coverage,
        },
        after: input,
      });
      if (input.assignedTo && input.assignedTo !== t.assigned_to)
        await this.notifications.notify(trx, {
          userIds: [input.assignedTo],
          companyId,
          type: 'service.ticket_assigned',
          title: `${t.number} assigned to you: ${t.subject}`,
          link: `/service/tickets/${id}`,
        });
    });
    return this.ticket(ctx, id);
  }

  async addNote(
    ctx: RequestContext,
    id: string,
    input: { body: string; customerVisible?: boolean },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lockTicket(trx, ctx.companyId!, id);
      this.assertEngineer(ctx, t);
      await trx
        .insertInto('service_ticket_notes')
        .values({
          ticket_id: id,
          author_id: ctx.user!.id,
          body: input.body,
          customer_visible: !!input.customerVisible,
        })
        .execute();
      // A reply to the customer is the first response.
      if (input.customerVisible && !t.first_response_at) {
        const now = new Date();
        await trx
          .updateTable('service_tickets')
          .set({
            first_response_at: now,
            response_breached: !!t.response_due && now > t.response_due,
            status: t.status === 'new' ? 'in_progress' : t.status,
            updated_at: now,
          })
          .where('id', '=', id)
          .execute();
      }
    });
    return this.ticket(ctx, id);
  }

  async scheduleVisit(
    ctx: RequestContext,
    id: string,
    input: { engineerId?: string | null; scheduledStart: string; scheduledEnd?: string | null },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lockTicket(trx, ctx.companyId!, id);
      if (!OPEN_TICKET.includes(t.status))
        throw new ConflictException(`${t.number} is ${t.status}`);
      const engineer = input.engineerId ?? t.assigned_to ?? ctx.user!.id;
      if (engineer !== ctx.user!.id && !ctx.permissions?.has('service.manage'))
        throw new ForbiddenException('Only the service manager books visits for others');
      const v = await trx
        .insertInto('service_visits')
        .values({
          company_id: ctx.companyId!,
          ticket_id: id,
          engineer_id: engineer,
          scheduled_start: new Date(input.scheduledStart),
          scheduled_end: input.scheduledEnd ? new Date(input.scheduledEnd) : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'service_visit.scheduled',
        entityType: 'service_ticket',
        entityId: id,
        after: { visit: v.id, ...input, engineer },
      });
      if (engineer !== ctx.user!.id)
        await this.notifications.notify(trx, {
          userIds: [engineer],
          companyId: ctx.companyId!,
          type: 'service.visit',
          title: `Site visit for ${t.number} on ${input.scheduledStart.slice(0, 16).replace('T', ' ')}`,
          link: `/service/tickets/${id}`,
        });
    });
    return this.ticket(ctx, id);
  }

  async completeVisit(
    ctx: RequestContext,
    id: string,
    visitId: string,
    input: { checkIn: string; checkOut: string; workDone: string; customerSignoff?: string | null },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lockTicket(trx, ctx.companyId!, id);
      const v = await trx
        .selectFrom('service_visits')
        .selectAll()
        .where('id', '=', visitId)
        .where('ticket_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!v) throw new NotFoundException('Visit not found');
      if (v.status !== 'scheduled') throw new ConflictException(`The visit is ${v.status}`);
      if (v.engineer_id !== ctx.user!.id && !ctx.permissions?.has('service.manage'))
        throw new ForbiddenException('This is not your visit');
      const cin = new Date(input.checkIn);
      const cout = new Date(input.checkOut);
      if (cout <= cin) throw new UnprocessableEntityException('Check-out is before check-in');
      const hours = ((cout.getTime() - cin.getTime()) / 3_600_000).toFixed(2);
      await trx
        .updateTable('service_visits')
        .set({
          status: 'completed',
          check_in: cin,
          check_out: cout,
          labour_hours: hours,
          work_done: input.workDone,
          customer_signoff: input.customerSignoff ?? null,
        })
        .where('id', '=', visitId)
        .execute();
      const now = new Date();
      if (!t.first_response_at)
        await trx
          .updateTable('service_tickets')
          .set({
            first_response_at: cin,
            response_breached: !!t.response_due && cin > t.response_due,
            updated_at: now,
          })
          .where('id', '=', id)
          .execute();
      if (t.status === 'new' || t.status === 'assigned')
        await trx
          .updateTable('service_tickets')
          .set({ status: 'in_progress', updated_at: now })
          .where('id', '=', id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'service_visit.completed',
        entityType: 'service_ticket',
        entityId: id,
        after: { visit: visitId, hours, work_done: input.workDone },
      });
    });
    return this.ticket(ctx, id);
  }

  /** Parts used on a ticket: free cover → warranty cost; chargeable → cost of sales (invoiced). */
  async addParts(ctx: RequestContext, id: string, parts: PartInput[]) {
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lockTicket(trx, ctx.companyId!, id);
      this.assertEngineer(ctx, t);
      if (!OPEN_TICKET.includes(t.status))
        throw new ConflictException(`${t.number} is ${t.status}`);
      const chargeable = t.coverage === 'chargeable';
      await this.maintenance.issueParts(
        trx,
        ctx,
        {
          sourceType: 'service_ticket',
          sourceId: id,
          sourceNumber: t.number,
          expenseKey: chargeable ? 'cogs' : 'warranty_expense',
        },
        parts.map((p) => ({ ...p, chargeable: chargeable || !!p.chargeable })),
      );
    });
    return this.ticket(ctx, id);
  }

  /**
   * Draft invoice for chargeable work: visit hours × labour rate, and
   * chargeable parts priced at cost ÷ (1 − margin) (SHASHAT prices on
   * margin, as in its costing sheet). Finance reviews and posts it.
   */
  async invoice(
    ctx: RequestContext,
    id: string,
    input: {
      labourRate: string;
      partsMargin?: string;
      extraLines?: { description: string; quantity: string; unitPrice: string }[];
    },
  ) {
    const companyId = ctx.companyId!;
    const t = await this.findTicket(this.db, companyId, id);
    if (t.invoice_id) throw new ConflictException('The ticket is already invoiced');
    if (FREE.includes(t.coverage) && !input.extraLines?.length)
      throw new ConflictException(
        `${t.number} is covered (${t.coverage.replace('_', ' ')}); nothing to charge`,
      );
    const margin = new Decimal(input.partsMargin ?? '0.30');
    if (margin.lt(0) || margin.gte(1))
      throw new UnprocessableEntityException('The margin is a fraction below 1');
    const visits = await this.db
      .selectFrom('service_visits')
      .select(['labour_hours', 'check_in'])
      .where('ticket_id', '=', id)
      .where('status', '=', 'completed')
      .execute();
    const parts = (await this.maintenance.parts('service_ticket', id)).filter((p) => p.chargeable);
    const account = await this.posting.mapping(this.db, companyId, 'service_revenue');
    const sr = await this.posting.taxCode(this.db, companyId, 'SR');
    const lines = [
      ...(t.coverage === 'chargeable'
        ? visits
            .filter((v) => new Decimal(v.labour_hours).gt(0))
            .map((v) => ({
              description: `Service labour ${t.number}${v.check_in ? ` on ${gstDate(v.check_in)}` : ''}`,
              quantity: new Decimal(v.labour_hours).toString(),
              uom: 'h',
              unitPrice: input.labourRate,
              taxCodeId: sr.id,
              accountId: account,
            }))
        : []),
      ...parts.map((p) => ({
        description: `${p.sku} ${p.product_name}${p.serial_no ? ` S/N ${p.serial_no}` : ''}`,
        quantity: new Decimal(p.quantity).toString(),
        unitPrice: new Decimal(p.unit_cost)
          .div(new Decimal(1).minus(margin))
          .toDecimalPlaces(2)
          .toString(),
        taxCodeId: sr.id,
        accountId: account,
      })),
      ...(input.extraLines ?? []).map((l) => ({ ...l, taxCodeId: sr.id, accountId: account })),
    ];
    if (!lines.length)
      throw new UnprocessableEntityException(
        'Nothing to invoice: no completed visit hours or chargeable parts',
      );
    const asset = t.installed_asset_id
      ? await this.db
          .selectFrom('installed_assets')
          .select(['project_id', 'sales_order_id'])
          .where('id', '=', t.installed_asset_id)
          .executeTakeFirst()
      : null;
    const inv = await this.invoices.create(ctx, {
      customerId: t.customer_id,
      projectId: asset?.project_id ?? null,
      customerReference: t.number,
      notes: `Service ticket ${t.number}: ${t.subject}`,
      lines,
    });
    await this.db.transaction().execute(async (trx) => {
      const r = await trx
        .updateTable('service_tickets')
        .set({ invoice_id: inv.id, updated_at: new Date() })
        .where('id', '=', id)
        .where('invoice_id', 'is', null)
        .returning('id')
        .executeTakeFirst();
      if (!r) throw new ConflictException('The ticket was invoiced meanwhile');
      await this.audit.record(trx, ctx, {
        action: 'service_ticket.invoiced',
        entityType: 'service_ticket',
        entityId: id,
        after: { invoice: inv.number, lines: lines.length },
      });
    });
    return this.ticket(ctx, id);
  }

  /** Mark SLA breaches on open tickets (scheduler) and alert the service manager. */
  async flagBreaches(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const now = new Date();
      const resp = await trx
        .updateTable('service_tickets')
        .set({ response_breached: true })
        .where('company_id', '=', companyId)
        .where('status', 'in', OPEN_TICKET)
        .where('first_response_at', 'is', null)
        .where('response_breached', '=', false)
        .where('response_due', '<', now)
        .returning(['id', 'number'])
        .execute();
      const res = await trx
        .updateTable('service_tickets')
        .set({ resolution_breached: true })
        .where('company_id', '=', companyId)
        .where('status', 'in', OPEN_TICKET)
        .where('resolution_breached', '=', false)
        .where('resolution_due', '<', now)
        .returning(['id', 'number'])
        .execute();
      for (const t of [...resp, ...res])
        await this.audit.record(trx, ctx, {
          action: 'service_ticket.sla_breached',
          entityType: 'service_ticket',
          entityId: t.id,
        });
      if (resp.length || res.length)
        await this.notifications.notify(trx, {
          userIds: await usersWithPermission(trx, companyId, 'service.manage'),
          companyId,
          type: 'service.sla_breach',
          title: `SLA breached: ${[...new Set([...resp, ...res].map((t) => t.number))].join(', ')}`,
          link: '/service',
        });
      return { response: resp.map((t) => t.number), resolution: res.map((t) => t.number) };
    });
  }

  /** SLA performance and workload by priority over a period. */
  async slaReport(ctx: RequestContext, from: string, to: string) {
    const rows = await this.db
      .selectFrom('service_tickets')
      .select([
        'priority',
        sql<string>`count(*)`.as('tickets'),
        sql<string>`count(*) FILTER (WHERE status IN ('resolved','closed'))`.as('resolved'),
        sql<string>`count(*) FILTER (WHERE response_breached)`.as('response_breached'),
        sql<string>`count(*) FILTER (WHERE resolution_breached)`.as('resolution_breached'),
        sql<string>`round(avg(extract(epoch FROM (first_response_at - created_at)) / 3600)::numeric, 1)`.as(
          'avg_response_hours',
        ),
        sql<string>`round(avg(extract(epoch FROM (resolved_at - created_at)) / 3600)::numeric, 1)`.as(
          'avg_resolution_hours',
        ),
        sql<string>`count(*) FILTER (WHERE coverage IN ('warranty','extended_warranty'))`.as(
          'under_warranty',
        ),
      ])
      .where('company_id', '=', ctx.companyId!)
      .where('status', '!=', 'cancelled')
      .where('created_at', '>=', new Date(`${from}T00:00:00+04:00`))
      .where('created_at', '<=', new Date(`${to}T23:59:59+04:00`))
      .groupBy('priority')
      .orderBy('priority')
      .execute();
    return rows.map((r) => ({
      ...r,
      response_met_pct: Number(r.tickets)
        ? Math.round(
            ((Number(r.tickets) - Number(r.response_breached)) / Number(r.tickets)) * 1000,
          ) / 10
        : null,
      resolution_met_pct: Number(r.tickets)
        ? Math.round(
            ((Number(r.tickets) - Number(r.resolution_breached)) / Number(r.tickets)) * 1000,
          ) / 10
        : null,
    }));
  }

  // -------------------------------------------------------------------------
  // RMA
  // -------------------------------------------------------------------------

  async rmas(ctx: RequestContext, f: { status?: string; customerId?: string }) {
    let q = this.db
      .selectFrom('rmas as r')
      .innerJoin('customers as c', 'c.id', 'r.customer_id')
      .innerJoin('products as p', 'p.id', 'r.product_id')
      .selectAll('r')
      .select(['c.name as customer_name', 'p.sku', 'p.name as product_name'])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.created_at', 'desc');
    if (f.status) q = q.where('r.status', '=', f.status as never);
    if (f.customerId) q = q.where('r.customer_id', '=', f.customerId);
    return q.execute();
  }

  async rma(ctx: RequestContext, id: string) {
    const r = await this.findRma(this.db, ctx.companyId!, id);
    const [repairs, parts] = await Promise.all([
      this.db
        .selectFrom('repair_records as x')
        .leftJoin('users as u', 'u.id', 'x.technician_id')
        .selectAll('x')
        .select('u.display_name as technician_name')
        .where('x.rma_id', '=', id)
        .orderBy('x.created_at')
        .execute(),
      this.maintenance.parts('rma', id),
    ]);
    return {
      ...r,
      repairs,
      parts,
      approval: await this.approvals.summary(ctx.companyId!, r.approval_request_id),
    };
  }

  async createRma(
    ctx: RequestContext,
    input: {
      ticketId?: string | null;
      installedAssetId?: string | null;
      customerId?: string | null;
      productId?: string | null;
      serialNo?: string | null;
      quantity?: string;
      reason: string;
      resolution: 'repair' | 'replace' | 'credit' | 'reject';
      estimatedValue?: string;
      coverage?: Coverage | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      await this.ensure(trx, companyId);
      const ticket = input.ticketId ? await this.findTicket(trx, companyId, input.ticketId) : null;
      const assetId = input.installedAssetId ?? ticket?.installed_asset_id ?? null;
      const asset = assetId ? await this.findAsset(trx, companyId, assetId) : null;
      const customerId = asset?.customer_id ?? ticket?.customer_id ?? input.customerId;
      const productId = asset?.product_id ?? input.productId;
      if (!customerId || !productId)
        throw new UnprocessableEntityException(
          'Give the unit (installed asset) or the customer and product',
        );
      const today = await this.posting.today(trx, companyId);
      const coverage = input.coverage ?? ticket?.coverage ?? coverageOn(asset, today);
      let estimated = input.estimatedValue;
      if (!estimated)
        estimated = (await this.ledger.averageCost(trx, companyId, productId))
          .times(input.quantity ?? asset?.quantity ?? 1)
          .toFixed(2);
      const number = await this.sequences.next(trx, companyId, 'rma');
      const row = await trx
        .insertInto('rmas')
        .values({
          company_id: companyId,
          number,
          ticket_id: ticket?.id ?? null,
          customer_id: customerId,
          installed_asset_id: asset?.id ?? null,
          product_id: productId,
          serial_no: asset?.serial_no ?? input.serialNo ?? null,
          quantity: input.quantity ?? '1',
          reason: input.reason,
          coverage,
          resolution: input.resolution,
          estimated_value: estimated,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'rma.created',
        entityType: 'rma',
        entityId: row.id,
        after: { number, ...input, coverage, estimated_value: estimated },
      });
      return row.id;
    });
    return this.rma(ctx, id);
  }

  private materialFields(r: {
    resolution: string;
    coverage: string;
    estimated_value: string;
    quantity: string;
    product_id: string;
    serial_no: string | null;
  }) {
    return {
      resolution: r.resolution,
      coverage: r.coverage,
      estimated_value: new Decimal(r.estimated_value).toFixed(2),
      quantity: new Decimal(r.quantity).toString(),
      product_id: r.product_id,
      serial_no: r.serial_no,
    };
  }

  /** Approval ('rma'): the starter policy has the service manager approve, and the Ops Director above a value. */
  async submitRma(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRma(trx, ctx.companyId!, id);
      if (!['draft', 'rejected'].includes(r.status))
        throw new ConflictException(`${r.number} is ${r.status.replace('_', ' ')}`);
      const round = r.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'rma',
          documentId: id,
          documentNumber: r.number,
          revision: round,
          title: `${r.number}: ${r.resolution} (${r.coverage.replace('_', ' ')}), AED ${new Decimal(r.estimated_value).toFixed(2)}`,
          amount: new Decimal(r.estimated_value).toFixed(2),
          currency: 'AED',
          materialFields: this.materialFields(r),
        },
        trx,
      );
      await trx
        .updateTable('rmas')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'rma.submitted',
        entityType: 'rma',
        entityId: id,
        after: { round },
      });
    });
    return this.rma(ctx, id);
  }

  /** The returned unit arrives (customer-owned: held off the books at the custody location). */
  async receiveRma(
    ctx: RequestContext,
    id: string,
    input: { receivedOn: string; condition?: string | null; custodyLocation?: string | null },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRma(trx, ctx.companyId!, id);
      if (r.status !== 'approved')
        throw new ConflictException('Receive the unit after the RMA is approved');
      await trx
        .updateTable('rmas')
        .set({
          status: r.resolution === 'repair' ? 'in_repair' : 'received',
          received_on: input.receivedOn,
          received_condition: input.condition ?? null,
          custody_location: input.custodyLocation ?? 'Service bench',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (r.installed_asset_id)
        await trx
          .updateTable('installed_assets')
          .set({ status: 'under_repair', updated_at: new Date() })
          .where('id', '=', r.installed_asset_id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'rma.received',
        entityType: 'rma',
        entityId: id,
        after: input,
      });
    });
    return this.rma(ctx, id);
  }

  async addRepair(
    ctx: RequestContext,
    id: string,
    input: {
      diagnosis: string;
      workPerformed?: string | null;
      labourHours?: string;
      result: 'repaired' | 'no_fault_found' | 'beyond_repair';
      testPassed?: boolean | null;
      completedOn: string;
      parts?: PartInput[];
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRma(trx, ctx.companyId!, id);
      if (!['received', 'in_repair'].includes(r.status))
        throw new ConflictException('Repairs are recorded on a received unit');
      if (input.result === 'repaired' && input.testPassed === false)
        throw new UnprocessableEntityException('A unit that failed its test is not repaired');
      await trx
        .insertInto('repair_records')
        .values({
          company_id: ctx.companyId!,
          rma_id: id,
          technician_id: ctx.user!.id,
          diagnosis: input.diagnosis,
          work_performed: input.workPerformed ?? null,
          labour_hours: input.labourHours ?? '0',
          result: input.result,
          test_passed: input.testPassed ?? null,
          completed_on: input.completedOn,
        })
        .execute();
      if (input.parts?.length)
        await this.maintenance.issueParts(
          trx,
          ctx,
          {
            sourceType: 'rma',
            sourceId: id,
            sourceNumber: r.number,
            expenseKey: r.coverage === 'chargeable' ? 'cogs' : 'warranty_expense',
          },
          input.parts.map((p) => ({ ...p, chargeable: r.coverage === 'chargeable' })),
        );
      await trx
        .updateTable('rmas')
        .set({ status: 'in_repair', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'rma.repair_recorded',
        entityType: 'rma',
        entityId: id,
        after: { result: input.result, diagnosis: input.diagnosis },
      });
    });
    return this.rma(ctx, id);
  }

  /**
   * Finish the RMA. Replace: a replacement unit leaves stock (warranty cost
   * unless chargeable) and becomes the customer's installed asset, keeping
   * the remaining warranty. Credit: a credit note against the invoice.
   */
  async completeRma(
    ctx: RequestContext,
    id: string,
    input: {
      outcome:
        | 'repaired'
        | 'replaced'
        | 'credited'
        | 'no_fault_found'
        | 'beyond_repair'
        | 'returned_unrepaired';
      replacement?: {
        productId?: string | null;
        locationId: string;
        serialId?: string | null;
        lotId?: string | null;
      } | null;
      creditInvoiceId?: string | null;
      creditAmount?: string | null;
      shippedBackOn?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const r0 = await this.findRma(this.db, companyId, id);
    const approvedNow = await this.approvals.check(companyId, 'rma', id, this.materialFields(r0));
    if (['replaced', 'credited'].includes(input.outcome) && !approvedNow.approved)
      throw new ConflictException('Replacing or crediting needs the RMA approved as it stands');
    if (input.outcome === 'replaced' && r0.resolution !== 'replace')
      throw new ConflictException('The approved resolution is not a replacement');
    if (input.outcome === 'credited' && r0.resolution !== 'credit')
      throw new ConflictException('The approved resolution is not a credit');
    let creditNoteId: string | null = null;
    if (input.outcome === 'credited') {
      if (!input.creditInvoiceId || !input.creditAmount)
        throw new UnprocessableEntityException('Give the invoice to credit and the amount');
      if (
        new Decimal(input.creditAmount).gt(new Decimal(r0.estimated_value).times(1.0001)) &&
        new Decimal(r0.estimated_value).gt(0)
      )
        throw new UnprocessableEntityException(
          'The credit exceeds the approved value; change the RMA and approve it again',
        );
      const inv = await this.db
        .selectFrom('customer_invoices')
        .select(['id', 'customer_id'])
        .where('id', '=', input.creditInvoiceId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!inv || inv.customer_id !== r0.customer_id)
        throw new UnprocessableEntityException("The invoice is not this customer's");
      const sr = await this.posting.taxCode(this.db, companyId, 'SR');
      const cn = await this.invoices.creditNote(ctx, inv.id, {
        reason: `${r0.number}: ${r0.reason}`,
        lines: [
          {
            description: `Credit for returned unit ${r0.serial_no ?? ''} (${r0.number})`.trim(),
            quantity: '1',
            unitPrice: input.creditAmount,
            taxCodeId: sr.id,
          },
        ],
      });
      creditNoteId = cn.id;
    }
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRma(trx, companyId, id);
      if (['completed', 'closed', 'cancelled'].includes(r.status))
        throw new ConflictException(`${r.number} is ${r.status}`);
      if (!['approved', 'received', 'in_repair'].includes(r.status))
        throw new ConflictException('The RMA is not approved');
      const set: Record<string, unknown> = {
        status: 'completed',
        outcome: input.outcome,
        shipped_back_on: input.shippedBackOn ?? null,
        credit_note_id: creditNoteId,
        updated_at: new Date(),
      };
      const old = r.installed_asset_id
        ? await this.findAsset(trx, companyId, r.installed_asset_id)
        : null;
      if (input.outcome === 'replaced') {
        if (!input.replacement)
          throw new UnprocessableEntityException('Give the replacement unit from stock');
        const productId = input.replacement.productId ?? r.product_id;
        const [move] = await this.ledger.post(trx, ctx, [
          {
            moveType: 'issue',
            productId,
            serialId: input.replacement.serialId ?? null,
            lotId: input.replacement.lotId ?? null,
            fromLocationId: input.replacement.locationId,
            toLocationId: null,
            quantity: r.quantity,
            sourceType: 'rma',
            sourceId: id,
            sourceNumber: r.number,
            reason: `Replacement for ${r.serial_no ?? r.number}`,
            expenseKey: r.coverage === 'chargeable' ? 'cogs' : 'warranty_expense',
          },
        ]);
        await trx
          .insertInto('parts_consumption')
          .values({
            company_id: companyId,
            source_type: 'rma',
            source_id: id,
            product_id: productId,
            location_id: input.replacement.locationId,
            serial_id: input.replacement.serialId ?? null,
            lot_id: input.replacement.lotId ?? null,
            quantity: r.quantity,
            unit_cost: move.unit_cost,
            value: move.value,
            chargeable: r.coverage === 'chargeable',
            stock_move_id: move.id,
            created_by: ctx.user!.id,
          })
          .execute();
        set.replacement_serial_id = input.replacement.serialId ?? null;
        if (old) {
          await trx
            .updateTable('installed_assets')
            .set({ status: 'replaced', updated_at: new Date() })
            .where('id', '=', old.id)
            .execute();
          const fresh = await this.insertAsset(trx, ctx, {
            customerId: old.customer_id,
            productId,
            serialId: input.replacement.serialId ?? null,
            quantity: old.quantity,
            salesOrderId: old.sales_order_id,
            projectId: old.project_id,
            siteName: old.site_name,
            siteAddress: old.site_address,
            installedOn: await this.posting.today(trx, companyId),
            warrantyPolicyId: old.warranty_policy_id,
            notes: `Replaces ${old.number} under ${r.number}`,
          });
          // The replacement keeps the original warranty end (assumption: no warranty restart).
          await trx
            .updateTable('installed_assets')
            .set({
              warranty_start: old.warranty_start,
              warranty_end: old.warranty_end,
              extended_warranty_end: old.extended_warranty_end,
              sla_id: old.sla_id,
            })
            .where('id', '=', fresh.id)
            .execute();
          await trx
            .updateTable('installed_assets')
            .set({ replaced_by_id: fresh.id })
            .where('id', '=', old.id)
            .execute();
          set.replacement_asset_id = fresh.id;
        }
      } else if (old && old.status === 'under_repair') {
        await trx
          .updateTable('installed_assets')
          .set({
            status: input.outcome === 'beyond_repair' ? 'decommissioned' : 'active',
            updated_at: new Date(),
          })
          .where('id', '=', old.id)
          .execute();
      }
      await trx.updateTable('rmas').set(set).where('id', '=', id).execute();
      await this.audit.record(trx, ctx, {
        action: 'rma.completed',
        entityType: 'rma',
        entityId: id,
        after: { outcome: input.outcome, credit_note_id: creditNoteId },
      });
      await emitEvent(trx, {
        companyId,
        type: 'rma.completed',
        aggregateType: 'rma',
        aggregateId: id,
        payload: {
          number: r.number,
          outcome: input.outcome,
          product_id: r.product_id,
          serial_no: r.serial_no,
        },
      });
    });
    return this.rma(ctx, id);
  }

  async closeRma(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRma(trx, ctx.companyId!, id);
      if (!['completed', 'rejected'].includes(r.status))
        throw new ConflictException('Complete the RMA first');
      await trx
        .updateTable('rmas')
        .set({ status: 'closed', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, { action: 'rma.closed', entityType: 'rma', entityId: id });
    });
    return this.rma(ctx, id);
  }

  async cancelRma(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRma(trx, ctx.companyId!, id);
      if (!['draft', 'pending_approval', 'approved', 'rejected'].includes(r.status))
        throw new ConflictException(`A ${r.status} RMA cannot be cancelled`);
      await trx
        .updateTable('rmas')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'rma.cancelled',
        entityType: 'rma',
        entityId: id,
      });
    });
    return this.rma(ctx, id);
  }

  // -------------------------------------------------------------------------

  private assertEngineer(ctx: RequestContext, t: { assigned_to: string | null; number: string }) {
    if (ctx.permissions?.has('service.manage')) return;
    if (t.assigned_to !== ctx.user!.id)
      throw new ForbiddenException(`${t.number} is not assigned to you`);
  }

  private async findAsset(executor: Kysely<DB>, companyId: string, id: string) {
    const a = await executor
      .selectFrom('installed_assets')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Installed asset not found');
    return a;
  }

  private async findTicket(executor: Kysely<DB>, companyId: string, id: string) {
    const t = await executor
      .selectFrom('service_tickets')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  private async lockTicket(trx: Kysely<DB>, companyId: string, id: string) {
    const t = await trx
      .selectFrom('service_tickets')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  private async findRma(executor: Kysely<DB>, companyId: string, id: string) {
    const r = await executor
      .selectFrom('rmas')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!r) throw new NotFoundException('RMA not found');
    return r;
  }

  private async lockRma(trx: Kysely<DB>, companyId: string, id: string) {
    const r = await trx
      .selectFrom('rmas')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!r) throw new NotFoundException('RMA not found');
    return r;
  }
}
