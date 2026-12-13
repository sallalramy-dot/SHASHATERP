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
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { day, num, text } from '../procurement/procurement.controller';
import { ProjectsService } from './projects.service';
import { SubmittalsService } from './submittals.service';
import { VariationsService } from './variations.service';

const uuid = z.string().uuid();
const code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/, 'letters, digits, dot, dash, underscore');

const projectBody = z.object({
  code: code.optional(),
  name: z.string().trim().min(1).max(300).optional(),
  customerId: uuid.nullable().optional(),
  salesOrderId: uuid.nullable().optional(),
  projectManagerId: uuid.nullable().optional(),
  siteId: uuid.nullable().optional(),
  location: text(300),
  startDate: day,
  endDate: day,
  contractValue: num(14, 2).optional(),
  description: text(4000),
  includesInstallation: z.boolean().optional(),
  retentionPct: num(3, 2)
    .refine((v) => Number(v) <= 20, 'at most 20%')
    .optional(),
});
const variationBody = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: text(4000),
  priceChange: z
    .string()
    .trim()
    .regex(/^-?\d{1,14}(\.\d{1,2})?$/, 'an amount, negative for an omission')
    .optional(),
  costChange: z
    .string()
    .trim()
    .regex(/^-?\d{1,14}(\.\d{1,2})?$/, 'an amount, negative for a saving')
    .optional(),
  customerReference: text(200),
  customerDocumentId: uuid.nullable().optional(),
  // PRJ-2: the items that change (an omission is a negative quantity).
  lines: z
    .array(
      z.object({
        salesOrderLineId: uuid.nullable().optional(),
        productId: uuid.nullable().optional(),
        model: text(200),
        description: text(1000),
        uom: text(20),
        quantityChange: z
          .string()
          .trim()
          .regex(/^-?\d{1,14}(\.\d{1,4})?$/, 'a quantity, negative for an omission'),
        unitPrice: num(14, 2).nullable().optional(),
        unitCost: num(12, 6).nullable().optional(),
      }),
    )
    .max(200)
    .optional(),
});
const variationCreate = variationBody.extend({
  title: z.string().trim().min(1).max(300),
});

const projectCreate = projectBody.extend({ name: z.string().trim().min(1).max(300) });

const submittalKind = z.enum([
  'shop_drawing',
  'technical',
  'sample',
  'method_statement',
  'as_built',
  'other',
]);
const submittalBody = z.object({
  kind: submittalKind.optional(),
  title: z.string().trim().min(1).max(300).optional(),
  productId: uuid.nullable().optional(),
  notes: text(2000),
  documentId: uuid.nullable().optional(),
});
const submittalCreate = submittalBody.extend({
  kind: submittalKind,
  title: z.string().trim().min(1).max(300),
});
const submittalSubmit = z.object({
  submittedOn: day,
  dueOn: day,
  documentId: uuid.nullable().optional(),
});
const submittalAnswer = z.object({
  status: z.enum(['approved', 'approved_as_noted', 'revise_resubmit', 'rejected']),
  respondedOn: day,
  responseBy: text(200),
  note: text(4000),
  documentId: uuid.nullable().optional(),
});
const drawingRule = z.object({ required: z.boolean(), note: text(1000) });

const wbsBody = z.object({
  nodes: z
    .array(
      z.object({
        id: uuid.optional(),
        code: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,29}$/),
        name: z.string().trim().min(1).max(300),
        parentCode: z.string().trim().max(30).nullable().optional(),
        category: z
          .enum([
            'materials',
            'labour',
            'subcontract',
            'equipment',
            'engineering',
            'logistics',
            'other',
          ])
          .optional(),
        budgetCost: num(14, 2).optional(),
      }),
    )
    .max(500),
});

const milestonesBody = z.object({
  milestones: z
    .array(
      z.object({
        id: uuid.optional(),
        name: z.string().trim().min(1).max(300),
        wbsCode: z.string().trim().max(30).nullable().optional(),
        dueDate: day,
        billingPct: num(3, 2).nullable().optional(),
        amount: num(14, 2).nullable().optional(),
        notes: text(2000),
        stage: z.number().int().min(1).max(9).nullable().optional(),
        proofKind: z
          .enum([
            'contract',
            'drawing',
            'delivery',
            'tc_certificate',
            'handover_certificate',
            'dlp_certificate',
            'any',
          ])
          .nullable()
          .optional(),
      }),
    )
    .max(100),
});

const statusBody = z.object({
  status: z.enum(['active', 'on_hold', 'completed', 'closed', 'cancelled']),
  reason: text(1000),
});

@Controller('projects')
export class ProjectsController {
  constructor(
    private readonly projects: ProjectsService,
    private readonly variations: VariationsService,
    private readonly submittals: SubmittalsService,
  ) {}

  @Get()
  @RequirePermissions('projects.read')
  list(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.projects.list(ctx, { status, search });
  }

  @Get(':id')
  @RequirePermissions('projects.read')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.get(ctx, id);
  }

  @Get(':id/costs')
  @RequirePermissions('projects.read', 'projects.costs.read')
  costs(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.costs(ctx, id);
  }

  @Get(':id/ledger')
  @RequirePermissions('projects.read', 'projects.costs.read')
  ledger(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.ledger(ctx, id);
  }

  @Post()
  @RequirePermissions('projects.manage')
  create(
    @Ctx() ctx: RequestContext,
    @Body(zbody(projectCreate)) body: z.infer<typeof projectCreate>,
  ) {
    return this.projects.create(ctx, body);
  }

  @Post('from-sales-order/:salesOrderId')
  @RequirePermissions('projects.manage', 'sales.orders.read')
  fromSalesOrder(
    @Ctx() ctx: RequestContext,
    @Param('salesOrderId', ParseUUIDPipe) salesOrderId: string,
    @Body(zbody(projectBody)) body: z.infer<typeof projectBody>,
  ) {
    return this.projects.fromSalesOrder(ctx, salesOrderId, body);
  }

  @Patch(':id')
  @RequirePermissions('projects.manage')
  update(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(projectBody)) body: z.infer<typeof projectBody>,
  ) {
    return this.projects.update(ctx, id, body);
  }

  @Put(':id/wbs')
  @RequirePermissions('projects.manage', 'projects.costs.read')
  wbs(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(wbsBody)) body: z.infer<typeof wbsBody>,
  ) {
    return this.projects.replaceWbs(ctx, id, body.nodes);
  }

  @Get(':id/milestone-templates')
  @RequirePermissions('projects.read')
  milestoneTemplates(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.milestoneTemplates(ctx, id);
  }

  @Put(':id/milestones')
  @RequirePermissions('projects.manage')
  milestones(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(milestonesBody)) body: z.infer<typeof milestonesBody>,
  ) {
    return this.projects.replaceMilestones(ctx, id, body.milestones);
  }

  @Post(':id/milestones/:milestoneId/achieve')
  @RequirePermissions('projects.manage')
  achieve(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('milestoneId', ParseUUIDPipe) milestoneId: string,
    @Body(
      zbody(
        z.object({
          date: day,
          proofDocumentId: uuid.nullable().optional(),
          proofGoodsIssueId: uuid.nullable().optional(),
        }),
      ),
    )
    body: {
      date?: string | null;
      proofDocumentId?: string | null;
      proofGoodsIssueId?: string | null;
    },
  ) {
    return this.projects.achieveMilestone(ctx, id, milestoneId, body);
  }

  /** Move the project to another of its 9 stages. */
  @Post(':id/stage')
  @RequirePermissions('projects.manage')
  stage(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          stage: z.number().int().min(1).max(9),
          note: text(1000),
          dlpEndsOn: day,
        }),
      ),
    )
    body: { stage: number; note?: string | null; dlpEndsOn?: string | null },
  ) {
    return this.projects.setStage(ctx, id, body);
  }

  // Installation record (G8): checklist, snags and the customer's sign-off.
  @Post(':id/installation')
  @RequirePermissions('projects.manage')
  startInstallation(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ items: z.array(z.string().trim().min(1).max(200)).max(50).optional() })))
    body: { items?: string[] },
  ) {
    return this.projects.startInstallation(ctx, id, body.items);
  }

  @Post(':id/installation/check')
  @RequirePermissions('projects.manage')
  tickInstallation(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          index: z.number().int().min(0).max(49),
          done: z.boolean(),
          note: z.string().max(500).nullable().optional(),
        }),
      ),
    )
    body: { index: number; done: boolean; note?: string | null },
  ) {
    return this.projects.tickInstallation(ctx, id, body);
  }

  @Post(':id/snags')
  @RequirePermissions('projects.manage')
  raiseSnag(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          description: z.string().trim().min(1).max(1000),
          location: z.string().max(200).nullable().optional(),
        }),
      ),
    )
    body: { description: string; location?: string | null },
  ) {
    return this.projects.raiseSnag(ctx, id, body);
  }

  @Post(':id/snags/:snagId/close')
  @RequirePermissions('projects.manage')
  closeSnag(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('snagId', ParseUUIDPipe) snagId: string,
    @Body(zbody(z.object({ note: z.string().trim().min(1).max(1000) }))) body: { note: string },
  ) {
    return this.projects.closeSnag(ctx, id, snagId, body.note);
  }

  @Post(':id/installation/sign-off')
  @RequirePermissions('projects.manage')
  signOff(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          customerSignatory: z.string().trim().min(2).max(200),
          documentId: z.string().uuid(),
        }),
      ),
    )
    body: { customerSignatory: string; documentId: string },
  ) {
    return this.projects.signOffInstallation(ctx, id, body);
  }

  // ---- Submittal register and drawing approval (PRJ-4, MFG-4) -------------

  @Get(':id/submittals')
  @RequirePermissions('projects.read')
  submittalRegister(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.submittals.register(ctx, id);
  }

  @Post(':id/submittals')
  @RequirePermissions('projects.submittals.manage')
  createSubmittal(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(submittalCreate)) body: z.infer<typeof submittalCreate>,
  ) {
    return this.submittals.create(ctx, id, body);
  }

  @Patch('submittals/:submittalId')
  @RequirePermissions('projects.submittals.manage')
  updateSubmittal(
    @Ctx() ctx: RequestContext,
    @Param('submittalId', ParseUUIDPipe) submittalId: string,
    @Body(zbody(submittalBody)) body: z.infer<typeof submittalBody>,
  ) {
    return this.submittals.update(ctx, submittalId, body);
  }

  @Post('submittals/:submittalId/submit')
  @RequirePermissions('projects.submittals.manage')
  submitSubmittal(
    @Ctx() ctx: RequestContext,
    @Param('submittalId', ParseUUIDPipe) submittalId: string,
    @Body(zbody(submittalSubmit)) body: z.infer<typeof submittalSubmit>,
  ) {
    return this.submittals.submit(ctx, submittalId, body);
  }

  @Post('submittals/:submittalId/answer')
  @RequirePermissions('projects.submittals.manage')
  answerSubmittal(
    @Ctx() ctx: RequestContext,
    @Param('submittalId', ParseUUIDPipe) submittalId: string,
    @Body(zbody(submittalAnswer)) body: z.infer<typeof submittalAnswer>,
  ) {
    return this.submittals.respond(ctx, submittalId, body);
  }

  @Post('submittals/:submittalId/revise')
  @RequirePermissions('projects.submittals.manage')
  reviseSubmittal(
    @Ctx() ctx: RequestContext,
    @Param('submittalId', ParseUUIDPipe) submittalId: string,
  ) {
    return this.submittals.revise(ctx, submittalId);
  }

  @Post('submittals/:submittalId/withdraw')
  @RequirePermissions('projects.submittals.manage')
  withdrawSubmittal(
    @Ctx() ctx: RequestContext,
    @Param('submittalId', ParseUUIDPipe) submittalId: string,
    @Body(zbody(z.object({ reason: z.string().trim().min(3).max(1000) })))
    body: { reason: string },
  ) {
    return this.submittals.withdraw(ctx, submittalId, body.reason);
  }

  @Put(':id/drawing-approval')
  @RequirePermissions('projects.manage')
  setDrawingApproval(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(drawingRule)) body: z.infer<typeof drawingRule>,
  ) {
    return this.submittals.setDrawingsRequired(ctx, id, body);
  }

  // ---- Variation orders (G9) ----------------------------------------------

  @Get(':id/variations')
  @RequirePermissions('projects.read')
  listVariations(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.variations.list(ctx, id);
  }

  @Post(':id/variations')
  @RequirePermissions('projects.manage')
  createVariation(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(variationCreate)) body: z.infer<typeof variationCreate>,
  ) {
    return this.variations.create(ctx, id, body);
  }

  @Patch('variations/:voId')
  @RequirePermissions('projects.manage')
  updateVariation(
    @Ctx() ctx: RequestContext,
    @Param('voId', ParseUUIDPipe) voId: string,
    @Body(zbody(variationBody)) body: z.infer<typeof variationBody>,
  ) {
    return this.variations.update(ctx, voId, body);
  }

  @Post('variations/:voId/submit')
  @RequirePermissions('projects.manage', 'approvals.requests.submit')
  submitVariation(@Ctx() ctx: RequestContext, @Param('voId', ParseUUIDPipe) voId: string) {
    return this.variations.submit(ctx, voId);
  }

  @Post('variations/:voId/cancel')
  @RequirePermissions('projects.manage')
  cancelVariation(@Ctx() ctx: RequestContext, @Param('voId', ParseUUIDPipe) voId: string) {
    return this.variations.cancel(ctx, voId);
  }

  @Post(':id/submit')
  @RequirePermissions('projects.manage', 'approvals.requests.submit')
  submit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.submitBudget(ctx, id);
  }

  @Post(':id/withdraw')
  @RequirePermissions('projects.manage')
  withdraw(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.withdrawBudget(ctx, id);
  }

  @Post(':id/status')
  @RequirePermissions('projects.manage')
  status(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(statusBody)) body: z.infer<typeof statusBody>,
  ) {
    return this.projects.setStatus(ctx, id, body.status, body.reason);
  }
}
