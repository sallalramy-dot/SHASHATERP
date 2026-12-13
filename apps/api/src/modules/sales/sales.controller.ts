import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { ORDER_REVIEW_ITEMS, type OrderReviewKey } from '@shashat/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { toColumns } from '../../common/columns';
import { zbody } from '../../common/zod-validation.pipe';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { QuotationsService } from './quotations.service';
import { SalesOrdersService } from './sales-orders.service';
import { LiveDealsService } from './live-deals.service';
import { CleanupService } from './cleanup.service';

const num = (int: number, scale: number) =>
  z
    .string()
    .trim()
    .regex(
      new RegExp(`^\\d{1,${int}}(\\.\\d{1,${scale}})?$`),
      `number with up to ${scale} decimals`,
    );
const percent = num(2, 4);
const text = (max: number) => z.string().max(max).nullable().optional();
const currency = z.string().regex(/^[A-Z]{3}$/);
const fxRates = z
  .record(
    currency,
    num(6, 6).refine((v) => Number(v) > 0, 'rate must be above zero'),
  )
  .refine((r) => Object.keys(r).length <= 20, 'at most 20 rates');

const line = z.object({
  id: z.string().uuid().optional(),
  productId: z.string().uuid().nullable().optional(),
  model: text(100),
  description: z.string().trim().min(1).max(8000),
  clientReference: text(100),
  quantity: num(12, 4).refine((v) => Number(v) > 0, 'must be above zero'),
  uom: z.string().trim().min(1).max(10).optional(),
  printMode: z.enum(['show', 'hidden']).optional(),
  costMethod: z.enum(['manual', 'percent_of_cogs']).optional(),
  costPercent: num(3, 4).nullable().optional(),
  unitCost: num(12, 6).optional(),
  costCurrency: currency.optional(),
  supplierDiscountPct: percent.optional(),
  shippingPct: num(3, 4).optional(),
  marginPct: percent.optional(),
  unitPriceOverride: num(14, 4).nullable().optional(),
  lineType: z.enum(['product', 'custom', 'bought_in', 'service']).nullable().optional(),
});
const section = z.object({
  title: z.string().trim().min(1).max(300),
  description: text(4000),
  priceDisplay: z.enum(['lump_sum', 'itemized']).optional(),
  lines: z.array(line).max(300),
});
const option = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(100),
  description: text(2000),
  priceBasis: z.enum(['delivered', 'ex_works']).optional(),
  discountPct: percent.optional(),
  discountLabel: text(200),
  recommended: z.boolean().optional(),
  highlights: text(2000),
  sections: z.array(section).min(1).max(50),
});
const quotationFields = z.object({
  customerId: z.string().uuid(),
  contactId: z.string().uuid().nullable().optional(),
  opportunityId: z.string().uuid().nullable().optional(),
  tenderId: z.string().uuid().nullable().optional(),
  projectName: z.string().trim().min(1).max(300),
  projectReference: text(100),
  customerReference: text(100),
  quoteDate: z.string().date().optional(),
  validityDays: z.number().int().min(1).max(365).optional(),
  fxRates: fxRates.optional(),
  incoterms: text(500),
  paymentTerms: text(1000),
  deliveryTerms: text(1000),
  includesInstallation: z.boolean().optional(),
  warrantyTerms: text(1000),
  notes: text(8000),
  summary: text(4000),
  internalNotes: text(8000),
  contactEmail: z.string().email().nullable().optional(),
  confirmReset: z.boolean().optional(),
  salespersonId: z.string().uuid().nullable().optional(),
  options: z.array(option).min(1).max(10).optional(),
});

const settingsBody = z.object({
  fxRates: fxRates.optional(),
  defaultCostCurrency: currency.optional(),
  defaultShippingPct: num(3, 4).optional(),
  defaultMarginPct: percent.optional(),
  minMarginPct: percent.optional(),
  warrantyCostPctPerYear: num(3, 4).optional(),
  warrantyMarginPct: percent.optional(),
  validityDays: z.number().int().min(1).max(365).optional(),
  incoterms: text(500),
  paymentTerms: text(1000),
  deliveryTerms: text(1000),
  warrantyTerms: text(1000),
  notes: text(8000),
  contactEmail: z.string().email().nullable().optional(),
  proposalWhyUs: text(4000),
  proposalReferences: text(4000),
  poTolerancePct: percent.optional(),
  defaultCreditLimit: num(14, 2).nullable().optional(),
});
const settingsMap = {
  fxRates: 'fx_rates',
  defaultCostCurrency: 'default_cost_currency',
  defaultShippingPct: 'default_shipping_pct',
  defaultMarginPct: 'default_margin_pct',
  minMarginPct: 'min_margin_pct',
  warrantyCostPctPerYear: 'warranty_cost_pct_per_year',
  warrantyMarginPct: 'warranty_margin_pct',
  validityDays: 'validity_days',
  incoterms: 'incoterms',
  paymentTerms: 'payment_terms',
  deliveryTerms: 'delivery_terms',
  warrantyTerms: 'warranty_terms',
  notes: 'notes',
  contactEmail: 'contact_email',
  proposalWhyUs: 'proposal_why_us',
  proposalReferences: 'proposal_references',
  poTolerancePct: 'po_tolerance_pct',
  defaultCreditLimit: 'default_credit_limit',
} as const;

const COST_SETTINGS = [
  'fxRates',
  'defaultCostCurrency',
  'defaultShippingPct',
  'defaultMarginPct',
  'minMarginPct',
  'warrantyCostPctPerYear',
  'warrantyMarginPct',
] as const;

/** Settings as a user may see them: cost assumptions only with the costing permission. */
function sellingView<T extends Record<string, unknown>>(ctx: RequestContext, s: T) {
  if (ctx.permissions?.has('sales.quotations.costing')) return s;
  return {
    validity_days: s.validity_days,
    incoterms: s.incoterms,
    payment_terms: s.payment_terms,
    delivery_terms: s.delivery_terms,
    warranty_terms: s.warranty_terms,
    notes: s.notes,
    contact_email: s.contact_email,
    proposal_why_us: s.proposal_why_us,
    proposal_references: s.proposal_references,
    po_tolerance_pct: s.po_tolerance_pct,
    default_credit_limit: s.default_credit_limit,
  };
}

const convertBody = z.object({
  optionId: z.string().uuid(),
  customerPoNumber: text(100),
  customerPoDate: z.string().date().nullable().optional(),
  requestedDelivery: z.string().date().nullable().optional(),
  /** The amount on the customer's PO, before VAT, checked against the accepted option. */
  customerPoAmount: num(14, 2).nullable().optional(),
  poDifferenceReason: z.string().trim().max(1000).nullable().optional(),
  // Order review checklist (G3): the PO against the quote, point by point.
  review: z
    .array(
      z.object({
        key: z.enum(ORDER_REVIEW_ITEMS.map((i) => i.key) as [OrderReviewKey, ...OrderReviewKey[]]),
        matches: z.boolean(),
        note: z.string().trim().max(1000).nullable().optional(),
      }),
    )
    .max(ORDER_REVIEW_ITEMS.length)
    .optional(),
  notes: text(4000),
});
const creditReleaseBody = z.object({
  maxAmount: z
    .union([z.string(), z.number()])
    .transform(String)
    .refine((v) => /^\d{1,15}(\.\d{1,2})?$/.test(v) && Number(v) > 0, 'A positive amount'),
  reason: z.string().trim().min(3).max(500),
  validDays: z.number().int().min(1).max(30).default(7),
});
const orderUpdate = z.object({
  status: z.enum(['confirmed', 'in_progress', 'completed', 'cancelled']).optional(),
  customerPoNumber: text(100),
  customerPoDate: z.string().date().nullable().optional(),
  requestedDelivery: z.string().date().nullable().optional(),
  notes: text(4000),
});
const reason = z.object({ reason: z.string().trim().max(2000).nullable().optional() });

/** acknowledgeCertificates: go ahead despite an expired product certificate (QUO-3). */
const submitBody = z.object({ acknowledgeCertificates: z.boolean().optional() });

@Controller()
export class SalesController {
  constructor(
    private readonly quotations: QuotationsService,
    private readonly orders: SalesOrdersService,
    private readonly settings: SalesSettingsService,
    private readonly liveDealsService: LiveDealsService,
    private readonly cleanupService: CleanupService,
  ) {}

  // Settings --------------------------------------------------------------

  @Get('sales/settings')
  @RequirePermissions('sales.quotations.read')
  async getSettings(@Ctx() ctx: RequestContext, @CompanyId() companyId: string) {
    return sellingView(ctx, await this.settings.get(companyId));
  }

  @Put('sales/settings')
  @RequirePermissions('sales.settings.manage')
  async updateSettings(
    @Ctx() ctx: RequestContext,
    @Body(zbody(settingsBody)) b: z.infer<typeof settingsBody>,
  ) {
    const costFields = COST_SETTINGS.filter((k) => b[k] !== undefined);
    if (costFields.length && !ctx.permissions?.has('sales.quotations.costing'))
      throw new ForbiddenException(
        `Changing ${costFields.join(', ')} needs the costing permission`,
      );
    return sellingView(ctx, await this.settings.update(ctx, toColumns(b, settingsMap)));
  }

  // Quotations ------------------------------------------------------------

  @Get('quotations')
  @RequirePermissions('sales.quotations.read')
  list(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('opportunityId') opportunityId?: string,
    @Query('tenderId') tenderId?: string,
    @Query('search') search?: string,
    @Query('all') all?: string,
  ) {
    return this.quotations.list(ctx, {
      status,
      customerId,
      opportunityId,
      tenderId,
      search,
      all: all === 'true',
    });
  }

  /** Quotes whose costing workbook was held back because its totals don't match. */
  @Get('quotations/workbook-review')
  @RequirePermissions('sales.quotations.costing')
  workbookReview(@Ctx() ctx: RequestContext) {
    return this.quotations.workbookReview(ctx);
  }

  @Get('quotations/:id')
  @RequirePermissions('sales.quotations.read')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quotations.get(ctx, id);
  }

  @Post('quotations')
  @RequirePermissions('sales.quotations.manage')
  create(
    @Ctx() ctx: RequestContext,
    @Body(zbody(quotationFields)) b: z.infer<typeof quotationFields>,
  ) {
    return this.quotations.create(ctx, b);
  }

  @Put('quotations/:id')
  @RequirePermissions('sales.quotations.manage')
  update(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(quotationFields.partial())) b: Partial<z.infer<typeof quotationFields>>,
  ) {
    return this.quotations.update(ctx, id, b);
  }

  @Post('quotations/:id/submit')
  @RequirePermissions('sales.quotations.manage', 'approvals.requests.submit')
  submit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(submitBody)) b: z.infer<typeof submitBody>,
  ) {
    return this.quotations.submit(ctx, id, b);
  }

  @Post('quotations/:id/withdraw')
  @RequirePermissions('sales.quotations.manage')
  withdraw(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quotations.withdraw(ctx, id);
  }

  @Post('quotations/:id/send')
  @RequirePermissions('sales.quotations.manage', 'documents.upload')
  send(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quotations.send(ctx, id);
  }

  /** What the ERP last read from the quote's costing workbook (to write an ERP edit back). */
  @Get('quotations/:id/workbook')
  @RequirePermissions('sales.quotations.costing')
  workbook(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quotations.workbookBase(ctx, id);
  }

  /** Link a held workbook: take one tab's lines, or link it without lines. */
  @Post('quotations/:id/workbook-link')
  @RequirePermissions('sales.quotations.manage', 'sales.quotations.costing')
  linkWorkbook(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ tab: z.string().trim().min(1).max(200).nullable() })))
    b: { tab: string | null },
  ) {
    return this.quotations.linkWorkbook(ctx, id, b.tab);
  }

  /** Correct a line's model, product or wording on any live quote (prices stay). */
  @Patch('quotations/:id/lines/:lineId')
  @RequirePermissions('sales.quotations.manage')
  editLineDetails(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body(
      zbody(
        z.object({
          model: z.string().trim().max(200).nullable().optional(),
          description: z.string().trim().min(1).max(4000).optional(),
          clientReference: z.string().trim().max(200).nullable().optional(),
          productId: z.string().uuid().nullable().optional(),
        }),
      ),
    )
    b: {
      model?: string | null;
      description?: string;
      clientReference?: string | null;
      productId?: string | null;
    },
  ) {
    return this.quotations.editLineDetails(ctx, id, lineId, b);
  }

  /** Lines taken from a workbook tab that differed from the quote: checked. */
  @Post('quotations/:id/lines-checked')
  @RequirePermissions('sales.quotations.manage')
  linesChecked(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quotations.linesChecked(ctx, id);
  }

  /** The ERP's edit was written into the workbook: its next save is that same edit. */
  @Post('quotations/:id/workbook-written')
  @RequirePermissions('sales.quotations.manage')
  workbookWritten(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quotations.workbookWritten(ctx, id);
  }

  /**
   * Live deals: carried-over deals become live (history closed as won or lost),
   * quotes get their workbook lines, supplier POs become purchase orders.
   */
  @Post('migration/live-deals')
  @RequirePermissions('migration.load')
  liveDeals(
    @Ctx() ctx: RequestContext,
    @Body(
      zbody(
        z.object({
          dryRun: z.boolean(),
          // The net an option read from its PDF before should come out at (quote number + option name).
          quotedNets: z
            .array(
              z.object({ quote: z.string().min(1), option: z.string().min(1), net: num(14, 2) }),
            )
            .max(500)
            .optional(),
        }),
      ),
    )
    b: { dryRun: boolean; quotedNets?: { quote: string; option: string; net: string }[] },
  ) {
    return this.liveDealsService.run(ctx, b);
  }

  @Post('migration/cleanup')
  @RequirePermissions('migration.load')
  cleanup(
    @Ctx() ctx: RequestContext,
    @Body(zbody(z.object({ dryRun: z.boolean() }))) b: { dryRun: boolean },
  ) {
    return this.cleanupService.run(ctx, b);
  }

  @Post('migration/receivables-align')
  @RequirePermissions('migration.load')
  alignReceivables(
    @Ctx() ctx: RequestContext,
    @Body(
      zbody(
        z.object({
          dryRun: z.boolean(),
          asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          settle: z
            .array(
              z.object({ invoice: z.string().min(1).max(60), reason: z.string().min(1).max(300) }),
            )
            .max(500),
          cleared: z
            .array(
              z.object({ receipt: z.string().min(1).max(60), reason: z.string().min(1).max(300) }),
            )
            .max(500),

          orders: z
            .array(
              z.object({
                order: z.string().min(1).max(60),
                customerCode: z.string().min(1).max(40).optional(),
                dropLines: z.array(z.string().min(1).max(500)).max(20).optional(),
              }),
            )
            .max(100)
            .optional(),
          moves: z
            .array(
              z.object({ invoice: z.string().min(1).max(60), toOrder: z.string().min(1).max(60) }),
            )
            .max(200)
            .optional(),
          reallocate: z
            .array(
              z.object({
                receipt: z.string().min(1).max(60),
                invoices: z
                  .array(z.object({ invoice: z.string().min(1).max(60), amount: num(14, 2) }))
                  .min(1)
                  .max(50),
              }),
            )
            .max(100)
            .optional(),
        }),
      ),
    )
    b: {
      dryRun: boolean;
      asOf: string;
      settle: { invoice: string; reason: string }[];
      cleared: { receipt: string; reason: string }[];
      orders?: { order: string; customerCode?: string; dropLines?: string[] }[];
      moves?: { invoice: string; toOrder: string }[];
      reallocate?: { receipt: string; invoices: { invoice: string; amount: string }[] }[];
    },
  ) {
    return this.cleanupService.align(ctx, b);
  }

  @Post('quotations/:id/revise')
  @RequirePermissions('sales.quotations.manage')
  revise(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reason)) b: z.infer<typeof reason>,
  ) {
    return this.quotations.revise(ctx, id, b.reason);
  }

  @Post('quotations/:id/decline')
  @RequirePermissions('sales.quotations.manage')
  decline(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ reason: z.string().trim().min(1).max(2000) }))) b: { reason: string },
  ) {
    return this.quotations.decline(ctx, id, b.reason);
  }

  @Post('quotations/:id/cancel')
  @RequirePermissions('sales.quotations.manage')
  cancel(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reason)) b: z.infer<typeof reason>,
  ) {
    return this.quotations.cancel(ctx, id, b.reason);
  }

  @Get('quotations/:id/pdf')
  @RequirePermissions('sales.quotations.read')
  async pdf(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
    @Query('variant') variant?: string,
    @Query('optionId') optionId?: string,
  ) {
    const { buffer, fileName } = await this.quotations.pdf(
      ctx,
      id,
      variant === 'internal' ? 'internal' : 'customer',
      optionId || undefined,
    );
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="${fileName}"`);
    res.setHeader('cache-control', 'no-store');
    res.end(buffer);
  }

  @Post('quotations/:id/convert')
  @RequirePermissions('sales.orders.manage', 'sales.orders.review')
  convert(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(convertBody)) b: z.infer<typeof convertBody>,
  ) {
    return this.orders.convert(ctx, id, b);
  }

  @Get('customers/:id/credit')
  @RequirePermissions('sales.orders.read')
  credit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('amount') amount?: string,
    @Query('currency') currency?: string,
  ) {
    const order =
      amount && /^\d+(\.\d+)?$/.test(amount) && currency && /^[A-Z]{3}$/.test(currency)
        ? { amount, currency }
        : undefined;
    return this.orders.credit(ctx, id, order);
  }

  @Post('customers/:id/credit-releases')
  @RequirePermissions('sales.credit.override')
  releaseCredit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(creditReleaseBody)) b: z.infer<typeof creditReleaseBody>,
  ) {
    return this.orders.releaseCredit(ctx, id, b);
  }

  @Delete('credit-releases/:id')
  @HttpCode(204)
  @RequirePermissions('sales.credit.override')
  revokeCredit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.revokeCreditRelease(ctx, id);
  }

  // Sales orders ----------------------------------------------------------

  @Get('sales-orders')
  @RequirePermissions('sales.orders.read')
  listOrders(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
    @Query('search') search?: string,
  ) {
    return this.orders.list(ctx, { status, customerId, search });
  }

  @Get('sales-orders/:id')
  @RequirePermissions('sales.orders.read')
  getOrder(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.get(ctx, id);
  }

  @Get('sales-orders/:id/acknowledgement')
  @RequirePermissions('sales.orders.read')
  async acknowledgement(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.orders.acknowledgementPdf(ctx, id);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="${fileName}"`);
    res.setHeader('cache-control', 'no-store');
    res.end(buffer);
  }

  @Patch('sales-orders/:id')
  @RequirePermissions('sales.orders.manage')
  updateOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(orderUpdate)) b: z.infer<typeof orderUpdate>,
  ) {
    return this.orders.update(
      ctx,
      id,
      toColumns(b, {
        status: 'status',
        customerPoNumber: 'customer_po_number',
        customerPoDate: 'customer_po_date',
        requestedDelivery: 'requested_delivery',
        notes: 'notes',
      }),
    );
  }
}
