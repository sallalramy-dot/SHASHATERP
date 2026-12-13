import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

/** Placeholders a template can use, with what each is filled with. */
export const PLACEHOLDERS: Record<string, string> = {
  'company.name': 'Your company name',
  'customer.name': 'Customer name',
  'customer.city': 'Customer city (billing address)',
  'quotation.number': 'Quotation number with revision',
  'quotation.date': 'Quotation date',
  'quotation.valid_until': 'Last day the offer is valid',
  'project.name': 'Project name',
  'project.reference': 'Project reference',
  'terms.payment': 'Payment terms',
  'terms.delivery': 'Delivery terms',
  'terms.warranty': 'Warranty terms',
  'terms.incoterms': 'Incoterms',
  'options.table': 'Options with totals including VAT (selling prices only)',
  'scope.table': 'Quotation lines shown to the customer (model, description, quantity)',
  'requirements.scope': 'Scope from the deal requirements',
  'requirements.site': 'Site from the requirements',
  'requirements.environment': 'Indoor / outdoor from the requirements',
  'requirements.deadline': 'Deadline from the requirements',
  'requirements.items': 'Required items table from the requirements',
};

const DEFAULTS: { kind: 'technical' | 'commercial'; name: string; body: string }[] = [
  {
    kind: 'technical',
    name: 'Technical proposal',
    body: `# Technical proposal: {{project.name}}

**Prepared for:** {{customer.name}}, {{customer.city}}
**Reference:** {{quotation.number}} · {{quotation.date}}

## 1. Understanding of the requirement

{{requirements.scope}}

- **Site:** {{requirements.site}}
- **Environment:** {{requirements.environment}}
- **Required by:** {{requirements.deadline}}

{{requirements.items}}

## 2. Proposed solution

{{scope.table}}

## 3. Installation, testing and handover

Describe the installation method, commissioning tests, training and handover documents.

## 4. Warranty and support

{{terms.warranty}}
`,
  },
  {
    kind: 'commercial',
    name: 'Commercial proposal',
    body: `# Commercial proposal: {{project.name}}

**To:** {{customer.name}}
**Our reference:** {{quotation.number}} dated {{quotation.date}}, valid until {{quotation.valid_until}}

Thank you for the opportunity to quote. Our prices are below.

{{options.table}}

## Terms

- **Payment:** {{terms.payment}}
- **Delivery:** {{terms.delivery}}
- **Incoterms:** {{terms.incoterms}}
- **Warranty:** {{terms.warranty}}

We look forward to working with you.

{{company.name}}
`,
  },
];

const fmt = (v: string | number | null | undefined) =>
  Number(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (d: string | Date | null | undefined) =>
  d ? new Date(d).toISOString().slice(0, 10).split('-').reverse().join('/') : '';
const cell = (s: unknown) =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ');

/**
 * Proposal templates and their rendering. A template is Markdown with
 * {{placeholders}}; rendering fills them from a quotation and the
 * requirements of its deal. Only selling prices are used, so a
 * proposal never shows costs or margins.
 */
@Injectable()
export class ProposalsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  /** Templates of the company; the two starter templates are added the first time. */
  async list(ctx: RequestContext) {
    const q = () =>
      this.db
        .selectFrom('proposal_templates as t')
        .innerJoin('users as u', 'u.id', 't.updated_by')
        .select([
          't.id',
          't.kind',
          't.name',
          't.body',
          't.is_active',
          't.updated_at',
          'u.display_name as updated_by_name',
        ])
        .where('t.company_id', '=', ctx.companyId!)
        .orderBy('t.kind', 'desc')
        .orderBy('t.name')
        .execute();
    const rows = await q();
    if (rows.length) return rows;
    await this.db
      .insertInto('proposal_templates')
      .values(DEFAULTS.map((d) => ({ ...d, company_id: ctx.companyId!, updated_by: ctx.user!.id })))
      .onConflict((oc) => oc.doNothing())
      .execute();
    return q();
  }

  async save(
    ctx: RequestContext,
    id: string | null,
    input: { kind?: 'technical' | 'commercial'; name?: string; body?: string; is_active?: boolean },
  ) {
    try {
      return await this.db.transaction().execute(async (trx) => {
        const row = id
          ? await trx
              .updateTable('proposal_templates')
              .set({ ...input, updated_by: ctx.user!.id, updated_at: new Date() })
              .where('id', '=', id)
              .where('company_id', '=', ctx.companyId!)
              .returning(['id', 'name', 'kind', 'is_active'])
              .executeTakeFirst()
          : await trx
              .insertInto('proposal_templates')
              .values({
                company_id: ctx.companyId!,
                kind: input.kind ?? 'technical',
                name: input.name!,
                body: input.body ?? '',
                updated_by: ctx.user!.id,
              })
              .returning(['id', 'name', 'kind', 'is_active'])
              .executeTakeFirstOrThrow();
        if (!row) throw new NotFoundException('Template not found');
        await this.audit.record(trx, ctx, {
          action: id ? 'proposal_template.updated' : 'proposal_template.created',
          entityType: 'proposal_template',
          entityId: row.id,
          after: { name: row.name, kind: row.kind, is_active: row.is_active },
        });
        return row;
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ConflictException('A template with this name already exists');
      throw e;
    }
  }

  /** Fill a template from a quotation. Unknown placeholders stay visible as [[name?]]. */
  async render(ctx: RequestContext, quotationId: string, templateId: string) {
    const t = await this.db
      .selectFrom('proposal_templates')
      .select(['name', 'kind', 'body'])
      .where('id', '=', templateId)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Template not found');
    const q = await this.db
      .selectFrom('quotations as q')
      .innerJoin('customers as c', 'c.id', 'q.customer_id')
      .innerJoin('companies as co', 'co.id', 'q.company_id')
      .select([
        'q.id',
        'q.number',
        'q.revision',
        'q.quote_date',
        'q.validity_days',
        'q.project_name',
        'q.project_reference',
        'q.payment_terms',
        'q.delivery_terms',
        'q.warranty_terms',
        'q.incoterms',
        'q.currency',
        'q.opportunity_id',
        'q.tender_id',
        'c.name as customer_name',
        'c.billing_address',
        'co.legal_name',
      ])
      .where('q.id', '=', quotationId)
      .where('q.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!q) throw new NotFoundException('Quotation not found');
    const options = await this.db
      .selectFrom('quotation_options')
      .select(['id', 'name', 'net_total', 'grand_total'])
      .where('quotation_id', '=', q.id)
      .orderBy('sort')
      .execute();
    const lines = await this.db
      .selectFrom('quotation_lines as l')
      .innerJoin('quotation_sections as s', 's.id', 'l.section_id')
      .innerJoin('quotation_options as o', 'o.id', 's.option_id')
      .select([
        'o.name as option',
        's.title as section',
        'l.model',
        'l.description',
        'l.quantity',
        'l.uom',
      ])
      .where('o.quotation_id', '=', q.id)
      .where('l.print_mode', '=', 'show')
      .orderBy('o.sort')
      .orderBy('s.sort')
      .orderBy('l.sort')
      .execute();
    // The deal's requirements; a quote made under an old opportunity falls back to its record.
    const req =
      (q.tender_id
        ? await this.db
            .selectFrom('requirements')
            .select(['data', 'status'])
            .where('tender_id', '=', q.tender_id)
            .executeTakeFirst()
        : undefined) ??
      (q.opportunity_id
        ? await this.db
            .selectFrom('requirements')
            .select(['data', 'status'])
            .where('opportunity_id', '=', q.opportunity_id)
            .executeTakeFirst()
        : undefined);
    const r = (req?.data ?? {}) as Record<string, unknown>;
    const items = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];
    const validUntil = new Date(q.quote_date);
    validUntil.setDate(validUntil.getDate() + q.validity_days);
    const multiOption = options.length > 1;

    const values: Record<string, string> = {
      'company.name': q.legal_name,
      'customer.name': q.customer_name,
      'customer.city': String((q.billing_address as Record<string, unknown>)?.city ?? ''),
      'quotation.number': `${q.number}${q.revision > 1 ? ` rev ${q.revision}` : ''}`,
      'quotation.date': day(q.quote_date),
      'quotation.valid_until': day(validUntil),
      'project.name': q.project_name,
      'project.reference': q.project_reference ?? '',
      'terms.payment': q.payment_terms ?? '',
      'terms.delivery': q.delivery_terms ?? '',
      'terms.warranty': q.warranty_terms ?? '',
      'terms.incoterms': q.incoterms ?? '',
      'options.table': [
        `| Option | Total before VAT (${q.currency}) | Total including VAT (${q.currency}) |`,
        '| --- | ---: | ---: |',
        ...options.map((o) => `| ${cell(o.name)} | ${fmt(o.net_total)} | ${fmt(o.grand_total)} |`),
      ].join('\n'),
      'scope.table': [
        `| ${multiOption ? 'Option | ' : ''}Model | Description | Qty |`,
        `| ${multiOption ? '--- | ' : ''}--- | --- | ---: |`,
        ...lines.map(
          (l) =>
            `| ${multiOption ? `${cell(l.option)} | ` : ''}${cell(l.model)} | ${cell(l.description)} | ${Number(l.quantity)} ${cell(l.uom)} |`,
        ),
      ].join('\n'),
      'requirements.scope': String(r.scope ?? ''),
      'requirements.site': String(r.site ?? ''),
      'requirements.environment': String(r.environment ?? '').replace(/_/g, ' '),
      'requirements.deadline': r.deadline ? day(String(r.deadline)) : '',
      'requirements.items': items.length
        ? [
            '| Item | Qty | Size (W × H m) | Pixel pitch (mm) | Notes |',
            '| --- | ---: | --- | ---: | --- |',
            ...items.map(
              (i) =>
                `| ${cell(i.description)} | ${cell(i.quantity)} ${cell(i.unit)} | ${i.width_m && i.height_m ? `${cell(i.width_m)} × ${cell(i.height_m)}` : ''} | ${cell(i.pixel_pitch_mm)} | ${cell(i.notes)} |`,
            ),
          ].join('\n')
        : '',
    };
    const missing = new Set<string>();
    const body = t.body.replace(/\{\{\s*([a-z_.]+)\s*\}\}/g, (_, k: string) => {
      if (k in values) return values[k] || `[[${k}?]]`;
      missing.add(k);
      return `[[${k}?]]`;
    });
    const empty = Object.entries(values)
      .filter(([k, v]) => !v && t.body.includes(k))
      .map(([k]) => k);
    return {
      title: `${t.name}: ${q.project_name}`,
      kind: t.kind,
      markdown: body,
      requirements_status: req?.status ?? null,
      unknown_placeholders: [...missing],
      empty_placeholders: empty,
    };
  }
}
