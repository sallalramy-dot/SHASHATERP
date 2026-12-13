import { ratesOn } from '../fx/fx.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { sql, type Kysely, type Selectable } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type {
  DB,
  QuotationLinesTable,
  QuotationOptionsTable,
  QuotationSectionsTable,
  QuotationStatus,
  QuotationsTable,
  LineType,
} from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { canonicalJson } from '../approvals/material-hash';
import { AuditService } from '../audit/audit.service';
import { CrmService } from '../crm/crm.service';
import { DocumentsService } from '../documents/documents.service';
import { SequencesService, yearIn } from '../organization/sequences.service';
import { TendersService } from '../tenders/tenders.service';
import { OneDriveService } from '../onedrive/onedrive.service';
import {
  DEAL_REF,
  markDealQuoted,
  newDeal,
  nextQuoteNumber,
  syncQuoteBid,
  touchDeals,
} from '../tenders/deal-activity';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { costOption, CostingError } from './costing';
import { costingToQuote, tabNets, type SheetData } from './costing-import';
import { PdfData, renderQuotationPdf } from './quotation-pdf';
import { certificateWarnings, type CertificateWarning } from './certificate-check';

export type Quotation = Selectable<QuotationsTable>;
type OptionRow = Selectable<QuotationOptionsTable>;
type SectionRow = Selectable<QuotationSectionsTable>;
type LineRow = Selectable<QuotationLinesTable>;

const SERVICE_WORDS =
  /(install|commission|testing|training|labou?r|programming|configuration|site work|supervision|maintenance|support)/i;

/** A line's type from its product, else from its wording (same rule as migration 0031). */
export function inferLineType(
  productKind: string | null | undefined,
  description: string,
): LineType {
  if (productKind === 'service') return 'service';
  if (productKind === 'finished_good' || productKind === 'assembly') return 'product';
  if (productKind) return 'bought_in';
  return SERVICE_WORDS.test(description) ? 'service' : 'bought_in';
}

export interface LineInput {
  id?: string;
  productId?: string | null;
  model?: string | null;
  description: string;
  clientReference?: string | null;
  quantity: string;
  uom?: string;
  printMode?: 'show' | 'hidden';
  costMethod?: 'manual' | 'percent_of_cogs';
  costPercent?: string | null;
  unitCost?: string;
  costCurrency?: string;
  supplierDiscountPct?: string;
  shippingPct?: string;
  marginPct?: string;
  unitPriceOverride?: string | null;
  /** Set by the workbook import: the line's place in its costing tab. */
  sourceRef?: number | null;
  /** Standard product, custom build, bought-in or service. Inferred when left out. */
  lineType?: LineType | null;
}
export interface SectionInput {
  title: string;
  description?: string | null;
  priceDisplay?: 'lump_sum' | 'itemized';
  lines: LineInput[];
}
export interface OptionInput {
  id?: string;
  name: string;
  description?: string | null;
  priceBasis?: 'delivered' | 'ex_works';
  discountPct?: string;
  discountLabel?: string | null;
  /** Kept as it was when left out (e.g. a workbook import). */
  recommended?: boolean;
  highlights?: string | null;
  /** Set by the workbook import: the tab the option was read from. */
  sourceTab?: string | null;
  sections: SectionInput[];
}
export interface QuotationInput {
  customerId?: string;
  contactId?: string | null;
  opportunityId?: string | null;
  /** The deal the quote belongs to. None: a new deal is opened for it. */
  tenderId?: string | null;
  projectName?: string;
  projectReference?: string | null;
  customerReference?: string | null;
  quoteDate?: string;
  validityDays?: number;
  fxRates?: Record<string, string>;
  incoterms?: string | null;
  paymentTerms?: string | null;
  deliveryTerms?: string | null;
  warrantyTerms?: string | null;
  /** Supply and install (default), or supply only. */
  includesInstallation?: boolean;
  /** The user has seen that this edit sends an approved quote back to draft (G23). */
  confirmReset?: boolean;
  notes?: string | null;
  summary?: string | null;
  internalNotes?: string | null;
  contactEmail?: string | null;
  salespersonId?: string | null;
  options?: OptionInput[];
}

const COSTING = 'sales.quotations.costing';
/** The text of the one-line stand-in a quote got at go-live. */
const EDITABLE: QuotationStatus[] = ['draft', 'approved'];

/** Line fields only users with the costing permission may see or change. */
const LINE_COST_FIELDS = [
  'cost_method',
  'cost_percent',
  'unit_cost',
  'cost_currency',
  'supplier_discount_pct',
  'shipping_pct',
  'margin_pct',
  'unit_cost_ex_works',
  'unit_cost_delivered',
  'line_cost',
] as const;
const OPTION_COST_FIELDS = [
  'cost_ex_works',
  'cost_delivered',
  'price_ex_works',
  'margin_pct',
] as const;

const n = (v: string | null | undefined) =>
  v === null || v === undefined ? null : new Decimal(v).toString();

/**
 * Link a quote's lines to the product catalogue where the line's model is a
 * product's SKU, manufacturer part number (alone or after the brand) or
 * SHASHAT part number (ignoring case, spaces and dashes, and only when one
 * product has it). Lines already linked keep their product.
 */
export async function linkProducts(executor: Kysely<DB>, quotationId: string) {
  const r = await sql`
    WITH q AS (SELECT company_id FROM quotations WHERE id = ${quotationId}),
    keys AS (
      SELECT p.id, k FROM products p, q,
        LATERAL unnest(ARRAY[p.sku, p.mpn, p.brand || p.mpn, p.part_number]) AS k
      WHERE p.company_id = q.company_id AND p.status = 'active' AND k IS NOT NULL
    ),
    skus AS (
      SELECT regexp_replace(lower(k), '[^a-z0-9]', '', 'g') AS k, min(id::text)::uuid AS id
      FROM keys
      GROUP BY 1 HAVING count(DISTINCT id) = 1
    )
    UPDATE quotation_lines l SET product_id = skus.id
    FROM quotation_sections s, quotation_options o, skus
    WHERE s.id = l.section_id AND o.id = s.option_id AND o.quotation_id = ${quotationId}
      AND l.product_id IS NULL AND l.model IS NOT NULL
      AND skus.k <> '' AND skus.k = regexp_replace(lower(l.model), '[^a-z0-9]', '', 'g')`.execute(
    executor,
  );
  return Number(r.numAffectedRows ?? 0);
}

function addDays(isoDate: string, days: number) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Quotations: options → sections → lines, costed by the costing engine on
 * every save, approved through the approval engine, printed to PDF, revised
 * and converted to sales orders.
 *
 * Status flow
 *   draft ──submit──► pending_approval ──approved──► approved ──send──► sent
 *     ▲                    │ returned / withdrawn        │                 │
 *     └────────────────────┘                             │ convert         │ convert / decline
 *   rejected (revise)            approved and edited ────┘► draft         ▼
 *                                                                     accepted / declined
 *
 * Re-approval: every material change (prices, quantities, descriptions,
 * terms, discount, VAT, customer, costs) to an approved quotation sends it
 * back to draft. Sending and converting check the approval again with the
 * engine, so an approval only ever covers the exact figures that were
 * approved. A sent quotation is frozen; changing it means a new revision.
 */
@Injectable()
export class QuotationsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly approvals: ApprovalsService,
    private readonly sequences: SequencesService,
    private readonly settings: SalesSettingsService,
    private readonly crm: CrmService,
    private readonly documents: DocumentsService,
    private readonly tenders: TendersService,
    @Optional() private readonly onedrive?: OneDriveService,
  ) {}

  onModuleInit() {
    // A costing workbook saved in Excel brings its live quote up to date.
    this.onedrive?.onCostingSaved((companyId, number, sheet) =>
      this.costingSaved(companyId, number, sheet),
    );
    this.approvals.onOutcome('quotation', async (trx, ctx, outcome) => {
      // Requests from the generic endpoint may carry non-UUID ids.
      if (!isUuid(outcome.documentId)) return;
      const q = await trx
        .selectFrom('quotations')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!q || q.status !== 'pending_approval' || q.approval_round !== outcome.revision) return;
      const status: QuotationStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('quotations')
        .set({ status, updated_at: new Date() })
        .where('id', '=', q.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `quotation.${outcome.status}`,
        entityType: 'quotation',
        entityId: q.id,
        before: { status: q.status },
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async list(
    ctx: RequestContext,
    f: {
      status?: string;
      customerId?: string;
      opportunityId?: string;
      tenderId?: string;
      search?: string;
      all?: boolean;
    },
  ) {
    let q = this.db
      .selectFrom('quotations as q')
      .innerJoin('customers as c', 'c.id', 'q.customer_id')
      .leftJoin('users as u', 'u.id', 'q.salesperson_id')
      .leftJoin('tenders as t', 't.id', 'q.tender_id')
      .selectAll('q')
      .select(['c.name as customer_name', 'u.display_name as salesperson_name', 't.deal_no'])
      .select((eb) => [
        eb
          .selectFrom('quotation_options as o')
          .select((x) => x.fn.max('o.grand_total').as('m'))
          .whereRef('o.quotation_id', '=', 'q.id')
          .as('max_grand_total'),
        eb
          .selectFrom('quotation_options as o')
          .select((x) => x.fn.min('o.margin_pct').as('m'))
          .whereRef('o.quotation_id', '=', 'q.id')
          .as('min_margin_pct'),
        eb
          .selectFrom('quotation_options as o')
          .select((x) => x.fn.countAll<string>().as('c'))
          .whereRef('o.quotation_id', '=', 'q.id')
          .as('option_count'),
      ])
      .where('q.company_id', '=', ctx.companyId!)
      .orderBy('q.created_at', 'desc')
      .limit(500);
    if (!f.all) q = q.where('q.status', 'not in', ['superseded']);
    if (f.status) q = q.where('q.status', '=', f.status as QuotationStatus);
    if (f.customerId) q = q.where('q.customer_id', '=', f.customerId);
    if (f.opportunityId) q = q.where('q.opportunity_id', '=', f.opportunityId);
    if (f.tenderId && isUuid(f.tenderId)) q = q.where('q.tender_id', '=', f.tenderId);
    if (f.search) {
      const like = likePattern(f.search);
      const term = f.search.trim();
      q = q.where((eb) =>
        eb.or([
          eb('q.number', 'ilike', like),
          eb('q.project_name', 'ilike', like),
          eb('c.name', 'ilike', like),
          eb('q.project_reference', 'ilike', like),
          eb('t.deal_no', '=', term),
        ]),
      );
    }
    const rows = await q.execute();
    const canCost = this.canCost(ctx);
    return rows.map((r) => {
      const out: Record<string, unknown> = { ...r };
      delete out.fx_rates;
      if (!canCost) delete out.min_margin_pct;
      return out;
    });
  }

  async get(ctx: RequestContext, id: string) {
    const q = await this.load(this.db, ctx.companyId!, id);
    const tree = await this.tree(this.db, id);
    const deal = q.tender_id
      ? await this.db
          .selectFrom('tenders')
          .select(['id', 'deal_no', 'title', 'status', 'sales_stage'])
          .where('id', '=', q.tender_id)
          .executeTakeFirst()
      : null;
    const [customer, contact, salesperson, revisions, order, approval] = await Promise.all([
      this.db
        .selectFrom('customers')
        .select(['id', 'code', 'name', 'vat_trn', 'billing_address', 'status'])
        .where('id', '=', q.customer_id)
        .executeTakeFirstOrThrow(),
      q.contact_id
        ? this.db
            .selectFrom('contacts')
            .select(['id', 'name', 'email', 'phone', 'mobile'])
            .where('id', '=', q.contact_id)
            .executeTakeFirst()
        : null,
      q.salesperson_id
        ? this.db
            .selectFrom('users')
            .select(['id', 'display_name', 'email'])
            .where('id', '=', q.salesperson_id)
            .executeTakeFirst()
        : null,
      this.db
        .selectFrom('quotations')
        .select(['id', 'revision', 'status', 'created_at', 'sent_at'])
        .where('company_id', '=', ctx.companyId!)
        .where('number', '=', q.number)
        .orderBy('revision', 'desc')
        .execute(),
      this.db
        .selectFrom('sales_orders')
        .select(['id', 'number', 'status'])
        .where('quotation_id', '=', id)
        .where('status', '!=', 'cancelled')
        .executeTakeFirst(),
      this.approvalState(ctx.companyId!, q),
    ]);
    const canCost = this.canCost(ctx);
    const settings = await this.settings.get(ctx.companyId!);
    // The catalogue codes of each linked line, to show beside its model.
    const codes = await this.productCodes(this.db, tree);
    const options = tree.map((o) => ({
      ...o,
      sections: o.sections.map((s) => ({
        ...s,
        lines: s.lines.map((l) => {
          const c = l.product_id ? codes.get(l.product_id) : undefined;
          return {
            ...l,
            product_sku: c?.sku ?? null,
            product_item_code: c?.item_code ?? null,
            product_part_number: c?.part_number ?? null,
          };
        }),
      })),
    }));
    const warnings: string[] = [];
    if (canCost) {
      for (const o of tree) {
        if (o.margin_pct !== null && new Decimal(o.margin_pct).lt(settings.min_margin_pct)) {
          warnings.push(
            `${o.name}: margin ${new Decimal(o.margin_pct).toFixed(1)} % is below the ${new Decimal(
              settings.min_margin_pct,
            ).toFixed(0)} % minimum`,
          );
        }
      }
    }
    const validUntil = addDays(q.quote_date, q.validity_days);
    return this.redact(
      {
        ...q,
        valid_until: validUntil,
        customer,
        contact: contact ?? null,
        salesperson: salesperson ?? null,
        options,
        revisions,
        sales_order: order ?? null,
        deal: deal ?? null,
        approval,
        warnings,
        certificate_warnings: await certificateWarnings(this.db, q.company_id, q.id, validUntil),
        can_see_costs: canCost,
      },
      canCost,
    );
  }

  // -------------------------------------------------------------------------
  // Create, save
  // -------------------------------------------------------------------------

  async create(
    ctx: RequestContext,
    input: QuotationInput & { customerId: string; projectName: string },
  ) {
    const companyId = ctx.companyId!;
    await this.checkRefs(companyId, input);
    const settings = await this.settings.get(companyId);
    const company = await this.db
      .selectFrom('companies')
      .select(['base_currency', 'default_vat_rate', 'timezone'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const id = await this.db.transaction().execute(async (trx) => {
      const deal = await this.dealFor(trx, ctx, input);
      const at = input.quoteDate ? new Date(`${input.quoteDate}T12:00:00Z`) : new Date();
      const number = await nextQuoteNumber(trx, deal, yearIn(company.timezone, at));
      const opportunity = input.opportunityId
        ? await trx
            .selectFrom('opportunities')
            .select('project_reference')
            .where('id', '=', input.opportunityId)
            .executeTakeFirst()
        : null;
      const row = await trx
        .insertInto('quotations')
        .values({
          company_id: companyId,
          number,
          customer_id: input.customerId,
          contact_id: input.contactId ?? null,
          opportunity_id: input.opportunityId ?? null,
          tender_id: deal.id,
          project_name: input.projectName,
          project_reference:
            input.projectReference ??
            opportunity?.project_reference ??
            (
              await trx
                .selectFrom('tenders as t')
                .select(DEAL_REF.as('ref'))
                .where('t.id', '=', deal.id)
                .executeTakeFirstOrThrow()
            ).ref,
          customer_reference: input.customerReference ?? null,
          ...(input.quoteDate && { quote_date: input.quoteDate }),
          validity_days: input.validityDays ?? settings.validity_days,
          currency: company.base_currency,
          fx_rates: JSON.stringify(
            input.fxRates ??
              (await ratesOn(trx, companyId, settings.fx_rates, input.quoteDate ?? undefined)),
          ),
          vat_rate: company.default_vat_rate,
          incoterms: input.incoterms ?? settings.incoterms,
          payment_terms: input.paymentTerms ?? settings.payment_terms,
          delivery_terms: input.deliveryTerms ?? settings.delivery_terms,
          warranty_terms: input.warrantyTerms ?? settings.warranty_terms,
          includes_installation: input.includesInstallation ?? true,
          notes: input.notes ?? settings.notes,
          summary: input.summary ?? null,
          internal_notes: input.internalNotes ?? null,
          contact_email: input.contactEmail ?? settings.contact_email ?? ctx.user!.email,
          salesperson_id: input.salespersonId ?? ctx.user!.id,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const options = input.options?.length
        ? input.options
        : [{ name: 'Option 1', sections: [{ title: input.projectName, lines: [] }] }];
      const customer = await trx
        .selectFrom('customers')
        .select('name')
        .where('id', '=', input.customerId)
        .executeTakeFirstOrThrow();
      // The bidder may already be on the deal without a quote (added when the
      // deal was opened): the quote fills that bid instead of adding a second
      // one for the same customer (G12).
      const open = await trx
        .selectFrom('tender_bids')
        .select('id')
        .where('tender_id', '=', deal.id)
        .where('customer_id', '=', input.customerId)
        .where('quote_number', 'is', null)
        .where('legacy_quote_number', 'is', null)
        .where('outcome', 'is', null)
        .orderBy('created_at')
        .executeTakeFirst();
      if (open)
        await trx
          .updateTable('tender_bids')
          .set({
            quote_number: number,
            integrator_name: customer.name,
            opportunity_id: input.opportunityId ?? null,
            currency: company.base_currency,
            bid_date: input.quoteDate ?? new Date().toISOString().slice(0, 10),
            details: JSON.stringify({ source: 'erp' }),
          })
          .where('id', '=', open.id)
          .execute();
      else
        await trx
          .insertInto('tender_bids')
          .values({
            company_id: companyId,
            tender_id: deal.id,
            customer_id: input.customerId,
            integrator_name: customer.name,
            quote_number: number,
            opportunity_id: input.opportunityId ?? null,
            currency: company.base_currency,
            bid_date: input.quoteDate ?? new Date().toISOString().slice(0, 10),
            details: JSON.stringify({ source: 'erp' }),
            created_by: ctx.user!.id,
          })
          .execute();
      await this.writeTree(trx, ctx, row.id, options, new Map());
      await this.recost(trx, row.id);
      await touchDeals(trx, { tenderId: deal.id });
      await this.audit.record(trx, ctx, {
        action: 'quotation.created',
        entityType: 'quotation',
        entityId: row.id,
        after: {
          number,
          deal_no: deal.deal_no,
          customer_id: input.customerId,
          project_name: input.projectName,
        },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  /** Save the header and (optionally) the whole option/section/line tree. */
  async update(ctx: RequestContext, id: string, input: QuotationInput) {
    const companyId = ctx.companyId!;
    const current = await this.load(this.db, companyId, id);
    await this.checkRefs(companyId, input, current.customer_id);
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, companyId, id, true);
      if (!EDITABLE.includes(q.status)) {
        throw new ConflictException(
          q.status === 'pending_approval'
            ? 'This quotation is waiting for approval. Withdraw it to make changes.'
            : `A ${q.status.replace('_', ' ')} quotation cannot be changed. Create a new revision.`,
        );
      }
      const before = q.status === 'approved' ? await this.materialFields(trx, q) : null;

      const header = {
        ...(input.customerId !== undefined && { customer_id: input.customerId }),
        ...(input.contactId !== undefined && { contact_id: input.contactId }),
        ...(input.opportunityId !== undefined && { opportunity_id: input.opportunityId }),
        ...(input.projectName !== undefined && { project_name: input.projectName }),
        ...(input.projectReference !== undefined && { project_reference: input.projectReference }),
        ...(input.customerReference !== undefined && {
          customer_reference: input.customerReference,
        }),
        ...(input.quoteDate !== undefined && { quote_date: input.quoteDate }),
        ...(input.validityDays !== undefined && { validity_days: input.validityDays }),
        ...(input.fxRates !== undefined &&
          this.canCost(ctx) && { fx_rates: JSON.stringify(input.fxRates) }),
        ...(input.incoterms !== undefined && { incoterms: input.incoterms }),
        ...(input.paymentTerms !== undefined && { payment_terms: input.paymentTerms }),
        ...(input.deliveryTerms !== undefined && { delivery_terms: input.deliveryTerms }),
        ...(input.warrantyTerms !== undefined && { warranty_terms: input.warrantyTerms }),
        ...(input.includesInstallation !== undefined && {
          includes_installation: input.includesInstallation,
        }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.summary !== undefined && { summary: input.summary }),
        ...(input.internalNotes !== undefined && { internal_notes: input.internalNotes }),
        ...(input.contactEmail !== undefined && { contact_email: input.contactEmail }),
        ...(input.salespersonId !== undefined && { salesperson_id: input.salespersonId }),
      };
      if (input.customerId && input.customerId !== q.customer_id && input.contactId === undefined) {
        (header as Record<string, unknown>).contact_id = null;
      }
      await trx
        .updateTable('quotations')
        .set({ ...header, updated_at: new Date() })
        .where('id', '=', id)
        .execute();

      if (input.options) {
        // Keep the costing inputs of lines a user without the costing
        // permission cannot see, matched by line id.
        const existing = await trx
          .selectFrom('quotation_lines as l')
          .innerJoin('quotation_sections as s', 's.id', 'l.section_id')
          .innerJoin('quotation_options as o', 'o.id', 's.option_id')
          .selectAll('l')
          .where('o.quotation_id', '=', id)
          .execute();
        const tabs = await trx
          .selectFrom('quotation_options')
          .select(['id', 'source_tab', 'recommended', 'highlights'])
          .where('quotation_id', '=', id)
          .execute();
        await trx.deleteFrom('quotation_options').where('quotation_id', '=', id).execute();
        await this.writeTree(
          trx,
          ctx,
          id,
          input.options,
          new Map(existing.map((l) => [l.id, l])),
          new Map(tabs.map((o) => [o.id, o.source_tab])),
          new Map(tabs.map((o) => [o.id, o])),
        );
      }
      await this.recost(trx, id);

      const changedFields = Object.keys(header).concat(input.options ? ['options'] : []);
      let invalidated = false;
      if (before) {
        const after = await this.materialFields(trx, await this.load(trx, companyId, id));
        if (canonicalJson(before) !== canonicalJson(after)) {
          if (!input.confirmReset)
            throw new ConflictException({
              message:
                'This change sends the approved quotation back to draft: it must be approved again before it can be sent. Save anyway?',
              code: 'approval_reset',
            });
          invalidated = true;
          await trx
            .updateTable('quotations')
            .set({ status: 'draft' })
            .where('id', '=', id)
            .execute();
        }
      }
      await this.audit.record(trx, ctx, {
        action: invalidated ? 'quotation.approval_invalidated' : 'quotation.updated',
        entityType: 'quotation',
        entityId: id,
        after: { fields: changedFields },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Workflow
  // -------------------------------------------------------------------------

  async submit(ctx: RequestContext, id: string, opts: { acknowledgeCertificates?: boolean } = {}) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, companyId, id, true);
      if (q.status !== 'draft') throw new ConflictException(`This quotation is ${q.status}`);
      const tree = await this.tree(trx, id);
      if (!tree.length || tree.some((o) => !o.sections.some((s) => s.lines.length)))
        throw new UnprocessableEntityException('Every option needs at least one line');
      if (tree.some((o) => new Decimal(o.net_total).lte(0)))
        throw new UnprocessableEntityException('Every option needs a total above zero');
      await this.assertBidDecided(trx, q.tender_id);
      const certificates = await this.assertCertificates(trx, q, !!opts.acknowledgeCertificates);
      const customer = await trx
        .selectFrom('customers')
        .select('name')
        .where('id', '=', q.customer_id)
        .executeTakeFirstOrThrow();
      const round = q.approval_round + 1;
      // The thinnest option decides the margin approval levels.
      const margins = tree
        .map((o) => o.margin_pct)
        .filter((m): m is string => m !== null && m !== undefined)
        .map((m) => new Decimal(m));
      const marginPct = margins.length ? Decimal.min(...margins).toFixed(4) : null;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'quotation',
          documentId: id,
          documentNumber: q.revision ? `${q.number} Rev ${q.revision}` : q.number,
          revision: round,
          title: `${q.number}${q.revision ? ` Rev ${q.revision}` : ''} · ${customer.name} · ${q.project_name}${
            certificates.length ? ' · certificate warning' : ''
          }`,
          amount: q.approval_amount,
          currency: q.currency,
          marginPct,
          materialFields: await this.materialFields(trx, q),
        },
        trx,
      );
      await trx
        .updateTable('quotations')
        .set({
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          approval_round: round,
          approval_request_id: request.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quotation.submitted',
        entityType: 'quotation',
        entityId: id,
        after: {
          round,
          request_id: request.id,
          amount: q.approval_amount,
          ...(certificates.length && {
            certificate_warnings_acknowledged: certificates.map((c) => c.message),
          }),
        },
      });
    });
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const q = await this.load(this.db, ctx.companyId!, id);
    if (q.status !== 'pending_approval')
      throw new ConflictException(`This quotation is ${q.status}`);
    if (!q.approval_request_id) throw new ConflictException('No approval request to withdraw');
    const request = await this.db
      .selectFrom('approval_requests')
      .select('initiator_id')
      .where('id', '=', q.approval_request_id)
      .executeTakeFirstOrThrow();
    if (request.initiator_id !== ctx.user!.id)
      throw new ForbiddenException('Only the person who submitted it can withdraw it');
    await this.approvals.cancel(ctx, q.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  /** Customer PDF (or internal costing sheet) for one option or all options. */
  async pdf(ctx: RequestContext, id: string, variant: 'customer' | 'internal', optionId?: string) {
    if (variant === 'internal' && !this.canCost(ctx))
      throw new ForbiddenException('The costing sheet needs the costing permission');
    const q = await this.load(this.db, ctx.companyId!, id);
    const data = await this.pdfData(this.db, q, variant, optionId);
    const buffer = await renderQuotationPdf(data);
    const suffix = variant === 'internal' ? '-costing' : '';
    return {
      buffer,
      fileName: `${q.number}${q.revision ? `-R${q.revision}` : ''}${suffix}.pdf`,
    };
  }

  /**
   * Mark an approved quotation as sent: the customer PDF is generated and
   * kept with the quotation, so what the customer received is on record.
   */
  async send(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const q = await this.load(this.db, companyId, id);
    if (q.status !== 'approved')
      throw new ConflictException('Only an approved quotation can be sent');
    await this.assertApproved(this.db, q);
    const { buffer, fileName } = await this.pdf(ctx, id, 'customer');
    const doc = await this.documents.upload(
      ctx,
      { originalname: fileName, mimetype: 'application/pdf', size: buffer.length, buffer },
      { entityType: 'quotation', entityId: id, category: 'quotation' },
    );
    await this.db.transaction().execute(async (trx) => {
      const locked = await this.load(trx, companyId, id, true);
      if (locked.status !== 'approved')
        throw new ConflictException('The quotation changed meanwhile');
      await this.assertApproved(trx, locked);
      await trx
        .updateTable('quotations')
        .set({
          status: 'sent',
          sent_at: new Date(),
          sent_document_id: doc.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (locked.opportunity_id)
        await this.crm.advance(ctx, trx, locked.opportunity_id, 'proposal');
      if (locked.tender_id) await markDealQuoted(trx, locked.tender_id);
      await this.audit.record(trx, ctx, {
        action: 'quotation.sent',
        entityType: 'quotation',
        entityId: id,
        after: { document_id: doc.id, sha256: doc.sha256 },
      });
    });
    return this.get(ctx, id);
  }

  /** New revision: copies everything into Rev n+1 (draft) and supersedes this one. */
  async revise(ctx: RequestContext, id: string, reason?: string | null) {
    const newId = await this.db
      .transaction()
      .execute((trx) => this.reviseIn(trx, ctx, ctx.companyId!, id, reason));
    return this.get(ctx, newId);
  }

  /** A new draft revision of a quotation; ctx null when the system revises (a workbook save). */
  private async reviseIn(
    trx: Kysely<DB>,
    ctx: RequestContext | null,
    companyId: string,
    id: string,
    reason?: string | null,
  ) {
    const q = await this.load(trx, companyId, id, true);
    if (!['approved', 'sent', 'rejected', 'declined'].includes(q.status)) {
      throw new ConflictException(
        q.status === 'draft'
          ? 'A draft can be edited directly'
          : `A ${q.status.replace('_', ' ')} quotation cannot be revised`,
      );
    }
    const latest = await trx
      .selectFrom('quotations')
      .select((eb) => eb.fn.max('revision').as('r'))
      .where('company_id', '=', companyId)
      .where('number', '=', q.number)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('quotations')
      .set({ status: 'superseded', updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    const {
      id: _id,
      created_at: _c,
      updated_at: _u,
      approval_request_id: _a,
      sent_at: _s,
      sent_document_id: _d,
      accepted_option_id: _o,
      declined_reason: _r,
      ...copy
    } = q;
    const row = await trx
      .insertInto('quotations')
      .values({
        ...copy,
        fx_rates: JSON.stringify(q.fx_rates),
        revision: Number(latest.r) + 1,
        status: 'draft',
        approval_round: 0,
        quote_date: new Date().toISOString().slice(0, 10),
        created_by: ctx?.user?.id ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.copyTree(trx, id, row.id);
    await touchDeals(trx, { tenderId: q.tender_id });
    await this.audit.record(trx, ctx, {
      action: 'quotation.revised',
      entityType: 'quotation',
      entityId: row.id,
      after: { from: id, revision: Number(latest.r) + 1, reason: reason ?? null },
    });
    return row.id;
  }

  // -------------------------------------------------------------------------
  // The costing workbook behind a quote
  // -------------------------------------------------------------------------

  /** True when every line of the quote is a one-line stand-in made at go-live. */
  async isPlaceholder(executor: Kysely<DB>, id: string) {
    const lines = (await this.tree(executor, id)).flatMap((o) =>
      o.sections.flatMap((s) => s.lines),
    );
    return lines.length > 0 && lines.every((l) => l.stand_in);
  }

  /**
   * Replace a quote's options and lines with those of its costing workbook.
   * Options are kept (by position) so a sales order on an accepted option
   * still points at it; their sections and lines are rewritten. Then the
   * quote is costed by the ERP like any other.
   */
  /** What a workbook would give a quote: match its tabs to the quoted totals, or follow its tabs. */
  async readCosting(
    executor: Kysely<DB>,
    id: string,
    data: SheetData,
    mode: 'match' | 'sync' | 'bridge',
  ) {
    const q = await executor
      .selectFrom('quotations')
      .select(['number'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const tree = await this.tree(executor, id);
    const imp = costingToQuote(
      data,
      tree.map((o) => ({
        name: o.name,
        quoted: o.net_total,
        basis: o.price_basis,
        sourceTab: o.source_tab,
      })),
      mode,
      // What the customer saw (and, once accepted, orders and invoices) stands: to the dirham.
      undefined,
      q.number,
    );
    return { tree, imp };
  }

  async applyCosting(
    trx: Kysely<DB>,
    id: string,
    sheet: { id: string; data: unknown; source_path: string | null },
    mode: 'match' | 'sync' | 'bridge' = 'match',
  ) {
    const q = await trx
      .selectFrom('quotations')
      .select(['id', 'fx_rates'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const data = (sheet.data ?? {}) as SheetData;
    const { tree, imp } = await this.readCosting(trx, id, data, mode);
    const before = tree.map((o) => o.net_total);
    if (imp.held || !imp.options.length)
      return { applied: false as const, before, held: imp.held ?? 'No priced lines' };
    await trx
      .updateTable('quotations')
      .set({
        fx_rates: JSON.stringify({ ...q.fx_rates, ...imp.fxRates }),
        workbook_path: sheet.source_path,
        costing_sheet_id: sheet.id,
        costing_hash: typeof data.excel_hash === 'string' ? data.excel_hash : null,
        costing_applied_at: new Date(),
        costing_echo: false,
        // Lines from a tab that differs from the quote wait for a person's check.
        ...(mode === 'bridge' && imp.review
          ? { lines_review: imp.review, lines_checked_by: null, lines_checked_at: null }
          : {}),
      })
      .where('id', '=', id)
      .execute();
    for (const [k, o] of imp.options.entries()) {
      // bridge fills only the options it found a tab for; the others keep their line.
      const i = imp.optionIndex?.[k] ?? k;
      let optionId = tree[i]?.id;
      if (optionId)
        await trx
          .updateTable('quotation_options')
          .set({
            name: o.name,
            price_basis: o.priceBasis ?? 'ex_works',
            discount_pct: o.discountPct ?? '0',
            discount_label: o.discountLabel ?? null,
            source_tab: o.sourceTab ?? null,
          })
          .where('id', '=', optionId)
          .execute();
      else
        optionId = (
          await trx
            .insertInto('quotation_options')
            .values({
              quotation_id: id,
              sort: i + 1,
              name: o.name,
              price_basis: o.priceBasis ?? 'ex_works',
              discount_pct: o.discountPct ?? '0',
              discount_label: o.discountLabel ?? null,
              source_tab: o.sourceTab ?? null,
            })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
      await this.writeSections(trx, optionId, o.sections);
    }
    await linkProducts(trx, id);
    await this.recost(trx, id);
    const after = (await this.tree(trx, id)).map((o) => o.net_total);
    return {
      applied: true as const,
      before,
      after,
      sheetNets: imp.sheetNets,
      notes: imp.notes,
      review: imp.review ?? null,
      optionIndex: imp.optionIndex ?? imp.options.map((_, k) => k),
      quotedNets: imp.quotedNets ?? null,
    };
  }

  /** Replace an option's sections and lines (cost inputs as given; recost after). */
  private async writeSections(trx: Kysely<DB>, optionId: string, sections: SectionInput[]) {
    await trx.deleteFrom('quotation_sections').where('option_id', '=', optionId).execute();
    for (const [si, sec] of sections.entries()) {
      const section = await trx
        .insertInto('quotation_sections')
        .values({
          option_id: optionId,
          sort: si + 1,
          title: sec.title,
          description: sec.description ?? null,
          price_display: sec.priceDisplay ?? 'itemized',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('quotation_lines')
        .values(
          sec.lines.map((l, li) => ({
            section_id: section.id,
            sort: li + 1,
            model: l.model ?? null,
            description: l.description,
            client_reference: l.clientReference ?? null,
            quantity: l.quantity,
            uom: l.uom ?? 'EA',
            cost_method: 'manual' as const,
            unit_cost: l.unitCost ?? '0',
            cost_currency: l.costCurrency ?? 'AED',
            supplier_discount_pct: l.supplierDiscountPct ?? '0',
            shipping_pct: l.shippingPct ?? '0',
            margin_pct: l.marginPct ?? '0',
            unit_price_override: l.unitPriceOverride ?? null,
            source_ref: l.sourceRef ?? null,
          })),
        )
        .execute();
    }
  }

  /**
   * Give one option of a quote the items read from its archived quote PDF
   * (when it has no workbook to take them from), and flag the quote for a
   * person to check. Returns the option nets after costing, by position.
   */
  async applyPdfLines(
    trx: Kysely<DB>,
    id: string,
    optionId: string,
    option: { discountPct: string; discountLabel: string | null; sections: SectionInput[] },
    review: string,
    optionName?: string,
    pdfRead?: number,
  ) {
    await trx
      .updateTable('quotation_options')
      .set({
        discount_pct: option.discountPct,
        discount_label: option.discountLabel,
        pdf_read: pdfRead ?? 1,
      })
      .where('id', '=', optionId)
      .where('quotation_id', '=', id)
      .execute();
    await this.writeSections(trx, optionId, option.sections);
    await this.addReview(trx, id, review, optionName);
    await linkProducts(trx, id);
    await this.recost(trx, id);
    return (await this.tree(trx, id)).map((o) => ({ id: o.id, net: o.net_total }));
  }

  /**
   * Add to what a person should check on a quote's lines (and ask for a new
   * check). With an option named, what was said before about that option's
   * lines (one line kept, read from the PDF) gives way to the new note.
   */
  async addReview(trx: Kysely<DB>, id: string, review: string, optionName?: string) {
    const q = await trx
      .selectFrom('quotations')
      .select(['lines_review'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    let before = q.lines_review ?? '';
    if (optionName) {
      const n = optionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      before = before
        .replace(
          new RegExp(`${n}: no workbook tab close to [^;]*; keeps its one line(; )?`, 'g'),
          '',
        )
        .replace(new RegExp(`${n}: items read from the archived quote PDF[^;]*(; )?`, 'g'), '')
        .replace(/(; )+$/, '');
    }
    const all = [before, review].filter(Boolean).join('; ');
    await trx
      .updateTable('quotations')
      .set({ lines_review: all, lines_checked_by: null, lines_checked_at: null })
      .where('id', '=', id)
      .execute();
  }

  /**
   * A costing workbook was saved in Excel (or the in-ERP sheet) and read back
   * as a new costing-sheet revision: bring its quote up to date. A draft is
   * updated in place, unless it was edited in the ERP since it was last read
   * (the ERP edit stands); a sent quote gets a new draft revision; an accepted
   * or closed quote is left alone. Returns what happened, in words.
   */
  async costingSaved(
    companyId: string,
    number: string,
    sheet: { id: string; data: unknown; source_path: string | null },
  ): Promise<string | null> {
    return this.db.transaction().execute(async (trx) => {
      const q = await trx
        .selectFrom('quotations')
        .selectAll()
        .where('company_id', '=', companyId)
        .where((eb) =>
          eb.or([
            eb('number', '=', number),
            ...(sheet.source_path ? [eb('workbook_path', '=', sheet.source_path)] : []),
          ]),
        )
        .where('status', 'not in', ['superseded', 'cancelled'])
        .orderBy('revision', 'desc')
        .forUpdate()
        .executeTakeFirst();
      if (!q) return null;
      const hash = (sheet.data as { excel_hash?: unknown } | null)?.excel_hash;
      const sameSheet = typeof hash === 'string' && hash === q.costing_hash;
      if (sameSheet || q.costing_echo) {
        // Nothing new, or the ERP's own edit coming back from Excel.
        await trx
          .updateTable('quotations')
          .set({
            costing_sheet_id: sheet.id,
            costing_hash: typeof hash === 'string' ? hash : q.costing_hash,
            costing_echo: false,
            costing_applied_at: new Date(),
          })
          .where('id', '=', q.id)
          .execute();
        return null;
      }
      const label = `${q.number} rev ${q.revision}`;
      if (q.status === 'accepted')
        return `${label} is ${q.status}: the Excel change stays on the costing sheet only`;
      if (q.status === 'pending_approval')
        return `${label} is waiting for approval: withdraw it, then save the workbook again`;
      const mode = q.workbook_path ? 'sync' : 'match';
      const check = await this.readCosting(trx, q.id, (sheet.data ?? {}) as SheetData, mode);
      if (check.imp.held) return `${label} not updated from Excel: ${check.imp.held}`;
      let target = q.id;
      if (q.status === 'draft') {
        if (q.costing_applied_at && q.updated_at > q.costing_applied_at)
          return `${label} was edited in the ERP since the workbook was read: the ERP draft was kept`;
      } else {
        target = await this.reviseIn(trx, null, companyId, q.id, 'Saved in Excel');
      }
      const r = await this.applyCosting(trx, target, sheet, mode);
      await this.audit.record(trx, null, {
        action: 'quotation.costing_from_excel',
        entityType: 'quotation',
        entityId: target,
        after: { sheet: sheet.id, before: r.before, after: r.applied ? r.after : null },
      });
      return target === q.id
        ? `${label} updated from Excel`
        : `${q.number}: new draft revision made from the Excel save`;
    });
  }

  /** The latest costing-sheet revision of a quote number, if the archive has one. */
  private latestSheet(executor: Kysely<DB>, companyId: string, number: string) {
    return executor
      .selectFrom('legacy_documents')
      .select(['id', 'data', 'source_path'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'costing_sheet')
      .where('number', '=', number)
      .orderBy('revision', 'desc')
      .executeTakeFirst();
  }

  /**
   * Quotes whose workbook was not taken in because its totals don't match
   * what was quoted (often a workbook copied from another quote): for a
   * person to pick the right tab, or link the workbook without its lines.
   */
  async workbookReview(ctx: RequestContext) {
    if (!this.canCost(ctx)) throw new ForbiddenException('You may not see costs');
    const companyId = ctx.companyId!;
    const quotes = await this.db
      .selectFrom('quotations as q')
      .innerJoin('customers as c', 'c.id', 'q.customer_id')
      .select([
        'q.id',
        'q.number',
        'q.revision',
        'q.status',
        'q.project_name',
        'c.name as customer',
      ])
      .where('q.company_id', '=', companyId)
      .where('q.workbook_path', 'is', null)
      .where('q.status', 'not in', ['superseded', 'cancelled'])
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom('legacy_documents as l')
            .select('l.id')
            .where('l.company_id', '=', companyId)
            .where('l.document_type', '=', 'costing_sheet')
            .whereRef('l.number', '=', 'q.number'),
        ),
      )
      .orderBy('q.number', 'desc')
      .execute();
    const out = [];
    for (const q of quotes) {
      const sheet = await this.latestSheet(this.db, companyId, q.number);
      if (!sheet) continue;
      const data = (sheet.data ?? {}) as SheetData;
      const { tree, imp } = await this.readCosting(this.db, q.id, data, 'match');
      out.push({
        ...q,
        quoted: tree[0]?.net_total ?? '0',
        options: tree.length,
        placeholder: tree
          .flatMap((o) => o.sections.flatMap((s) => s.lines))
          .every((l) => l.stand_in),
        workbook: sheet.source_path,
        tabs: tabNets(data),
        reason: imp.held,
      });
    }
    return out;
  }

  /**
   * Link a quote to its workbook after review: with `tab`, the quote's first
   * option takes that tab's lines (an accepted quote only when the tab
   * matches its total, since orders and invoices stand on it); without, the
   * workbook is linked as it is and the quote keeps its lines.
   */
  async linkWorkbook(ctx: RequestContext, id: string, tab: string | null) {
    if (!this.canCost(ctx)) throw new ForbiddenException('You may not see costs');
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, companyId, id, true);
      const sheet = await this.latestSheet(trx, companyId, q.number);
      if (!sheet) throw new NotFoundException('No costing workbook on file for this quote');
      const data = (sheet.data ?? {}) as SheetData;
      const tree = await this.tree(trx, id);
      if (tab) {
        // A first link prices the tab the way the sheet has it (ex works when it has both).
        const nets = tabNets(data).find((x) => x.tab === tab);
        const basis =
          tree[0]?.source_tab || !nets
            ? (tree[0]?.price_basis ?? 'ex_works')
            : nets.ex_works !== null
              ? 'ex_works'
              : 'delivered';
        const imp = costingToQuote(
          data,
          tree.slice(0, 1).map((o) => ({
            name: o.name,
            quoted: o.net_total,
            basis,
            sourceTab: tab,
          })),
          'sync',
        );
        if (imp.held) throw new BadRequestException(imp.held);
        const off = new Decimal(imp.sheetNets[0] ?? 0).minus(tree[0]?.net_total ?? 0).abs();
        if (q.status === 'accepted' && off.gt(1))
          throw new ConflictException(
            `${q.number} is accepted at ${tree[0]?.net_total}; tab "${tab}" totals ${imp.sheetNets[0]}. Link the workbook without its lines, or revise the order first.`,
          );
        await trx
          .updateTable('quotation_options')
          .set({ source_tab: tab, price_basis: basis })
          .where('id', '=', tree[0]!.id)
          .execute();
        const r = await this.applyCosting(trx, id, sheet, 'sync');
        if (!r.applied) throw new BadRequestException(r.held);
      } else {
        await trx
          .updateTable('quotations')
          .set({
            workbook_path: sheet.source_path,
            costing_sheet_id: sheet.id,
            costing_hash: typeof data.excel_hash === 'string' ? (data.excel_hash as string) : null,
            costing_applied_at: new Date(),
          })
          .where('id', '=', id)
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action: 'quotation.workbook_linked',
        entityType: 'quotation',
        entityId: id,
        after: { sheet: sheet.id, tab, lines: !!tab },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Correct what a line says (model, product, description, client reference)
   * on a quote that was sent or accepted, without changing what it costs or
   * what was quoted: prices change only in a new revision. On an accepted
   * quote, the same line of its sales order follows.
   */
  async editLineDetails(
    ctx: RequestContext,
    id: string,
    lineId: string,
    input: {
      model?: string | null;
      description?: string;
      clientReference?: string | null;
      productId?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, companyId, id, true);
      if (['superseded', 'cancelled'].includes(q.status))
        throw new ConflictException(`A ${q.status} quotation cannot be changed`);
      const line = await trx
        .selectFrom('quotation_lines as l')
        .innerJoin('quotation_sections as s', 's.id', 'l.section_id')
        .innerJoin('quotation_options as o', 'o.id', 's.option_id')
        .select([
          'l.id',
          'l.model',
          'l.description',
          'l.client_reference',
          'l.product_id',
          'o.id as option_id',
        ])
        .where('l.id', '=', lineId)
        .where('o.quotation_id', '=', id)
        .executeTakeFirst();
      if (!line) throw new NotFoundException('Line not found on this quotation');
      if (input.productId) {
        const p = await trx
          .selectFrom('products')
          .select('id')
          .where('id', '=', input.productId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!p) throw new BadRequestException('Product not found');
      }
      const set = {
        ...(input.model !== undefined && { model: input.model }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.clientReference !== undefined && { client_reference: input.clientReference }),
        ...(input.productId !== undefined && { product_id: input.productId }),
      };
      // A new model with no product named: the catalogue is looked up again.
      if (input.model !== undefined && input.productId === undefined && input.model !== line.model)
        (set as Record<string, unknown>).product_id = null;
      if (!Object.keys(set).length) return;
      await trx.updateTable('quotation_lines').set(set).where('id', '=', lineId).execute();
      if ((set as Record<string, unknown>).product_id === null && input.productId === undefined)
        await linkProducts(trx, id);
      const now = await trx
        .selectFrom('quotation_lines')
        .select('product_id')
        .where('id', '=', lineId)
        .executeTakeFirstOrThrow();
      (set as Record<string, unknown>).product_id = now.product_id;
      // The order made from this option says the same.
      const { client_reference: _c, ...orderSet } = set as Record<string, unknown>;
      if (Object.keys(orderSet).length)
        await trx
          .updateTable('sales_order_lines')
          .set(orderSet)
          .where('sales_order_id', 'in', (eb) =>
            eb
              .selectFrom('sales_orders')
              .select('id')
              .where('quotation_option_id', '=', line.option_id)
              .where('status', '!=', 'cancelled'),
          )
          .where('description', '=', line.description)
          .where((eb) =>
            line.model === null ? eb('model', 'is', null) : eb('model', '=', line.model),
          )
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'quotation.line_details',
        entityType: 'quotation',
        entityId: id,
        before: {
          line: lineId,
          model: line.model,
          description: line.description,
          client_reference: line.client_reference,
          product_id: line.product_id,
        },
        after: { line: lineId, ...set },
      });
    });
    return this.get(ctx, id);
  }

  /** A person checked the lines taken from a tab that differs from what was quoted. */
  async linesChecked(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, ctx.companyId!, id, true);
      if (!q.lines_review)
        throw new ConflictException('These lines have nothing waiting to be checked');
      await trx
        .updateTable('quotations')
        .set({ lines_checked_by: ctx.user!.id, lines_checked_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quotation.lines_checked',
        entityType: 'quotation',
        entityId: id,
        after: { review: q.lines_review },
      });
    });
    return this.get(ctx, id);
  }

  /** The ERP wrote its edit into the workbook: the next save read back is that edit. */
  async workbookWritten(ctx: RequestContext, id: string) {
    const q = await this.load(this.db, ctx.companyId!, id);
    if (!q.workbook_path) throw new ConflictException('This quotation has no workbook');
    await this.db
      .updateTable('quotations')
      .set({ costing_echo: true })
      .where('id', '=', id)
      .execute();
    return { ok: true };
  }

  /** What the ERP last read from the workbook, to write an ERP edit back into it. */
  async workbookBase(ctx: RequestContext, id: string) {
    if (!this.canCost(ctx)) throw new ForbiddenException('You may not see costs');
    const q = await this.load(this.db, ctx.companyId!, id);
    if (!q.workbook_path || !q.costing_sheet_id) return { path: null, options: [] };
    const sheet = await this.db
      .selectFrom('legacy_documents')
      .select(['data', 'source_path'])
      .where('id', '=', q.costing_sheet_id)
      .executeTakeFirst();
    return {
      path: q.workbook_path,
      options: ((sheet?.data ?? {}) as SheetData).options ?? [],
    };
  }

  async decline(ctx: RequestContext, id: string, reason: string) {
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, ctx.companyId!, id, true);
      if (q.status !== 'sent') throw new ConflictException('Only a sent quotation can be declined');
      await trx
        .updateTable('quotations')
        .set({ status: 'declined', declined_reason: reason, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quotation.declined',
        entityType: 'quotation',
        entityId: id,
        after: { reason },
      });
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const q = await this.load(trx, ctx.companyId!, id, true);
      if (!['draft', 'approved', 'rejected'].includes(q.status))
        throw new ConflictException(
          `A ${q.status.replace('_', ' ')} quotation cannot be cancelled`,
        );
      await trx
        .updateTable('quotations')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quotation.cancelled',
        entityType: 'quotation',
        entityId: id,
        after: { reason: reason ?? null },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Helpers used by sales orders
  // -------------------------------------------------------------------------

  /** Lock a quotation for conversion and confirm its approval still holds. */
  async lockForConversion(trx: Kysely<DB>, companyId: string, id: string) {
    const q = await this.load(trx, companyId, id, true);
    if (!['approved', 'sent'].includes(q.status)) {
      throw new ConflictException(
        q.status === 'accepted'
          ? 'This quotation was already converted to a sales order'
          : 'Only an approved or sent quotation can become a sales order',
      );
    }
    const check = await this.assertApproved(trx, q);
    return { quotation: q, tree: await this.tree(trx, id), approvalRequestId: check.requestId };
  }

  async markAccepted(trx: Kysely<DB>, ctx: RequestContext, q: Quotation, optionId: string) {
    await trx
      .updateTable('quotations')
      .set({ status: 'accepted', accepted_option_id: optionId, updated_at: new Date() })
      .where('id', '=', q.id)
      .execute();
    if (q.opportunity_id) await this.crm.advance(ctx, trx, q.opportunity_id, 'won');
    // The order wins the deal for this quote; the deal's other quotes close.
    if (q.tender_id) await this.tenders.awardQuote(trx, ctx, q.tender_id, q.number);
    await this.audit.record(trx, ctx, {
      action: 'quotation.accepted',
      entityType: 'quotation',
      entityId: q.id,
      after: { option_id: optionId },
    });
  }

  canCost(ctx: RequestContext) {
    return !!ctx.permissions?.has(COSTING);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async load(executor: Kysely<DB>, companyId: string, id: string, lock = false) {
    let q = executor
      .selectFrom('quotations')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new NotFoundException('Quotation not found');
    return row;
  }

  /**
   * The accepted option of a quotation as the customer saw it: sections with
   * their price display and lines with their print mode. Used to print the
   * Order Acknowledgement in the same layout as the quotation.
   */
  async optionLayout(executor: Kysely<DB>, quotationId: string, optionId: string | null) {
    const option = (await this.tree(executor, quotationId)).find((o) => o.id === optionId);
    return (option?.sections ?? []).map((s) => ({
      title: s.title,
      description: s.description,
      price_display: s.price_display as 'lump_sum' | 'itemized',
      total: s.total,
      lines: s.lines.map((l) => ({
        model: l.model,
        description: l.description,
        quantity: l.quantity,
        uom: l.uom,
        unit_price: l.unit_price,
        line_total: l.line_total,
        print_mode: l.print_mode as 'show' | 'hidden',
      })),
    }));
  }

  private async tree(executor: Kysely<DB>, id: string) {
    const options = await executor
      .selectFrom('quotation_options')
      .selectAll()
      .where('quotation_id', '=', id)
      .orderBy('sort')
      .execute();
    if (!options.length) return [];
    const sections = await executor
      .selectFrom('quotation_sections')
      .selectAll()
      .where(
        'option_id',
        'in',
        options.map((o) => o.id),
      )
      .orderBy('sort')
      .execute();
    const lines = sections.length
      ? await executor
          .selectFrom('quotation_lines')
          .selectAll()
          .where(
            'section_id',
            'in',
            sections.map((s) => s.id),
          )
          .orderBy('sort')
          .execute()
      : [];
    return options.map((o) => ({
      ...o,
      sections: sections
        .filter((s) => s.option_id === o.id)
        .map((s) => {
          const sl = lines.filter((l) => l.section_id === s.id);
          return {
            ...s,
            total: sl.reduce((sum, l) => sum.plus(l.line_total), new Decimal(0)).toFixed(2),
            lines: sl,
          };
        }),
    }));
  }

  private async writeTree(
    trx: Kysely<DB>,
    ctx: RequestContext,
    quotationId: string,
    options: OptionInput[],
    previous: Map<string, LineRow>,
    sourceTabs = new Map<string, string | null>(),
    printed = new Map<string, { recommended: boolean; highlights: string | null }>(),
  ) {
    const canCost = this.canCost(ctx);
    const settings = await this.settings.get(ctx.companyId!, trx);
    const productKinds = new Map<string, string>();
    const productIds = [
      ...new Set(
        options
          .flatMap((o) => o.sections.flatMap((s) => s.lines.map((l) => l.productId)))
          .filter((x): x is string => !!x),
      ),
    ];
    if (productIds.length) {
      const found = await trx
        .selectFrom('products')
        .select(['id', 'kind'])
        .where('company_id', '=', ctx.companyId!)
        .where('id', 'in', productIds)
        .execute();
      if (found.length !== productIds.length)
        throw new BadRequestException('Unknown product on a line');
      for (const p of found) productKinds.set(p.id, p.kind);
    }
    const seen = new Set<string>();
    for (const [oi, o] of options.entries()) {
      const optionId = o.id && !seen.has(o.id) ? o.id : randomUUID();
      seen.add(optionId);
      await trx
        .insertInto('quotation_options')
        .values({
          id: optionId,
          quotation_id: quotationId,
          sort: oi + 1,
          name: o.name,
          description: o.description ?? null,
          price_basis: o.priceBasis ?? 'delivered',
          discount_pct: o.discountPct ?? '0',
          discount_label: o.discountLabel ?? null,
          recommended:
            o.recommended ?? (o.id ? printed.get(o.id)?.recommended : undefined) ?? false,
          highlights:
            o.highlights !== undefined
              ? o.highlights
              : ((o.id ? printed.get(o.id)?.highlights : null) ?? null),
          source_tab: o.id ? (sourceTabs.get(o.id) ?? null) : null,
        })
        .execute();
      for (const [si, s] of o.sections.entries()) {
        const section = await trx
          .insertInto('quotation_sections')
          .values({
            option_id: optionId,
            sort: si + 1,
            title: s.title,
            description: s.description ?? null,
            price_display: s.priceDisplay ?? 'lump_sum',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (!s.lines.length) continue;
        await trx
          .insertInto('quotation_lines')
          .values(
            s.lines.map((l, li) => {
              const prev = l.id && !seen.has(l.id) ? previous.get(l.id) : undefined;
              const lineId = prev ? l.id! : randomUUID();
              seen.add(lineId);
              const lineType =
                l.lineType ??
                prev?.line_type ??
                inferLineType(l.productId ? productKinds.get(l.productId) : null, l.description);
              // Services travel by no ship: no freight and duty unless costed so.
              const shipDefault = lineType === 'service' ? '0' : settings.default_shipping_pct;
              // Users without the costing permission keep the stored costing
              // inputs of existing lines and get the defaults on new ones.
              const cost = canCost
                ? {
                    cost_method: l.costMethod ?? 'manual',
                    cost_percent: l.costPercent ?? null,
                    unit_cost: l.unitCost ?? '0',
                    cost_currency: l.costCurrency ?? settings.default_cost_currency,
                    supplier_discount_pct: l.supplierDiscountPct ?? '0',
                    shipping_pct: l.shippingPct ?? shipDefault,
                    margin_pct: l.marginPct ?? settings.default_margin_pct,
                  }
                : prev
                  ? {
                      cost_method: prev.cost_method,
                      cost_percent: prev.cost_percent,
                      unit_cost: prev.unit_cost,
                      cost_currency: prev.cost_currency,
                      supplier_discount_pct: prev.supplier_discount_pct,
                      shipping_pct: prev.shipping_pct,
                      margin_pct: prev.margin_pct,
                    }
                  : {
                      cost_method: 'manual' as const,
                      cost_percent: null,
                      unit_cost: '0',
                      cost_currency: settings.default_cost_currency,
                      supplier_discount_pct: '0',
                      shipping_pct: shipDefault,
                      margin_pct: settings.default_margin_pct,
                    };
              return {
                id: lineId,
                section_id: section.id,
                sort: li + 1,
                product_id: l.productId ?? null,
                model: l.model ?? null,
                description: l.description,
                client_reference: l.clientReference ?? null,
                quantity: l.quantity,
                uom: l.uom ?? 'EA',
                print_mode: l.printMode ?? 'show',
                unit_price_override: l.unitPriceOverride ?? null,
                // Where the line sits in the costing workbook, to write edits back.
                source_ref: prev?.source_ref ?? null,
                line_type: lineType,
                ...cost,
              };
            }),
          )
          .execute();
      }
    }
  }

  private async copyTree(trx: Kysely<DB>, fromId: string, toId: string) {
    const tree = await this.tree(trx, fromId);
    for (const o of tree) {
      const { id: _o, quotation_id: _q, sections, ...option } = o;
      const newOption = await trx
        .insertInto('quotation_options')
        .values({ ...option, quotation_id: toId })
        .returning('id')
        .executeTakeFirstOrThrow();
      for (const s of sections) {
        const { id: _s, option_id: _p, lines, total: _t, ...section } = s;
        const newSection = await trx
          .insertInto('quotation_sections')
          .values({ ...section, option_id: newOption.id })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (lines.length) {
          await trx
            .insertInto('quotation_lines')
            .values(
              lines.map(({ id: _l, section_id: _x, ...l }) => ({
                ...l,
                section_id: newSection.id,
              })),
            )
            .execute();
        }
      }
    }
  }

  /** Run the costing engine over every option and store the results. */
  private async recost(trx: Kysely<DB>, id: string) {
    const q = await trx
      .selectFrom('quotations')
      .select(['currency', 'fx_rates', 'vat_rate', 'tender_id', 'number'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const ctx = { currency: q.currency, fxRates: q.fx_rates, vatRate: q.vat_rate };
    let maxNet: Decimal | null = null;
    let minNet: Decimal | null = null;
    for (const o of await this.tree(trx, id)) {
      const lines = o.sections.flatMap((s) => s.lines);
      let result;
      try {
        result = costOption(
          {
            priceBasis: o.price_basis,
            discountPct: o.discount_pct,
            lines: lines.map((l) => ({
              quantity: l.quantity,
              costMethod: l.cost_method,
              unitCost: l.unit_cost,
              costCurrency: l.cost_currency,
              costPercent: l.cost_percent,
              supplierDiscountPct: l.supplier_discount_pct,
              shippingPct: l.shipping_pct,
              marginPct: l.margin_pct,
              unitPriceOverride: l.unit_price_override,
            })),
          },
          ctx,
        );
      } catch (e) {
        if (e instanceof CostingError)
          throw new UnprocessableEntityException(`${o.name}: ${e.message}`);
        throw e;
      }
      for (const [i, l] of lines.entries()) {
        const r = result.lines[i];
        await trx
          .updateTable('quotation_lines')
          .set({
            unit_cost_ex_works: r.unitCostExWorks,
            unit_cost_delivered: r.unitCostDelivered,
            unit_price: r.unitPrice,
            line_cost: r.lineCost,
            line_total: r.lineTotal,
          })
          .where('id', '=', l.id)
          .execute();
      }
      await trx
        .updateTable('quotation_options')
        .set({
          cost_ex_works: result.costExWorks,
          cost_delivered: result.costDelivered,
          price_ex_works: result.priceExWorks,
          subtotal: result.subtotal,
          discount_amount: result.discountAmount,
          net_total: result.netTotal,
          vat_amount: result.vatAmount,
          grand_total: result.grandTotal,
          margin_pct: result.marginPct,
        })
        .where('id', '=', o.id)
        .execute();
      const net = new Decimal(result.netTotal);
      if (!maxNet || net.gt(maxNet)) maxNet = net;
      if (net.gt(0) && (!minNet || net.lt(minNet))) minNet = net;
    }
    await trx
      .updateTable('quotations')
      .set({ approval_amount: maxNet ? maxNet.toFixed(2) : null })
      .where('id', '=', id)
      .execute();
    // The deal counts this quote at its lowest option.
    await syncQuoteBid(trx, q, minNet ? minNet.toFixed(2) : null);
  }

  /**
   * What an approval covers. Customer-facing content is included as is;
   * costs are included as a hash, so a cost change also needs re-approval
   * but the approval record never exposes costs to people who cannot see them.
   */
  private async materialFields(executor: Kysely<DB>, q: Quotation) {
    const tree = await this.tree(executor, q.id);
    const costs = tree.map((o) =>
      o.sections.flatMap((s) =>
        s.lines.map((l) => [
          l.cost_method,
          n(l.cost_percent),
          n(l.unit_cost),
          l.cost_currency,
          n(l.supplier_discount_pct),
          n(l.shipping_pct),
          n(l.margin_pct),
        ]),
      ),
    );
    return {
      customer: q.customer_id,
      currency: q.currency,
      vat_rate: n(q.vat_rate),
      project_name: q.project_name,
      project_reference: q.project_reference,
      customer_reference: q.customer_reference,
      quote_date: q.quote_date,
      validity_days: q.validity_days,
      terms: {
        incoterms: q.incoterms,
        payment: q.payment_terms,
        delivery: q.delivery_terms,
        warranty: q.warranty_terms,
        notes: q.notes,
      },
      // Printed proposal content; left out when empty so approvals given
      // before these fields existed stay valid.
      ...(q.summary && { summary: q.summary }),
      options: tree.map((o) => ({
        name: o.name,
        description: o.description,
        price_basis: o.price_basis,
        discount_pct: n(o.discount_pct),
        discount_label: o.discount_label,
        ...(o.recommended && { recommended: true }),
        ...(o.highlights && { highlights: o.highlights }),
        subtotal: o.subtotal,
        discount: o.discount_amount,
        net: o.net_total,
        vat: o.vat_amount,
        total: o.grand_total,
        sections: o.sections.map((s) => ({
          title: s.title,
          description: s.description,
          price_display: s.price_display,
          lines: s.lines.map((l) => ({
            product: l.product_id,
            model: l.model,
            description: l.description,
            quantity: n(l.quantity),
            uom: l.uom,
            print_mode: l.print_mode,
            unit_price: l.unit_price,
            total: l.line_total,
          })),
        })),
      })),
      cost_hash: createHash('sha256')
        .update(canonicalJson({ fx: q.fx_rates, costs }))
        .digest('hex'),
    };
  }

  private async assertApproved(executor: Kysely<DB>, q: Quotation) {
    const check = await this.approvals.check(
      q.company_id,
      'quotation',
      q.id,
      await this.materialFields(executor, q),
      executor,
    );
    if (!check.approved) {
      throw new ConflictException(
        check.reason === 'changed_since_approval'
          ? 'The quotation changed after it was approved. Submit it for approval again.'
          : `The quotation is not approved (${check.reason.replace('_', ' ')})`,
      );
    }
    return check;
  }

  private async approvalState(companyId: string, q: Quotation) {
    if (!q.approval_request_id) return null;
    const request = await this.db
      .selectFrom('approval_requests')
      .select([
        'id',
        'status',
        'document_revision',
        'amount',
        'submitted_at',
        'completed_at',
        'initiator_id',
      ])
      .where('id', '=', q.approval_request_id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!request) return null;
    const steps = await this.db
      .selectFrom('approval_request_steps as s')
      .leftJoin('users as actor', 'actor.id', 's.acted_by')
      .leftJoin('users as au', 'au.id', 's.approver_user_id')
      .leftJoin('roles as r', 'r.id', 's.approver_role_id')
      .select([
        's.sequence',
        's.name',
        's.status',
        's.acted_at',
        's.comment',
        'actor.display_name as acted_by_name',
        'au.display_name as approver_user_name',
        'r.name as approver_role_name',
      ])
      .where('s.request_id', '=', request.id)
      .orderBy('s.sequence')
      .execute();
    return { ...request, steps };
  }

  /** Gate G1 before G2: a quote goes for approval only once its deal has a "bid" decision. */
  /**
   * A quote with an expired, suspended or withdrawn product certificate goes
   * for approval only when the submitter acknowledges it (QUO-3); the
   * approvers see the warning on the quote and in the request title.
   */
  private async assertCertificates(
    trx: Kysely<DB>,
    q: Quotation,
    acknowledged: boolean,
  ): Promise<CertificateWarning[]> {
    const blocking = (
      await certificateWarnings(trx, q.company_id, q.id, addDays(q.quote_date, q.validity_days))
    ).filter((w) => w.blocking);
    if (blocking.length && !acknowledged)
      throw new UnprocessableEntityException({
        code: 'certificate_expired',
        message: `Certificate problem: ${blocking.map((w) => w.message).join('; ')}. Renew it under Quality › Certificates, or submit again acknowledging the warning.`,
        warnings: blocking,
      });
    return blocking;
  }

  private async assertBidDecided(trx: Kysely<DB>, tenderId: string | null) {
    if (!tenderId) return;
    const deal = await trx
      .selectFrom('tenders')
      .select(['deal_no', 'bid_decision'])
      .where('id', '=', tenderId)
      .executeTakeFirst();
    if (deal && deal.bid_decision !== 'bid')
      throw new UnprocessableEntityException({
        code: 'bid_decision_needed',
        message: `Deal ${deal.deal_no} has no bid decision yet (gate G1). The Sales Manager decides bid or no-bid on the deal page before a quote goes for approval.`,
      });
  }

  /**
   * The deal a new quote goes under: the one named, else the deal of its
   * opportunity, else a new direct deal opened for it.
   */
  private async dealFor(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: QuotationInput & { projectName: string },
  ) {
    const companyId = ctx.companyId!;
    if (input.tenderId) {
      const t = await trx
        .selectFrom('tenders')
        .select(['id', 'deal_no', 'status'])
        .where('id', '=', input.tenderId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!t) throw new BadRequestException('Deal not found');
      if (t.status !== 'open')
        throw new ConflictException(`Deal ${t.deal_no} is ${t.status}: reopen it to quote again`);
      return t;
    }
    if (input.opportunityId) {
      const t = await trx
        .selectFrom('tenders as t')
        .innerJoin('tender_bids as b', 'b.tender_id', 't.id')
        .select(['t.id', 't.deal_no', 't.status'])
        .where('b.opportunity_id', '=', input.opportunityId)
        .where('t.company_id', '=', companyId)
        .where('t.status', '=', 'open')
        .executeTakeFirst();
      if (t) return t;
    }
    return newDeal(trx, this.sequences, {
      companyId,
      userId: ctx.user!.id,
      title: input.projectName,
      projectRef: input.projectReference ?? null,
    });
  }

  private async checkRefs(companyId: string, input: QuotationInput, currentCustomerId?: string) {
    const customerId = input.customerId ?? currentCustomerId;
    if (input.customerId) {
      const c = await this.crm.assertCustomer(companyId, input.customerId);
      if (c.status === 'inactive' || c.status === 'on_hold')
        throw new UnprocessableEntityException(
          `Customer ${c.name} is ${c.status.replace('_', ' ')}`,
        );
    }
    if (input.contactId) {
      if (!customerId) throw new BadRequestException('Send customerId with contactId');
      await this.crm.assertContact(companyId, customerId, input.contactId);
    }
    if (input.opportunityId) {
      const o = await this.db
        .selectFrom('opportunities')
        .select('customer_id')
        .where('id', '=', input.opportunityId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!o) throw new BadRequestException('Opportunity not found');
      if (customerId && o.customer_id !== customerId)
        throw new BadRequestException('That opportunity belongs to another customer');
    }
  }

  private async pdfData(
    executor: Kysely<DB>,
    q: Quotation,
    variant: 'customer' | 'internal',
    optionId?: string,
  ): Promise<PdfData> {
    const tree = (await this.tree(executor, q.id)).filter((o) => !optionId || o.id === optionId);
    if (!tree.length) throw new NotFoundException('Option not found');
    const company = await executor
      .selectFrom('companies')
      .select(['legal_name', 'vat_trn', 'address'])
      .where('id', '=', q.company_id)
      .executeTakeFirstOrThrow();
    const customer = await executor
      .selectFrom('customers')
      .select(['name', 'vat_trn', 'billing_address'])
      .where('id', '=', q.customer_id)
      .executeTakeFirstOrThrow();
    const contact = q.contact_id
      ? await executor
          .selectFrom('contacts')
          .select(['name', 'email', 'phone', 'mobile'])
          .where('id', '=', q.contact_id)
          .executeTakeFirst()
      : undefined;
    const salesperson = q.salesperson_id
      ? await executor
          .selectFrom('users')
          .select('display_name')
          .where('id', '=', q.salesperson_id)
          .executeTakeFirst()
      : undefined;
    const final = ['approved', 'sent', 'accepted'].includes(q.status);
    const settings = await this.settings.get(q.company_id, executor);
    const codes = await this.productCodes(executor, tree);
    return {
      variant,
      watermark: final ? null : q.status === 'pending_approval' ? 'PENDING APPROVAL' : 'DRAFT',
      company,
      proposal: {
        why_us: settings.proposal_why_us,
        references: settings.proposal_references,
      },
      quotation: {
        ...q,
        vat_rate: q.vat_rate,
        valid_until: addDays(q.quote_date, q.validity_days),
        salesperson_name: salesperson?.display_name ?? null,
      },
      customer: {
        name: customer.name,
        vat_trn: customer.vat_trn,
        address: customer.billing_address,
        contact_name: contact?.name ?? null,
        contact_email: contact?.email ?? null,
        contact_phone: contact?.mobile ?? contact?.phone ?? null,
      },
      // SHASHAT part numbers print next to the model (docs/standards.md §4).
      options: tree.map((o) => ({
        ...o,
        sections: o.sections.map((s) => ({
          ...s,
          lines: s.lines.map((l) => ({
            ...l,
            part_number: (l.product_id && codes.get(l.product_id)?.part_number) || null,
          })),
        })),
      })),
    };
  }

  /** SKU, item code and SHASHAT part number of the products a quote's lines use. */
  private async productCodes(
    executor: Kysely<DB>,
    tree: { sections: { lines: { product_id: string | null }[] }[] }[],
  ) {
    const ids = [
      ...new Set(tree.flatMap((o) => o.sections.flatMap((s) => s.lines.map((l) => l.product_id)))),
    ].filter((x): x is string => !!x);
    if (!ids.length)
      return new Map<string, { sku: string; item_code: string; part_number: string | null }>();
    const rows = await executor
      .selectFrom('products')
      .select(['id', 'sku', 'item_code', 'part_number'])
      .where('id', 'in', ids)
      .execute();
    return new Map(rows.map((p) => [p.id, p]));
  }

  /** Remove cost and margin from a quotation for users without the costing permission. */
  private redact<
    T extends { options: (OptionRow & { sections: (SectionRow & { lines: LineRow[] })[] })[] },
  >(q: T, canCost: boolean): T {
    if (canCost) return q;
    const out = { ...q } as Record<string, unknown>;
    delete out.fx_rates;
    out.options = q.options.map((o) => {
      const option = { ...o } as Record<string, unknown>;
      for (const f of OPTION_COST_FIELDS) delete option[f];
      option.sections = o.sections.map((s) => ({
        ...s,
        lines: s.lines.map((l) => {
          const line = { ...l } as Record<string, unknown>;
          for (const f of LINE_COST_FIELDS) delete line[f];
          return line;
        }),
      }));
      return option;
    });
    return out as T;
  }
}
