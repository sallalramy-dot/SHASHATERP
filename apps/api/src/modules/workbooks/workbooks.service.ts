import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { evaluateSheet, isError, type Permission } from '@shashat/shared';
import { DATABASE, Database } from '../../database/database';
import type { WorkbookData } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

export type WorkbookEntity = 'quotation' | 'opportunity' | 'project' | 'customer';

/**
 * Who may read and change a workbook follows the record it is attached to.
 * Quotation workbooks usually hold costs and margins, so they also need the
 * costing permission.
 */
const ACCESS: Record<
  WorkbookEntity,
  {
    table: 'quotations' | 'opportunities' | 'projects' | 'customers';
    read: Permission[];
    write: Permission[];
  }
> = {
  quotation: {
    table: 'quotations',
    read: ['sales.quotations.read', 'sales.quotations.costing'],
    write: ['sales.quotations.manage', 'sales.quotations.costing'],
  },
  opportunity: {
    table: 'opportunities',
    read: ['crm.opportunities.read'],
    write: ['crm.opportunities.manage'],
  },
  project: { table: 'projects', read: ['projects.read'], write: ['projects.manage'] },
  customer: { table: 'customers', read: ['crm.customers.read'], write: ['crm.customers.manage'] },
};

const LIST_COLUMNS = [
  'w.id',
  'w.entity_type',
  'w.entity_id',
  'w.title',
  'w.version',
  'w.updated_at',
  'u.display_name as updated_by_name',
] as const;

@Injectable()
export class WorkbooksService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private check(ctx: RequestContext, entity: WorkbookEntity, mode: 'read' | 'write') {
    const missing = ACCESS[entity][mode].filter((p) => !ctx.permissions?.has(p));
    if (missing.length) throw new ForbiddenException(`Missing permission: ${missing.join(', ')}`);
  }

  private async parent(ctx: RequestContext, entity: WorkbookEntity, id: string) {
    const row = await this.db
      .selectFrom(ACCESS[entity].table)
      .select('id')
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Record not found');
  }

  /** Workbooks on a record. For a quotation, those on every revision of it. */
  async list(ctx: RequestContext, entity: WorkbookEntity, entityId: string) {
    this.check(ctx, entity, 'read');
    await this.parent(ctx, entity, entityId);
    let q = this.db
      .selectFrom('workbooks as w')
      .innerJoin('users as u', 'u.id', 'w.updated_by')
      .select(LIST_COLUMNS)
      .where('w.company_id', '=', ctx.companyId!)
      .where('w.entity_type', '=', entity)
      .where('w.deleted_at', 'is', null);
    q =
      entity === 'quotation'
        ? q.where('w.entity_id', 'in', (eb) =>
            eb
              .selectFrom('quotations as q')
              .select('q.id')
              .where('q.company_id', '=', ctx.companyId!)
              .where('q.number', '=', (sub) =>
                sub.selectFrom('quotations').select('number').where('id', '=', entityId),
              ),
          )
        : q.where('w.entity_id', '=', entityId);
    return q.orderBy('w.updated_at', 'desc').execute();
  }

  async get(ctx: RequestContext, id: string) {
    const w = await this.db
      .selectFrom('workbooks as w')
      .innerJoin('users as u', 'u.id', 'w.updated_by')
      .select([...LIST_COLUMNS, 'w.data', 'w.created_at'])
      .where('w.id', '=', id)
      .where('w.company_id', '=', ctx.companyId!)
      .where('w.deleted_at', 'is', null)
      .executeTakeFirst();
    if (!w) throw new NotFoundException('Workbook not found');
    this.check(ctx, w.entity_type, 'read');
    return { ...w, can_edit: ACCESS[w.entity_type].write.every((p) => ctx.permissions?.has(p)) };
  }

  /** The calculated values of a workbook, for services that read it. */
  async values(ctx: RequestContext, id: string) {
    const w = await this.get(ctx, id);
    const values = evaluateSheet(w.data.cells);
    return Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, isError(v) ? { error: v.code } : v]),
    );
  }

  async create(
    ctx: RequestContext,
    input: { entity_type: WorkbookEntity; entity_id: string; title: string; data?: WorkbookData },
  ) {
    this.check(ctx, input.entity_type, 'write');
    await this.parent(ctx, input.entity_type, input.entity_id);
    return this.db.transaction().execute(async (trx) => {
      const w = await trx
        .insertInto('workbooks')
        .values({
          company_id: ctx.companyId!,
          entity_type: input.entity_type,
          entity_id: input.entity_id,
          title: input.title.trim(),
          data: JSON.stringify(input.data ?? { cells: {} }),
          created_by: ctx.user!.id,
          updated_by: ctx.user!.id,
        })
        .returning(['id', 'title', 'version', 'entity_type', 'entity_id'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'workbook.created',
        entityType: 'workbook',
        entityId: w.id,
        after: { title: w.title, entity_type: w.entity_type, entity_id: w.entity_id },
      });
      return w;
    });
  }

  /**
   * Save a workbook. `version` must be the one the editor loaded, so a save
   * never silently overwrites someone else's newer changes.
   */
  async update(
    ctx: RequestContext,
    id: string,
    patch: { version: number; title?: string; data?: WorkbookData },
  ) {
    const current = await this.get(ctx, id);
    this.check(ctx, current.entity_type, 'write');
    return this.db.transaction().execute(async (trx) => {
      const w = await trx
        .updateTable('workbooks')
        .set((eb) => ({
          ...(patch.title !== undefined && { title: patch.title.trim() }),
          ...(patch.data !== undefined && { data: JSON.stringify(patch.data) }),
          version: eb('version', '+', 1),
          updated_by: ctx.user!.id,
          updated_at: new Date(),
        }))
        .where('id', '=', id)
        .where('version', '=', patch.version)
        .returning(['id', 'title', 'version', 'updated_at'])
        .executeTakeFirst();
      if (!w)
        throw new ConflictException(
          'Someone else saved this workbook after you opened it. Reload to see their changes.',
        );
      const before = Object.keys(current.data.cells).length;
      const after = patch.data ? Object.keys(patch.data.cells).length : before;
      await this.audit.record(trx, ctx, {
        action: 'workbook.updated',
        entityType: 'workbook',
        entityId: id,
        before: { title: current.title, version: current.version, cells: before },
        after: { title: w.title, version: w.version, cells: after },
      });
      return w;
    });
  }

  async remove(ctx: RequestContext, id: string) {
    const current = await this.get(ctx, id);
    this.check(ctx, current.entity_type, 'write');
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('workbooks')
        .set({ deleted_at: new Date(), updated_by: ctx.user!.id })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'workbook.deleted',
        entityType: 'workbook',
        entityId: id,
        before: { title: current.title, version: current.version },
      });
    });
  }
}
