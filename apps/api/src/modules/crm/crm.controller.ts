import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { toColumns } from '../../common/columns';
import { zbody } from '../../common/zod-validation.pipe';
import { CrmService, STAGES } from './crm.service';

const text = (max = 200) => z.string().trim().max(max).nullable().optional();
const money = z
  .string()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'amount with up to 2 decimals')
  .nullable()
  .optional();
const address = z
  .object({
    line1: z.string().max(200).optional(),
    line2: z.string().max(200).optional(),
    city: z.string().max(100).optional(),
    emirate: z.string().max(100).optional(),
    poBox: z.string().max(30).optional(),
    country: z.string().max(100).optional(),
  })
  .optional();

const customerBody = z.object({
  code: z
    .string()
    .regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/)
    .optional(),
  name: z.string().trim().min(1).max(200),
  nameAr: text(),
  kind: z.enum(['company', 'government', 'individual']).optional(),
  status: z.enum(['prospect', 'active', 'on_hold', 'inactive']).optional(),
  industry: text(100),
  // Any TRN is accepted: one that is not 15 digits is kept as printed, with the reason.
  vatTrn: z.string().trim().max(40).nullable().optional(),
  tradeLicenseNo: text(50),
  email: z.string().email().nullable().optional(),
  phone: text(50),
  website: text(200),
  billingAddress: address,
  shippingAddress: address,
  paymentTerms: text(500),
  creditLimit: money,
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  accountManagerId: z.string().uuid().nullable().optional(),
  notes: text(4000),
});
const customerMap = {
  code: 'code',
  name: 'name',
  nameAr: 'name_ar',
  kind: 'kind',
  status: 'status',
  industry: 'industry',
  vatTrn: 'vat_trn',
  tradeLicenseNo: 'trade_license_no',
  email: 'email',
  phone: 'phone',
  website: 'website',
  billingAddress: 'billing_address',
  shippingAddress: 'shipping_address',
  paymentTerms: 'payment_terms',
  creditLimit: 'credit_limit',
  currency: 'currency',
  accountManagerId: 'account_manager_id',
  notes: 'notes',
} as const;

const contactBody = z.object({
  name: z.string().trim().min(1).max(200),
  jobTitle: text(),
  email: z.string().email().nullable().optional(),
  phone: text(50),
  mobile: text(50),
  isPrimary: z.boolean().optional(),
  isActive: z.boolean().optional(),
  notes: text(2000),
});
const contactMap = {
  name: 'name',
  jobTitle: 'job_title',
  email: 'email',
  phone: 'phone',
  mobile: 'mobile',
  isPrimary: 'is_primary',
  isActive: 'is_active',
  notes: 'notes',
} as const;

const opportunityBody = z.object({
  customerId: z.string().uuid(),
  contactId: z.string().uuid().nullable().optional(),
  title: z.string().trim().min(1).max(300),
  projectReference: text(100),
  stage: z.enum(STAGES as [string, ...string[]]).optional(),
  probability: z.number().int().min(0).max(100).optional(),
  estimatedValue: money,
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  expectedCloseDate: z.string().date().nullable().optional(),
  source: text(100),
  ownerId: z.string().uuid().nullable().optional(),
  lostReason: text(1000),
  notes: text(4000),
});
const opportunityMap = {
  customerId: 'customer_id',
  contactId: 'contact_id',
  title: 'title',
  projectReference: 'project_reference',
  stage: 'stage',
  probability: 'probability',
  estimatedValue: 'estimated_value',
  currency: 'currency',
  expectedCloseDate: 'expected_close_date',
  source: 'source',
  ownerId: 'owner_id',
  lostReason: 'lost_reason',
  notes: 'notes',
} as const;

const activityBody = z.object({
  customerId: z.string().uuid(),
  opportunityId: z.string().uuid().nullable().optional(),
  /** The deal it is about; logging it restarts the deal's 1-year expiry clock. */
  tenderId: z.string().uuid().nullable().optional(),
  kind: z.enum(['note', 'call', 'meeting', 'email', 'task']),
  subject: z.string().trim().min(1).max(300),
  body: text(8000),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  ownerId: z.string().uuid().optional(),
});
const activityMap = {
  customerId: 'customer_id',
  opportunityId: 'opportunity_id',
  tenderId: 'tender_id',
  kind: 'kind',
  subject: 'subject',
  body: 'body',
  dueAt: 'due_at',
  ownerId: 'owner_id',
} as const;

@Controller()
export class CrmController {
  constructor(private readonly crm: CrmService) {}

  @Get('customers')
  @RequirePermissions('crm.customers.read')
  listCustomers(
    @CompanyId() companyId: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    return this.crm.listCustomers(companyId, { search, status });
  }

  @Get('customers/:id')
  @RequirePermissions('crm.customers.read')
  getCustomer(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.crm.getCustomer(companyId, id);
  }

  @Post('customers')
  @RequirePermissions('crm.customers.manage')
  createCustomer(
    @Ctx() ctx: RequestContext,
    @Body(zbody(customerBody)) b: z.infer<typeof customerBody>,
  ) {
    return this.crm.createCustomer(ctx, toColumns(b, customerMap));
  }

  @Patch('customers/:id')
  @RequirePermissions('crm.customers.manage')
  updateCustomer(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(customerBody.partial())) b: Partial<z.infer<typeof customerBody>>,
  ) {
    return this.crm.updateCustomer(ctx, id, toColumns(b, customerMap));
  }

  /** Merge this (duplicate) customer into another one. */
  @Post('customers/:id/merge')
  @RequirePermissions('crm.customers.manage')
  mergeCustomer(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ intoId: z.string().uuid() }))) b: { intoId: string },
  ) {
    return this.crm.mergeCustomer(ctx, id, b.intoId);
  }

  @Post('customers/:id/contacts')
  @RequirePermissions('crm.customers.manage')
  createContact(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(contactBody)) b: z.infer<typeof contactBody>,
  ) {
    return this.crm.createContact(ctx, id, toColumns(b, contactMap));
  }

  @Patch('contacts/:id')
  @RequirePermissions('crm.customers.manage')
  updateContact(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(contactBody.partial())) b: Partial<z.infer<typeof contactBody>>,
  ) {
    return this.crm.updateContact(ctx, id, toColumns(b, contactMap));
  }

  @Get('opportunities')
  @RequirePermissions('crm.opportunities.read')
  listOpportunities(
    @CompanyId() companyId: string,
    @Query('stage') stage?: string,
    @Query('customerId') customerId?: string,
    @Query('ownerId') ownerId?: string,
    @Query('open') open?: string,
  ) {
    return this.crm.listOpportunities(companyId, {
      stage,
      customerId,
      ownerId,
      open: open === 'true',
    });
  }

  @Get('opportunities/pipeline')
  @RequirePermissions('crm.opportunities.read')
  pipeline(@CompanyId() companyId: string) {
    return this.crm.pipeline(companyId);
  }

  @Get('opportunities/:id')
  @RequirePermissions('crm.opportunities.read')
  getOpportunity(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.crm.getOpportunity(companyId, id);
  }

  @Post('opportunities')
  @RequirePermissions('crm.opportunities.manage')
  createOpportunity(
    @Ctx() ctx: RequestContext,
    @Body(zbody(opportunityBody)) b: z.infer<typeof opportunityBody>,
  ) {
    return this.crm.createOpportunity(ctx, toColumns(b, opportunityMap));
  }

  @Patch('opportunities/:id')
  @RequirePermissions('crm.opportunities.manage')
  updateOpportunity(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(opportunityBody.omit({ customerId: true }).partial()))
    b: Partial<z.infer<typeof opportunityBody>>,
  ) {
    return this.crm.updateOpportunity(ctx, id, toColumns(b, opportunityMap));
  }

  @Get('activities')
  @RequirePermissions('crm.customers.read')
  listActivities(
    @CompanyId() companyId: string,
    @Query('customerId') customerId?: string,
    @Query('opportunityId') opportunityId?: string,
    @Query('tenderId') tenderId?: string,
  ) {
    return this.crm.listActivities(companyId, { customerId, opportunityId, tenderId });
  }

  @Post('activities')
  @RequirePermissions('crm.customers.manage')
  createActivity(
    @Ctx() ctx: RequestContext,
    @Body(zbody(activityBody)) b: z.infer<typeof activityBody>,
  ) {
    return this.crm.createActivity(ctx, toColumns(b, activityMap));
  }

  @Post('activities/:id/done')
  @RequirePermissions('crm.customers.manage')
  completeActivity(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ done: z.boolean().default(true) }))) b: { done: boolean },
  ) {
    return this.crm.completeActivity(ctx, id, b.done);
  }
}
