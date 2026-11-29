import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import { rethrowUnique } from '../../common/db-errors';
import { isUuid, likePattern, loose } from '../../common/columns';
import type { RequestContext } from '../../common/auth-context';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService, diff } from '../audit/audit.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';

type Row = Record<string, unknown>;

export interface BomLineInput {
  componentProductId: string;
  quantity: string;
  scrapPct?: string;
  reference?: string | null;
  notes?: string | null;
}

export interface RolledCost {
  /** Unit cost in the company currency, or null when a cost is missing. */
  unitCost: string | null;
  source: 'bom' | 'standard_cost' | 'missing';
  /** SKUs with no cost anywhere in the structure. */
  missing: string[];
}

interface ProductCostRow {
  id: string;
  sku: string;
  standard_cost: string | null;
  cost_currency: string;
  supplier_discount_pct: string;
}

const MAX_DEPTH = 20;

/**
 * Product master (SKUs) and multi-level bills of material.
 *
 * A BoM revision moves draft → in_review → approved → released. "Review" is
 * the approval engine (document type 'bom'), so who reviews and approves is
 * configured under Approval rules like any other document. Releasing makes
 * the revision the product's current structure and the previous one
 * obsolete. Released revisions are frozen: changes go into a new revision.
 */
@Injectable()
export class EngineeringService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly approvals: ApprovalsService,
    private readonly settings: SalesSettingsService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('bom', async (trx, ctx, outcome) => {
      // Requests from the generic endpoint may carry non-UUID ids.
      if (!isUuid(outcome.documentId)) return;
      const bom = await trx
        .selectFrom('boms')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      // Ignore outcomes for an older round (the BoM was resubmitted since).
      if (!bom || bom.status !== 'in_review' || bom.approval_round !== outcome.revision) return;
      const status = outcome.status === 'approved' ? 'approved' : 'draft';
      await trx
        .updateTable('boms')
        .set({ status, updated_at: new Date() })
        .where('id', '=', bom.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `bom.${outcome.status}`,
        entityType: 'bom',
        entityId: bom.id,
        before: { status: bom.status },
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Products
  // -------------------------------------------------------------------------

  listProducts(companyId: string, f: { search?: string; kind?: string; status?: string }) {
    let q = this.db
      .selectFrom('products as p')
      .selectAll('p')
      .select((eb) =>
        eb
          .selectFrom('boms as b')
          .select('b.revision')
          .whereRef('b.product_id', '=', 'p.id')
          .where('b.status', '=', 'released')
          .as('released_revision'),
      )
      .where('p.company_id', '=', companyId)
      .orderBy('p.sku')
      .limit(1000);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) => eb.or([eb('p.sku', 'ilike', like), eb('p.name', 'ilike', like)]));
    }
    if (f.kind) q = q.where('p.kind', '=', f.kind as never);
    if (f.status) q = q.where('p.status', '=', f.status as never);
    return q.execute();
  }

  async getProduct(companyId: string, id: string) {
    const product = await this.db
      .selectFrom('products')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!product) throw new NotFoundException('Product not found');
    const boms = await this.db
      .selectFrom('boms as b')
      .leftJoin('users as u', 'u.id', 'b.released_by')
      .selectAll('b')
      .select([
        'u.display_name as released_by_name',
        (eb) =>
          eb
            .selectFrom('bom_lines')
            .select(sql<string>`count(*)`.as('n'))
            .whereRef('bom_lines.bom_id', '=', 'b.id')
            .as('line_count'),
      ])
      .where('b.product_id', '=', id)
      .orderBy('b.revision', 'desc')
      .execute();
    const usedIn = await this.db
      .selectFrom('bom_lines as l')
      .innerJoin('boms as b', 'b.id', 'l.bom_id')
      .innerJoin('products as p', 'p.id', 'b.product_id')
      .select(['p.id', 'p.sku', 'p.name', 'b.revision', 'b.status', 'l.quantity'])
      .where('l.component_product_id', '=', id)
      .where('b.status', 'in', ['released', 'draft', 'in_review', 'approved'])
      .orderBy('p.sku')
      .execute();
    const cost = await this.rolledCost(companyId, id);
    return { ...product, boms, used_in: usedIn, rolled_cost: cost };
  }

  async createProduct(ctx: RequestContext, values: Row) {
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('products')
          .values(loose({ ...values, company_id: ctx.companyId!, created_by: ctx.user!.id }))
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'product.created',
          entityType: 'product',
          entityId: row.id,
          after: row,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `SKU '${values.sku}' already exists`));
  }

  async updateProduct(ctx: RequestContext, id: string, patch: Row) {
    const before = await this.db
      .selectFrom('products')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!before) throw new NotFoundException('Product not found');
    const changes = diff(before as unknown as Row, patch);
    if (!changes.changed) return before;
    if (patch.tracking !== undefined && patch.tracking !== before.tracking) {
      // Lots and serials are recorded on every stock move; switching the
      // tracking mode with stock history would leave the ledger inconsistent.
      const moved = await this.db
        .selectFrom('stock_moves')
        .select('id')
        .where('product_id', '=', id)
        .limit(1)
        .executeTakeFirst();
      if (moved)
        throw new ConflictException(
          'This product already has stock movements; its lot/serial tracking cannot change',
        );
    }
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .updateTable('products')
          .set(loose({ ...patch, updated_at: new Date() }))
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'product.updated',
          entityType: 'product',
          entityId: id,
          before: changes.before,
          after: changes.after,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `SKU '${patch.sku}' already exists`));
  }

  // -------------------------------------------------------------------------
  // BoM revisions
  // -------------------------------------------------------------------------

  /** New draft revision, copied from another revision (default: the released one). */
  async createBom(
    ctx: RequestContext,
    productId: string,
    input: { copyFromBomId?: string | null; notes?: string | null; changeSummary?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const product = await this.db
      .selectFrom('products')
      .select(['id', 'kind'])
      .where('id', '=', productId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!product) throw new NotFoundException('Product not found');
    if (product.kind === 'service' || product.kind === 'raw_material') {
      throw new UnprocessableEntityException('Services and raw materials have no bill of material');
    }
    const id = await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('boms')
        .select(['id', 'revision', 'status', 'base_quantity'])
        .where('product_id', '=', productId)
        .orderBy('revision', 'desc')
        .forUpdate()
        .execute();
      if (existing.some((b) => b.status === 'draft' || b.status === 'in_review')) {
        throw new ConflictException(
          'This product already has a revision in draft or review. Finish or edit that one.',
        );
      }
      const source = input.copyFromBomId
        ? existing.find((b) => b.id === input.copyFromBomId)
        : existing.find((b) => b.status === 'released');
      if (input.copyFromBomId && !source)
        throw new NotFoundException('Revision to copy from not found for this product');
      const bom = await trx
        .insertInto('boms')
        .values({
          company_id: companyId,
          product_id: productId,
          revision: (existing[0]?.revision ?? 0) + 1,
          base_quantity: source?.base_quantity ?? '1',
          notes: input.notes ?? null,
          change_summary: input.changeSummary ?? null,
          created_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      if (source) {
        await sql`
          INSERT INTO bom_lines (bom_id, line_no, component_product_id, quantity, scrap_pct, reference, notes)
          SELECT ${bom.id}::uuid, line_no, component_product_id, quantity, scrap_pct, reference, notes
          FROM bom_lines WHERE bom_id = ${source.id}::uuid`.execute(trx);
      }
      await this.audit.record(trx, ctx, {
        action: 'bom.created',
        entityType: 'bom',
        entityId: bom.id,
        after: { product_id: productId, revision: bom.revision, copied_from: source?.id ?? null },
      });
      return bom.id;
    });
    return this.getBom(companyId, id);
  }

  async getBom(companyId: string, id: string) {
    const bom = await this.db
      .selectFrom('boms as b')
      .innerJoin('products as p', 'p.id', 'b.product_id')
      .leftJoin('users as rb', 'rb.id', 'b.released_by')
      .leftJoin('users as cb', 'cb.id', 'b.created_by')
      .selectAll('b')
      .select([
        'p.sku as product_sku',
        'p.name as product_name',
        'p.uom as product_uom',
        'rb.display_name as released_by_name',
        'cb.display_name as created_by_name',
      ])
      .where('b.id', '=', id)
      .where('b.company_id', '=', companyId)
      .executeTakeFirst();
    if (!bom) throw new NotFoundException('BoM not found');
    const lines = await this.bomLines(this.db, id);
    const tree = await this.explode(companyId, id);
    const cost = await this.bomCost(companyId, id);
    const approval = await this.approvals.check(
      companyId,
      'bom',
      id,
      this.materialFields(bom, lines),
    );
    const approvalRequest = approval.requestId
      ? await this.db
          .selectFrom('approval_requests')
          .select(['id', 'status', 'document_revision', 'submitted_at', 'completed_at'])
          .where('id', '=', approval.requestId)
          .executeTakeFirst()
      : null;
    return { ...bom, lines, tree, rolled_cost: cost, approval, approval_request: approvalRequest };
  }

  /** Replace the lines of a draft revision. */
  async updateBom(
    ctx: RequestContext,
    id: string,
    input: {
      baseQuantity?: string;
      notes?: string | null;
      changeSummary?: string | null;
      lines?: BomLineInput[];
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const bom = await this.lockBom(trx, companyId, id);
      if (bom.status !== 'draft') {
        throw new ConflictException(
          `Only draft revisions can be edited (this one is ${bom.status}). Create a new revision.`,
        );
      }
      const header = {
        ...(input.baseQuantity !== undefined && { base_quantity: input.baseQuantity }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.changeSummary !== undefined && { change_summary: input.changeSummary }),
      };
      await trx
        .updateTable('boms')
        .set({ ...header, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      if (input.lines) {
        await this.checkLines(trx, companyId, bom.product_id, input.lines);
        await trx.deleteFrom('bom_lines').where('bom_id', '=', id).execute();
        if (input.lines.length) {
          await trx
            .insertInto('bom_lines')
            .values(
              input.lines.map((l, i) => ({
                bom_id: id,
                line_no: (i + 1) * 10,
                component_product_id: l.componentProductId,
                quantity: l.quantity,
                scrap_pct: l.scrapPct ?? '0',
                reference: l.reference ?? null,
                notes: l.notes ?? null,
              })),
            )
            .execute();
        }
      }
      await this.audit.record(trx, ctx, {
        action: 'bom.updated',
        entityType: 'bom',
        entityId: id,
        after: { ...header, ...(input.lines && { line_count: input.lines.length }) },
      });
    });
    return this.getBom(companyId, id);
  }

  /** Send a draft revision to review (the approval engine). */
  async submitBom(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const bom = await this.lockBom(trx, companyId, id);
      if (bom.status !== 'draft') throw new ConflictException(`This revision is ${bom.status}`);
      const lines = await this.bomLines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one component first');
      await this.checkLines(
        trx,
        companyId,
        bom.product_id,
        lines.map((l) => ({ componentProductId: l.component_product_id, quantity: l.quantity })),
      );
      const round = bom.approval_round + 1;
      const product = await trx
        .selectFrom('products')
        .select(['sku', 'name'])
        .where('id', '=', bom.product_id)
        .executeTakeFirstOrThrow();
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'bom',
          documentId: id,
          documentNumber: `${product.sku} rev ${bom.revision}`,
          revision: round,
          title: `BoM ${product.sku} rev ${bom.revision}: ${product.name}`,
          materialFields: this.materialFields(bom, lines),
        },
        trx,
      );
      await trx
        .updateTable('boms')
        .set({
          approval_round: round,
          status: request.status === 'approved' ? 'approved' : 'in_review',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bom.submitted',
        entityType: 'bom',
        entityId: id,
        after: { round, request_id: request.id },
      });
    });
    return this.getBom(companyId, id);
  }

  /** Pull a revision back from review into draft. */
  async withdrawBom(ctx: RequestContext, id: string) {
    const bom = await this.lockBom(this.db, ctx.companyId!, id);
    if (bom.status !== 'in_review') throw new ConflictException(`This revision is ${bom.status}`);
    const pending = await this.db
      .selectFrom('approval_requests')
      .select('id')
      .where('company_id', '=', ctx.companyId!)
      .where('document_type', '=', 'bom')
      .where('document_id', '=', id)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    if (pending) await this.approvals.cancel(ctx, pending.id, 'Withdrawn for changes');
    return this.getBom(ctx.companyId!, id);
  }

  /** Make an approved revision the product's current structure. */
  async releaseBom(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const bom = await this.lockBom(trx, companyId, id);
      if (bom.status !== 'approved')
        throw new ConflictException('Only approved revisions can be released');
      const lines = await this.bomLines(trx, id);
      const check = await this.approvals.check(
        companyId,
        'bom',
        id,
        this.materialFields(bom, lines),
        trx,
      );
      if (!check.approved)
        throw new ConflictException(
          `The approval no longer matches this revision (${check.reason})`,
        );
      // Another BoM may have been released since this one was checked.
      await this.checkLines(
        trx,
        companyId,
        bom.product_id,
        lines.map((l) => ({ componentProductId: l.component_product_id, quantity: l.quantity })),
      );
      const now = new Date();
      const previous = await trx
        .updateTable('boms')
        .set({ status: 'obsolete', updated_at: now })
        .where('product_id', '=', bom.product_id)
        .where('status', '=', 'released')
        .returning(['id', 'revision'])
        .execute();
      await trx
        .updateTable('boms')
        .set({ status: 'released', released_at: now, released_by: ctx.user!.id, updated_at: now })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bom.released',
        entityType: 'bom',
        entityId: id,
        after: { revision: bom.revision, obsoleted: previous },
      });
    });
    return this.getBom(companyId, id);
  }

  // -------------------------------------------------------------------------
  // Structure and cost
  // -------------------------------------------------------------------------

  /**
   * Multi-level explosion of a revision: its own lines, then each
   * component's released BoM below it. Quantities are per one unit of the
   * top product (line qty × (1 + scrap) ÷ base quantity, multiplied down).
   */
  async explode(companyId: string, bomId: string) {
    const out: {
      level: number;
      product_id: string;
      sku: string;
      name: string;
      uom: string;
      quantity_per: string;
      extended_quantity: string;
      released_revision: number | null;
    }[] = [];
    const walk = async (id: string, level: number, multiplier: Decimal, path: string[]) => {
      if (level > MAX_DEPTH) throw new UnprocessableEntityException('BoM is nested too deeply');
      const bom = await this.db
        .selectFrom('boms')
        .select(['base_quantity', 'product_id'])
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirstOrThrow();
      for (const l of await this.bomLines(this.db, id)) {
        const per = new Decimal(l.quantity)
          .times(new Decimal(1).plus(new Decimal(l.scrap_pct).div(100)))
          .div(bom.base_quantity);
        const ext = per.times(multiplier);
        const child = await this.releasedBom(this.db, l.component_product_id);
        out.push({
          level,
          product_id: l.component_product_id,
          sku: l.sku,
          name: l.name,
          uom: l.uom,
          quantity_per: per.toDecimalPlaces(6).toString(),
          extended_quantity: ext.toDecimalPlaces(6).toString(),
          released_revision: child?.revision ?? null,
        });
        if (child && !path.includes(l.component_product_id)) {
          await walk(child.id, level + 1, ext, [...path, l.component_product_id]);
        }
      }
    };
    const root = await this.db
      .selectFrom('boms')
      .select('product_id')
      .where('id', '=', bomId)
      .executeTakeFirstOrThrow();
    await walk(bomId, 1, new Decimal(1), [root.product_id]);
    return out;
  }

  /** Cost of one unit of the BoM's product, rolled up from its components. */
  async bomCost(companyId: string, bomId: string): Promise<RolledCost> {
    const rates = (await this.settings.get(companyId)).fx_rates;
    const company = await this.db
      .selectFrom('companies')
      .select('base_currency')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const missing = new Set<string>();
    const cost = await this.costOfBom(bomId, rates, company.base_currency, missing, 0);
    return {
      unitCost: missing.size ? null : cost.toDecimalPlaces(6).toFixed(6),
      source: missing.size ? 'missing' : 'bom',
      missing: [...missing],
    };
  }

  /**
   * Unit cost of a product in the company currency: the released BoM
   * rolled up, or the purchase cost (after supplier discount) for bought-in
   * items. Used to prefill quotation lines.
   */
  async rolledCost(companyId: string, productId: string): Promise<RolledCost> {
    const released = await this.releasedBom(this.db, productId);
    if (released) return this.bomCost(companyId, released.id);
    const rates = (await this.settings.get(companyId)).fx_rates;
    const company = await this.db
      .selectFrom('companies')
      .select('base_currency')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const p = await this.db
      .selectFrom('products')
      .select(['id', 'sku', 'standard_cost', 'cost_currency', 'supplier_discount_pct'])
      .where('id', '=', productId)
      .executeTakeFirstOrThrow();
    const missing = new Set<string>();
    const c = this.purchaseCost(p, rates, company.base_currency, missing);
    return missing.size
      ? { unitCost: null, source: 'missing', missing: [...missing] }
      : { unitCost: c.toDecimalPlaces(6).toFixed(6), source: 'standard_cost', missing: [] };
  }

  private async costOfBom(
    bomId: string,
    rates: Record<string, string>,
    base: string,
    missing: Set<string>,
    depth: number,
  ): Promise<Decimal> {
    if (depth > MAX_DEPTH) throw new UnprocessableEntityException('BoM is nested too deeply');
    const bom = await this.db
      .selectFrom('boms')
      .select('base_quantity')
      .where('id', '=', bomId)
      .executeTakeFirstOrThrow();
    let total = new Decimal(0);
    for (const l of await this.bomLines(this.db, bomId)) {
      const child = await this.releasedBom(this.db, l.component_product_id);
      const unit = child
        ? await this.costOfBom(child.id, rates, base, missing, depth + 1)
        : this.purchaseCost(
            {
              id: l.component_product_id,
              sku: l.sku,
              standard_cost: l.standard_cost,
              cost_currency: l.cost_currency,
              supplier_discount_pct: l.supplier_discount_pct,
            },
            rates,
            base,
            missing,
          );
      const qty = new Decimal(l.quantity).times(
        new Decimal(1).plus(new Decimal(l.scrap_pct).div(100)),
      );
      total = total.plus(unit.times(qty));
    }
    return total.div(bom.base_quantity);
  }

  private purchaseCost(
    p: ProductCostRow,
    rates: Record<string, string>,
    base: string,
    missing: Set<string>,
  ): Decimal {
    if (p.standard_cost === null) {
      missing.add(p.sku);
      return new Decimal(0);
    }
    const rate = p.cost_currency === base ? '1' : rates[p.cost_currency];
    if (!rate) {
      missing.add(`${p.sku} (no ${p.cost_currency} rate)`);
      return new Decimal(0);
    }
    return new Decimal(p.standard_cost)
      .times(new Decimal(1).minus(new Decimal(p.supplier_discount_pct).div(100)))
      .times(rate);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private bomLines(executor: Kysely<DB>, bomId: string) {
    return executor
      .selectFrom('bom_lines as l')
      .innerJoin('products as p', 'p.id', 'l.component_product_id')
      .selectAll('l')
      .select([
        'p.sku',
        'p.name',
        'p.uom',
        'p.kind',
        'p.standard_cost',
        'p.cost_currency',
        'p.supplier_discount_pct',
      ])
      .where('l.bom_id', '=', bomId)
      .orderBy('l.line_no')
      .execute();
  }

  private releasedBom(executor: Kysely<DB>, productId: string) {
    return executor
      .selectFrom('boms')
      .select(['id', 'revision'])
      .where('product_id', '=', productId)
      .where('status', '=', 'released')
      .executeTakeFirst();
  }

  private async lockBom(executor: Kysely<DB>, companyId: string, id: string) {
    const bom = await executor
      .selectFrom('boms')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!bom) throw new NotFoundException('BoM not found');
    return bom;
  }

  /**
   * Components must exist in the company, be distinct, and must not contain
   * the parent anywhere in their released structure (no cycles).
   */
  private async checkLines(
    executor: Kysely<DB>,
    companyId: string,
    productId: string,
    lines: Pick<BomLineInput, 'componentProductId' | 'quantity'>[],
  ) {
    const ids = lines.map((l) => l.componentProductId);
    if (new Set(ids).size !== ids.length)
      throw new BadRequestException('Each component may appear only once; add up the quantities');
    if (ids.includes(productId)) throw new BadRequestException('A product cannot contain itself');
    if (!ids.length) return;
    const found = await executor
      .selectFrom('products')
      .select(['id', 'sku', 'kind'])
      .where('company_id', '=', companyId)
      .where('id', 'in', ids)
      .execute();
    if (found.length !== ids.length) throw new BadRequestException('Unknown component product');
    const service = found.find((p) => p.kind === 'service');
    if (service) throw new BadRequestException(`${service.sku} is a service, not a component`);

    // Walk down the released structures of the components looking for the parent.
    const seen = new Set<string>();
    let frontier = ids;
    for (let depth = 0; frontier.length && depth <= MAX_DEPTH; depth++) {
      const children = await executor
        .selectFrom('boms as b')
        .innerJoin('bom_lines as l', 'l.bom_id', 'b.id')
        .select('l.component_product_id')
        .where('b.product_id', 'in', frontier)
        .where('b.status', '=', 'released')
        .execute();
      const next = [];
      for (const c of children) {
        if (c.component_product_id === productId) {
          throw new BadRequestException(
            'That would create a loop: a component already contains this product in its BoM',
          );
        }
        if (!seen.has(c.component_product_id)) {
          seen.add(c.component_product_id);
          next.push(c.component_product_id);
        }
      }
      frontier = next;
    }
  }

  private materialFields(
    bom: { base_quantity: string; product_id: string },
    lines: { component_product_id: string; quantity: string; scrap_pct: string }[],
  ) {
    return {
      product: bom.product_id,
      base_quantity: new Decimal(bom.base_quantity).toString(),
      lines: lines.map((l) => ({
        component: l.component_product_id,
        quantity: new Decimal(l.quantity).toString(),
        scrap_pct: new Decimal(l.scrap_pct).toString(),
      })),
    };
  }
}
