import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  UnprocessableEntityException,
} from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { DATABASE, Database } from '../../database/database';
import { ratesOn } from '../fx/fx.service';
import { costOption, CostingError } from '../sales/costing';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { PLACEHOLDERS, ProposalsService } from './proposals.service';
import { RequirementsService } from './requirements.service';

const num = (int: number, scale: number) =>
  z
    .string()
    .trim()
    .regex(
      new RegExp(`^\\d{1,${int}}(\\.\\d{1,${scale}})?$`),
      `number with up to ${scale} decimals`,
    );
const percent = num(2, 4);
const text = (max: number) => z.string().trim().max(max).optional();

/** The requirements record (see RequirementsService). */
const requirementsData = z.object({
  scope: text(8000),
  site: text(300),
  environment: z.enum(['indoor', 'outdoor', 'semi_outdoor', 'mixed']).optional(),
  viewing_distance_m: text(20),
  deadline: z.string().date().optional(),
  budget_aed: num(12, 2).optional(),
  decision_makers: text(500),
  constraints: text(4000),
  exclusions: text(4000),
  notes: text(8000),
  items: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(500),
        quantity: num(9, 3).optional(),
        unit: text(10),
        width_m: num(4, 3).optional(),
        height_m: num(4, 3).optional(),
        pixel_pitch_mm: num(3, 3).optional(),
        brightness_nits: z
          .string()
          .regex(/^\d{1,6}$/)
          .optional(),
        notes: text(1000),
      }),
    )
    .max(100)
    .default([]),
  /** Ids of files on the deal the requirements were taken from (RFQ, drawings). */
  source_documents: z.array(z.string().uuid()).max(50).default([]),
});
const saveRequirements = z.object({ version: z.number().int().min(0), data: requirementsData });
const confirmRequirements = z.object({ version: z.number().int().min(1) });

const template = z.object({
  kind: z.enum(['technical', 'commercial']),
  name: z.string().trim().min(1).max(120),
  body: z.string().max(100000),
  is_active: z.boolean().optional(),
});

/** Price a draft without saving it: the same engine as quotations. */
const preview = z.object({
  quoteDate: z.string().date().optional(),
  options: z
    .array(
      z.object({
        name: z.string().trim().max(100).optional(),
        priceBasis: z.enum(['delivered', 'ex_works']).default('delivered'),
        discountPct: percent.default('0'),
        lines: z
          .array(
            z.object({
              quantity: num(12, 4),
              costMethod: z.enum(['manual', 'percent_of_cogs']).default('manual'),
              unitCost: num(12, 6).default('0'),
              costCurrency: z
                .string()
                .regex(/^[A-Z]{3}$/)
                .optional(),
              costPercent: num(3, 4).nullable().optional(),
              supplierDiscountPct: percent.optional(),
              shippingPct: num(3, 4).optional(),
              marginPct: percent.optional(),
              unitPriceOverride: num(14, 2).nullable().optional(),
            }),
          )
          .max(300),
      }),
    )
    .min(1)
    .max(10),
});

/**
 * Pre-sales foundations: requirements per deal, proposal templates
 * and a costing preview. They are the building blocks a person uses today
 * and an assistant could use later, through the same permissions.
 */
@Controller()
export class PresalesController {
  constructor(
    private readonly requirements: RequirementsService,
    private readonly proposals: ProposalsService,
    private readonly settings: SalesSettingsService,
    @Inject(DATABASE) private readonly db: Database,
  ) {}

  /** Requirements recorded on an opportunity before deals took over (read-only history). */
  @Get('opportunities/:id/requirements')
  @RequirePermissions('crm.opportunities.read')
  getOpportunityRequirements(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.requirements.get(ctx, { kind: 'opportunity', id });
  }

  @Put('opportunities/:id/requirements')
  @RequirePermissions('crm.opportunities.manage')
  saveOpportunityRequirements(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.requirements.save(ctx, { kind: 'opportunity', id }, { version: 0, data: {} });
  }

  @Get('tenders/:id/requirements')
  getRequirements(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.requirements.get(ctx, { kind: 'deal', id });
  }

  @Put('tenders/:id/requirements')
  saveRequirements(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(saveRequirements)) b: z.infer<typeof saveRequirements>,
  ) {
    return this.requirements.save(ctx, { kind: 'deal', id }, b);
  }

  @Post('tenders/:id/requirements/confirm')
  confirmRequirements(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(confirmRequirements)) b: z.infer<typeof confirmRequirements>,
  ) {
    return this.requirements.confirm(ctx, { kind: 'deal', id }, b.version);
  }

  @Get('proposal-templates')
  @RequirePermissions('sales.quotations.read')
  templates(@Ctx() ctx: RequestContext) {
    return this.proposals
      .list(ctx)
      .then((rows) => ({ templates: rows, placeholders: PLACEHOLDERS }));
  }

  @Post('proposal-templates')
  @RequirePermissions('sales.settings.manage')
  createTemplate(@Ctx() ctx: RequestContext, @Body(zbody(template)) b: z.infer<typeof template>) {
    return this.proposals.save(ctx, null, b);
  }

  @Patch('proposal-templates/:id')
  @RequirePermissions('sales.settings.manage')
  updateTemplate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(template.partial())) b: Partial<z.infer<typeof template>>,
  ) {
    return this.proposals.save(ctx, id, b);
  }

  @Get('quotations/:id/proposal/:templateId')
  @RequirePermissions('sales.quotations.read')
  render(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('templateId', ParseUUIDPipe) templateId: string,
  ) {
    return this.proposals.render(ctx, id, templateId);
  }

  @Post('costing/preview')
  @RequirePermissions('sales.quotations.costing')
  async preview(@Ctx() ctx: RequestContext, @Body(zbody(preview)) b: z.infer<typeof preview>) {
    const settings = await this.settings.get(ctx.companyId!);
    const company = await this.db
      .selectFrom('companies')
      .select(['base_currency', 'default_vat_rate'])
      .where('id', '=', ctx.companyId!)
      .executeTakeFirstOrThrow();
    const fxRates = await ratesOn(this.db, ctx.companyId!, settings.fx_rates, b.quoteDate);
    const cctx = { currency: company.base_currency, fxRates, vatRate: company.default_vat_rate };
    try {
      return {
        currency: company.base_currency,
        fx_rates: fxRates,
        options: b.options.map((o) => ({
          name: o.name ?? null,
          ...costOption(
            {
              priceBasis: o.priceBasis,
              discountPct: o.discountPct,
              lines: o.lines.map((l) => ({
                quantity: l.quantity,
                costMethod: l.costMethod,
                unitCost: l.unitCost,
                costCurrency: l.costCurrency ?? settings.default_cost_currency,
                costPercent: l.costPercent ?? null,
                supplierDiscountPct: l.supplierDiscountPct ?? '0',
                shippingPct: l.shippingPct ?? settings.default_shipping_pct,
                marginPct: l.marginPct ?? settings.default_margin_pct,
                unitPriceOverride: l.unitPriceOverride ?? null,
              })),
            },
            cctx,
          ),
        })),
      };
    } catch (e) {
      if (e instanceof CostingError) throw new UnprocessableEntityException(e.message);
      throw e;
    }
  }
}
