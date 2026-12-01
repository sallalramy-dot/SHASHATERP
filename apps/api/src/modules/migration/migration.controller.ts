import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { MigrationService } from './migration.service';

const RECORD_TYPES = [
  'customer',
  'supplier',
  'quotation',
  'customer_po',
  'customer_invoice',
  'supplier_po',
  'costing_sheet',
] as const;

const recordBody = z.object({
  recordType: z.enum(RECORD_TYPES),
  reference: z.string().trim().max(300).nullable().optional(),
  data: z.record(z.unknown()),
  sourcePath: z.string().trim().min(1).max(1000),
  sourceLocator: z.string().trim().max(300).nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
  flags: z.array(z.string().max(1000)).max(50).optional(),
});

const batchBody = z.object({
  name: z.string().trim().min(1).max(200),
  source: z.string().trim().min(1).max(500),
  extractor: z.string().trim().max(200).nullable().optional(),
  records: z.array(recordBody).min(1).max(20000),
});

const num = z.number().finite().nullable().optional();
const costingLine = z
  .object({
    model: z.string().max(500).nullable().optional(),
    description: z.string().max(8000).nullable().optional(),
    quantity: num,
    unit_cost: num,
    supplier_discount: z.number().min(0).max(1).nullable().optional(),
    shipping_pct: z.number().min(0).max(10).nullable().optional(),
    margin: z.number().min(-1).max(0.99).nullable().optional(),
    discount_line: z.boolean().optional(),
    cost_currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable()
      .optional(),
  })
  .passthrough();
const reviseBody = z.object({
  outcome: z.enum(['won', 'active', 'lost']).nullable().optional(),
  cancelled: z.boolean().optional(),
  customerId: z.string().uuid().nullable().optional(),
  voided: z.boolean().optional(),
  date: z.string().date().optional(),
  outcomeNote: z.string().trim().max(2000).nullable().optional(),
  title: z.string().trim().max(500).nullable().optional(),
  quotation: z
    .string()
    .trim()
    .regex(/^SHA-QT-\d\d-\d{3,4}$/i, 'A quotation number like SHA-QT-25-552')
    .nullable()
    .optional(),
  options: z
    .array(
      z
        .object({
          tab: z.string().max(200),
          usd_rate: z.number().positive().nullable().optional(),
          fx: z
            .record(z.string().regex(/^[A-Z]{3}$/), z.number().positive())
            .nullable()
            .optional(),
          lines: z.array(costingLine).max(2000),
        })
        .passthrough(),
    )
    .max(50)
    .optional(),
  note: z.string().trim().max(2000).nullable().optional(),
});
const reviewBody = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(2000).nullable().optional(),
  data: z.record(z.unknown()).optional(),
});

@Controller('migration')
export class MigrationController {
  constructor(private readonly migration: MigrationService) {}

  @Get('batches')
  @RequirePermissions('migration.read')
  listBatches(@CompanyId() companyId: string) {
    return this.migration.listBatches(companyId);
  }

  @Post('batches')
  @RequirePermissions('migration.load')
  createBatch(@Ctx() ctx: RequestContext, @Body(zbody(batchBody)) b: z.infer<typeof batchBody>) {
    return this.migration.createBatch(ctx, b);
  }

  @Get('batches/:id')
  @RequirePermissions('migration.read')
  getBatch(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.migration.getBatch(companyId, id);
  }

  @Get('batches/:id/records')
  @RequirePermissions('migration.read')
  listRecords(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('flagged') flagged?: string,
    @Query('search') search?: string,
  ) {
    return this.migration.listRecords(companyId, id, {
      status,
      type,
      flagged: flagged === 'true',
      search,
    });
  }

  @Post('batches/:id/load')
  @RequirePermissions('migration.load')
  load(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.migration.loadBatch(ctx, id);
  }

  @Post('batches/:id/discard')
  @RequirePermissions('migration.load')
  discard(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.migration.discardBatch(ctx, id);
  }

  @Post('records/:id/review')
  @RequirePermissions('migration.review')
  review(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reviewBody)) b: z.infer<typeof reviewBody>,
  ) {
    return this.migration.review(ctx, id, b);
  }

  /**
   * Legacy documents for the main screens (quotations, sales orders, invoices,
   * purchase orders, customer/supplier/project pages). Each document type is
   * shown to whoever may read that kind of document in the ERP.
   */
  @Get('history')
  history(
    @Ctx() ctx: RequestContext,
    @Query('type') type?: string,
    @Query('search') search?: string,
    @Query('customerId') customerId?: string,
    @Query('supplierId') supplierId?: string,
  ) {
    return this.migration.history(ctx, { type, search, customerId, supplierId });
  }

  @Get('history/summary')
  historySummary(@Ctx() ctx: RequestContext) {
    return this.migration.historySummary(ctx);
  }

  /** Every lead by year with its outcome: pre-ERP quotes and CRM opportunities. */
  @Get('history/leads')
  leads(@Ctx() ctx: RequestContext) {
    return this.migration.leads(ctx);
  }

  /** Edit a legacy document (outcome, title, costing lines): saved as a new revision. */
  @Post('history/:id/revise')
  revise(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reviseBody)) b: z.infer<typeof reviseBody>,
  ) {
    return this.migration.revise(ctx, id, b);
  }

  @Get('history/:id')
  historyDocument(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.migration.historyDocument(ctx, id);
  }

  @Get('history/:id/files')
  projectFiles(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.migration.projectFiles(ctx, id);
  }

  @Get('inquiry-files')
  inquiryFiles(
    @Ctx() ctx: RequestContext,
    @Query(
      zbody(
        z.object({
          number: z
            .string()
            .regex(/QT-\d\d-\d{3,4}/i)
            .max(60),
        }),
      ),
    )
    q: { number: string },
  ) {
    return this.migration.inquiryFiles(ctx, q.number);
  }

  @Get('project-file')
  async projectFile(
    @Ctx() ctx: RequestContext,
    @Query(zbody(z.object({ path: z.string().min(1).max(1000) }))) q: { path: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    return send(res, await this.migration.projectFile(ctx, q.path));
  }

  @Get('history/:id/file')
  async legacyFile(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return send(res, await this.migration.legacyFile(ctx, id));
  }

  @Get('records/:id/file')
  @RequirePermissions('migration.read')
  async recordFile(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return send(res, await this.migration.recordFile(companyId, id));
  }

  @Get('legacy-documents')
  @RequirePermissions('migration.read')
  legacy(
    @CompanyId() companyId: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
    @Query('customerId') customerId?: string,
    @Query('supplierId') supplierId?: string,
  ) {
    return this.migration.listLegacy(companyId, {
      type,
      search,
      customerId,
      supplierId,
      includeVoided: true,
    });
  }
}

/** Stream an original file inline, so PDFs open in the browser. */
function send(
  res: Response,
  f: { stream: NodeJS.ReadableStream; type: string; size: number; name: string },
) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return new StreamableFile(f.stream as never, {
    type: f.type,
    length: f.size,
    disposition: `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  });
}
