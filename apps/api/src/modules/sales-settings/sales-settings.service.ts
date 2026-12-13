import { Global, Inject, Injectable, Module } from '@nestjs/common';
import type { Kysely, Selectable } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, SalesSettingsTable } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { loose } from '../../common/columns';
import { AuditService, diff } from '../audit/audit.service';

export type SalesSettings = Selectable<SalesSettingsTable>;

/**
 * Costing and quotation defaults per company. The starting values come from
 * SHASHAT's QT-571 costing sheet (USD at 3.685, 20 % shipping & duty
 * estimate, warranty at 9 % of COGS per year with 15 % margin, 30-day
 * validity, 50/50 payment terms), except the margin: 50 % on every line
 * (Rami, 2026-12-01; the sheet had 52 %). Administrators change them in the
 * app; each quotation copies them when it is created, so changing a default
 * never changes a quotation already issued.
 */
export const SETTINGS_DEFAULTS = {
  fx_rates: { USD: '3.685' },
  default_cost_currency: 'USD',
  default_shipping_pct: '20.0000',
  default_margin_pct: '50.0000',
  min_margin_pct: '30.0000',
  warranty_cost_pct_per_year: '9.0000',
  warranty_margin_pct: '15.0000',
  validity_days: 30,
  incoterms: 'Client site, Abu Dhabi, United Arab Emirates',
  payment_terms: '50% in advance (upon P.O.); 50% prior to pickup',
  delivery_terms: '04–06 weeks (actual delivery time frame to be confirmed upon order)',
  warranty_terms:
    '24 months from the date of purchase unless otherwise agreed. T&C apply; refer to the Terms and Conditions document.',
  notes:
    'Professional services are excluded from this quotation.\n' +
    'Client scope: civil work, existing walls or space preparation for the installation. ' +
    'Power and network works, hardware and services to be handled by the client.',
  contact_email: null as string | null,
  proposal_why_us: null as string | null,
  proposal_references: null as string | null,
  po_tolerance_pct: '1.00',
  default_credit_limit: '250000.00' as string | null,
};

@Injectable()
export class SalesSettingsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async get(companyId: string, executor: Kysely<DB> = this.db): Promise<SalesSettings> {
    const row = await executor
      .selectFrom('sales_settings')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (row) return row;
    return {
      company_id: companyId,
      updated_by: null,
      updated_at: new Date(0),
      ...SETTINGS_DEFAULTS,
    };
  }

  async update(ctx: RequestContext, patch: Record<string, unknown>) {
    const before = await this.get(ctx.companyId!);
    const changes = diff(before as unknown as Record<string, unknown>, patch);
    if (!changes.changed) return before;
    const { company_id: _c, updated_at: _u, updated_by: _b, ...current } = before;
    const values = {
      ...current,
      ...patch,
      fx_rates: JSON.stringify(patch.fx_rates ?? before.fx_rates),
      updated_by: ctx.user!.id,
      updated_at: new Date(),
    };
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('sales_settings')
        .values(loose({ company_id: ctx.companyId!, ...values }))
        .onConflict((oc) => oc.column('company_id').doUpdateSet(loose(values)))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'sales_settings.updated',
        entityType: 'sales_settings',
        entityId: ctx.companyId!,
        before: changes.before,
        after: changes.after,
      });
      return row;
    });
  }
}

@Global()
@Module({ providers: [SalesSettingsService], exports: [SalesSettingsService] })
export class SalesSettingsModule {}
