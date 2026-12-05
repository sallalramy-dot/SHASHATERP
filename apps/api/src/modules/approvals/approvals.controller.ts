import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { APPROVABLE_DOCUMENT_TYPES, DOCUMENT_TYPE_LABELS } from '@shashat/shared';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { ZodPipe, zbody } from '../../common/zod-validation.pipe';
import { ApprovalsService } from './approvals.service';
import { DelegationsService } from './delegations.service';
import { PoliciesService } from './policies.service';

const money = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === 'number' ? v.toFixed(2) : v.trim()))
  .refine(
    (v) => /^\d{1,16}(\.\d{1,2})?$/.test(v),
    'amount must be a non-negative number with up to 2 decimals',
  );
const documentType = z.string().regex(/^[a-z][a-z0-9_]{1,49}$/);

const policySchema = z.object({
  name: z.string().trim().min(1).max(200),
  distinctApprovers: z.boolean().optional(),
  steps: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        approverKind: z.enum(['role', 'user', 'line_manager']),
        approverRoleId: z.string().uuid().nullable().optional(),
        approverUserId: z.string().uuid().nullable().optional(),
        minAmount: money.nullable().optional(),
        belowMarginPct: z
          .union([z.string(), z.number()])
          .transform(String)
          .refine(
            (v) => /^\d{1,3}(\.\d{1,4})?$/.test(v) && Number(v) <= 100,
            'A margin between 0 and 100',
          )
          .nullable()
          .optional(),
        dueHours: z.number().int().min(1).max(2160).nullable().optional(),
      }),
    )
    .min(1)
    .max(20),
});

const submitSchema = z.object({
  documentType,
  documentId: z.string().min(1).max(100),
  documentNumber: z.string().max(100).nullable().optional(),
  revision: z.number().int().min(1),
  title: z.string().trim().min(1).max(300),
  amount: money.nullable().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .optional(),
  materialFields: z.record(z.unknown()),
});

const actSchema = z.object({ comment: z.string().max(2000).nullable().optional() });
const checkSchema = z.object({
  documentType,
  documentId: z.string().min(1).max(100),
  materialFields: z.record(z.unknown()),
});
const listQuery = z.object({
  status: z
    .enum(['pending', 'approved', 'rejected', 'returned', 'cancelled', 'superseded'])
    .optional(),
  documentType: z.string().optional(),
  documentId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const delegationSchema = z.object({
  toUserId: z.string().uuid(),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  reason: z.string().max(500).nullable().optional(),
});

@Controller('approvals')
export class ApprovalsController {
  constructor(
    private readonly approvals: ApprovalsService,
    private readonly policies: PoliciesService,
    private readonly delegations: DelegationsService,
  ) {}

  // Policies -----------------------------------------------------------------

  /** Document types that can be given an approval policy. */
  @Get('document-types')
  @RequirePermissions('approvals.policies.read')
  documentTypes() {
    return APPROVABLE_DOCUMENT_TYPES.map((code) => ({ code, label: DOCUMENT_TYPE_LABELS[code] }));
  }

  /** Roles and active users that can be chosen as approvers when editing a policy. */
  @Get('approver-options')
  @RequirePermissions('approvals.policies.manage')
  approverOptions() {
    return this.policies.approverOptions();
  }

  @Get('policies')
  @RequirePermissions('approvals.policies.read')
  listPolicies(@CompanyId() companyId: string, @Query('includeInactive') includeInactive?: string) {
    return this.policies.list(companyId, includeInactive === 'true');
  }

  @Get('policies/:id')
  @RequirePermissions('approvals.policies.read')
  getPolicy(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.policies.get(companyId, id);
  }

  /** Save the policy for a document type. Creates a new version. */
  @Put('policies/:documentType')
  @RequirePermissions('approvals.policies.manage')
  savePolicy(
    @Ctx() ctx: RequestContext,
    @Param('documentType', new ZodPipe(documentType)) type: string,
    @Body(zbody(policySchema)) body: z.infer<typeof policySchema>,
  ) {
    return this.policies.save(ctx, { documentType: type, ...body });
  }

  @Post('policies/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions('approvals.policies.manage')
  deactivatePolicy(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.policies.deactivate(ctx, id);
  }

  // Requests -------------------------------------------------------------------

  /**
   * Generic submit endpoint. ASSUMPTION: in later phases each document module
   * calls ApprovalsService.submit() itself, computing the material fields on
   * the server from the stored document; this endpoint stays for integrations
   * and testing.
   */
  @Post('requests')
  @RequirePermissions('approvals.requests.submit')
  submit(
    @Ctx() ctx: RequestContext,
    @Body(zbody(submitSchema)) body: z.infer<typeof submitSchema>,
  ) {
    return this.approvals.submit(ctx, body);
  }

  @Get('inbox')
  @RequirePermissions('approvals.requests.act')
  inbox(@Ctx() ctx: RequestContext) {
    return this.approvals.inbox(ctx);
  }

  @Get('mine')
  @RequirePermissions('approvals.requests.submit')
  mine(@Ctx() ctx: RequestContext) {
    return this.approvals.mine(ctx);
  }

  @Get('requests')
  @RequirePermissions('approvals.requests.read')
  list(
    @CompanyId() companyId: string,
    @Query(new ZodPipe(listQuery)) q: z.infer<typeof listQuery>,
  ) {
    return this.approvals.list(companyId, q);
  }

  @Get('requests/:id')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.approvals.get(ctx, id);
  }

  @Post('requests/:id/approve')
  @HttpCode(200)
  @RequirePermissions('approvals.requests.act')
  approve(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(actSchema)) b: z.infer<typeof actSchema>,
  ) {
    return this.approvals.act(ctx, id, 'approve', b.comment);
  }

  @Post('requests/:id/reject')
  @HttpCode(200)
  @RequirePermissions('approvals.requests.act')
  reject(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(actSchema)) b: z.infer<typeof actSchema>,
  ) {
    return this.approvals.act(ctx, id, 'reject', b.comment);
  }

  @Post('requests/:id/return')
  @HttpCode(200)
  @RequirePermissions('approvals.requests.act')
  returnForChanges(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(actSchema)) b: z.infer<typeof actSchema>,
  ) {
    return this.approvals.act(ctx, id, 'return', b.comment);
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('approvals.requests.submit')
  cancel(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(actSchema)) b: z.infer<typeof actSchema>,
  ) {
    return this.approvals.cancel(ctx, id, b.comment);
  }

  /** Is this document approved as it stands now? */
  @Post('check')
  @HttpCode(200)
  check(@CompanyId() companyId: string, @Body(zbody(checkSchema)) b: z.infer<typeof checkSchema>) {
    return this.approvals.check(companyId, b.documentType, b.documentId, b.materialFields);
  }

  // Delegations ----------------------------------------------------------------

  @Get('delegations')
  listDelegations(@Ctx() ctx: RequestContext) {
    return this.delegations.list(ctx);
  }

  @Post('delegations')
  @RequirePermissions('approvals.delegations.manage')
  createDelegation(
    @Ctx() ctx: RequestContext,
    @Body(zbody(delegationSchema)) b: z.infer<typeof delegationSchema>,
  ) {
    return this.delegations.create(ctx, b);
  }

  @Delete('delegations/:id')
  @HttpCode(204)
  @RequirePermissions('approvals.delegations.manage')
  revokeDelegation(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.delegations.revoke(ctx, id);
  }
}
