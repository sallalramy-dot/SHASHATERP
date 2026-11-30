import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

/**
 * The requirements record of an opportunity: what the customer needs, in a
 * structured form a quotation (or later an assistant drafting one) can be
 * built from. A person confirms it; a change after confirming makes it a
 * draft again. Drafts written by an assistant are marked as such and can
 * only be confirmed by a person.
 */
@Injectable()
export class RequirementsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private async opportunity(ctx: RequestContext, id: string) {
    const o = await this.db
      .selectFrom('opportunities')
      .select(['id', 'number'])
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!o) throw new NotFoundException('Opportunity not found');
    return o;
  }

  async get(ctx: RequestContext, opportunityId: string) {
    await this.opportunity(ctx, opportunityId);
    const r = await this.db
      .selectFrom('requirements as r')
      .innerJoin('users as u', 'u.id', 'r.updated_by')
      .leftJoin('users as c', 'c.id', 'r.confirmed_by')
      .select([
        'r.id',
        'r.opportunity_id',
        'r.data',
        'r.status',
        'r.source',
        'r.version',
        'r.updated_at',
        'r.confirmed_at',
        'u.display_name as updated_by_name',
        'c.display_name as confirmed_by_name',
      ])
      .where('r.opportunity_id', '=', opportunityId)
      .where('r.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    // Nothing recorded yet: an empty draft at version 0.
    return (
      r ?? {
        id: null,
        opportunity_id: opportunityId,
        data: {},
        status: 'draft' as const,
        source: 'person' as const,
        version: 0,
        updated_at: null,
        confirmed_at: null,
        updated_by_name: null,
        confirmed_by_name: null,
      }
    );
  }

  /** Create or replace the requirements. `version` is the one that was loaded (0 when new). */
  async save(
    ctx: RequestContext,
    opportunityId: string,
    input: { version: number; data: Record<string, unknown> },
  ) {
    await this.opportunity(ctx, opportunityId);
    const source = ctx.actorType === 'assistant' ? 'assistant' : 'person';
    return this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('requirements')
        .select(['id', 'version', 'status'])
        .where('opportunity_id', '=', opportunityId)
        .forUpdate()
        .executeTakeFirst();
      if ((current?.version ?? 0) !== input.version)
        throw new ConflictException(
          'Someone else saved these requirements after you opened them. Reload to see their changes.',
        );
      const row = current
        ? await trx
            .updateTable('requirements')
            .set((eb) => ({
              data: JSON.stringify(input.data),
              status: 'draft',
              source,
              confirmed_by: null,
              confirmed_at: null,
              version: eb('version', '+', 1),
              updated_by: ctx.user!.id,
              updated_at: new Date(),
            }))
            .where('id', '=', current.id)
            .returning(['id', 'version', 'status'])
            .executeTakeFirstOrThrow()
        : await trx
            .insertInto('requirements')
            .values({
              company_id: ctx.companyId!,
              opportunity_id: opportunityId,
              data: JSON.stringify(input.data),
              source,
              updated_by: ctx.user!.id,
            })
            .returning(['id', 'version', 'status'])
            .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: current ? 'requirements.updated' : 'requirements.created',
        entityType: 'opportunity',
        entityId: opportunityId,
        before: current ? { version: current.version, status: current.status } : undefined,
        after: { version: row.version, status: row.status, source },
      });
      return row;
    });
  }

  async confirm(ctx: RequestContext, opportunityId: string, version: number) {
    if (ctx.actorType === 'assistant')
      throw new ForbiddenException('Requirements are confirmed by a person');
    await this.opportunity(ctx, opportunityId);
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('requirements')
        .set({ status: 'confirmed', confirmed_by: ctx.user!.id, confirmed_at: new Date() })
        .where('opportunity_id', '=', opportunityId)
        .where('company_id', '=', ctx.companyId!)
        .where('version', '=', version)
        .returning(['id', 'version', 'status'])
        .executeTakeFirst();
      if (!row) throw new ConflictException('The requirements changed; reload before confirming.');
      await this.audit.record(trx, ctx, {
        action: 'requirements.confirmed',
        entityType: 'opportunity',
        entityId: opportunityId,
        after: { version },
      });
      return row;
    });
  }
}
