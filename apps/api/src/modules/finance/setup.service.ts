import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { AccountType, TaxKind } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { EMIRATES, MAPPING_KEYS, type MappingKey } from './chart-template';
import { PostingService } from './posting.service';

export interface AccountInput {
  code?: string;
  name?: string;
  type?: AccountType;
  subtype?: string;
  parentId?: string | null;
  isPostable?: boolean;
  isActive?: boolean;
  description?: string | null;
}

/**
 * Finance configuration: chart of accounts, account mappings, VAT codes,
 * fiscal periods, bank accounts and settings. All of it is data that an
 * administrator changes in the app; nothing here is hard-coded per company.
 */
@Injectable()
export class FinanceSetupService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly posting: PostingService,
  ) {}

  // Accounts ----------------------------------------------------------------

  async accounts(companyId: string, opts: { includeInactive?: boolean } = {}) {
    await this.posting.ensureSetup(this.db, companyId);
    let q = this.db
      .selectFrom('accounts')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('code');
    if (!opts.includeInactive) q = q.where('is_active', '=', true);
    return q.execute();
  }

  async createAccount(
    ctx: RequestContext,
    input: Required<Pick<AccountInput, 'code' | 'name' | 'type' | 'subtype'>> & AccountInput,
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    return this.db.transaction().execute(async (trx) => {
      if (input.parentId) await this.account(companyId, input.parentId);
      const clash = await trx
        .selectFrom('accounts')
        .select('id')
        .where('company_id', '=', companyId)
        .where('code', '=', input.code)
        .executeTakeFirst();
      if (clash) throw new ConflictException(`Account ${input.code} exists`);
      const row = await trx
        .insertInto('accounts')
        .values({
          company_id: companyId,
          code: input.code,
          name: input.name,
          type: input.type,
          subtype: input.subtype,
          parent_id: input.parentId ?? null,
          is_postable: input.isPostable ?? true,
          description: input.description ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'account.created',
        entityType: 'account',
        entityId: row.id,
        after: { code: row.code, name: row.name, type: row.type },
      });
      return row;
    });
  }

  async updateAccount(ctx: RequestContext, id: string, input: AccountInput) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const acc = await this.account(companyId, id);
      const used = await trx
        .selectFrom('gl_entries')
        .select('id')
        .where('account_id', '=', id)
        .limit(1)
        .executeTakeFirst();
      if (used && input.type && input.type !== acc.type)
        throw new ConflictException('The account has postings; its type cannot change');
      if (used && input.isPostable === false)
        throw new ConflictException('The account has postings; it cannot become a header');
      if (input.isActive === false) {
        const mapped = await trx
          .selectFrom('account_mappings')
          .select('key')
          .where('account_id', '=', id)
          .executeTakeFirst();
        if (mapped)
          throw new ConflictException(
            `The account is used for "${MAPPING_KEYS[mapped.key as MappingKey]?.label ?? mapped.key}"; map another account first`,
          );
      }
      if (input.parentId === id)
        throw new UnprocessableEntityException('An account cannot be its own parent');
      const set = {
        ...(input.code !== undefined && { code: input.code }),
        ...(input.name !== undefined && { name: input.name }),
        ...(input.type !== undefined && { type: input.type }),
        ...(input.subtype !== undefined && { subtype: input.subtype }),
        ...(input.parentId !== undefined && { parent_id: input.parentId }),
        ...(input.isPostable !== undefined && { is_postable: input.isPostable }),
        ...(input.isActive !== undefined && { is_active: input.isActive }),
        ...(input.description !== undefined && { description: input.description }),
      };
      const row = await trx
        .updateTable('accounts')
        .set({ ...set, updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'account.updated',
        entityType: 'account',
        entityId: id,
        before: { code: acc.code, name: acc.name, is_active: acc.is_active },
        after: set,
      });
      return row;
    });
  }

  async account(companyId: string, id: string) {
    const a = await this.db
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Account not found');
    return a;
  }

  // Mappings ----------------------------------------------------------------

  async mappings(companyId: string) {
    await this.posting.ensureSetup(this.db, companyId);
    const rows = await this.db
      .selectFrom('account_mappings as m')
      .innerJoin('accounts as a', 'a.id', 'm.account_id')
      .select(['m.key', 'm.account_id', 'a.code', 'a.name'])
      .where('m.company_id', '=', companyId)
      .execute();
    return Object.entries(MAPPING_KEYS).map(([key, m]) => {
      const r = rows.find((x) => x.key === key);
      return {
        key,
        label: m.label,
        account_id: r?.account_id ?? null,
        account_code: r?.code ?? null,
        account_name: r?.name ?? null,
      };
    });
  }

  async setMapping(ctx: RequestContext, key: string, accountId: string) {
    const companyId = ctx.companyId!;
    if (!(key in MAPPING_KEYS)) throw new NotFoundException('Unknown mapping');
    const acc = await this.account(companyId, accountId);
    if (!acc.is_postable || !acc.is_active)
      throw new UnprocessableEntityException('Choose an active account that accepts postings');
    await this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('account_mappings')
        .select('account_id')
        .where('company_id', '=', companyId)
        .where('key', '=', key)
        .executeTakeFirst();
      await trx
        .insertInto('account_mappings')
        .values({ company_id: companyId, key, account_id: accountId })
        .onConflict((oc) =>
          oc
            .columns(['company_id', 'key'])
            .doUpdateSet({ account_id: accountId, updated_at: new Date() }),
        )
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'account_mapping.updated',
        entityType: 'account_mapping',
        entityId: accountId,
        before: { key, account_id: before?.account_id ?? null },
        after: { key, account_id: accountId },
      });
    });
    return this.mappings(companyId);
  }

  // Tax codes ---------------------------------------------------------------

  async taxCodes(companyId: string) {
    await this.posting.ensureSetup(this.db, companyId);
    return this.db
      .selectFrom('tax_codes')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('direction', 'desc')
      .orderBy('code')
      .execute();
  }

  async upsertTaxCode(
    ctx: RequestContext,
    input: {
      code: string;
      name: string;
      direction: 'output' | 'input';
      kind: TaxKind;
      rate: string;
      isActive?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('tax_codes')
        .selectAll()
        .where('company_id', '=', companyId)
        .where('code', '=', input.code)
        .executeTakeFirst();
      if (existing) {
        const used = await trx
          .selectFrom('gl_entries')
          .select('id')
          .where('tax_code_id', '=', existing.id)
          .limit(1)
          .executeTakeFirst();
        if (used && (existing.kind !== input.kind || existing.direction !== input.direction))
          throw new ConflictException(
            'The tax code has postings; its kind and direction are fixed',
          );
      }
      const row = await trx
        .insertInto('tax_codes')
        .values({
          company_id: companyId,
          code: input.code,
          name: input.name,
          direction: input.direction,
          kind: input.kind,
          rate: input.rate,
          is_active: input.isActive ?? true,
        })
        .onConflict((oc) =>
          oc.columns(['company_id', 'code']).doUpdateSet({
            name: input.name,
            direction: input.direction,
            kind: input.kind,
            rate: input.rate,
            is_active: input.isActive ?? true,
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: existing ? 'tax_code.updated' : 'tax_code.created',
        entityType: 'tax_code',
        entityId: row.id,
        before: existing
          ? { rate: existing.rate, kind: existing.kind, is_active: existing.is_active }
          : undefined,
        after: { code: row.code, rate: row.rate, kind: row.kind, is_active: row.is_active },
      });
      return row;
    });
  }

  // Periods -----------------------------------------------------------------

  async periods(companyId: string, year?: number) {
    const today = await this.posting.today(this.db, companyId);
    const fy = await this.db
      .transaction()
      .execute((trx) =>
        this.posting.ensureYear(trx, companyId, year ? `${year + 0}-12-31` : today),
      );
    return this.db
      .selectFrom('fiscal_periods as p')
      .leftJoin('users as u', 'u.id', 'p.closed_by')
      .selectAll('p')
      .select('u.display_name as closed_by_name')
      .where('p.company_id', '=', companyId)
      .where('p.fiscal_year', '=', year ?? fy)
      .orderBy('p.period_no')
      .execute();
  }

  async setPeriodStatus(ctx: RequestContext, id: string, status: 'open' | 'closed') {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const p = await trx
        .selectFrom('fiscal_periods')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw new NotFoundException('Period not found');
      if (p.status === status) return p;
      if (status === 'closed') {
        const drafts = await trx
          .selectFrom('journals')
          .select('number')
          .where('company_id', '=', companyId)
          .where('kind', '=', 'manual')
          .where('status', 'in', ['pending_approval', 'approved'])
          .where('journal_date', '>=', p.start_date)
          .where('journal_date', '<=', p.end_date)
          .executeTakeFirst();
        if (drafts)
          throw new ConflictException(
            `Journal ${drafts.number} in this period is waiting to be posted; post or cancel it first`,
          );
      }
      const row = await trx
        .updateTable('fiscal_periods')
        .set({
          status,
          closed_by: status === 'closed' ? ctx.user!.id : null,
          closed_at: status === 'closed' ? new Date() : null,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: status === 'closed' ? 'fiscal_period.closed' : 'fiscal_period.reopened',
        entityType: 'fiscal_period',
        entityId: id,
        after: { fiscal_year: p.fiscal_year, period_no: p.period_no },
      });
      return row;
    });
  }

  // Settings ----------------------------------------------------------------

  async settings(companyId: string) {
    return { ...(await this.posting.settings(this.db, companyId)), emirates: EMIRATES };
  }

  async updateSettings(
    ctx: RequestContext,
    input: {
      defaultEmirate?: string;
      priceTolerancePct?: string;
      customerTermsDays?: number;
      supplierTermsDays?: number;
      lockDate?: string | null;
      invoiceFooter?: string | null;
      bankDetails?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const before = await this.posting.settings(this.db, companyId);
    const set = {
      ...(input.defaultEmirate !== undefined && { default_emirate: input.defaultEmirate }),
      ...(input.priceTolerancePct !== undefined && {
        price_tolerance_pct: input.priceTolerancePct,
      }),
      ...(input.customerTermsDays !== undefined && {
        customer_terms_days: input.customerTermsDays,
      }),
      ...(input.supplierTermsDays !== undefined && {
        supplier_terms_days: input.supplierTermsDays,
      }),
      ...(input.lockDate !== undefined && { lock_date: input.lockDate }),
      ...(input.invoiceFooter !== undefined && { invoice_footer: input.invoiceFooter }),
      ...(input.bankDetails !== undefined && { bank_details: input.bankDetails }),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('finance_settings')
        .set({ ...set, updated_at: new Date() })
        .where('company_id', '=', companyId)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'finance_settings.updated',
        entityType: 'finance_settings',
        entityId: companyId,
        before: {
          price_tolerance_pct: before.price_tolerance_pct,
          lock_date: before.lock_date,
          default_emirate: before.default_emirate,
        },
        after: set,
      });
    });
    return this.settings(companyId);
  }

  // Bank accounts -----------------------------------------------------------

  async bankAccounts(companyId: string) {
    await this.posting.ensureSetup(this.db, companyId);
    return this.db
      .selectFrom('bank_accounts as b')
      .innerJoin('accounts as a', 'a.id', 'b.account_id')
      .selectAll('b')
      .select([
        'a.code as account_code',
        'a.name as account_name',
        sql<string>`(SELECT coalesce(sum(e.debit - e.credit), 0)::numeric(18,2) FROM gl_entries e WHERE e.account_id = b.account_id)`.as(
          'book_balance',
        ),
      ])
      .where('b.company_id', '=', companyId)
      .orderBy('b.code')
      .execute();
  }

  async bankAccount(companyId: string, id: string) {
    const b = await this.db
      .selectFrom('bank_accounts')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!b) throw new NotFoundException('Bank account not found');
    return b;
  }

  async createBankAccount(
    ctx: RequestContext,
    input: {
      code: string;
      name: string;
      bankName?: string | null;
      iban?: string | null;
      accountNo?: string | null;
      swift?: string | null;
      currency?: string;
      accountId?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    return this.db.transaction().execute(async (trx) => {
      let accountId = input.accountId ?? null;
      if (accountId) {
        const acc = await this.account(companyId, accountId);
        if (acc.subtype !== 'bank' || !acc.is_postable)
          throw new UnprocessableEntityException('Link a postable bank account from the chart');
      } else {
        // A new GL account under Cash and bank for this bank account.
        const parent = await trx
          .selectFrom('accounts')
          .select(['id', 'code'])
          .where('company_id', '=', companyId)
          .where('subtype', '=', 'bank')
          .where('is_postable', '=', false)
          .orderBy('code')
          .executeTakeFirst();
        const siblings = await trx
          .selectFrom('accounts')
          .select('code')
          .where('company_id', '=', companyId)
          .where('subtype', '=', 'bank')
          .execute();
        const next =
          Math.max(
            1100,
            ...siblings.map((s) => Number(s.code)).filter((n) => Number.isFinite(n) && n < 1200),
          ) + 10;
        const acc = await trx
          .insertInto('accounts')
          .values({
            company_id: companyId,
            code: String(next),
            name: `Bank: ${input.name}`,
            type: 'asset',
            subtype: 'bank',
            parent_id: parent?.id ?? null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        accountId = acc.id;
      }
      const taken = await trx
        .selectFrom('bank_accounts')
        .select('code')
        .where('account_id', '=', accountId)
        .executeTakeFirst();
      if (taken)
        throw new ConflictException(`That GL account is already used by bank ${taken.code}`);
      const row = await trx
        .insertInto('bank_accounts')
        .values({
          company_id: companyId,
          code: input.code,
          name: input.name,
          bank_name: input.bankName ?? null,
          iban: input.iban ?? null,
          account_no: input.accountNo ?? null,
          swift: input.swift ?? null,
          currency: input.currency ?? 'AED',
          account_id: accountId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'bank_account.created',
        entityType: 'bank_account',
        entityId: row.id,
        after: { code: row.code, name: row.name, currency: row.currency },
      });
      return row;
    });
  }

  async updateBankAccount(
    ctx: RequestContext,
    id: string,
    input: {
      name?: string;
      bankName?: string | null;
      iban?: string | null;
      accountNo?: string | null;
      swift?: string | null;
      isActive?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.bankAccount(companyId, id);
    const set = {
      ...(input.name !== undefined && { name: input.name }),
      ...(input.bankName !== undefined && { bank_name: input.bankName }),
      ...(input.iban !== undefined && { iban: input.iban }),
      ...(input.accountNo !== undefined && { account_no: input.accountNo }),
      ...(input.swift !== undefined && { swift: input.swift }),
      ...(input.isActive !== undefined && { is_active: input.isActive }),
    };
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('bank_accounts')
        .set(set)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'bank_account.updated',
        entityType: 'bank_account',
        entityId: id,
        after: set,
      });
      return row;
    });
  }
}
