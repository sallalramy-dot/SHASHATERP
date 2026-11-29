import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { AssetStatus, DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { likePattern } from '../../common/columns';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { PostingService, type PostingLine } from './posting.service';

export interface AssetInput {
  name?: string;
  category?: string;
  acquisitionDate?: string;
  inServiceDate?: string | null;
  cost?: string;
  salvageValue?: string;
  usefulLifeMonths?: number;
  assetAccountId?: string;
  accumulatedAccountId?: string | null;
  expenseAccountId?: string | null;
  departmentId?: string | null;
  projectId?: string | null;
  vendorBillId?: string | null;
  serialNo?: string | null;
  location?: string | null;
  notes?: string | null;
}

/**
 * Fixed asset register. An asset is registered as a draft and activated
 * (capitalised): when it was bought on a supplier bill coded to the asset
 * account the cost is already in the ledger; otherwise activation posts Dr
 * asset / Cr the account given (opening balance equity for assets brought
 * over from the old system). Depreciation is straight line per month from
 * the month the asset enters service, posted by a monthly run.
 */
@Injectable()
export class AssetsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly posting: PostingService,
  ) {}

  list(ctx: RequestContext, f: { status?: string; search?: string }) {
    let q = this.db
      .selectFrom('fixed_assets as f')
      .innerJoin('accounts as a', 'a.id', 'f.asset_account_id')
      .selectAll('f')
      .select(['a.code as asset_account_code', 'a.name as asset_account_name'])
      .where('f.company_id', '=', ctx.companyId!)
      .orderBy('f.number', 'desc')
      .limit(1000);
    if (f.status) q = q.where('f.status', '=', f.status as AssetStatus);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('f.number', 'ilike', like),
          eb('f.name', 'ilike', like),
          eb('f.serial_no', 'ilike', like),
          eb('f.category', 'ilike', like),
        ]),
      );
    }
    return q.execute().then((rows) =>
      rows.map((r) => ({
        ...r,
        net_book_value: new Decimal(r.cost).minus(r.accumulated_depreciation).toFixed(2),
        monthly: this.monthly(r).toFixed(2),
      })),
    );
  }

  async get(ctx: RequestContext, id: string) {
    const a = await this.lock(this.db, ctx.companyId!, id);
    const history = await this.db
      .selectFrom('depreciation_lines as l')
      .innerJoin('depreciation_runs as r', 'r.id', 'l.run_id')
      .leftJoin('journals as j', 'j.id', 'r.journal_id')
      .select(['r.period_end', 'l.amount', 'j.number as journal_number'])
      .where('l.asset_id', '=', id)
      .orderBy('r.period_end')
      .execute();
    return {
      ...a,
      net_book_value: new Decimal(a.cost).minus(a.accumulated_depreciation).toFixed(2),
      monthly: this.monthly(a).toFixed(2),
      history,
    };
  }

  async create(
    ctx: RequestContext,
    input: AssetInput & {
      name: string;
      category: string;
      acquisitionDate: string;
      cost: string;
      usefulLifeMonths: number;
      assetAccountId: string;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const id = await this.db.transaction().execute(async (trx) => {
      await this.checkAccounts(trx, companyId, input);
      const number = await this.sequences.next(trx, companyId, 'fixed_asset');
      const row = await trx
        .insertInto('fixed_assets')
        .values({
          company_id: companyId,
          number,
          name: input.name,
          category: input.category,
          acquisition_date: input.acquisitionDate,
          in_service_date: input.inServiceDate ?? input.acquisitionDate,
          cost: input.cost,
          salvage_value: input.salvageValue ?? '0',
          useful_life_months: input.usefulLifeMonths,
          asset_account_id: input.assetAccountId,
          accumulated_account_id:
            input.accumulatedAccountId ??
            (await this.posting.mapping(trx, companyId, 'accumulated_depreciation')),
          expense_account_id:
            input.expenseAccountId ??
            (await this.posting.mapping(trx, companyId, 'depreciation_expense')),
          department_id: input.departmentId ?? null,
          project_id: input.projectId ?? null,
          vendor_bill_id: input.vendorBillId ?? null,
          serial_no: input.serialNo ?? null,
          location: input.location ?? null,
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'fixed_asset.created',
        entityType: 'fixed_asset',
        entityId: row.id,
        after: { number, name: input.name, cost: input.cost },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: AssetInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, companyId, id);
      const financial = [
        'acquisitionDate',
        'inServiceDate',
        'cost',
        'salvageValue',
        'usefulLifeMonths',
        'assetAccountId',
        'accumulatedAccountId',
        'expenseAccountId',
      ] as const;
      if (a.status !== 'draft' && financial.some((k) => input[k] !== undefined))
        throw new ConflictException('Cost, life and accounts are fixed once the asset is active');
      await this.checkAccounts(trx, companyId, input);
      const set = {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.category !== undefined && { category: input.category }),
        ...(input.acquisitionDate !== undefined && { acquisition_date: input.acquisitionDate }),
        ...(input.inServiceDate !== undefined && {
          in_service_date: input.inServiceDate ?? a.acquisition_date,
        }),
        ...(input.cost !== undefined && { cost: input.cost }),
        ...(input.salvageValue !== undefined && { salvage_value: input.salvageValue }),
        ...(input.usefulLifeMonths !== undefined && { useful_life_months: input.usefulLifeMonths }),
        ...(input.assetAccountId !== undefined && { asset_account_id: input.assetAccountId }),
        ...(input.accumulatedAccountId && { accumulated_account_id: input.accumulatedAccountId }),
        ...(input.expenseAccountId && { expense_account_id: input.expenseAccountId }),
        ...(input.departmentId !== undefined && { department_id: input.departmentId }),
        ...(input.projectId !== undefined && { project_id: input.projectId }),
        ...(input.vendorBillId !== undefined && { vendor_bill_id: input.vendorBillId }),
        ...(input.serialNo !== undefined && { serial_no: input.serialNo }),
        ...(input.location !== undefined && { location: input.location }),
        ...(input.notes !== undefined && { notes: input.notes }),
      };
      await trx
        .updateTable('fixed_assets')
        .set({ ...set, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'fixed_asset.updated',
        entityType: 'fixed_asset',
        entityId: id,
        after: set,
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Put a draft asset in service. With `offsetAccountId` the cost is
   * capitalised now (Dr asset / Cr offset); without it the cost must already
   * be in the asset account (from a supplier bill).
   */
  async activate(
    ctx: RequestContext,
    id: string,
    input: { offsetAccountId?: string | null; accumulatedToDate?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, companyId, id);
      if (a.status !== 'draft')
        throw new ConflictException(`The asset is ${a.status.replace('_', ' ')}`);
      let journalId: string | null = null;
      const prior = new Decimal(input.accumulatedToDate ?? 0);
      if (prior.gt(new Decimal(a.cost).minus(a.salvage_value)))
        throw new UnprocessableEntityException(
          'Depreciation to date exceeds the depreciable amount',
        );
      if (input.offsetAccountId) {
        const lines: PostingLine[] = [
          {
            account: a.asset_account_id,
            debit: a.cost,
            description: `${a.number} ${a.name}`,
            projectId: a.project_id,
            departmentId: a.department_id,
          },
          {
            account: input.offsetAccountId,
            credit: new Decimal(a.cost).minus(prior),
            description: `${a.number} ${a.name}`,
          },
        ];
        if (prior.gt(0))
          lines.push({
            account: a.accumulated_account_id,
            credit: prior,
            description: `${a.number} depreciation to date`,
          });
        const j = await this.posting.post(trx, ctx, {
          date: a.acquisition_date,
          sourceType: 'fixed_asset',
          sourceId: a.id,
          sourceNumber: a.number,
          description: `Capitalise ${a.number}: ${a.name}`,
          lines,
        });
        journalId = j?.id ?? null;
      } else if (prior.gt(0))
        throw new UnprocessableEntityException('Depreciation to date needs an offset account');
      await trx
        .updateTable('fixed_assets')
        .set({
          status: 'active',
          accumulated_depreciation: prior.toFixed(2),
          acquisition_journal_id: journalId,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'fixed_asset.activated',
        entityType: 'fixed_asset',
        entityId: id,
        after: { journal_id: journalId, accumulated_to_date: prior.toFixed(2) },
      });
    });
    return this.get(ctx, id);
  }

  /** What a depreciation run for the month ending `periodEnd` would post. */
  async preview(ctx: RequestContext, periodEnd: string) {
    const companyId = ctx.companyId!;
    const period = await this.posting.periodFor(this.db, companyId, periodEnd);
    const done = await this.db
      .selectFrom('depreciation_runs')
      .select('id')
      .where('company_id', '=', companyId)
      .where('period_id', '=', period.id)
      .executeTakeFirst();
    const lines = await this.candidates(this.db, companyId, period.end_date);
    return {
      period_id: period.id,
      period_end: period.end_date,
      already_run: !!done,
      total: lines.reduce((s, l) => s.plus(l.amount), new Decimal(0)).toFixed(2),
      lines: lines.map((l) => ({ ...l, amount: l.amount.toFixed(2) })),
    };
  }

  async runDepreciation(ctx: RequestContext, periodEnd: string) {
    const companyId = ctx.companyId!;
    const runId = await this.db.transaction().execute(async (trx) => {
      const period = await this.posting.periodFor(trx, companyId, periodEnd);
      const done = await trx
        .selectFrom('depreciation_runs')
        .select('id')
        .where('company_id', '=', companyId)
        .where('period_id', '=', period.id)
        .executeTakeFirst();
      if (done)
        throw new ConflictException(`Depreciation for ${period.end_date} has already been run`);
      const later = await trx
        .selectFrom('depreciation_runs')
        .select('period_end')
        .where('company_id', '=', companyId)
        .where('period_end', '>', period.end_date)
        .executeTakeFirst();
      if (later)
        throw new ConflictException(
          `Depreciation is already run for ${later.period_end}; runs go month by month`,
        );
      const lines = await this.candidates(trx, companyId, period.end_date, true);
      if (!lines.length)
        throw new UnprocessableEntityException('No asset needs depreciation for this month');
      const total = lines.reduce((s, l) => s.plus(l.amount), new Decimal(0));
      const run = await trx
        .insertInto('depreciation_runs')
        .values({
          company_id: companyId,
          period_id: period.id,
          period_end: period.end_date,
          total: total.toFixed(2),
          asset_count: lines.length,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const gl: PostingLine[] = [];
      for (const l of lines) {
        gl.push({
          account: l.expense_account_id,
          debit: l.amount,
          description: `${l.number} ${l.name}`,
          departmentId: l.department_id,
          projectId: l.project_id,
          costCategory: l.project_id ? 'equipment' : null,
        });
        gl.push({
          account: l.accumulated_account_id,
          credit: l.amount,
          description: `${l.number} ${l.name}`,
        });
      }
      const journal = await this.posting.post(trx, ctx, {
        date: period.end_date,
        sourceType: 'depreciation_run',
        sourceId: run.id,
        sourceNumber: `DEP ${period.end_date.slice(0, 7)}`,
        description: `Depreciation ${period.end_date.slice(0, 7)} (${lines.length} assets)`,
        lines: gl,
      });
      await trx
        .updateTable('depreciation_runs')
        .set({ journal_id: journal?.id ?? null })
        .where('id', '=', run.id)
        .execute();
      for (const l of lines) {
        await trx
          .insertInto('depreciation_lines')
          .values({ run_id: run.id, asset_id: l.id, amount: l.amount.toFixed(2) })
          .execute();
        const acc = new Decimal(l.accumulated_depreciation).plus(l.amount);
        await trx
          .updateTable('fixed_assets')
          .set({
            accumulated_depreciation: acc.toFixed(2),
            depreciated_through: period.end_date,
            status: acc.gte(new Decimal(l.cost).minus(l.salvage_value))
              ? 'fully_depreciated'
              : 'active',
            updated_at: new Date(),
          })
          .where('id', '=', l.id)
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action: 'depreciation.run',
        entityType: 'depreciation_run',
        entityId: run.id,
        after: {
          period_end: period.end_date,
          total: total.toFixed(2),
          assets: lines.length,
          journal: journal?.number,
        },
      });
      return run.id;
    });
    return this.db
      .selectFrom('depreciation_runs as r')
      .leftJoin('journals as j', 'j.id', 'r.journal_id')
      .selectAll('r')
      .select('j.number as journal_number')
      .where('r.id', '=', runId)
      .executeTakeFirstOrThrow();
  }

  runs(ctx: RequestContext) {
    return this.db
      .selectFrom('depreciation_runs as r')
      .leftJoin('journals as j', 'j.id', 'r.journal_id')
      .selectAll('r')
      .select('j.number as journal_number')
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.period_end', 'desc')
      .execute();
  }

  /** Dispose of (sell or scrap) an asset: removes cost and depreciation, books the gain or loss. */
  async dispose(
    ctx: RequestContext,
    id: string,
    input: {
      date: string;
      proceeds?: string | null;
      proceedsAccountId?: string | null;
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, companyId, id);
      if (!['active', 'fully_depreciated'].includes(a.status))
        throw new ConflictException(`A ${a.status} asset cannot be disposed of`);
      if (a.depreciated_through && input.date < a.depreciated_through)
        throw new UnprocessableEntityException(
          `The asset is depreciated through ${a.depreciated_through}`,
        );
      const proceeds = new Decimal(input.proceeds ?? 0);
      if (proceeds.gt(0) && !input.proceedsAccountId)
        throw new UnprocessableEntityException('Say where the proceeds went (bank or receivable)');
      const nbv = new Decimal(a.cost).minus(a.accumulated_depreciation);
      const gain = proceeds.minus(nbv);
      const lines: PostingLine[] = [
        {
          account: a.accumulated_account_id,
          debit: a.accumulated_depreciation,
          description: `${a.number} disposal`,
        },
        { account: a.asset_account_id, credit: a.cost, description: `${a.number} disposal` },
      ];
      if (proceeds.gt(0))
        lines.push({
          account: input.proceedsAccountId!,
          debit: proceeds,
          description: `${a.number} sale proceeds`,
        });
      if (gain.gt(0))
        lines.push({
          account: { key: 'asset_disposal_gain' },
          credit: gain,
          description: `${a.number} gain on disposal`,
        });
      if (gain.lt(0))
        lines.push({
          account: { key: 'asset_disposal_loss' },
          debit: gain.neg(),
          description: `${a.number} loss on disposal`,
        });
      const j = await this.posting.post(trx, ctx, {
        date: input.date,
        sourceType: 'fixed_asset',
        sourceId: a.id,
        sourceNumber: a.number,
        description: `Disposal of ${a.number}: ${a.name}`,
        lines,
      });
      await trx
        .updateTable('fixed_assets')
        .set({
          status: 'disposed',
          disposed_at: input.date,
          disposal_proceeds: proceeds.toFixed(2),
          disposal_journal_id: j?.id ?? null,
          notes: input.notes ?? a.notes,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'fixed_asset.disposed',
        entityType: 'fixed_asset',
        entityId: id,
        after: { date: input.date, proceeds: proceeds.toFixed(2), gain: gain.toFixed(2) },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------

  private monthly(a: { cost: string; salvage_value: string; useful_life_months: number }) {
    return new Decimal(a.cost)
      .minus(a.salvage_value)
      .div(a.useful_life_months)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  private async candidates(
    executor: Kysely<DB>,
    companyId: string,
    periodEnd: string,
    lock = false,
  ) {
    const assets = await executor
      .selectFrom('fixed_assets')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('status', '=', 'active')
      .where('in_service_date', '<=', periodEnd)
      .where((eb) =>
        eb.or([eb('depreciated_through', 'is', null), eb('depreciated_through', '<', periodEnd)]),
      )
      .$if(lock, (q) => q.forUpdate())
      .orderBy('number')
      .execute();
    return assets
      .map((a) => {
        const remaining = new Decimal(a.cost)
          .minus(a.salvage_value)
          .minus(a.accumulated_depreciation);
        return { ...a, amount: Decimal.min(this.monthly(a), remaining) };
      })
      .filter((a) => a.amount.gt(0));
  }

  private async checkAccounts(executor: Kysely<DB>, companyId: string, input: AssetInput) {
    for (const [field, subtype] of [
      ['assetAccountId', 'fixed_asset'],
      ['accumulatedAccountId', 'accumulated_depreciation'],
      ['expenseAccountId', null],
    ] as const) {
      const id = input[field];
      if (!id) continue;
      const acc = await executor
        .selectFrom('accounts')
        .select(['code', 'subtype', 'type', 'is_postable'])
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!acc || !acc.is_postable)
        throw new UnprocessableEntityException('Choose postable accounts');
      if (subtype && acc.subtype !== subtype)
        throw new UnprocessableEntityException(
          `Account ${acc.code} is not a ${subtype.replace('_', ' ')} account`,
        );
      if (!subtype && acc.type !== 'expense')
        throw new UnprocessableEntityException(`Account ${acc.code} is not an expense account`);
    }
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const a = await executor
      .selectFrom('fixed_assets')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Asset not found');
    return a;
  }
}
