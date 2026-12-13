import { rateOn } from '../fx/fx.service';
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
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { likePattern, loose, normalizedName } from '../../common/columns';
import { rethrowUnique } from '../../common/db-errors';
import { AuditService, diff } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { commentTrnForReview, placeTrn } from '../../common/trn';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { usersWithPermission } from '../../common/permission-users';

type Row = Record<string, unknown>;

/**
 * Rate to convert an amount in `currency` into the company currency (AED),
 * from the exchange rates kept with the costing defaults.
 */
export async function fxToBase(
  settings: SalesSettingsService,
  executor: Kysely<DB>,
  companyId: string,
  currency: string,
  onDate?: string,
): Promise<Decimal> {
  const company = await executor
    .selectFrom('companies')
    .select('base_currency')
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();
  if (currency === company.base_currency) return new Decimal(1);
  const dated = await rateOn(executor, companyId, currency, onDate);
  if (dated) return dated;
  const rate = (await settings.get(companyId, executor)).fx_rates[currency];
  if (!rate)
    throw new UnprocessableEntityException(
      `No exchange rate for ${currency}. Add it under Finance › Exchange rates, or give the rate.`,
    );
  return new Decimal(rate);
}

/**
 * Suppliers, the approved vendor list (status), and supplier price lists.
 * Performance (on-time delivery, inspection rejects, spend) is computed from
 * purchase orders and receipts rather than typed in.
 */
@Injectable()
export class SuppliersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly notifications: NotificationsService,
  ) {}

  list(companyId: string, f: { search?: string; status?: string }) {
    let q = this.db
      .selectFrom('suppliers')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('name')
      .limit(500);
    if (f.status) q = q.where('status', '=', f.status as never);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('name', 'ilike', like),
          eb('code', 'ilike', like),
          eb('category', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(companyId: string, id: string) {
    const s = await this.db
      .selectFrom('suppliers as s')
      .leftJoin('users as a', 'a.id', 's.approved_by')
      .selectAll('s')
      .select('a.display_name as approved_by_name')
      .where('s.id', '=', id)
      .where('s.company_id', '=', companyId)
      .executeTakeFirst();
    if (!s) throw new NotFoundException('Supplier not found');
    const items = await this.db
      .selectFrom('supplier_items as i')
      .innerJoin('products as p', 'p.id', 'i.product_id')
      .selectAll('i')
      .select(['p.sku', 'p.name as product_name', 'p.uom'])
      .where('i.supplier_id', '=', id)
      .orderBy('p.sku')
      .execute();
    return {
      ...s,
      bank_verification_pending: bankPending(s),
      items,
      performance: await this.performance(id),
    };
  }

  /**
   * Confirm a supplier's changed bank details (a call-back on a number
   * already on file). Must be someone other than the person who changed
   * them; until then the supplier cannot be paid.
   */
  async verifyBank(ctx: RequestContext, id: string, note: string) {
    await this.db.transaction().execute(async (trx) => {
      const s = await trx
        .selectFrom('suppliers')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!s) throw new NotFoundException('Supplier not found');
      if (!bankPending(s))
        throw new ConflictException('There is no bank detail change waiting for verification');
      if (s.bank_changed_by === ctx.user!.id)
        throw new ForbiddenException(
          'The person who changed the bank details cannot verify them; ask another finance user',
        );
      await trx
        .updateTable('suppliers')
        .set({
          bank_verified_at: new Date(),
          bank_verified_by: ctx.user!.id,
          bank_verify_note: note,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'supplier.bank_verified',
        entityType: 'supplier',
        entityId: id,
        after: { note, changed_at: s.bank_changed_at, changed_by: s.bank_changed_by },
      });
    });
    return this.get(ctx.companyId!, id);
  }

  /** On-time delivery, inspection rejects and spend, from POs and receipts. */
  async performance(supplierId: string) {
    const po = await this.db
      .selectFrom('purchase_orders')
      .select([
        sql<number>`count(*) FILTER (WHERE status NOT IN ('draft','cancelled','rejected','pending_approval','approved'))::int`.as(
          'issued_orders',
        ),
        sql<string>`coalesce(sum(total_base) FILTER (WHERE status IN ('issued','partially_received','received','closed')), 0)`.as(
          'spend_base',
        ),
      ])
      .where('supplier_id', '=', supplierId)
      .executeTakeFirstOrThrow();
    const receipts = await this.db
      .selectFrom('goods_receipts as g')
      .innerJoin('purchase_orders as po', 'po.id', 'g.purchase_order_id')
      .select([
        sql<number>`count(*)::int`.as('receipts'),
        sql<number>`count(*) FILTER (WHERE po.expected_delivery IS NOT NULL)::int`.as(
          'with_due_date',
        ),
        sql<number>`count(*) FILTER (WHERE po.expected_delivery IS NOT NULL AND g.received_at::date <= po.expected_delivery)::int`.as(
          'on_time',
        ),
      ])
      .where('g.supplier_id', '=', supplierId)
      .executeTakeFirstOrThrow();
    const quality = await this.db
      .selectFrom('goods_receipt_lines as l')
      .innerJoin('goods_receipts as g', 'g.id', 'l.goods_receipt_id')
      .select([
        sql<string>`coalesce(sum(l.accepted_qty + l.rejected_qty) FILTER (WHERE l.inspection_status <> 'not_required'), 0)`.as(
          'inspected',
        ),
        sql<string>`coalesce(sum(l.rejected_qty), 0)`.as('rejected'),
      ])
      .where('g.supplier_id', '=', supplierId)
      .executeTakeFirstOrThrow();
    const inspected = new Decimal(quality.inspected);
    return {
      issued_orders: po.issued_orders,
      spend_base: new Decimal(po.spend_base).toFixed(2),
      receipts: receipts.receipts,
      on_time_pct: receipts.with_due_date
        ? new Decimal(receipts.on_time).div(receipts.with_due_date).times(100).toFixed(1)
        : null,
      reject_pct: inspected.gt(0)
        ? new Decimal(quality.rejected).div(inspected).times(100).toFixed(1)
        : null,
    };
  }

  /**
   * Find a supplier by UAE TRN, else by name (ignoring case, punctuation and legal
   * suffixes such as LLC). Used by data migration.
   */
  async findByTrnOrName(companyId: string, trn: string | null | undefined, name: string) {
    if (trn) {
      const byTrn = await this.db
        .selectFrom('suppliers')
        .select(['id', 'code', 'name'])
        .where('company_id', '=', companyId)
        .where((eb) => eb.or([eb('vat_trn', '=', trn), eb('vat_trn_as_printed', '=', trn.trim())]))
        .executeTakeFirst();
      if (byTrn) return byTrn;
    }
    const exact = await this.db
      .selectFrom('suppliers')
      .select(['id', 'code', 'name'])
      .where('company_id', '=', companyId)
      .where(sql<string>`lower(name)`, '=', name.trim().toLowerCase())
      .executeTakeFirst();
    if (exact) return exact;
    // Same name without legal suffixes and punctuation; only when it is unambiguous.
    const similar = await this.db
      .selectFrom('suppliers')
      .select(['id', 'code', 'name'])
      .where('company_id', '=', companyId)
      .where(normalizedName(sql.ref('name')), '=', normalizedName(sql.val(name)))
      .limit(2)
      .execute();
    return similar.length === 1 ? similar[0] : undefined;
  }

  async create(ctx: RequestContext, input: Row) {
    const { trnIssue: issue, ...values } = placeTrn(input);
    const companyId = ctx.companyId!;
    if (values.status === 'approved')
      throw new ForbiddenException(
        'A new supplier starts as prospective. Someone in Finance approves it onto the approved vendor list.',
      );
    try {
      const id = await this.db.transaction().execute(async (trx) => {
        const code =
          (values.code as string | undefined) ??
          (await this.sequences.next(trx, companyId, 'supplier'));
        const row = await trx
          .insertInto('suppliers')
          .values(
            loose({
              ...values,
              code,
              company_id: companyId,
              address: JSON.stringify(values.address ?? {}),
              bank_details: JSON.stringify(values.bank_details ?? {}),
              // Bank details entered with a new supplier need the same
              // second-person check as a change.
              ...(Object.keys(sortKeys(values.bank_details) as object).length && {
                bank_changed_at: new Date(),
                bank_changed_by: ctx.user!.id,
              }),
              created_by: ctx.user!.id,
            }),
          )
          .returning(['id', 'code', 'name', 'status'])
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'supplier.created',
          entityType: 'supplier',
          entityId: row.id,
          after: row,
        });
        if (row.status === 'prospective') await this.askForApproval(trx, ctx, row);
        if (issue)
          await commentTrnForReview(
            trx,
            ctx,
            'supplier',
            row.id,
            values.vat_trn_as_printed as string,
            issue,
          );
        return row.id;
      });
      return this.get(companyId, id);
    } catch (err) {
      rethrowUnique(err, 'That supplier code is already used');
    }
  }

  async update(ctx: RequestContext, id: string, input: Row) {
    const { trnIssue: issue, ...patch } = placeTrn(input);
    await this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('suppliers')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Supplier not found');
      if (patch.status === 'approved' && before.status !== 'approved')
        throw new ForbiddenException(
          'Suppliers are approved by Finance with "Approve supplier" on the supplier page, not by editing the status.',
        );
      const changes = diff(before as unknown as Record<string, unknown>, patch);
      if (!changes.changed) return;
      const values = { ...patch, updated_at: new Date() } as Row;
      if (patch.address !== undefined) values.address = JSON.stringify(patch.address);
      const bankChanged =
        patch.bank_details !== undefined &&
        JSON.stringify(sortKeys(patch.bank_details)) !==
          JSON.stringify(sortKeys(before.bank_details));
      if (patch.bank_details !== undefined)
        values.bank_details = JSON.stringify(patch.bank_details);
      if (bankChanged) {
        values.bank_changed_at = new Date();
        values.bank_changed_by = ctx.user!.id;
        values.bank_verified_at = null;
        values.bank_verified_by = null;
        values.bank_verify_note = null;
      }
      await trx.updateTable('suppliers').set(loose(values)).where('id', '=', id).execute();
      if (issue && patch.vat_trn_as_printed !== before.vat_trn_as_printed)
        await commentTrnForReview(
          trx,
          ctx,
          'supplier',
          id,
          patch.vat_trn_as_printed as string,
          issue,
        );
      await this.audit.record(trx, ctx, {
        // Status changes are the approved vendor list: audit them by name.
        action:
          patch.status && patch.status !== before.status
            ? `supplier.${patch.status}`
            : 'supplier.updated',
        entityType: 'supplier',
        entityId: id,
        before: changes.before,
        after: changes.after,
      });
      if (bankChanged) {
        // A separate, named event: the control report counts it and the
        // finance team is asked to verify before the next payment.
        await this.audit.record(trx, ctx, {
          action: 'supplier.bank_changed',
          entityType: 'supplier',
          entityId: id,
          before: { bank_details: before.bank_details },
          after: { bank_details: patch.bank_details },
        });
        const verifiers = (
          await usersWithPermission(trx, ctx.companyId!, 'finance.settings.manage')
        ).filter((u) => u !== ctx.user!.id);
        await this.notifications.notify(trx, {
          userIds: verifiers,
          companyId: ctx.companyId!,
          type: 'supplier.bank_changed',
          title: `Verify the new bank details of ${before.name} before it is paid`,
          body: 'Call the supplier on a number already on file, not one given with the change.',
          link: `/suppliers/${id}`,
          email: true,
        });
      }
    });
    return this.get(ctx.companyId!, id);
  }

  /**
   * Put a supplier on the approved vendor list (PUR-4). Finance approves,
   * never the buyer alone: whoever created the supplier cannot approve it.
   */
  async approve(ctx: RequestContext, id: string, note?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('suppliers')
        .select(['id', 'name', 'status', 'created_by'])
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Supplier not found');
      if (before.status === 'approved')
        throw new ConflictException(`${before.name} is already approved`);
      if (before.created_by === ctx.user!.id)
        throw new ForbiddenException(
          'You created this supplier, so someone else in Finance must approve it',
        );
      const at = new Date();
      await trx
        .updateTable('suppliers')
        .set({
          status: 'approved',
          approved_by: ctx.user!.id,
          approved_at: at,
          approval_note: note?.trim() || null,
          updated_at: at,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'supplier.approved',
        entityType: 'supplier',
        entityId: id,
        before: { status: before.status },
        after: { status: 'approved', note: note?.trim() || null },
      });
    });
    return this.get(ctx.companyId!, id);
  }

  /** Tell the approvers (Finance) that a new supplier is waiting for them. */
  private async askForApproval(
    trx: Kysely<DB>,
    ctx: RequestContext,
    supplier: { id: string; name: string },
  ) {
    const approvers = (
      await usersWithPermission(trx, ctx.companyId!, 'procurement.suppliers.approve')
    ).filter((u) => u !== ctx.user!.id);
    await this.notifications.notify(trx, {
      userIds: approvers,
      companyId: ctx.companyId!,
      type: 'supplier.approval_needed',
      title: `Approve new supplier ${supplier.name}`,
      body: 'Check its trade licence, TRN and bank details, then approve it on the supplier page.',
      link: `/suppliers/${supplier.id}`,
    });
  }

  async upsertItem(
    ctx: RequestContext,
    supplierId: string,
    input: {
      productId: string;
      supplierSku?: string | null;
      unitPrice: string;
      currency?: string;
      minOrderQty?: string;
      leadTimeDays?: number | null;
      isPreferred?: boolean;
      validUntil?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const supplier = await this.get(companyId, supplierId);
    await this.db.transaction().execute(async (trx) => {
      const product = await trx
        .selectFrom('products')
        .select('id')
        .where('id', '=', input.productId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!product) throw new UnprocessableEntityException('Unknown product');
      if (input.isPreferred) {
        await trx
          .updateTable('supplier_items')
          .set({ is_preferred: false })
          .where('product_id', '=', input.productId)
          .where('supplier_id', '!=', supplierId)
          .execute();
      }
      const values = {
        supplier_sku: input.supplierSku ?? null,
        unit_price: input.unitPrice,
        currency: input.currency ?? supplier.currency,
        min_order_qty: input.minOrderQty ?? '0',
        lead_time_days: input.leadTimeDays ?? null,
        is_preferred: input.isPreferred ?? false,
        valid_until: input.validUntil ?? null,
        updated_at: new Date(),
      };
      const row = await trx
        .insertInto('supplier_items')
        .values({
          company_id: companyId,
          supplier_id: supplierId,
          product_id: input.productId,
          ...values,
        })
        .onConflict((oc) => oc.columns(['supplier_id', 'product_id']).doUpdateSet(values))
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'supplier_item.saved',
        entityType: 'supplier',
        entityId: supplierId,
        after: { item_id: row.id, product_id: input.productId, unit_price: input.unitPrice },
      });
    });
    return this.get(companyId, supplierId);
  }

  async removeItem(ctx: RequestContext, supplierId: string, itemId: string) {
    await this.get(ctx.companyId!, supplierId);
    await this.db.transaction().execute(async (trx) => {
      const deleted = await trx
        .deleteFrom('supplier_items')
        .where('id', '=', itemId)
        .where('supplier_id', '=', supplierId)
        .returning(['product_id'])
        .executeTakeFirst();
      if (!deleted) throw new NotFoundException('Price list item not found');
      await this.audit.record(trx, ctx, {
        action: 'supplier_item.removed',
        entityType: 'supplier',
        entityId: supplierId,
        before: { item_id: itemId, product_id: deleted.product_id },
      });
    });
    return this.get(ctx.companyId!, supplierId);
  }

  /** Price list entry for a product: this supplier's, or else the preferred one. */
  async priceFor(executor: Kysely<DB>, productId: string, supplierId?: string | null) {
    let q = executor
      .selectFrom('supplier_items')
      .selectAll()
      .where('product_id', '=', productId)
      .where((eb) =>
        eb.or([eb('valid_until', 'is', null), eb('valid_until', '>=', sql<string>`CURRENT_DATE`)]),
      );
    q = supplierId ? q.where('supplier_id', '=', supplierId) : q.where('is_preferred', '=', true);
    return q.executeTakeFirst();
  }

  async requireApproved(executor: Kysely<DB>, companyId: string, supplierId: string) {
    const s = await executor
      .selectFrom('suppliers')
      .select(['id', 'name', 'status'])
      .where('id', '=', supplierId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!s) throw new UnprocessableEntityException('Unknown supplier');
    if (s.status !== 'approved')
      throw new UnprocessableEntityException(
        `${s.name} is not on the approved vendor list (status: ${s.status.replace('_', ' ')})`,
      );
    return s;
  }
}

/** A bank detail change waiting for a second person to verify it. */
export function bankPending(s: { bank_changed_at: Date | null; bank_verified_at: Date | null }) {
  return !!s.bank_changed_at && (!s.bank_verified_at || s.bank_verified_at < s.bank_changed_at);
}

function sortKeys(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v ?? {};
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== '' && x !== null && x !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
