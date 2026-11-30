import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

const today = () => new Date().toISOString().slice(0, 10);

/**
 * The rate to the base currency for one currency on a date: the latest
 * rate in the rate table on or before that date, or null when there is none.
 */
export async function rateOn(
  executor: Kysely<DB>,
  companyId: string,
  currency: string,
  onDate: string = today(),
): Promise<Decimal | null> {
  const row = await executor
    .selectFrom('fx_rates')
    .select('rate')
    .where('company_id', '=', companyId)
    .where('currency', '=', currency)
    .where('rate_date', '<=', onDate)
    .orderBy('rate_date', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? new Decimal(row.rate) : null;
}

/** Latest rate per currency on a date, laid over the given fallback rates. */
export async function ratesOn(
  executor: Kysely<DB>,
  companyId: string,
  fallback: Record<string, string>,
  onDate: string = today(),
): Promise<Record<string, string>> {
  const rows = await executor
    .selectFrom('fx_rates')
    .distinctOn('currency')
    .select(['currency', 'rate'])
    .where('company_id', '=', companyId)
    .where('rate_date', '<=', onDate)
    .orderBy('currency')
    .orderBy('rate_date', 'desc')
    .execute();
  const out = { ...fallback };
  for (const r of rows) out[r.currency] = new Decimal(r.rate).toString();
  return out;
}

/**
 * Exchange rates to the base currency (AED), one per currency per day.
 * Every document that needs a rate takes the latest one on or before its
 * date; the rates under Quotation defaults remain the fallback.
 */
@Injectable()
export class FxService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async list(ctx: RequestContext, currency?: string) {
    const companyId = ctx.companyId!;
    const base = await this.db
      .selectFrom('companies')
      .select('base_currency')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    let q = this.db
      .selectFrom('fx_rates as r')
      .leftJoin('users as u', 'u.id', 'r.created_by')
      .select([
        'r.id',
        'r.currency',
        'r.rate_date',
        'r.rate',
        'r.source',
        'u.display_name as created_by_name',
        'r.created_at',
      ])
      .where('r.company_id', '=', companyId)
      .orderBy('r.rate_date', 'desc')
      .orderBy('r.currency')
      .limit(500);
    if (currency) q = q.where('r.currency', '=', currency);
    const history = await q.execute();
    const latest = new Map<string, (typeof history)[number]>();
    for (const h of history) if (!latest.has(h.currency)) latest.set(h.currency, h);
    return { base_currency: base.base_currency, latest: [...latest.values()], history };
  }

  async set(
    ctx: RequestContext,
    input: { currency: string; rateDate: string; rate: string; source?: string },
  ) {
    const companyId = ctx.companyId!;
    const base = await this.db
      .selectFrom('companies')
      .select('base_currency')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    if (input.currency === base.base_currency)
      throw new BadRequestException(`${base.base_currency} is the base currency (always 1)`);
    if (input.rateDate > today())
      throw new BadRequestException('A rate cannot be dated in the future');
    return this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('fx_rates')
        .select(['rate'])
        .where('company_id', '=', companyId)
        .where('currency', '=', input.currency)
        .where('rate_date', '=', input.rateDate)
        .executeTakeFirst();
      const row = await trx
        .insertInto('fx_rates')
        .values({
          company_id: companyId,
          currency: input.currency,
          rate_date: input.rateDate,
          rate: input.rate,
          source: input.source ?? 'manual',
          created_by: ctx.user!.id,
        })
        .onConflict((oc) =>
          oc.columns(['company_id', 'currency', 'rate_date']).doUpdateSet({
            rate: input.rate,
            source: input.source ?? 'manual',
            created_by: ctx.user!.id,
            created_at: new Date(),
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: before ? 'fx_rate.changed' : 'fx_rate.created',
        entityType: 'fx_rate',
        entityId: row.id,
        before: before ?? null,
        after: { currency: row.currency, rate_date: row.rate_date, rate: row.rate },
      });
      return row;
    });
  }
}
