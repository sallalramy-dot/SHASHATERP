import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, JournalStatus, PartyType } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { ProjectsService } from '../projects/projects.service';
import { PostingService } from './posting.service';

export interface JournalLineInput {
  accountId: string;
  debit?: string | null;
  credit?: string | null;
  description?: string | null;
  partyType?: PartyType | null;
  partyId?: string | null;
  projectId?: string | null;
  wbsId?: string | null;
  departmentId?: string | null;
  taxCodeId?: string | null;
  costCategory?: string | null;
}

export interface JournalInput {
  journalDate?: string;
  description?: string;
  reference?: string | null;
  kind?: 'manual' | 'opening';
  lines?: JournalLineInput[];
}

/**
 * Manual journals (accruals, reclassifications, opening balances, payroll
 * from the provider's file). Draft → approval ('journal_entry') → posted.
 * Every journal, manual or system, can be reversed; nothing is edited once
 * posted.
 */
@Injectable()
export class JournalsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly projects: ProjectsService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('journal_entry', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const j = await trx
        .selectFrom('journals')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!j || j.status !== 'pending_approval' || j.approval_round !== outcome.revision) return;
      const status: JournalStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('journals')
        .set({ status, updated_at: new Date() })
        .where('id', '=', j.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `journal.${outcome.status}`,
        entityType: 'journal',
        entityId: j.id,
        after: { status, comment: outcome.comment },
      });
    });
  }

  async list(
    ctx: RequestContext,
    f: {
      status?: string;
      kind?: string;
      search?: string;
      from?: string;
      to?: string;
      sourceType?: string;
    },
  ) {
    let q = this.db
      .selectFrom('journals as j')
      .leftJoin('users as u', 'u.id', 'j.created_by')
      .selectAll('j')
      .select('u.display_name as created_by_name')
      .where('j.company_id', '=', ctx.companyId!)
      .orderBy('j.journal_date', 'desc')
      .orderBy('j.number', 'desc')
      .limit(500);
    if (f.status) q = q.where('j.status', '=', f.status as JournalStatus);
    if (f.kind) q = q.where('j.kind', '=', f.kind as never);
    if (f.sourceType) q = q.where('j.source_type', '=', f.sourceType);
    if (f.from) q = q.where('j.journal_date', '>=', f.from);
    if (f.to) q = q.where('j.journal_date', '<=', f.to);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('j.number', 'ilike', like),
          eb('j.description', 'ilike', like),
          eb('j.source_number', 'ilike', like),
          eb('j.reference', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const j = await this.db
      .selectFrom('journals as j')
      .leftJoin('journals as rev', 'rev.id', 'j.reversed_by')
      .leftJoin('journals as orig', 'orig.id', 'j.reversal_of')
      .leftJoin('users as u', 'u.id', 'j.posted_by')
      .selectAll('j')
      .select([
        'rev.number as reversed_by_number',
        'orig.number as reversal_of_number',
        'u.display_name as posted_by_name',
      ])
      .where('j.id', '=', id)
      .where('j.company_id', '=', companyId)
      .executeTakeFirst();
    if (!j) throw new NotFoundException('Journal not found');
    const lineSelect = [
      'a.code as account_code',
      'a.name as account_name',
      'p.code as project_code',
      'w.code as wbs_code',
      't.code as tax_code',
      'd.code as department_code',
    ] as const;
    const lines =
      j.status === 'posted'
        ? await this.db
            .selectFrom('gl_entries as l')
            .innerJoin('accounts as a', 'a.id', 'l.account_id')
            .leftJoin('projects as p', 'p.id', 'l.project_id')
            .leftJoin('project_wbs as w', 'w.id', 'l.wbs_id')
            .leftJoin('tax_codes as t', 't.id', 'l.tax_code_id')
            .leftJoin('departments as d', 'd.id', 'l.department_id')
            .select([
              'l.id',
              'l.line_no',
              'l.account_id',
              'l.debit',
              'l.credit',
              'l.description',
              'l.party_type',
              'l.party_id',
              'l.project_id',
              'l.wbs_id',
              'l.department_id',
              'l.tax_code_id',
              'l.is_tax',
              'l.currency',
              'l.amount_currency',
              ...lineSelect,
            ])
            .where('l.journal_id', '=', id)
            .orderBy('l.line_no')
            .execute()
        : await this.db
            .selectFrom('journal_lines as l')
            .innerJoin('accounts as a', 'a.id', 'l.account_id')
            .leftJoin('projects as p', 'p.id', 'l.project_id')
            .leftJoin('project_wbs as w', 'w.id', 'l.wbs_id')
            .leftJoin('tax_codes as t', 't.id', 'l.tax_code_id')
            .leftJoin('departments as d', 'd.id', 'l.department_id')
            .select([
              'l.id',
              'l.line_no',
              'l.account_id',
              'l.debit',
              'l.credit',
              'l.description',
              'l.party_type',
              'l.party_id',
              'l.project_id',
              'l.wbs_id',
              'l.department_id',
              'l.tax_code_id',
              ...lineSelect,
            ])
            .where('l.journal_id', '=', id)
            .orderBy('l.line_no')
            .execute();
    return {
      ...j,
      lines,
      approval: await this.approvals.summary(companyId, j.approval_request_id),
    };
  }

  async create(ctx: RequestContext, input: JournalInput & { description: string }) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const id = await this.db.transaction().execute(async (trx) => {
      const number = await this.sequences.next(trx, companyId, 'journal_entry');
      const date = input.journalDate ?? (await this.posting.today(trx, companyId));
      const row = await trx
        .insertInto('journals')
        .values({
          company_id: companyId,
          number,
          journal_date: date,
          kind: input.kind ?? 'manual',
          status: 'draft',
          source_type: 'manual_journal',
          description: input.description,
          reference: input.reference ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('journals')
        .set({ source_id: row.id, source_number: number })
        .where('id', '=', row.id)
        .execute();
      await this.writeLines(trx, companyId, row.id, input.lines ?? []);
      await this.audit.record(trx, ctx, {
        action: 'journal.created',
        entityType: 'journal',
        entityId: row.id,
        after: { number, date, lines: input.lines?.length ?? 0 },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: JournalInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const j = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected', 'approved'].includes(j.status))
        throw new ConflictException(`A ${j.status.replace('_', ' ')} journal cannot be edited`);
      const set = {
        ...(input.journalDate !== undefined && { journal_date: input.journalDate }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.reference !== undefined && { reference: input.reference }),
        ...(input.kind !== undefined && { kind: input.kind }),
        // Any change after approval needs approval again.
        status: 'draft' as const,
        updated_at: new Date(),
      };
      await trx.updateTable('journals').set(set).where('id', '=', id).execute();
      if (input.lines) await this.writeLines(trx, companyId, id, input.lines);
      await this.audit.record(trx, ctx, {
        action: 'journal.updated',
        entityType: 'journal',
        entityId: id,
        after: { ...set, updated_at: undefined, lines: input.lines?.length },
      });
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const j = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(j.status))
        throw new ConflictException(`This journal is ${j.status}`);
      const lines = await this.lines(trx, id);
      const total = this.checkBalanced(lines);
      await this.posting.assertOpen(trx, companyId, j.journal_date);
      const round = j.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'journal_entry',
          documentId: id,
          documentNumber: j.number,
          revision: round,
          title: `${j.number}: ${j.description}`,
          amount: total.toFixed(2),
          currency: 'AED',
          materialFields: this.materialFields(j, lines),
        },
        trx,
      );
      await trx
        .updateTable('journals')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          total: total.toFixed(2),
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'journal.submitted',
        entityType: 'journal',
        entityId: id,
        after: { round, request_id: request.id, total: total.toFixed(2) },
      });
    });
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const j = await this.lock(this.db, ctx.companyId!, id);
    if (j.status !== 'pending_approval' || !j.approval_request_id)
      throw new ConflictException('Only a journal waiting for approval can be withdrawn');
    await this.approvals.cancel(ctx, j.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  async post(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const j = await this.lock(trx, companyId, id);
      if (j.status !== 'approved')
        throw new ConflictException('Only an approved journal can be posted');
      const lines = await this.lines(trx, id);
      const check = await this.approvals.check(
        companyId,
        'journal_entry',
        id,
        this.materialFields(j, lines),
        trx,
      );
      if (!check.approved)
        throw new ConflictException(
          check.reason === 'changed_since_approval'
            ? 'The journal changed after approval; submit it again'
            : `The journal is not approved (${check.reason.replace(/_/g, ' ')})`,
        );
      await this.posting.post(trx, ctx, {
        journalId: id,
        date: j.journal_date,
        sourceType: 'manual_journal',
        sourceId: id,
        sourceNumber: j.number,
        description: j.description,
        reference: j.reference,
        kind: j.kind,
        lines: lines.map((l) => ({
          account: l.account_id,
          debit: l.debit,
          credit: l.credit,
          description: l.description,
          partyType: l.party_type,
          partyId: l.party_id,
          projectId: l.project_id,
          wbsId: l.wbs_id,
          departmentId: l.department_id,
          taxCodeId: l.tax_code_id,
          costCategory: l.project_id ? 'other' : null,
        })),
      });
      await this.audit.record(trx, ctx, {
        action: 'journal.posted',
        entityType: 'journal',
        entityId: id,
        after: { number: j.number, approval_request_id: check.requestId },
      });
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const j = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'rejected', 'approved'].includes(j.status))
        throw new ConflictException(`A ${j.status.replace('_', ' ')} journal cannot be cancelled`);
      await trx
        .updateTable('journals')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'journal.cancelled',
        entityType: 'journal',
        entityId: id,
      });
    });
    return this.get(ctx, id);
  }

  async reverse(
    ctx: RequestContext,
    id: string,
    input: { date?: string | null; reason?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const j = await this.lock(this.db, companyId, id);
    if (j.kind !== 'manual' && j.kind !== 'opening')
      throw new ConflictException(
        `${j.number} was posted by a ${j.source_type?.replace(/_/g, ' ') ?? 'system'} document; correct that document instead`,
      );
    const reversal = await this.db
      .transaction()
      .execute((trx) => this.posting.reverse(trx, ctx, id, input));
    return this.get(ctx, reversal.id);
  }

  // -------------------------------------------------------------------------

  private checkBalanced(lines: { debit: string; credit: string }[]) {
    if (lines.length < 2)
      throw new UnprocessableEntityException('A journal needs at least two lines');
    const dr = lines.reduce((s, l) => s.plus(l.debit), new Decimal(0));
    const cr = lines.reduce((s, l) => s.plus(l.credit), new Decimal(0));
    if (!dr.eq(cr))
      throw new UnprocessableEntityException(
        `Debits (${dr.toFixed(2)}) and credits (${cr.toFixed(2)}) do not balance`,
      );
    if (dr.isZero()) throw new UnprocessableEntityException('The journal is zero');
    return dr;
  }

  private materialFields(
    j: { journal_date: string; kind: string },
    lines: {
      account_id: string;
      debit: string;
      credit: string;
      project_id: string | null;
      party_id: string | null;
      tax_code_id: string | null;
    }[],
  ) {
    return {
      date: j.journal_date,
      kind: j.kind,
      lines: lines.map((l) => [
        l.account_id,
        new Decimal(l.debit).toFixed(2),
        new Decimal(l.credit).toFixed(2),
        l.project_id,
        l.party_id,
        l.tax_code_id,
      ]),
    };
  }

  private lines(executor: Kysely<DB>, journalId: string) {
    return executor
      .selectFrom('journal_lines')
      .selectAll()
      .where('journal_id', '=', journalId)
      .orderBy('line_no')
      .execute();
  }

  private async writeLines(
    trx: Kysely<DB>,
    companyId: string,
    journalId: string,
    lines: JournalLineInput[],
  ) {
    for (const [i, l] of lines.entries()) {
      const dr = new Decimal(l.debit || 0);
      const cr = new Decimal(l.credit || 0);
      if (dr.gt(0) && cr.gt(0))
        throw new UnprocessableEntityException(
          `Line ${i + 1}: enter a debit or a credit, not both`,
        );
      if (dr.isZero() && cr.isZero())
        throw new UnprocessableEntityException(`Line ${i + 1}: the amount is zero`);
      const acc = await trx
        .selectFrom('accounts')
        .select(['code', 'is_postable', 'is_active', 'subtype'])
        .where('id', '=', l.accountId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!acc) throw new UnprocessableEntityException(`Line ${i + 1}: unknown account`);
      if (!acc.is_postable || !acc.is_active)
        throw new UnprocessableEntityException(
          `Line ${i + 1}: account ${acc.code} does not accept postings`,
        );
      if (['receivable', 'payable'].includes(acc.subtype) && !l.partyId)
        throw new UnprocessableEntityException(
          `Line ${i + 1}: name the ${acc.subtype === 'receivable' ? 'customer' : 'supplier'} for account ${acc.code}`,
        );
      if (l.partyId) {
        const table = l.partyType === 'supplier' ? 'suppliers' : 'customers';
        const party = await trx
          .selectFrom(table)
          .select('id')
          .where('id', '=', l.partyId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!party)
          throw new UnprocessableEntityException(
            `Line ${i + 1}: unknown ${l.partyType ?? 'customer'}`,
          );
      }
      if (l.projectId) await this.projects.assertOpenProject(trx, companyId, l.projectId);
      if (l.wbsId) {
        if (!l.projectId)
          throw new UnprocessableEntityException(`Line ${i + 1}: a WBS element needs its project`);
        await this.projects.assertWbs(trx, l.projectId, l.wbsId);
      }
      if (l.taxCodeId) await this.posting.taxCode(trx, companyId, l.taxCodeId);
    }
    await trx.deleteFrom('journal_lines').where('journal_id', '=', journalId).execute();
    if (lines.length)
      await trx
        .insertInto('journal_lines')
        .values(
          lines.map((l, i) => ({
            journal_id: journalId,
            line_no: i + 1,
            account_id: l.accountId,
            debit: new Decimal(l.debit || 0).toFixed(2),
            credit: new Decimal(l.credit || 0).toFixed(2),
            description: l.description ?? null,
            party_type: l.partyId ? (l.partyType ?? 'customer') : null,
            party_id: l.partyId ?? null,
            project_id: l.projectId ?? null,
            wbs_id: l.wbsId ?? null,
            department_id: l.departmentId ?? null,
            tax_code_id: l.taxCodeId ?? null,
          })),
        )
        .execute();
    const total = lines.reduce((s, l) => s.plus(l.debit || 0), new Decimal(0));
    await trx
      .updateTable('journals')
      .set({ total: total.toFixed(2) })
      .where('id', '=', journalId)
      .execute();
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const j = await executor
      .selectFrom('journals')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!j) throw new NotFoundException('Journal not found');
    return j;
  }
}
