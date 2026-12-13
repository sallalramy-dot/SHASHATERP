import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { normalizeUnit, parsePartNumber, PART_REVISIONS, UNITS } from '@shashat/shared';
import type { Kysely, Selectable } from 'kysely';
import { sql } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { rethrowUnique } from '../../common/db-errors';
import { DATABASE, Database } from '../../database/database';
import type { DB, ProductsTable } from '../../database/schema';
import { AuditService } from '../audit/audit.service';

type Row = Record<string, unknown>;
type Product = Selectable<ProductsTable>;

/** Keys that find the same item typed twice: model code, name, brand + part number. */
const KEYS = {
  sku: sql<string>`regexp_replace(lower(p.sku), '[^a-z0-9]', '', 'g')`,
  name: sql<string>`regexp_replace(lower(p.name), '[^a-z0-9]', '', 'g')`,
  brandMpn: sql<string>`CASE WHEN p.brand IS NOT NULL AND p.mpn IS NOT NULL
    THEN upper(regexp_replace(p.brand, '\\s', '', 'g')) || '|' || upper(regexp_replace(p.mpn, '\\s', '', 'g')) END`,
};

const DUPLICATE_REASON = {
  brand_mpn: 'same brand and part number',
  sku: 'same model code',
  name: 'same name',
} as const;

/** Bought-in goods carry brand + manufacturer part number (not services). */
export const isBoughtInGoods = (p: {
  is_purchased: boolean;
  is_manufactured: boolean;
  kind: string;
}) => p.is_purchased && !p.is_manufactured && p.kind !== 'service';

/**
 * The item master rules agreed on 3 Dec 2026 (docs/standards.md §4, ENG-1):
 * the fixed unit list, the category and family lists, brand + manufacturer
 * part number for bought-in goods, SHASHAT part numbers for own products,
 * duplicates, and the standard cost Manufacturing owns (ENG-4).
 */
@Injectable()
export class ItemMasterService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  // -------------------------------------------------------------------------
  // Lists
  // -------------------------------------------------------------------------

  async settings(companyId: string) {
    const [families, categories] = await Promise.all([
      this.db
        .selectFrom('product_families as f')
        .select([
          'f.code',
          'f.name',
          'f.is_software',
          'f.is_active',
          'f.next_seq',
          (eb) =>
            eb
              .selectFrom('products as p')
              .select(sql<string>`count(*)`.as('n'))
              .whereRef('p.company_id', '=', 'f.company_id')
              .whereRef('p.family', '=', 'f.code')
              .as('product_count'),
        ])
        .where('f.company_id', '=', companyId)
        .orderBy('f.code')
        .execute(),
      this.db
        .selectFrom('product_categories as c')
        .select([
          'c.name',
          'c.is_active',
          (eb) =>
            eb
              .selectFrom('products as p')
              .select(sql<string>`count(*)`.as('n'))
              .whereRef('p.company_id', '=', 'c.company_id')
              .whereRef('p.category', '=', 'c.name')
              .as('product_count'),
        ])
        .where('c.company_id', '=', companyId)
        .orderBy('c.name')
        .execute(),
    ]);
    return { families, categories, units: UNITS };
  }

  async createFamily(
    ctx: RequestContext,
    input: { code: string; name: string; isSoftware?: boolean },
  ) {
    const code = input.code.toUpperCase();
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('product_families')
          .values({
            company_id: ctx.companyId!,
            code,
            name: input.name.trim(),
            is_software: input.isSoftware ?? false,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'product_family.created',
          entityType: 'product_family',
          entityId: code,
          after: row,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `Family ${code} already exists`));
  }

  async updateFamily(
    ctx: RequestContext,
    code: string,
    patch: { name?: string; isSoftware?: boolean; isActive?: boolean },
  ) {
    return this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('product_families')
        .selectAll()
        .where('company_id', '=', ctx.companyId!)
        .where('code', '=', code.toUpperCase())
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Family not found');
      if (patch.isSoftware !== undefined && patch.isSoftware !== before.is_software) {
        const used = await trx
          .selectFrom('products')
          .select('id')
          .where('company_id', '=', ctx.companyId!)
          .where('family', '=', before.code)
          .where('part_seq', 'is not', null)
          .limit(1)
          .executeTakeFirst();
        if (used)
          throw new ConflictException(
            `Family ${before.code} already has part numbers, so whether it is software cannot change`,
          );
      }
      const row = await trx
        .updateTable('product_families')
        .set({
          ...(patch.name !== undefined && { name: patch.name.trim() }),
          ...(patch.isSoftware !== undefined && { is_software: patch.isSoftware }),
          ...(patch.isActive !== undefined && { is_active: patch.isActive }),
          updated_at: new Date(),
        })
        .where('company_id', '=', ctx.companyId!)
        .where('code', '=', before.code)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'product_family.updated',
        entityType: 'product_family',
        entityId: before.code,
        before: { name: before.name, is_software: before.is_software, is_active: before.is_active },
        after: { name: row.name, is_software: row.is_software, is_active: row.is_active },
      });
      return row;
    });
  }

  async createCategory(ctx: RequestContext, name: string) {
    const clean = name.trim();
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto('product_categories')
          .values({ company_id: ctx.companyId!, name: clean })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'product_category.created',
          entityType: 'product_category',
          entityId: clean,
          after: row,
        });
        return row;
      })
      .catch((e) => rethrowUnique(e, `Category '${clean}' already exists`));
  }

  async updateCategory(ctx: RequestContext, name: string, patch: { isActive: boolean }) {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('product_categories')
        .set({ is_active: patch.isActive })
        .where('company_id', '=', ctx.companyId!)
        .where('name', '=', name)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new NotFoundException('Category not found');
      await this.audit.record(trx, ctx, {
        action: 'product_category.updated',
        entityType: 'product_category',
        entityId: name,
        after: { is_active: row.is_active },
      });
      return row;
    });
  }

  // -------------------------------------------------------------------------
  // Product rules
  // -------------------------------------------------------------------------

  /**
   * Check and complete a product insert or update (`before` null = insert).
   * Returns the columns to write. A part number is allocated here, so call
   * it inside the transaction that writes the product.
   */
  async prepare(
    trx: Kysely<DB>,
    companyId: string,
    before: Product | null,
    input: Row,
    partNumber?: string | null,
  ): Promise<Row> {
    const patch: Row = { ...input };
    for (const k of ['brand', 'mpn', 'software_version', 'category'] as const) {
      if (typeof patch[k] === 'string') patch[k] = (patch[k] as string).trim() || null;
    }

    if (patch.uom !== undefined) {
      const unit = normalizeUnit(patch.uom as string);
      if (!unit)
        throw new UnprocessableEntityException(
          `Unit '${String(patch.uom)}' is not on the list: ${UNITS.join(', ')}`,
        );
      patch.uom = unit;
      if (before?.uom_legacy) patch.uom_legacy = null; // checked by a person now
    }

    if (patch.category && patch.category !== before?.category) {
      const cat = await trx
        .selectFrom('product_categories')
        .select('name')
        .where('company_id', '=', companyId)
        .where('name', '=', patch.category as string)
        .where('is_active', '=', true)
        .executeTakeFirst();
      if (!cat)
        throw new UnprocessableEntityException(
          `Category '${String(patch.category)}' is not on the list. Pick one, or ask for it to be added under Item master settings.`,
        );
    }

    if (before?.duplicate_of && patch.status === 'active')
      throw new ConflictException(
        'This item is marked as a duplicate. Undo that first ("Not a duplicate").',
      );

    if (!before && patch.kind === 'assembly') {
      // An assembly is built from its BoM: made by SHASHAT unless said otherwise.
      patch.is_manufactured ??= true;
      patch.is_purchased ??= false;
    }
    const eff = { ...(before ?? {}), ...patch } as Product & Row;
    eff.is_purchased ??= true;
    eff.is_manufactured ??= false;
    eff.kind ??= 'component';

    // Brand + manufacturer part number print on quotations for bought-in goods.
    if (isBoughtInGoods(eff)) {
      const touched = patch.brand !== undefined || patch.mpn !== undefined;
      if ((!before || touched) && (!eff.brand || !eff.mpn))
        throw new UnprocessableEntityException(
          'Bought-in items need the brand and the manufacturer part number (they print on quotations)',
        );
    }

    // SHASHAT part numbers for own products.
    const wantsPart =
      partNumber !== undefined && partNumber !== null && partNumber !== ''
        ? parsePartNumber(partNumber)
        : undefined;
    if (wantsPart === null)
      throw new UnprocessableEntityException(
        `Part number '${partNumber}' does not follow FAMILY-NNNN-REV, e.g. LAWN-0012-A (software: BVMS-0001)`,
      );
    if (wantsPart) {
      if (patch.family !== undefined && patch.family !== null && patch.family !== wantsPart.family)
        throw new UnprocessableEntityException(
          `Part number ${partNumber} is not in family ${String(patch.family)}`,
        );
      patch.family = wantsPart.family;
    }
    if (patch.family !== undefined) patch.family = patch.family ? String(patch.family) : null;
    const familyChanged = patch.family !== undefined && patch.family !== (before?.family ?? null);
    if (!before && eff.is_manufactured && !patch.family)
      throw new UnprocessableEntityException(
        'Own products need a family (LAWN, SAHM …) for their SHASHAT part number',
      );
    if (familyChanged || wantsPart) {
      if (before?.part_seq) await this.assertPartUnused(trx, before);
      if (!patch.family) {
        Object.assign(patch, { family: null, part_seq: null, part_revision: null });
      } else {
        if (!eff.is_manufactured)
          throw new UnprocessableEntityException(
            'SHASHAT part numbers are for own products (made by SHASHAT)',
          );
        const family = await trx
          .selectFrom('product_families')
          .select(['code', 'is_software', 'is_active'])
          .where('company_id', '=', companyId)
          .where('code', '=', patch.family as string)
          .forUpdate()
          .executeTakeFirst();
        if (!family || !family.is_active)
          throw new UnprocessableEntityException(
            `Family ${String(patch.family)} is not on the list`,
          );
        if (wantsPart) {
          if (family.is_software && wantsPart.revision)
            throw new UnprocessableEntityException(
              `${family.code} is software: its part numbers have no revision letter (the version is a field)`,
            );
          patch.part_seq = wantsPart.seq;
          patch.part_revision = family.is_software ? null : (wantsPart.revision ?? 'A');
          await trx
            .updateTable('product_families')
            .set({
              next_seq: sql`GREATEST(next_seq, ${wantsPart.seq + 1})`,
              updated_at: new Date(),
            })
            .where('company_id', '=', companyId)
            .where('code', '=', family.code)
            .execute();
        } else {
          const seq = await trx
            .updateTable('product_families')
            .set({ next_seq: sql`next_seq + 1`, updated_at: new Date() })
            .where('company_id', '=', companyId)
            .where('code', '=', family.code)
            .returning(sql<number>`next_seq - 1`.as('seq'))
            .executeTakeFirstOrThrow();
          if (Number(seq.seq) > 9999)
            throw new UnprocessableEntityException(
              `Family ${family.code} has no part numbers left`,
            );
          patch.part_seq = Number(seq.seq);
          patch.part_revision = family.is_software ? null : 'A';
        }
      }
    } else if (patch.part_revision !== undefined) {
      // The revision letter only moves forward (A → B on an engineering change).
      const current = before?.part_revision ?? null;
      const next = patch.part_revision as string | null;
      if (!before?.part_seq || current === null)
        throw new UnprocessableEntityException('This item has no revision letter to change');
      if (!next || PART_REVISIONS.indexOf(next) <= PART_REVISIONS.indexOf(current))
        throw new UnprocessableEntityException(
          `The revision letter only moves forward from ${current} (A, B, C … without I and O)`,
        );
    }
    const family = patch.family !== undefined ? patch.family : (before?.family ?? null);
    if (family && !eff.is_manufactured)
      throw new UnprocessableEntityException(
        'SHASHAT part numbers are for own products (made by SHASHAT). Clear the family first.',
      );
    return patch;
  }

  /** A part number in use on documents never changes. */
  private async assertPartUnused(trx: Kysely<DB>, p: Product) {
    const used = await sql<{ n: string }>`
      SELECT (SELECT count(*) FROM quotation_lines WHERE product_id = ${p.id})
           + (SELECT count(*) FROM sales_order_lines WHERE product_id = ${p.id})
           + (SELECT count(*) FROM purchase_order_lines WHERE product_id = ${p.id})
           + (SELECT count(*) FROM bom_lines WHERE component_product_id = ${p.id})
           + (SELECT count(*) FROM boms WHERE product_id = ${p.id})
           + (SELECT count(*) FROM stock_moves WHERE product_id = ${p.id})
           + (SELECT count(*) FROM production_orders WHERE product_id = ${p.id}) AS n`.execute(trx);
    if (Number(used.rows[0]?.n ?? 0) > 0)
      throw new ConflictException(
        `Part number ${p.part_number} is already on documents, BoMs or stock, so it cannot change`,
      );
  }

  /** A 409 that names the item already holding a brand + part number or part number. */
  async explainConflict(companyId: string, values: Row, err: unknown): Promise<never> {
    if ((err as { code?: string })?.code !== '23505') throw err;
    const constraint = (err as { constraint?: string }).constraint;
    if (constraint === 'products_brand_mpn_uidx' && values.brand && values.mpn) {
      const other = await this.db
        .selectFrom('products as p')
        .select(['p.item_code', 'p.sku'])
        .where('p.company_id', '=', companyId)
        .where('p.duplicate_of', 'is', null)
        .where(KEYS.brandMpn, '=', this.brandMpnKey(values.brand as string, values.mpn as string))
        .executeTakeFirst();
      throw new ConflictException(
        `${String(values.brand)} ${String(values.mpn)} is already item ${other?.item_code ?? ''} (${other?.sku ?? ''}). Use that item, or mark one of them as a duplicate.`,
      );
    }
    if (constraint === 'products_part_uidx')
      throw new ConflictException('That part number is already used by another item');
    throw new ConflictException(`SKU '${String(values.sku ?? '')}' already exists`);
  }

  private brandMpnKey(brand: string, mpn: string) {
    return `${brand.replace(/\s/g, '').toUpperCase()}|${mpn.replace(/\s/g, '').toUpperCase()}`;
  }

  // -------------------------------------------------------------------------
  // Duplicates
  // -------------------------------------------------------------------------

  /** For each active item: how many other active items share one of its keys. */
  async duplicateCounts(companyId: string): Promise<Map<string, number>> {
    const live = sql`p.duplicate_of IS NULL AND p.status = 'active'`;
    const rows = await sql<{ id: string; n: number }>`
      SELECT p.id, GREATEST(
        count(*) FILTER (WHERE ${live} AND ${KEYS.sku} <> '') OVER (PARTITION BY ${KEYS.sku}),
        count(*) FILTER (WHERE ${live} AND ${KEYS.name} <> '') OVER (PARTITION BY ${KEYS.name}),
        count(*) FILTER (WHERE ${live} AND ${KEYS.brandMpn} IS NOT NULL) OVER (PARTITION BY ${KEYS.brandMpn})
      )::int - 1 AS n,
      ${live} AS is_live
      FROM products p
      WHERE p.company_id = ${companyId}`.execute(this.db);
    return new Map(
      rows.rows
        .filter((r) => (r as unknown as { is_live: boolean }).is_live && r.n > 0)
        .map((r) => [r.id, r.n]),
    );
  }

  /** Other active items that look like the same item, with the reason. */
  async possibleDuplicates(companyId: string, p: Product) {
    if (p.duplicate_of || p.status !== 'active') return [];
    const rows = await sql<{
      id: string;
      item_code: string;
      sku: string;
      name: string;
      kind: string;
      brand_mpn: boolean;
      same_sku: boolean;
      same_name: boolean;
    }>`
      SELECT p.id, p.item_code, p.sku, p.name, p.kind,
             (${KEYS.brandMpn} = me.bm) AS brand_mpn,
             (${KEYS.sku} = me.sk AND me.sk <> '') AS same_sku,
             (${KEYS.name} = me.nm AND me.nm <> '') AS same_name
        FROM products p,
             (SELECT ${KEYS.brandMpn} AS bm, ${KEYS.sku} AS sk, ${KEYS.name} AS nm
                FROM products p WHERE p.id = ${p.id}) me
       WHERE p.company_id = ${companyId} AND p.id <> ${p.id}
         AND p.duplicate_of IS NULL AND p.status = 'active'
         AND ((${KEYS.brandMpn} = me.bm) OR (${KEYS.sku} = me.sk AND me.sk <> '')
              OR (${KEYS.name} = me.nm AND me.nm <> ''))
       ORDER BY p.item_code
       LIMIT 20`.execute(this.db);
    return rows.rows.map((r) => ({
      id: r.id,
      item_code: r.item_code,
      sku: r.sku,
      name: r.name,
      kind: r.kind,
      reason: r.brand_mpn
        ? DUPLICATE_REASON.brand_mpn
        : r.same_sku
          ? DUPLICATE_REASON.sku
          : DUPLICATE_REASON.name,
    }));
  }

  /**
   * Mark an item as a duplicate of the one to keep (it becomes inactive and
   * its history stays where it is), or undo that with keepId null.
   */
  async markDuplicate(ctx: RequestContext, id: string, keepId: string | null) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const p = await trx
        .selectFrom('products')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw new NotFoundException('Product not found');
      if (!keepId) {
        if (!p.duplicate_of) throw new ConflictException('This item is not marked as a duplicate');
        await trx
          .updateTable('products')
          .set({ duplicate_of: null, status: 'active', updated_at: new Date() })
          .where('id', '=', id)
          .execute()
          .catch((e) => this.explainConflict(companyId, p, e));
        await this.audit.record(trx, ctx, {
          action: 'product.duplicate_cleared',
          entityType: 'product',
          entityId: id,
          before: { duplicate_of: p.duplicate_of, status: p.status },
          after: { duplicate_of: null, status: 'active' },
        });
        return { id, duplicate_of: null };
      }
      if (keepId === id) throw new UnprocessableEntityException('An item cannot duplicate itself');
      if (p.duplicate_of) throw new ConflictException('This item is already marked as a duplicate');
      const keep = await trx
        .selectFrom('products')
        .select(['id', 'item_code', 'sku', 'status', 'duplicate_of'])
        .where('id', '=', keepId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!keep) throw new NotFoundException('The item to keep was not found');
      if (keep.duplicate_of || keep.status !== 'active')
        throw new UnprocessableEntityException(
          `${keep.item_code} is not active, so it cannot be the item to keep`,
        );
      const stock = await trx
        .selectFrom('stock_balances')
        .select(sql<string>`coalesce(sum(quantity), 0)`.as('qty'))
        .where('product_id', '=', id)
        .executeTakeFirstOrThrow();
      if (Number(stock.qty) > 0)
        throw new ConflictException(
          `${p.item_code} still has ${Number(stock.qty)} ${p.uom} in stock. Move it to ${keep.item_code} with a stock adjustment first.`,
        );
      const boms = await trx
        .selectFrom('bom_lines as l')
        .innerJoin('boms as b', 'b.id', 'l.bom_id')
        .innerJoin('products as parent', 'parent.id', 'b.product_id')
        .select(['parent.sku', 'b.revision'])
        .where('l.component_product_id', '=', id)
        .where('b.status', '!=', 'obsolete')
        .execute();
      if (boms.length)
        throw new ConflictException(
          `${p.item_code} is a component of ${boms
            .map((b) => `${b.sku} rev ${b.revision}`)
            .join(', ')}. Replace it there with ${keep.item_code} first (a new BoM revision).`,
        );
      await trx
        .updateTable('products')
        .set({ duplicate_of: keep.id, status: 'inactive', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      // Items already pointing at this one now point at the item kept.
      await trx
        .updateTable('products')
        .set({ duplicate_of: keep.id, updated_at: new Date() })
        .where('duplicate_of', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'product.marked_duplicate',
        entityType: 'product',
        entityId: id,
        before: { status: p.status, duplicate_of: null },
        after: { status: 'inactive', duplicate_of: keep.id, kept: keep.item_code },
      });
      return { id, duplicate_of: keep.id };
    });
  }

  // -------------------------------------------------------------------------
  // Standard cost (ENG-4)
  // -------------------------------------------------------------------------

  async setStandardCost(
    ctx: RequestContext,
    id: string,
    input: { standardCost: string | null; note: string },
  ) {
    return this.db.transaction().execute(async (trx) => {
      const p = await trx
        .selectFrom('products')
        .select(['id', 'kind', 'standard_cost', 'standard_cost_note'])
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw new NotFoundException('Product not found');
      if (p.kind === 'service')
        throw new UnprocessableEntityException('Services have no standard cost');
      const row = await trx
        .updateTable('products')
        .set({
          standard_cost: input.standardCost,
          standard_cost_note: input.note.trim(),
          standard_cost_set_by: ctx.user!.id,
          standard_cost_set_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'product.standard_cost_set',
        entityType: 'product',
        entityId: id,
        before: { standard_cost: p.standard_cost, note: p.standard_cost_note },
        after: { standard_cost: row.standard_cost, note: row.standard_cost_note },
      });
      return row;
    });
  }
}
