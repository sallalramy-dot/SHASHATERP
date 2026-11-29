import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { toColumns } from '../../common/columns';
import { zbody } from '../../common/zod-validation.pipe';
import { EngineeringService } from './engineering.service';

const decimal = (scale: number) =>
  z
    .string()
    .regex(new RegExp(`^\\d{1,12}(\\.\\d{1,${scale}})?$`), `number with up to ${scale} decimals`);
const percent = z.string().regex(/^\d{1,2}(\.\d{1,4})?$/, 'percent below 100, up to 4 decimals');

const productBody = z.object({
  sku: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/+-]{0,59}$/, 'letters, digits and . _ / + - (max 60)'),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(8000).nullable().optional(),
  kind: z.enum(['finished_good', 'assembly', 'component', 'raw_material', 'service']).optional(),
  category: z.string().trim().max(100).nullable().optional(),
  uom: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9²]{1,10}$/)
    .optional(),
  isPurchased: z.boolean().optional(),
  isManufactured: z.boolean().optional(),
  standardCost: decimal(6).nullable().optional(),
  costCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  supplierDiscountPct: percent.optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  status: z.enum(['active', 'inactive']).optional(),
  tracking: z.enum(['none', 'lot', 'serial']).optional(),
  requiresInspection: z.boolean().optional(),
  barcode: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]{1,60}$/, 'printable characters, no spaces (max 60)')
    .nullable()
    .optional(),
});
const productMap = {
  sku: 'sku',
  name: 'name',
  description: 'description',
  kind: 'kind',
  category: 'category',
  uom: 'uom',
  isPurchased: 'is_purchased',
  isManufactured: 'is_manufactured',
  standardCost: 'standard_cost',
  costCurrency: 'cost_currency',
  supplierDiscountPct: 'supplier_discount_pct',
  leadTimeDays: 'lead_time_days',
  status: 'status',
  tracking: 'tracking',
  requiresInspection: 'requires_inspection',
  barcode: 'barcode',
} as const;

const bomCreate = z.object({
  copyFromBomId: z.string().uuid().nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  changeSummary: z.string().max(2000).nullable().optional(),
});
const bomUpdate = z.object({
  baseQuantity: decimal(4)
    .refine((v) => Number(v) > 0, 'must be above zero')
    .optional(),
  notes: z.string().max(4000).nullable().optional(),
  changeSummary: z.string().max(2000).nullable().optional(),
  lines: z
    .array(
      z.object({
        componentProductId: z.string().uuid(),
        quantity: decimal(6).refine((v) => Number(v) > 0, 'must be above zero'),
        scrapPct: percent.optional(),
        reference: z.string().max(200).nullable().optional(),
        notes: z.string().max(1000).nullable().optional(),
      }),
    )
    .max(500)
    .optional(),
});

@Controller()
export class EngineeringController {
  constructor(private readonly eng: EngineeringService) {}

  @Get('products')
  @RequirePermissions('engineering.products.read')
  listProducts(
    @CompanyId() companyId: string,
    @Query('search') search?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string,
  ) {
    return this.eng.listProducts(companyId, { search, kind, status });
  }

  @Get('products/:id')
  @RequirePermissions('engineering.products.read')
  getProduct(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.eng.getProduct(companyId, id);
  }

  @Get('products/:id/cost')
  @RequirePermissions('sales.quotations.costing')
  productCost(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.eng.rolledCost(companyId, id);
  }

  @Post('products')
  @RequirePermissions('engineering.products.manage')
  createProduct(
    @Ctx() ctx: RequestContext,
    @Body(zbody(productBody)) b: z.infer<typeof productBody>,
  ) {
    return this.eng.createProduct(ctx, toColumns(b, productMap));
  }

  @Patch('products/:id')
  @RequirePermissions('engineering.products.manage')
  updateProduct(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(productBody.partial())) b: Partial<z.infer<typeof productBody>>,
  ) {
    return this.eng.updateProduct(ctx, id, toColumns(b, productMap));
  }

  @Post('products/:id/boms')
  @RequirePermissions('engineering.boms.manage')
  createBom(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(bomCreate)) b: z.infer<typeof bomCreate>,
  ) {
    return this.eng.createBom(ctx, id, b);
  }

  @Get('boms/:id')
  @RequirePermissions('engineering.boms.read')
  getBom(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.eng.getBom(companyId, id);
  }

  @Put('boms/:id')
  @RequirePermissions('engineering.boms.manage')
  updateBom(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(bomUpdate)) b: z.infer<typeof bomUpdate>,
  ) {
    return this.eng.updateBom(ctx, id, b);
  }

  @Post('boms/:id/submit')
  @RequirePermissions('engineering.boms.manage', 'approvals.requests.submit')
  submitBom(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.eng.submitBom(ctx, id);
  }

  @Post('boms/:id/withdraw')
  @RequirePermissions('engineering.boms.manage')
  withdrawBom(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.eng.withdrawBom(ctx, id);
  }

  @Post('boms/:id/release')
  @RequirePermissions('engineering.boms.release')
  releaseBom(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.eng.releaseBom(ctx, id);
  }
}
