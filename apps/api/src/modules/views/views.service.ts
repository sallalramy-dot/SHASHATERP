import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';

export interface ViewInput {
  list_key: string;
  name: string;
  state: Record<string, unknown>;
  shared?: boolean;
}

/**
 * Saved list views. A view belongs to the person who saved it; shared views
 * are visible to everyone in the company but only the owner changes them.
 * Views hold display state only (filters, columns, sort, grouping), so they
 * need no permission beyond being signed in: each list still checks access.
 */
@Injectable()
export class ViewsService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  list(ctx: RequestContext, listKey: string) {
    return this.db
      .selectFrom('saved_views as v')
      .innerJoin('users as u', 'u.id', 'v.owner_id')
      .select([
        'v.id',
        'v.list_key',
        'v.name',
        'v.state',
        'v.shared',
        'v.owner_id',
        'u.display_name as owner_name',
        'v.updated_at',
      ])
      .where('v.company_id', '=', ctx.companyId!)
      .where('v.list_key', '=', listKey)
      .where((eb) => eb.or([eb('v.owner_id', '=', ctx.user!.id), eb('v.shared', '=', true)]))
      .orderBy('v.name')
      .execute();
  }

  async create(ctx: RequestContext, input: ViewInput) {
    try {
      return await this.db
        .insertInto('saved_views')
        .values({
          company_id: ctx.companyId!,
          owner_id: ctx.user!.id,
          list_key: input.list_key,
          name: input.name.trim(),
          state: JSON.stringify(input.state),
          shared: input.shared ?? false,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ConflictException('You already have a view with this name');
      throw e;
    }
  }

  async update(ctx: RequestContext, id: string, patch: Partial<Omit<ViewInput, 'list_key'>>) {
    await this.own(ctx, id);
    return this.db
      .updateTable('saved_views')
      .set({
        ...(patch.name !== undefined && { name: patch.name.trim() }),
        ...(patch.state !== undefined && { state: JSON.stringify(patch.state) }),
        ...(patch.shared !== undefined && { shared: patch.shared }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async remove(ctx: RequestContext, id: string) {
    await this.own(ctx, id);
    await this.db.deleteFrom('saved_views').where('id', '=', id).execute();
  }

  private async own(ctx: RequestContext, id: string) {
    const row = await this.db
      .selectFrom('saved_views')
      .select('id')
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .where('owner_id', '=', ctx.user!.id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('View not found, or it belongs to someone else');
  }
}
