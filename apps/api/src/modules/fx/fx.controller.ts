import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { FxService } from './fx.service';

const rateBody = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  rateDate: z.string().date(),
  rate: z
    .union([z.string(), z.number()])
    .transform(String)
    .refine(
      (v) => /^\d{1,10}(\.\d{1,8})?$/.test(v) && Number(v) > 0,
      'A positive rate, up to 8 decimals',
    ),
  source: z.string().trim().max(60).optional(),
});

/**
 * Exchange rates. Anyone signed in may read them (they are not sensitive and
 * quotations, orders and bills all need them); finance maintains them.
 */
@Controller('fx-rates')
export class FxController {
  constructor(private readonly fx: FxService) {}

  @Get()
  list(@Ctx() ctx: RequestContext, @Query('currency') currency?: string) {
    return this.fx.list(ctx, currency && /^[A-Z]{3}$/.test(currency) ? currency : undefined);
  }

  @Post()
  @RequirePermissions('finance.settings.manage')
  set(@Ctx() ctx: RequestContext, @Body(zbody(rateBody)) b: z.infer<typeof rateBody>) {
    return this.fx.set(ctx, b);
  }
}
