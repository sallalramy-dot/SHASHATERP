import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, LocationKind } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { loose } from '../../common/columns';
import { rethrowUnique } from '../../common/db-errors';
import { AuditService, diff } from '../audit/audit.service';

/** Locations every warehouse gets when it is created. */
export const DEFAULT_LOCATIONS: { code: string; name: string; kind: LocationKind }[] = [
  { code: 'RECV', name: 'Receiving dock', kind: 'receiving' },
  { code: 'QC', name: 'Quarantine (awaiting inspection)', kind: 'quarantine' },
  { code: 'REJ', name: 'Rejected (failed inspection)', kind: 'rejected' },
  { code: 'STOCK', name: 'General storage', kind: 'storage' },
];

export interface LocationInput {
  code: string;
  name?: string | null;
  kind?: LocationKind;
  zone?: string | null;
  rack?: string | null;
  shelf?: string | null;
  bin?: string | null;
  isActive?: boolean;
}

export const locationBarcode = (warehouseCode: string, code: string) =>
  `LOC-${warehouseCode}-${code}`.toUpperCase();

/** Warehouses, locations (zone/rack/shelf/bin) and reorder rules. */
@Injectable()
export class WarehousesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  list(companyId: string) {
    return this.db
      .selectFrom('warehouses as w')
      .leftJoin('sites as s', 's.id', 'w.site_id')
      .selectAll('w')
      .select('s.name as site_name')
      .select((eb) =>
        eb
          .selectFrom('locations as l')
          .select(sql<number>`count(*)::int`.as('n'))
          .whereRef('l.warehouse_id', '=', 'w.id')
          .as('location_count'),
      )
      .where('w.company_id', '=', companyId)
      .orderBy('w.code')
      .execute();
  }

  async get(companyId: string, id: string) {
    const w = await this.db
      .selectFrom('warehouses')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!w) throw new NotFoundException('Warehouse not found');
    const locations = await this.db
      .selectFrom('locations')
      .selectAll()
      .where('warehouse_id', '=', id)
      .orderBy('kind')
      .orderBy('code')
      .execute();
    return { ...w, locations };
  }

  async create(ctx: RequestContext, input: { code: string; name: string; siteId?: string | null }) {
    const companyId = ctx.companyId!;
    const code = input.code.toUpperCase();
    try {
      const id = await this.db.transaction().execute(async (trx) => {
        if (input.siteId) {
          const site = await trx
            .selectFrom('sites')
            .select('id')
            .where('id', '=', input.siteId)
            .where('company_id', '=', companyId)
            .executeTakeFirst();
          if (!site) throw new UnprocessableEntityException('Unknown site');
        }
        const w = await trx
          .insertInto('warehouses')
          .values({ company_id: companyId, code, name: input.name, site_id: input.siteId ?? null })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('locations')
          .values(
            DEFAULT_LOCATIONS.map((l) => ({
              company_id: companyId,
              warehouse_id: w.id,
              code: l.code,
              name: l.name,
              kind: l.kind,
              barcode: locationBarcode(code, l.code),
            })),
          )
          .execute();
        await this.audit.record(trx, ctx, {
          action: 'warehouse.created',
          entityType: 'warehouse',
          entityId: w.id,
          after: { code, name: input.name },
        });
        return w.id;
      });
      return this.get(companyId, id);
    } catch (err) {
      rethrowUnique(err, `Warehouse code ${code} is already used`);
    }
  }

  async update(
    ctx: RequestContext,
    id: string,
    patch: { name?: string; site_id?: string | null; is_active?: boolean },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('warehouses')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Warehouse not found');
      const changes = diff(before as unknown as Record<string, unknown>, patch);
      if (!changes.changed) return;
      await trx
        .updateTable('warehouses')
        .set(loose({ ...patch, updated_at: new Date() }))
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'warehouse.updated',
        entityType: 'warehouse',
        entityId: id,
        before: changes.before,
        after: changes.after,
      });
    });
    return this.get(ctx.companyId!, id);
  }

  async addLocation(ctx: RequestContext, warehouseId: string, input: LocationInput) {
    const w = await this.get(ctx.companyId!, warehouseId);
    const code = input.code.toUpperCase();
    try {
      return await this.db.transaction().execute(async (trx) => {
        const row = await trx
          .insertInto('locations')
          .values({
            company_id: ctx.companyId!,
            warehouse_id: warehouseId,
            code,
            name: input.name ?? null,
            kind: input.kind ?? 'storage',
            zone: input.zone ?? null,
            rack: input.rack ?? null,
            shelf: input.shelf ?? null,
            bin: input.bin ?? null,
            barcode: locationBarcode(w.code, code),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'location.created',
          entityType: 'location',
          entityId: row.id,
          after: { warehouse: w.code, code, kind: row.kind },
        });
        return row;
      });
    } catch (err) {
      rethrowUnique(err, `Location ${code} already exists in ${w.code}`);
    }
  }

  async updateLocation(
    ctx: RequestContext,
    id: string,
    patch: Partial<Record<'name' | 'zone' | 'rack' | 'shelf' | 'bin', string | null>> & {
      is_active?: boolean;
    },
  ) {
    return this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('locations')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Location not found');
      if (patch.is_active === false) {
        const stock = await trx
          .selectFrom('stock_balances')
          .select('id')
          .where('location_id', '=', id)
          .where('quantity', '>', '0')
          .executeTakeFirst();
        if (stock)
          throw new ConflictException('Move the stock out before deactivating this location');
      }
      const changes = diff(before as unknown as Record<string, unknown>, patch);
      if (changes.changed) {
        await trx.updateTable('locations').set(loose(patch)).where('id', '=', id).execute();
        await this.audit.record(trx, ctx, {
          action: 'location.updated',
          entityType: 'location',
          entityId: id,
          before: changes.before,
          after: changes.after,
        });
      }
      return trx.selectFrom('locations').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    });
  }

  /** A location of the company, optionally required to be in a warehouse. */
  async location(executor: Kysely<DB>, companyId: string, id: string, warehouseId?: string) {
    const l = await executor
      .selectFrom('locations')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!l) throw new UnprocessableEntityException('Unknown location');
    if (!l.is_active) throw new UnprocessableEntityException(`Location ${l.code} is inactive`);
    if (warehouseId && l.warehouse_id !== warehouseId)
      throw new UnprocessableEntityException(`Location ${l.code} is in another warehouse`);
    return l;
  }

  /** The warehouse's first active location of a kind (RECV, QC, REJ, STOCK...). */
  async locationOfKind(executor: Kysely<DB>, warehouseId: string, kind: LocationKind) {
    const l = await executor
      .selectFrom('locations')
      .selectAll()
      .where('warehouse_id', '=', warehouseId)
      .where('kind', '=', kind)
      .where('is_active', '=', true)
      .orderBy('created_at')
      .limit(1)
      .executeTakeFirst();
    if (!l) throw new UnprocessableEntityException(`The warehouse has no active ${kind} location`);
    return l;
  }

  async defaultWarehouse(executor: Kysely<DB>, companyId: string) {
    const w = await executor
      .selectFrom('warehouses')
      .select(['id', 'code', 'name'])
      .where('company_id', '=', companyId)
      .where('is_active', '=', true)
      .orderBy('created_at')
      .limit(1)
      .executeTakeFirst();
    if (!w) throw new UnprocessableEntityException('Create a warehouse first');
    return w;
  }

  async warehouse(executor: Kysely<DB>, companyId: string, id: string) {
    const w = await executor
      .selectFrom('warehouses')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!w) throw new UnprocessableEntityException('Unknown warehouse');
    if (!w.is_active) throw new UnprocessableEntityException(`Warehouse ${w.code} is inactive`);
    return w;
  }

  // -------------------------------------------------------------------------
  // Reorder rules
  // -------------------------------------------------------------------------

  listReorderRules(companyId: string) {
    return this.db
      .selectFrom('reorder_rules as r')
      .innerJoin('products as p', 'p.id', 'r.product_id')
      .innerJoin('warehouses as w', 'w.id', 'r.warehouse_id')
      .selectAll('r')
      .select(['p.sku', 'p.name as product_name', 'p.uom', 'w.code as warehouse_code'])
      .where('r.company_id', '=', companyId)
      .orderBy('p.sku')
      .execute();
  }

  async upsertReorderRule(
    ctx: RequestContext,
    input: {
      productId: string;
      warehouseId: string;
      minQty: string;
      reorderQty: string;
      isActive?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      await this.warehouse(trx, companyId, input.warehouseId);
      const p = await trx
        .selectFrom('products')
        .select(['id', 'kind'])
        .where('id', '=', input.productId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!p) throw new UnprocessableEntityException('Unknown product');
      if (p.kind === 'service') throw new UnprocessableEntityException('Services have no stock');
      const row = await trx
        .insertInto('reorder_rules')
        .values({
          company_id: companyId,
          product_id: input.productId,
          warehouse_id: input.warehouseId,
          min_qty: input.minQty,
          reorder_qty: input.reorderQty,
          is_active: input.isActive ?? true,
        })
        .onConflict((oc) =>
          oc.columns(['product_id', 'warehouse_id']).doUpdateSet({
            min_qty: input.minQty,
            reorder_qty: input.reorderQty,
            is_active: input.isActive ?? true,
            updated_at: new Date(),
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'reorder_rule.saved',
        entityType: 'reorder_rule',
        entityId: row.id,
        after: { min_qty: row.min_qty, reorder_qty: row.reorder_qty, is_active: row.is_active },
      });
      return row;
    });
  }
}
