import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { ProductionService } from './production.service';

const qty = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,4})?$/, 'number with up to 4 decimals')
  .refine((v) => Number(v) > 0, 'must be above zero');
const createBody = z.object({
  productId: z.string().uuid(),
  quantity: qty,
  dueDate: z.string().date().nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
  salesOrderLineId: z.string().uuid().nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
});
const planBody = z.object({ warehouseId: z.string().uuid().nullable().optional() });
const fatBody = z.object({
  result: z.enum(['passed', 'failed']),
  documentId: z.string().uuid(),
  notes: z.string().max(2000).nullable().optional(),
});
const completeBody = z.object({
  serialNos: z.array(z.string().trim().min(1).max(100)).max(1000).optional(),
});
const cancelBody = z.object({ reason: z.string().trim().min(3).max(1000) });

@Controller()
export class ProductionController {
  constructor(private readonly production: ProductionService) {}

  @Get('production-orders')
  @RequirePermissions('production.orders.read')
  list(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('salesOrderId') salesOrderId?: string,
  ) {
    return this.production.list(ctx, {
      status: status && /^[a-z_]{1,20}$/.test(status) ? status : undefined,
      salesOrderId:
        salesOrderId && z.string().uuid().safeParse(salesOrderId).success
          ? salesOrderId
          : undefined,
    });
  }

  @Get('production-orders/:id')
  @RequirePermissions('production.orders.read')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.production.get(ctx, id);
  }

  @Post('production-orders')
  @RequirePermissions('production.orders.manage')
  create(@Ctx() ctx: RequestContext, @Body(zbody(createBody)) b: z.infer<typeof createBody>) {
    return this.production.create(ctx, b);
  }

  @Post('sales-orders/:id/plan-production')
  @RequirePermissions('production.orders.manage')
  plan(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(planBody)) b: z.infer<typeof planBody>,
  ) {
    return this.production.planForSalesOrder(ctx, id, b.warehouseId);
  }

  @Post('production-orders/:id/release')
  @RequirePermissions('production.orders.manage')
  release(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.production.release(ctx, id);
  }

  @Post('production-orders/:id/issue')
  @RequirePermissions('production.orders.manage')
  issue(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.production.issueMaterials(ctx, id);
  }

  @Post('production-orders/:id/fat')
  @RequirePermissions('production.fat.manage')
  fat(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(fatBody)) b: z.infer<typeof fatBody>,
  ) {
    return this.production.recordFat(ctx, id, b);
  }

  @Post('production-orders/:id/complete')
  @RequirePermissions('production.orders.manage')
  complete(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(completeBody)) b: z.infer<typeof completeBody>,
  ) {
    return this.production.complete(ctx, id, b);
  }

  @Post('production-orders/:id/cancel')
  @RequirePermissions('production.orders.manage')
  cancel(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(cancelBody)) b: z.infer<typeof cancelBody>,
  ) {
    return this.production.cancel(ctx, id, b.reason);
  }
}
