import { Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

export interface PurchasingRules {
  /** Supplier quotes a purchase order needs from `quotes_required_from`. */
  min_quotes: number;
  /** AED, before VAT. */
  quotes_required_from: string;
}

/** Starter rule (placeholder until SHASHAT sets its own): 3 quotes from AED 20,000. */
export const DEFAULT_PURCHASING_RULES: PurchasingRules = {
  min_quotes: 3,
  quotes_required_from: '20000.00',
};

/** The company's purchasing rules (PUR-2), editable without code changes. */
@Injectable()
export class ProcurementSettingsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async get(companyId: string, executor: Kysely<DB> = this.db): Promise<PurchasingRules> {
    const row = await executor
      .selectFrom('procurement_settings')
      .select(['min_quotes', 'quotes_required_from'])
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!row) return DEFAULT_PURCHASING_RULES;
    return {
      min_quotes: row.min_quotes,
      quotes_required_from: new Decimal(row.quotes_required_from).toFixed(2),
    };
  }

  async update(ctx: RequestContext, input: { minQuotes?: number; quotesRequiredFrom?: string }) {
    const companyId = ctx.companyId!;
    const before = await this.get(companyId);
    const after: PurchasingRules = {
      min_quotes: input.minQuotes ?? before.min_quotes,
      quotes_required_from: new Decimal(
        input.quotesRequiredFrom ?? before.quotes_required_from,
      ).toFixed(2),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('procurement_settings')
        .values({ company_id: companyId, ...after, updated_by: ctx.user!.id })
        .onConflict((oc) =>
          oc
            .column('company_id')
            .doUpdateSet({ ...after, updated_by: ctx.user!.id, updated_at: new Date() }),
        )
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'procurement_settings.updated',
        entityType: 'procurement_settings',
        entityId: companyId,
        before,
        after,
      });
    });
    return after;
  }
}
