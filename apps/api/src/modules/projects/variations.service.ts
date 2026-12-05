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
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { SequencesService, dealNoFor } from '../organization/sequences.service';

export interface VariationInput {
  title?: string;
  description?: string | null;
  /** Change to the contract price (ex VAT); negative for an omission. */
  priceChange?: string;
  /** Change to the cost budget. */
  costChange?: string;
  customerReference?: string | null;
  /** The customer's written instruction or signed VO, filed on the project. */
  customerDocumentId?: string | null;
}

/**
 * Variation orders (G9, docs/standards.md): a change after the order is
 * numbered SHA-VO-YY-DEAL-NNN, needs the customer's written instruction and
 * goes through the same approval as a quotation. Once approved it adds a WBS
 * budget line, raises the project budget and contract cap, and (for an
 * addition) adds a milestone to bill it.
 */
@Injectable()
export class VariationsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('variation_order', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const vo = await trx
        .selectFrom('variation_orders')
        .selectAll()
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!vo || vo.approval_round !== outcome.revision || vo.status !== 'pending_approval') return;
      if (outcome.status !== 'approved') {
        await trx
          .updateTable('variation_orders')
          .set({
            status: outcome.status === 'rejected' ? 'rejected' : 'draft',
            updated_at: new Date(),
          })
          .where('id', '=', vo.id)
          .execute();
        return;
      }
      await this.apply(trx, ctx, vo);
    });
  }

  async list(ctx: RequestContext, projectId: string) {
    return this.db
      .selectFrom('variation_orders as v')
      .leftJoin('documents as d', 'd.id', 'v.customer_document_id')
      .selectAll('v')
      .select('d.file_name as customer_document_name')
      .where('v.company_id', '=', ctx.companyId!)
      .where('v.project_id', '=', projectId)
      .orderBy('v.created_at')
      .execute();
  }

  async create(
    ctx: RequestContext,
    projectId: string,
    input: VariationInput & { title: string; priceChange: string },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const p = await trx
        .selectFrom('projects')
        .select(['id', 'status', 'code'])
        .where('id', '=', projectId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!p) throw new NotFoundException('Project not found');
      if (!['active', 'on_hold'].includes(p.status))
        throw new ConflictException('Variations are raised on an active project');
      if (input.customerDocumentId)
        await this.checkDocument(trx, companyId, projectId, input.customerDocumentId);
      const deal = await dealNoFor(trx, { projectId });
      const number = await this.sequences.next(trx, companyId, 'variation_order', new Date(), deal);
      const row = await trx
        .insertInto('variation_orders')
        .values({
          company_id: companyId,
          project_id: projectId,
          number,
          title: input.title,
          description: input.description ?? null,
          price_change: input.priceChange,
          cost_change: input.costChange ?? '0',
          customer_reference: input.customerReference ?? null,
          customer_document_id: input.customerDocumentId ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'variation.created',
        entityType: 'project',
        entityId: projectId,
        after: {
          number,
          title: input.title,
          price: input.priceChange,
          cost: input.costChange ?? '0',
        },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: VariationInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const vo = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(vo.status))
        throw new ConflictException(`A ${vo.status.replace('_', ' ')} variation cannot be changed`);
      if (input.customerDocumentId)
        await this.checkDocument(trx, companyId, vo.project_id, input.customerDocumentId);
      await trx
        .updateTable('variation_orders')
        .set({
          ...(input.title !== undefined && { title: input.title }),
          ...(input.description !== undefined && { description: input.description }),
          ...(input.priceChange !== undefined && { price_change: input.priceChange }),
          ...(input.costChange !== undefined && { cost_change: input.costChange }),
          ...(input.customerReference !== undefined && {
            customer_reference: input.customerReference,
          }),
          ...(input.customerDocumentId !== undefined && {
            customer_document_id: input.customerDocumentId,
          }),
          status: 'draft',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const vo = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(vo.status))
        throw new ConflictException(`This variation is ${vo.status.replace('_', ' ')}`);
      if (!vo.customer_document_id)
        throw new UnprocessableEntityException(
          "Attach the customer's written instruction or signed variation (filed on the project) first",
        );
      if (new Decimal(vo.price_change).isZero() && new Decimal(vo.cost_change).isZero())
        throw new UnprocessableEntityException('The variation changes neither price nor cost');
      const project = await trx
        .selectFrom('projects')
        .select(['code', 'name'])
        .where('id', '=', vo.project_id)
        .executeTakeFirstOrThrow();
      await this.ensurePolicy(trx, companyId);
      const round = vo.approval_round + 1;
      const price = new Decimal(vo.price_change);
      const cost = new Decimal(vo.cost_change);
      // Same approval as a quotation: by value and by the margin it earns.
      const marginPct = price.gt(0) ? price.minus(cost).div(price).times(100).toFixed(4) : null;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'variation_order',
          documentId: id,
          documentNumber: vo.number,
          revision: round,
          title: `${vo.number}: ${vo.title} (${project.code})`,
          amount: price.abs().toFixed(2),
          currency: 'AED',
          marginPct,
          materialFields: {
            price_change: price.toFixed(2),
            cost_change: cost.toFixed(2),
            customer_document_id: vo.customer_document_id,
          },
        },
        trx,
      );
      await trx
        .updateTable('variation_orders')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (request.status === 'approved') await this.apply(trx, ctx, vo);
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const vo = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'rejected'].includes(vo.status))
        throw new ConflictException(
          `A ${vo.status.replace('_', ' ')} variation cannot be cancelled`,
        );
      await trx
        .updateTable('variation_orders')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
    });
    return this.get(ctx, id);
  }

  async get(ctx: RequestContext, id: string) {
    const vo = await this.db
      .selectFrom('variation_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!vo) throw new NotFoundException('Variation not found');
    return vo;
  }

  /** Net contract change from approved variations. */
  static async approvedPrice(trx: Kysely<DB>, projectId: string) {
    const r = await trx
      .selectFrom('variation_orders')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('price_change'), eb.val('0')).as('total'))
      .where('project_id', '=', projectId)
      .where('status', '=', 'approved')
      .executeTakeFirst();
    return new Decimal(r?.total ?? 0);
  }

  // -------------------------------------------------------------------------

  private async apply(
    trx: Kysely<DB>,
    ctx: RequestContext | null,
    vo: {
      id: string;
      project_id: string;
      number: string;
      title: string;
      price_change: string;
      cost_change: string;
    },
  ) {
    const p = await trx
      .selectFrom('projects')
      .select(['id', 'budget_cost', 'approved_budget_cost'])
      .where('id', '=', vo.project_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const cost = new Decimal(vo.cost_change);
    const price = new Decimal(vo.price_change);
    let wbsId: string | null = null;
    if (!cost.isZero()) {
      const order = await trx
        .selectFrom('project_wbs')
        .select((eb) => eb.fn.coalesce(eb.fn.max('sort_order'), eb.val(0)).as('max'))
        .where('project_id', '=', p.id)
        .executeTakeFirst();
      const wbs = await trx
        .insertInto('project_wbs')
        .values({
          project_id: p.id,
          code: vo.number.slice(-40),
          name: `Variation: ${vo.title}`.slice(0, 300),
          category: 'other',
          budget_cost: cost.toFixed(2),
          approved_budget_cost: cost.toFixed(2),
          sort_order: Number(order?.max ?? 0) + 1,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      wbsId = wbs.id;
      await trx
        .updateTable('projects')
        .set({
          budget_cost: new Decimal(p.budget_cost).plus(cost).toFixed(2),
          approved_budget_cost: new Decimal(p.approved_budget_cost ?? p.budget_cost)
            .plus(cost)
            .toFixed(2),
          updated_at: new Date(),
        })
        .where('id', '=', p.id)
        .execute();
    }
    let milestoneId: string | null = null;
    if (price.gt(0)) {
      const order = await trx
        .selectFrom('project_milestones')
        .select((eb) => eb.fn.coalesce(eb.fn.max('sort_order'), eb.val(0)).as('max'))
        .where('project_id', '=', p.id)
        .executeTakeFirst();
      const m = await trx
        .insertInto('project_milestones')
        .values({
          project_id: p.id,
          wbs_id: wbsId,
          name: `Variation ${vo.number}`,
          amount: price.toFixed(2),
          stage: null,
          proof_kind: 'contract',
          sort_order: Number(order?.max ?? 0) + 1,
          notes: vo.title.slice(0, 1000),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      milestoneId = m.id;
    }
    await trx
      .updateTable('variation_orders')
      .set({
        status: 'approved',
        approved_at: new Date(),
        wbs_id: wbsId,
        milestone_id: milestoneId,
        updated_at: new Date(),
      })
      .where('id', '=', vo.id)
      .execute();
    if (ctx)
      await this.audit.record(trx, ctx, {
        action: 'variation.approved',
        entityType: 'project',
        entityId: p.id,
        after: { number: vo.number, price: price.toFixed(2), cost: cost.toFixed(2) },
      });
  }

  /** No variation policy yet: start from a copy of the quotation policy. */
  private async ensurePolicy(trx: Kysely<DB>, companyId: string) {
    const has = await trx
      .selectFrom('approval_policies')
      .select('id')
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'variation_order')
      .where('is_active', '=', true)
      .executeTakeFirst();
    if (has) return;
    const quote = await trx
      .selectFrom('approval_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'quotation')
      .where('is_active', '=', true)
      .orderBy('version', 'desc')
      .executeTakeFirst();
    if (!quote) return; // submit() then explains that no policy exists
    const policy = await trx
      .insertInto('approval_policies')
      .values({
        company_id: companyId,
        document_type: 'variation_order',
        name: 'Variation order approval (same as quotations)',
        distinct_approvers: quote.distinct_approvers,
        created_by: quote.created_by,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const steps = await trx
      .selectFrom('approval_policy_steps')
      .selectAll()
      .where('policy_id', '=', quote.id)
      .execute();
    if (steps.length)
      await trx
        .insertInto('approval_policy_steps')
        .values(steps.map(({ id: _id, policy_id: _p, ...s }) => ({ ...s, policy_id: policy.id })))
        .execute();
  }

  private async checkDocument(
    trx: Kysely<DB>,
    companyId: string,
    projectId: string,
    documentId: string,
  ) {
    const doc = await trx
      .selectFrom('documents')
      .select('id')
      .where('id', '=', documentId)
      .where('company_id', '=', companyId)
      .where('entity_type', '=', 'project')
      .where('entity_id', '=', projectId)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (!doc) throw new UnprocessableEntityException('File the document on this project first');
  }

  private async lock(trx: Kysely<DB>, companyId: string, id: string) {
    const vo = await trx
      .selectFrom('variation_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!vo) throw new NotFoundException('Variation not found');
    return vo;
  }
}
