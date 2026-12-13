import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { OpportunityStage } from '../../database/schema';
import { rethrowUnique } from '../../common/db-errors';
import { likePattern, loose, normalizedName } from '../../common/columns';
import type { RequestContext } from '../../common/auth-context';
import { AuditService, diff } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { commentTrnForReview, placeTrn } from '../../common/trn';
import { touchDeals } from '../tenders/deal-activity';

export const STAGES: OpportunityStage[] = [
  'lead',
  'qualified',
  'proposal',
  'negotiation',
  'won',
  'lost',
];

/** ASSUMPTION: default win probability per stage; editable per opportunity. */
export const STAGE_PROBABILITY: Record<OpportunityStage, number> = {
  lead: 10,
  qualified: 25,
  proposal: 50,
  negotiation: 75,
  won: 100,
  lost: 0,
};

type Row = Record<string, unknown>;

/**
 * CRM: customers, their contacts, the opportunity pipeline and activities.
 * Every change is written to the audit log in the same transaction.
 */
/** What a customer merge moves to the surviving customer. */
const MERGE_MOVES = [
  'contacts',
  'crm_activities',
  'opportunities',
  'quotations',
  'legacy_documents',
  'tender_bids',
];

@Injectable()
export class CrmService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
  ) {}

  // -------------------------------------------------------------------------
  // Customers
  // -------------------------------------------------------------------------

  listCustomers(companyId: string, f: { search?: string; status?: string }) {
    let q = this.db
      .selectFrom('customers as c')
      .leftJoin('users as am', 'am.id', 'c.account_manager_id')
      .selectAll('c')
      .select('am.display_name as account_manager_name')
      .select((eb) =>
        eb
          .selectFrom('opportunities as o')
          .select(sql<string>`count(*)`.as('n'))
          .whereRef('o.customer_id', '=', 'c.id')
          .where('o.stage', 'not in', ['won', 'lost'])
          .as('open_opportunities'),
      )
      .where('c.company_id', '=', companyId)
      .orderBy('c.name')
      .limit(500);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('c.name', 'ilike', like),
          eb('c.code', 'ilike', like),
          eb('c.email', 'ilike', like),
        ]),
      );
    }
    if (f.status) q = q.where('c.status', '=', f.status as never);
    return q.execute();
  }

  async getCustomer(companyId: string, id: string) {
    const customer = await this.db
      .selectFrom('customers as c')
      .leftJoin('users as am', 'am.id', 'c.account_manager_id')
      .selectAll('c')
      .select('am.display_name as account_manager_name')
      .where('c.id', '=', id)
      .where('c.company_id', '=', companyId)
      .executeTakeFirst();
    if (!customer) throw new NotFoundException('Customer not found');
    const [contacts, opportunities, activities, deals] = await Promise.all([
      this.db
        .selectFrom('contacts')
        .selectAll()
        .where('customer_id', '=', id)
        .orderBy('is_primary', 'desc')
        .orderBy('name')
        .execute(),
      this.db
        .selectFrom('opportunities')
        .selectAll()
        .where('customer_id', '=', id)
        .orderBy('created_at', 'desc')
        .execute(),
      this.listActivities(companyId, { customerId: id }),
      // Deals the customer is quoted on, as a bid or through a quotation.
      this.db
        .selectFrom('tenders as t')
        .select([
          't.id',
          't.deal_no',
          't.title',
          't.status',
          't.sales_stage',
          't.bid_decision',
          sql<string>`to_char(t.created_at, 'YYYY-MM-DD')`.as('created_on'),
        ])
        .where('t.company_id', '=', companyId)
        .where((eb) =>
          eb.or([
            eb.exists(
              eb
                .selectFrom('tender_bids as b')
                .select('b.id')
                .whereRef('b.tender_id', '=', 't.id')
                .where('b.customer_id', '=', id),
            ),
            eb.exists(
              eb
                .selectFrom('quotations as q')
                .select('q.id')
                .whereRef('q.tender_id', '=', 't.id')
                .where('q.customer_id', '=', id),
            ),
          ]),
        )
        .orderBy('t.created_at', 'desc')
        .limit(100)
        .execute(),
    ]);
    return { ...customer, contacts, opportunities, activities, deals };
  }

  /**
   * Find a customer by UAE TRN, else by name (ignoring case, punctuation and legal
   * suffixes such as LLC). Used by data migration.
   */
  async findByTrnOrName(companyId: string, trn: string | null | undefined, name: string) {
    if (trn) {
      const byTrn = await this.db
        .selectFrom('customers')
        .select(['id', 'code', 'name'])
        .where('company_id', '=', companyId)
        .where((eb) => eb.or([eb('vat_trn', '=', trn), eb('vat_trn_as_printed', '=', trn.trim())]))
        .executeTakeFirst();
      if (byTrn) return byTrn;
    }
    const exact = await this.db
      .selectFrom('customers')
      .select(['id', 'code', 'name'])
      .where('company_id', '=', companyId)
      .where(sql<string>`lower(name)`, '=', name.trim().toLowerCase())
      .executeTakeFirst();
    if (exact) return exact;
    // Same name without legal suffixes and punctuation; only when it is unambiguous.
    const similar = await this.db
      .selectFrom('customers')
      .select(['id', 'code', 'name'])
      .where('company_id', '=', companyId)
      .where(normalizedName(sql.ref('name')), '=', normalizedName(sql.val(name)))
      .limit(2)
      .execute();
    return similar.length === 1 ? similar[0] : undefined;
  }

  async createCustomer(ctx: RequestContext, input: Row) {
    const { trnIssue: issue, ...values } = placeTrn(input);
    return this.db
      .transaction()
      .execute(async (trx) => {
        const code =
          (values.code as string | undefined) ??
          (await this.sequences.next(trx, ctx.companyId!, 'customer'));
        const row = await trx
          .insertInto('customers')
          .values(
            loose({
              ...withJson(values),
              code,
              company_id: ctx.companyId!,
              created_by: ctx.user!.id,
            }),
          )
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'customer.created',
          entityType: 'customer',
          entityId: row.id,
          after: row,
        });
        if (issue)
          await commentTrnForReview(trx, ctx, 'customer', row.id, row.vat_trn_as_printed!, issue);
        return row;
      })
      .catch((e) => rethrowUnique(e, `Customer code '${values.code}' already exists`));
  }

  /**
   * Merge a duplicate customer into another (two spellings of one company,
   * both created from old documents). Contacts, activities, opportunities,
   * quotations and pre-ERP documents move to the surviving customer, which takes
   * over any TRN, phone or email it lacks; the duplicate is set inactive with a
   * note. Customers with orders, invoices, projects or service records are not
   * merged automatically.
   */
  async mergeCustomer(ctx: RequestContext, id: string, intoId: string) {
    if (id === intoId) throw new BadRequestException('Choose a different customer to merge into');
    return this.db.transaction().execute(async (trx) => {
      const rows = await trx
        .selectFrom('customers')
        .selectAll()
        .where('company_id', '=', ctx.companyId!)
        .where('id', 'in', [id, intoId])
        .forUpdate()
        .execute();
      const from = rows.find((r) => r.id === id);
      const into = rows.find((r) => r.id === intoId);
      if (!from || !into) throw new NotFoundException('Customer not found');
      if (from.vat_trn && into.vat_trn && from.vat_trn !== into.vat_trn)
        throw new ConflictException(
          `They have different TRNs (${from.vat_trn} and ${into.vat_trn}): not the same company`,
        );
      // Every table that points at customers, found from the schema so new ones are not missed.
      const refs = (
        await sql<{ tbl: string; col: string }>`
          SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
           WHERE c.contype = 'f' AND c.confrelid = 'customers'::regclass`.execute(trx)
      ).rows;
      const blocking: string[] = [];
      for (const r of refs.filter((x) => !MERGE_MOVES.includes(x.tbl))) {
        const n = await sql<{
          n: string;
        }>`SELECT count(*) AS n FROM ${sql.table(r.tbl)} WHERE ${sql.ref(r.col)} = ${id}`.execute(
          trx,
        );
        if (Number(n.rows[0]!.n)) blocking.push(`${r.tbl.replace(/_/g, ' ')} (${n.rows[0]!.n})`);
      }
      if (blocking.length)
        throw new ConflictException(
          `${from.name} has ${blocking.join(', ')}: these are not moved automatically`,
        );
      await sql`SELECT set_config('shashat.relink_party', 'on', true)`.execute(trx);
      const moved: Record<string, number> = {};
      for (const r of refs.filter((x) => MERGE_MOVES.includes(x.tbl))) {
        const res =
          await sql`UPDATE ${sql.table(r.tbl)} SET ${sql.ref(r.col)} = ${intoId} WHERE ${sql.ref(r.col)} = ${id}`.execute(
            trx,
          );
        moved[r.tbl] = Number(res.numAffectedRows ?? 0);
      }
      await sql`SELECT set_config('shashat.relink_party', 'off', true)`.execute(trx);
      const fill: Row = {};
      for (const k of [
        'vat_trn',
        'trade_license_no',
        'email',
        'phone',
        'website',
        'name_ar',
      ] as const)
        if (!into[k] && from[k]) fill[k] = from[k];
      if (Object.keys(fill).length)
        await trx
          .updateTable('customers')
          .set(loose({ ...fill, updated_at: new Date() }))
          .where('id', '=', intoId)
          .execute();
      await trx
        .updateTable('customers')
        .set({
          status: 'inactive',
          vat_trn: null,
          notes: [from.notes, `Merged into ${into.code} ${into.name}`].filter(Boolean).join('\n'),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'customer.merged',
        entityType: 'customer',
        entityId: intoId,
        before: { merged: { id, code: from.code, name: from.name } },
        after: { moved, filled: Object.keys(fill) },
      });
      return { id: intoId, moved, filled: Object.keys(fill) };
    });
  }

  async updateCustomer(ctx: RequestContext, id: string, input: Row) {
    const { trnIssue: issue, ...patch } = placeTrn(input);
    const before = await this.db
      .selectFrom('customers')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!before) throw new NotFoundException('Customer not found');
    const changes = diff(before as unknown as Row, patch);
    if (!changes.changed) return before;
    return this.db
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .updateTable('customers')
          .set(loose({ ...withJson(patch), updated_at: new Date() }))
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'customer.updated',
          entityType: 'customer',
          entityId: id,
          before: changes.before,
          after: changes.after,
        });
        if (issue && patch.vat_trn_as_printed !== before.vat_trn_as_printed)
          await commentTrnForReview(trx, ctx, 'customer', id, row.vat_trn_as_printed!, issue);
        return row;
      })
      .catch((e) => rethrowUnique(e, `Customer code '${patch.code}' already exists`));
  }

  async assertCustomer(companyId: string, id: string) {
    const row = await this.db
      .selectFrom('customers')
      .select(['id', 'name', 'status'])
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Customer not found');
    return row;
  }

  // -------------------------------------------------------------------------
  // Contacts
  // -------------------------------------------------------------------------

  async createContact(ctx: RequestContext, customerId: string, values: Row) {
    await this.assertCustomer(ctx.companyId!, customerId);
    return this.db.transaction().execute(async (trx) => {
      if (values.is_primary) await this.clearPrimary(trx, customerId);
      const row = await trx
        .insertInto('contacts')
        .values(loose({ ...values, company_id: ctx.companyId!, customer_id: customerId }))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'contact.created',
        entityType: 'customer',
        entityId: customerId,
        after: row,
      });
      return row;
    });
  }

  async updateContact(ctx: RequestContext, id: string, patch: Row) {
    const before = await this.db
      .selectFrom('contacts')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!before) throw new NotFoundException('Contact not found');
    const changes = diff(before as unknown as Row, patch);
    if (!changes.changed) return before;
    return this.db.transaction().execute(async (trx) => {
      if (patch.is_primary) await this.clearPrimary(trx, before.customer_id);
      const row = await trx
        .updateTable('contacts')
        .set(loose({ ...patch, updated_at: new Date() }))
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'contact.updated',
        entityType: 'customer',
        entityId: before.customer_id,
        before: { contact_id: id, ...changes.before },
        after: { contact_id: id, ...changes.after },
      });
      return row;
    });
  }

  private clearPrimary(trx: Database, customerId: string) {
    return trx
      .updateTable('contacts')
      .set({ is_primary: false })
      .where('customer_id', '=', customerId)
      .where('is_primary', '=', true)
      .execute();
  }

  async assertContact(companyId: string, customerId: string, contactId: string) {
    const c = await this.db
      .selectFrom('contacts')
      .select('id')
      .where('id', '=', contactId)
      .where('customer_id', '=', customerId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!c) throw new BadRequestException('That contact does not belong to the customer');
  }

  // -------------------------------------------------------------------------
  // Opportunities
  // -------------------------------------------------------------------------

  listOpportunities(
    companyId: string,
    f: { stage?: string; customerId?: string; ownerId?: string; open?: boolean },
  ) {
    let q = this.db
      .selectFrom('opportunities as o')
      .innerJoin('customers as c', 'c.id', 'o.customer_id')
      .leftJoin('users as u', 'u.id', 'o.owner_id')
      .selectAll('o')
      .select(['c.name as customer_name', 'u.display_name as owner_name'])
      .where('o.company_id', '=', companyId)
      .orderBy('o.expected_close_date', (ob) => ob.asc().nullsLast())
      .orderBy('o.created_at', 'desc')
      .limit(1000);
    if (f.stage) q = q.where('o.stage', '=', f.stage as OpportunityStage);
    if (f.customerId) q = q.where('o.customer_id', '=', f.customerId);
    if (f.ownerId) q = q.where('o.owner_id', '=', f.ownerId);
    if (f.open) q = q.where('o.stage', 'not in', ['won', 'lost']);
    return q.execute();
  }

  /** Count, value and probability-weighted value per stage. */
  async pipeline(companyId: string) {
    const rows = await this.db
      .selectFrom('opportunities')
      .select([
        'stage',
        sql<string>`count(*)`.as('count'),
        sql<string>`coalesce(sum(estimated_value), 0)::numeric(18,2)`.as('value'),
        sql<string>`coalesce(sum(estimated_value * probability / 100.0), 0)::numeric(18,2)`.as(
          'weighted_value',
        ),
      ])
      .where('company_id', '=', companyId)
      .groupBy('stage')
      .execute();
    return STAGES.map((stage) => {
      const r = rows.find((x) => x.stage === stage);
      return {
        stage,
        count: Number(r?.count ?? 0),
        value: r?.value ?? '0.00',
        weighted_value: r?.weighted_value ?? '0.00',
      };
    });
  }

  async getOpportunity(companyId: string, id: string) {
    const row = await this.db
      .selectFrom('opportunities as o')
      .innerJoin('customers as c', 'c.id', 'o.customer_id')
      .leftJoin('users as u', 'u.id', 'o.owner_id')
      .leftJoin('contacts as ct', 'ct.id', 'o.contact_id')
      .selectAll('o')
      .select([
        'c.name as customer_name',
        'u.display_name as owner_name',
        'ct.name as contact_name',
      ])
      .where('o.id', '=', id)
      .where('o.company_id', '=', companyId)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Opportunity not found');
    const [activities, deal] = await Promise.all([
      this.listActivities(companyId, { opportunityId: id }),
      // Opportunities are history (CRM-3): the deal it belongs to is where work goes on.
      this.db
        .selectFrom('tender_bids as b')
        .innerJoin('tenders as t', 't.id', 'b.tender_id')
        .select(['t.id', 't.deal_no', 't.title', 't.status'])
        .where('b.opportunity_id', '=', id)
        .orderBy('t.created_at', 'desc')
        .executeTakeFirst(),
    ]);
    return { ...row, activities, deal: deal ?? null };
  }

  /**
   * Opportunities are history (CRM-3): only the system moves them, when the
   * quotation they carry progresses or their deal closes.
   */
  private async updateOpportunity(
    ctx: RequestContext,
    id: string,
    patch: Row,
    executor?: Database,
  ) {
    const run = async (trx: Database) => {
      const before = await trx
        .selectFrom('opportunities')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Opportunity not found');
      if (patch.contact_id)
        await this.assertContact(ctx.companyId!, before.customer_id, patch.contact_id as string);
      const next = { ...patch };
      const stage = next.stage as OpportunityStage | undefined;
      if (stage && stage !== before.stage) {
        this.checkStage(stage, { ...before, ...next });
        if (next.probability === undefined) next.probability = STAGE_PROBABILITY[stage];
        next.closed_at = stage === 'won' || stage === 'lost' ? new Date() : null;
        if (stage !== 'lost') next.lost_reason = null;
      }
      const changes = diff(before as unknown as Row, next);
      if (!changes.changed) return before;
      const row = await trx
        .updateTable('opportunities')
        .set(loose({ ...next, updated_at: new Date() }))
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action:
          stage && stage !== before.stage ? 'opportunity.stage_changed' : 'opportunity.updated',
        entityType: 'opportunity',
        entityId: id,
        before: changes.before,
        after: changes.after,
      });
      return row;
    };
    return executor ? run(executor) : this.db.transaction().execute(run);
  }

  /**
   * Move an opportunity forward when its quotation progresses (sent → proposal,
   * converted → won). Never moves it backwards or reopens a closed one.
   */
  async advance(ctx: RequestContext, trx: Database, id: string, stage: OpportunityStage) {
    const current = await trx
      .selectFrom('opportunities')
      .select('stage')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!current || current.stage === 'won' || current.stage === 'lost') return;
    if (STAGES.indexOf(stage) <= STAGES.indexOf(current.stage)) return;
    await this.updateOpportunity(ctx, id, { stage }, trx);
  }

  private checkStage(stage: OpportunityStage, values: Row) {
    if (stage === 'lost' && !String(values.lost_reason ?? '').trim()) {
      throw new UnprocessableEntityException('Give a reason when marking an opportunity lost');
    }
  }

  // -------------------------------------------------------------------------
  // Activities
  // -------------------------------------------------------------------------

  listActivities(
    companyId: string,
    f: { customerId?: string; opportunityId?: string; tenderId?: string },
  ) {
    let q = this.db
      .selectFrom('crm_activities as a')
      .leftJoin('users as u', 'u.id', 'a.owner_id')
      .selectAll('a')
      .select('u.display_name as owner_name')
      .where('a.company_id', '=', companyId)
      .orderBy('a.created_at', 'desc')
      .limit(200);
    if (f.customerId) q = q.where('a.customer_id', '=', f.customerId);
    if (f.opportunityId) q = q.where('a.opportunity_id', '=', f.opportunityId);
    if (f.tenderId) q = q.where('a.tender_id', '=', f.tenderId);
    return q.execute();
  }

  async createActivity(ctx: RequestContext, values: Row) {
    await this.assertCustomer(ctx.companyId!, values.customer_id as string);
    if (values.opportunity_id) {
      const o = await this.db
        .selectFrom('opportunities')
        .select('customer_id')
        .where('id', '=', values.opportunity_id as string)
        .where('company_id', '=', ctx.companyId!)
        .executeTakeFirst();
      if (!o || o.customer_id !== values.customer_id)
        throw new BadRequestException('That opportunity does not belong to the customer');
    }
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('crm_activities')
        .values(
          loose({
            ...values,
            owner_id: (values.owner_id as string | undefined) ?? ctx.user!.id,
            company_id: ctx.companyId!,
            created_by: ctx.user!.id,
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      // A follow-up keeps the deal alive (its expiry counts from the last activity).
      await touchDeals(trx, { tenderId: row.tender_id, opportunityId: row.opportunity_id });
      await this.audit.record(trx, ctx, {
        action: 'activity.created',
        entityType: 'customer',
        entityId: row.customer_id,
        after: row,
      });
      return row;
    });
  }

  async completeActivity(ctx: RequestContext, id: string, done: boolean) {
    const row = await this.db
      .updateTable('crm_activities')
      .set({ done_at: done ? new Date() : null })
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Activity not found');
    return row;
  }
}

const JSON_COLUMNS = ['billing_address', 'shipping_address'];
/** The pg driver needs jsonb values as strings. */
function withJson(values: Row): Row {
  const out = { ...values };
  for (const k of JSON_COLUMNS) if (out[k] !== undefined) out[k] = JSON.stringify(out[k]);
  return out;
}
