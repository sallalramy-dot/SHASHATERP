import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { TendersService } from './tenders.service';
import { GoLiveService } from './go-live.service';

const text = (max = 300) => z.string().trim().max(max).nullable().optional();
const bid = z.object({
  customerId: z.string().uuid().nullable().optional(),
  integratorName: text(),
  quoteNumber: text(60),
  legacyQuoteNumber: text(60),
  opportunityId: z.string().uuid().nullable().optional(),
  value: z
    .string()
    .regex(/^\d{1,16}(\.\d{1,2})?$/)
    .nullable()
    .optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .optional(),
  bidDate: z.string().date().nullable().optional(),
  sourcePath: text(1000),
  optionLabel: text(40),
  isLikely: z.boolean().optional(),
  kind: z.enum(['bid', 'budgetary']).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
const tender = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  endClient: text(),
  projectRef: text(100),
  deadline: z.string().date().nullable().optional(),
  notes: text(4000),
  needsReview: z.boolean().optional(),
  reviewNote: text(2000),
  probability: z.number().int().min(0).max(100).optional(),
  masterSheetPath: text(1000),
  salesStage: z.enum(['new', 'presales', 'quoted', 'negotiation', 'on_hold']).optional(),
  dealType: z.enum(['project', 'rental']).optional(),
  bidReason: text(1000),
});
const bidDecision = z.object({
  decision: z.enum(['bid', 'no_bid']),
  reason: z.string().trim().min(3).max(1000),
});
const create = tender.extend({
  title: z.string().trim().min(1).max(300),
  bids: z.array(bid).max(50).optional(),
});
const listQuery = z.object({
  status: z.enum(['open', 'won', 'lost', 'cancelled']).optional(),
  needsReview: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  search: z.string().max(200).optional(),
  stage: z
    .enum(['quoted', 'ordered', 'partly_invoiced', 'invoiced', 'part_paid', 'paid', 'cancelled'])
    .optional(),
});
const receipt = z.object({
  invoiceNumbers: z.array(z.string().trim().min(3).max(40)).max(30).optional(),
  poNumber: text(100),
  projectRef: text(60),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,2})?$/),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  receivedOn: z.string().date().nullable().optional(),
  asOf: z.string().date().nullable().optional(),
  sourcePath: text(1000),
  note: text(2000),
  replacePo: z.boolean().optional(),
});
const award = z.object({ bidId: z.string().uuid(), note: text(2000) });
const close = z
  .object({
    outcome: z.enum(['lost', 'cancelled']),
    // Why it was lost, from a fixed list (required when lost).
    reasonCode: z
      .enum(['price', 'spec', 'timing', 'integrator_lost', 'no_decision', 'expired', 'other'])
      .optional(),
    reason: z.string().trim().max(2000).optional(),
  })
  .refine((b) => b.outcome !== 'lost' || !!b.reasonCode, {
    message: 'Choose why the deal was lost',
    path: ['reasonCode'],
  })
  .refine((b) => b.outcome !== 'cancelled' || !!b.reason?.trim(), {
    message: 'Say why the deal was cancelled',
    path: ['reason'],
  });
const extend = z.object({
  until: z.string().date(),
  reason: z.string().trim().min(3).max(2000),
});

/** Tenders and their integrator bids. Readable with the pipeline or quotations. */
@Controller()
export class TendersController {
  constructor(
    private readonly tenders: TendersService,
    private readonly goLive: GoLiveService,
  ) {}

  /**
   * Make the pre-ERP inquiries from `from` on live ERP documents, with open
   * receivables as opening balances at `cutover`. dryRun reports without
   * changing anything.
   */
  @Post('tenders/go-live')
  runGoLive(
    @Ctx() ctx: RequestContext,
    @Body(
      zbody(
        z.object({
          from: z.string().date(),
          cutover: z.string().date().nullable().optional(),
          dryRun: z.boolean(),
        }),
      ),
    )
    b: { from: string; cutover?: string | null; dryRun: boolean },
  ) {
    return this.goLive.run(ctx, b);
  }

  @Get('tenders')
  list(@Ctx() ctx: RequestContext, @Query(zbody(listQuery)) q: z.infer<typeof listQuery>) {
    return this.tenders.list(ctx, q);
  }

  @Get('tenders/coverage')
  coverage(@Ctx() ctx: RequestContext) {
    return this.tenders.coverage(ctx);
  }

  @Post('tenders/receipts')
  addReceipt(@Ctx() ctx: RequestContext, @Body(zbody(receipt)) b: z.infer<typeof receipt>) {
    return this.tenders.addReceipt(ctx, b);
  }

  @Post('tenders/receipts/:id/void')
  voidReceipt(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ reason: z.string().trim().min(1).max(500) }))) b: { reason: string },
  ) {
    return this.tenders.voidReceipt(ctx, id, b.reason);
  }

  @Post('tenders/receipts/:id/link')
  linkReceipt(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          projectRef: z
            .string()
            .trim()
            .regex(/^SHA-QT-\d\d-\d{3,4}$/i),
          note: z.string().trim().max(500).nullable().optional(),
        }),
      ),
    )
    b: { projectRef: string; note?: string | null },
  ) {
    return this.tenders.linkReceipt(ctx, id, b.projectRef, b.note);
  }

  /** The pipeline by deal stage, each deal counted once. */
  @Get('tenders/pipeline')
  pipeline(@Ctx() ctx: RequestContext) {
    return this.tenders.pipeline(ctx);
  }

  @Get('tenders/integrators')
  integrators(@Ctx() ctx: RequestContext) {
    return this.tenders.integrators(ctx);
  }

  @Get('tenders/:id')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.tenders.get(ctx, id);
  }

  @Post('tenders')
  create(@Ctx() ctx: RequestContext, @Body(zbody(create)) b: z.infer<typeof create>) {
    return this.tenders.create(ctx, b);
  }

  @Patch('tenders/:id')
  update(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(tender)) b: z.infer<typeof tender>,
  ) {
    return this.tenders.update(ctx, id, b);
  }

  /** Gate G1: the Sales Manager's bid or no-bid on a deal, with the reason. */
  @Post('tenders/:id/bid-decision')
  decideBid(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(bidDecision)) b: z.infer<typeof bidDecision>,
  ) {
    return this.tenders.decideBid(ctx, id, b.decision, b.reason);
  }

  @Post('tenders/:id/bids')
  addBid(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(bid)) b: z.infer<typeof bid>,
  ) {
    return this.tenders.addBid(ctx, id, b);
  }

  @Delete('tenders/:id/bids/:bidId')
  removeBid(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('bidId', ParseUUIDPipe) bidId: string,
  ) {
    return this.tenders.removeBid(ctx, id, bidId);
  }

  @Post('tenders/:id/award')
  award(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(award)) b: z.infer<typeof award>,
  ) {
    return this.tenders.award(ctx, id, b.bidId, b.note);
  }

  @Post('tenders/:id/close')
  close(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(close)) b: z.infer<typeof close>,
  ) {
    return this.tenders.close(ctx, id, b.outcome, b.reason ?? '', b.reasonCode);
  }

  /** Keep a long-running deal open past its 1-year expiry. */
  @Post('tenders/:id/extend')
  extend(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(extend)) b: z.infer<typeof extend>,
  ) {
    return this.tenders.extendExpiry(ctx, id, b.until, b.reason);
  }

  @Post('tenders/:id/bids/:bidId/likely')
  setLikely(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('bidId', ParseUUIDPipe) bidId: string,
  ) {
    return this.tenders.setLikely(ctx, id, bidId);
  }

  @Post('tenders/:id/bids/:bidId/kind')
  setKind(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('bidId', ParseUUIDPipe) bidId: string,
    @Body(zbody(z.object({ kind: z.enum(['bid', 'budgetary']) }))) b: { kind: 'bid' | 'budgetary' },
  ) {
    return this.tenders.setKind(ctx, id, bidId, b.kind);
  }

  @Post('tenders/:id/reopen')
  reopen(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.tenders.reopen(ctx, id);
  }
}
