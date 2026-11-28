import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

/** A user hands their approvals to a colleague for a period (e.g. annual leave). */
@Injectable()
export class DelegationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  list(ctx: RequestContext) {
    return this.db
      .selectFrom('approval_delegations as d')
      .innerJoin('users as f', 'f.id', 'd.from_user_id')
      .innerJoin('users as t', 't.id', 'd.to_user_id')
      .selectAll('d')
      .select(['f.display_name as from_user_name', 't.display_name as to_user_name'])
      .where('d.company_id', '=', ctx.companyId!)
      .where((eb) =>
        eb.or([eb('d.from_user_id', '=', ctx.user!.id), eb('d.to_user_id', '=', ctx.user!.id)]),
      )
      .orderBy('d.starts_at', 'desc')
      .execute();
  }

  async create(
    ctx: RequestContext,
    input: { toUserId: string; startsAt: Date; endsAt: Date; reason?: string | null },
  ) {
    if (input.toUserId === ctx.user!.id)
      throw new BadRequestException('You cannot delegate to yourself');
    if (input.endsAt <= input.startsAt)
      throw new BadRequestException('The end must be after the start');
    const to = await this.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', input.toUserId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!to) throw new BadRequestException('Delegate must be an active user');
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('approval_delegations')
        .values({
          company_id: ctx.companyId!,
          from_user_id: ctx.user!.id,
          to_user_id: input.toUserId,
          starts_at: input.startsAt,
          ends_at: input.endsAt,
          reason: input.reason ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'approval_delegation.created',
        entityType: 'approval_delegation',
        entityId: row.id,
        after: row,
      });
      return row;
    });
  }

  async revoke(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const res = await trx
        .updateTable('approval_delegations')
        .set({ revoked_at: new Date() })
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .where('from_user_id', '=', ctx.user!.id)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (res.numUpdatedRows === 0n) throw new NotFoundException('Active delegation not found');
      await this.audit.record(trx, ctx, {
        action: 'approval_delegation.revoked',
        entityType: 'approval_delegation',
        entityId: id,
      });
    });
  }
}
