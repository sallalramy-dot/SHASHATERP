import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext } from '../../common/auth-context';
import { ZodPipe, zbody } from '../../common/zod-validation.pipe';
import { OUTBOUND_TYPES, OutboundService } from './outbound.service';

const ref = z.object({
  documentType: z.enum(OUTBOUND_TYPES),
  documentId: z.string().uuid(),
});
const address = z.string().trim().toLowerCase().email().max(254);
const sendBody = ref.extend({
  to: z.array(address).min(1, 'Add at least one recipient').max(20),
  cc: z.array(address).max(20).optional(),
  subject: z.string().trim().min(1).max(300),
  body: z.string().max(10000),
});

/**
 * Email a document from its record. Each document type has its own read and
 * send permission, checked in the service, so there is no single permission
 * on these routes beyond being signed in to the company.
 */
@Controller('outbound-email')
export class OutboundController {
  constructor(private readonly outbound: OutboundService) {}

  @Get('draft')
  draft(@Ctx() ctx: RequestContext, @Query(new ZodPipe(ref)) q: z.infer<typeof ref>) {
    return this.outbound.draft(ctx, q.documentType, q.documentId);
  }

  @Get()
  history(@Ctx() ctx: RequestContext, @Query(new ZodPipe(ref)) q: z.infer<typeof ref>) {
    return this.outbound.history(ctx, q.documentType, q.documentId);
  }

  @Post()
  send(@Ctx() ctx: RequestContext, @Body(zbody(sendBody)) b: z.infer<typeof sendBody>) {
    return this.outbound.send(ctx, b);
  }
}
