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
import { ItemMasterService } from './item-master.service';

const decimal = (scale: number) =>
  z
    .string()
    .regex(new RegExp(`^\\d{1,12}(\\.\\d{1,${scale}})?$`), `number with up to ${scale} decimals`);
const percent = z.string().regex(/^\d{1,2}(\.\d{1,4})?$/, 'percent below 100, up to 4 decimals');

const text = (max: number) => z.string().trim().max(max).nullable().optional();

const productBody = z.object({
  sku: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/+-]{0,59}$/, 'letters, digits and . _ / + - (max 60)'),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(8000).nullable().optional(),
  kind: z.enum(['finished_good', 'assembly', 'component', 'raw_material', 'service']).optional(),
  category: text(100),
  /** One of the fixed units (pcs, m, m², set, lot, hour, day); EA, m2, SET … are understood. */
  uom: z.string().trim().min(1).max(20).optional(),
  isPurchased: z.boolean().optional(),
  isManufactured: z.boolean().optional(),
  /** Supplier price per unit in costCurrency, before the supplier discount. */
  purchasePrice: decimal(6).nullable().optional(),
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
  brand: text(100),
  /** Manufacturer part number (bought-in items). */
  mpn: text(100),
  /** Family of an own product; a part number is assigned in it. */
  family: z
    .string()
    .regex(/^[A-Z]{4}$/, 'four capital letters')
    .nullable()
    .optional(),
  /** A specific SHASHAT part number (LAWN-0012-A) instead of the next free one. */
  partNumber: z.string().trim().max(20).nullable().optional(),
  partRevision: z
    .string()
    .regex(/^[A-HJ-NP-Z]$/, 'one capital letter (no I or O)')
    .optional(),
  softwareVersion: text(40),
  standardCost: z
    .unknown()
    .refine(
      (v) => v === undefined,
      'The standard cost is set by Manufacturing (PUT /products/:id/standard-cost). Use purchasePrice for the supplier price.',
    )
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
  purchasePrice: 'purchase_price',
  costCurrency: 'cost_currency',
  supplierDiscountPct: 'supplier_discount_pct',
  leadTimeDays: 'lead_time_days',
  status: 'status',
  tracking: 'tracking',
  requiresInspection: 'requires_inspection',
  barcode: 'barcode',
  brand: 'brand',
  mpn: 'mpn',
  family: 'family',
  partRevision: 'part_revision',
  softwareVersion: 'software_version',
} as const;

const standardCostBody = z.object({
  standardCost: decimal(6).nullable(),
  note: z.string().trim().min(3, 'say what the cost is based on').max(1000),
});
const duplicateBody = z.object({ keepId: z.string().uuid().nullable() });
const familyBody = z.object({
  code: z.string().regex(/^[A-Z]{4}$/, 'four capital letters, readable as the series name'),
  name: z.string().trim().min(1).max(100),
  isSoftware: z.boolean().optional(),
});
const familyPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  isSoftware: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
const categoryBody = z.object({ name: z.string().trim().min(1).max(100) });
const categoryPatch = z.object({ isActive: z.boolean() });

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
  constructor(
    private readonly eng: EngineeringService,
    private readonly items: ItemMasterService,
  ) {}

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
    return this.eng.createProduct(ctx, toColumns(b, productMap), b.partNumber);
  }

  @Patch('products/:id')
  @RequirePermissions('engineering.products.manage')
  updateProduct(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(productBody.partial())) b: Partial<z.infer<typeof productBody>>,
  ) {
    return this.eng.updateProduct(ctx, id, toColumns(b, productMap), b.partNumber);
  }

  /** Manufacturing sets the standard cost of an own product (ENG-4). */
  @Put('products/:id/standard-cost')
  @RequirePermissions('engineering.standard_cost.manage')
  setStandardCost(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(standardCostBody)) b: z.infer<typeof standardCostBody>,
  ) {
    return this.items.setStandardCost(ctx, id, b);
  }

  /** Mark an item as a duplicate of the one to keep, or undo that (keepId null). */
  @Post('products/:id/duplicate-of')
  @RequirePermissions('engineering.products.manage')
  markDuplicate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(duplicateBody)) b: z.infer<typeof duplicateBody>,
  ) {
    return this.items.markDuplicate(ctx, id, b.keepId);
  }

  @Get('item-master')
  @RequirePermissions('engineering.products.read')
  itemMaster(@CompanyId() companyId: string) {
    return this.items.settings(companyId);
  }

  @Post('item-master/families')
  @RequirePermissions('engineering.settings.manage')
  createFamily(@Ctx() ctx: RequestContext, @Body(zbody(familyBody)) b: z.infer<typeof familyBody>) {
    return this.items.createFamily(ctx, b);
  }

  @Patch('item-master/families/:code')
  @RequirePermissions('engineering.settings.manage')
  updateFamily(
    @Ctx() ctx: RequestContext,
    @Param('code') code: string,
    @Body(zbody(familyPatch)) b: z.infer<typeof familyPatch>,
  ) {
    return this.items.updateFamily(ctx, code, b);
  }

  @Post('item-master/categories')
  @RequirePermissions('engineering.settings.manage')
  createCategory(
    @Ctx() ctx: RequestContext,
    @Body(zbody(categoryBody)) b: z.infer<typeof categoryBody>,
  ) {
    return this.items.createCategory(ctx, b.name);
  }

  @Patch('item-master/categories/:name')
  @RequirePermissions('engineering.settings.manage')
  updateCategory(
    @Ctx() ctx: RequestContext,
    @Param('name') name: string,
    @Body(zbody(categoryPatch)) b: z.infer<typeof categoryPatch>,
  ) {
    return this.items.updateCategory(ctx, name, b);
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
