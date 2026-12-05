import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { day, num, text } from '../procurement/procurement.controller';
import { QualityRegisterService } from './quality-register.service';
import { QualityService } from './quality.service';

const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');
const severity = z.enum(['minor', 'major', 'critical']);
const reasonBody = z.object({ reason: z.string().trim().min(3).max(1000) });
const notesBody = z.object({ notes: text(2000) });
const clauses = z.array(z.string().trim().min(1).max(20)).max(30);
const docType = z.enum([
  'manual',
  'policy',
  'procedure',
  'work_instruction',
  'form',
  'specification',
  'plan',
  'external',
]);

const documentBody = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/)
    .nullable()
    .optional(),
  title: z.string().trim().min(2).max(300),
  docType,
  processArea: text(100),
  isoClauses: clauses.optional(),
  ownerId: optUuid,
  reviewMonths: z.number().int().min(1).max(120).nullable().optional(),
  changeSummary: text(1000),
});
const documentPatch = documentBody
  .omit({ code: true, docType: true, changeSummary: true })
  .partial();
const summaryBody = z.object({ changeSummary: z.string().trim().min(3).max(1000) });
const reviewBody = z.object({ note: z.string().trim().min(3).max(1000) });

const ncrBody = z.object({
  title: z.string().trim().min(3).max(300),
  description: text(4000),
  source: z.enum([
    'incoming',
    'in_process',
    'final_inspection',
    'site',
    'customer_complaint',
    'supplier',
    'internal_audit',
    'other',
  ]),
  severity: severity.optional(),
  detectedOn: day,
  tenderId: optUuid,
  projectId: optUuid,
  productId: optUuid,
  serialNo: text(100),
  supplierId: optUuid,
  purchaseOrderId: optUuid,
  goodsReceiptId: optUuid,
  customerId: optUuid,
  quantity: num(14, 4).nullable().optional(),
  containment: text(2000),
});
const ncrPatch = z.object({
  title: z.string().trim().min(3).max(300).optional(),
  description: text(4000),
  severity: severity.optional(),
  containment: text(2000),
  rootCause: text(4000),
  disposition: z
    .enum(['use_as_is', 'rework', 'repair', 'scrap', 'return_to_supplier', 'regrade'])
    .nullable()
    .optional(),
  dispositionNotes: text(2000),
  costAed: num(12, 2).optional(),
  capaRequired: z.boolean().optional(),
  serialNo: text(100),
  quantity: num(14, 4).nullable().optional(),
});

const actionBody = z.object({
  description: z.string().trim().min(3).max(1000),
  ownerId: optUuid,
  dueDate: day,
});
const capaBody = z.object({
  kind: z.enum(['corrective', 'preventive']).optional(),
  title: z.string().trim().min(3).max(300),
  problem: z.string().trim().min(3).max(4000),
  ncrId: optUuid,
  auditFindingId: optUuid,
  ownerId: uuid,
  dueDate: day,
  actions: z.array(actionBody).max(50).optional(),
});
const capaPatch = z.object({
  title: z.string().trim().min(3).max(300).optional(),
  problem: z.string().trim().min(3).max(4000).optional(),
  rootCause: text(4000),
  rootCauseMethod: z.enum(['five_whys', 'fishbone', 'eight_d', 'other']).nullable().optional(),
  ownerId: uuid.optional(),
  dueDate: date.optional(),
});
const verifyBody = z.object({
  result: z.enum(['effective', 'not_effective']),
  notes: z.string().trim().min(3).max(2000),
});

const certificateBody = z.object({
  kind: z.enum(['management_system', 'product', 'icv', 'other']),
  standard: z.string().trim().min(2).max(100),
  title: z.string().trim().min(2).max(300),
  certificateNo: text(100),
  issuer: text(200),
  scope: text(2000),
  productId: optUuid,
  productFamily: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2,8}$/)
    .nullable()
    .optional(),
  score: num(4, 2).nullable().optional(),
  issuedOn: day,
  expiresOn: day,
  surveillanceMonths: z.number().int().min(1).max(60).nullable().optional(),
  nextSurveillance: day,
  ownerId: optUuid,
  notes: text(2000),
});
const certStatusBody = z.object({
  status: z.enum(['active', 'suspended', 'withdrawn', 'superseded']),
  reason: text(1000),
});

const auditBody = z.object({
  kind: z.enum([
    'internal',
    'certification',
    'surveillance',
    'recertification',
    'supplier',
    'customer',
  ]),
  standard: z.string().trim().min(2).max(100).optional(),
  title: z.string().trim().min(3).max(300),
  scope: text(2000),
  processArea: text(100),
  isoClauses: clauses.optional(),
  plannedDate: date,
  leadAuditorId: optUuid,
  externalAuditor: text(200),
  auditeeId: optUuid,
  certificateId: optUuid,
  supplierId: optUuid,
});
const findingBody = z.object({
  kind: z.enum(['major_nc', 'minor_nc', 'observation', 'opportunity']),
  clause: text(20),
  description: z.string().trim().min(3).max(4000),
  evidence: text(4000),
});
const summaryText = z.object({ summary: z.string().trim().min(3).max(4000) });

const score = z.number().min(0).max(100);
const evaluationBody = z.object({
  kind: z.enum(['initial', 'periodic', 'triggered']).optional(),
  periodFrom: day,
  periodTo: day,
  scores: z
    .array(z.object({ code: z.string().min(1).max(40), score }))
    .min(1)
    .max(20),
  result: z.enum(['approved', 'conditional', 'disapproved']).nullable().optional(),
  overrideReason: text(1000),
  notes: text(2000),
});

const settingsBody = z
  .object({
    docReviewMonths: z.number().int().min(1).max(120),
    docReviewWarnDays: z.number().int().min(0).max(365),
    docTypePrefixes: z.record(docType, z.string().regex(/^[A-Z]{1,6}$/)),
    capaRequiredSeverities: z.array(severity).max(3),
    capaDueDays: z.number().int().min(1).max(365),
    capaEffectivenessDays: z.number().int().min(0).max(365),
    autoNcrOnRejection: z.boolean(),
    supplierCriteria: z
      .array(
        z.object({
          code: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
          label: z.string().trim().min(2).max(100),
          weight: z.number().int().min(1).max(100),
        }),
      )
      .min(1)
      .max(10),
    supplierApprovedMin: num(3, 2),
    supplierConditionalMin: num(3, 2),
    supplierReviewMonths: z.number().int().min(1).max(60),
    poDisapprovedSupplier: z.enum(['block', 'warn']),
    certWarnDays: z.array(z.number().int().min(0).max(365)).min(1).max(6),
    surveillanceWarnDays: z.number().int().min(0).max(365),
    auditWarnDays: z.number().int().min(0).max(365),
  })
  .partial();

const can = (ctx: RequestContext) => !!ctx.permissions?.has('quality.manage');

@Controller('quality')
export class QualityController {
  constructor(
    private readonly quality: QualityService,
    private readonly register: QualityRegisterService,
  ) {}

  // Overview, settings, people ------------------------------------------------

  @Get('overview')
  @RequirePermissions('quality.read')
  overview(@Ctx() ctx: RequestContext) {
    return this.quality.overview(ctx);
  }

  @Get('settings')
  @RequirePermissions('quality.read')
  settings(@Ctx() ctx: RequestContext) {
    return this.quality.settings(ctx);
  }

  @Patch('settings')
  @RequirePermissions('quality.manage')
  updateSettings(
    @Ctx() ctx: RequestContext,
    @Body(zbody(settingsBody)) body: z.infer<typeof settingsBody>,
  ) {
    return this.quality.updateSettings(ctx, body);
  }

  @Get('people')
  @RequirePermissions('quality.read')
  people(@Ctx() ctx: RequestContext) {
    return this.quality.people(ctx);
  }

  // Controlled documents ------------------------------------------------------

  @Get('documents')
  @RequirePermissions('quality.read')
  documents(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
  ) {
    return this.quality.documents(ctx, { status, type, search });
  }

  @Get('documents/:id')
  @RequirePermissions('quality.read')
  document(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quality.document(ctx, id);
  }

  @Post('documents')
  @RequirePermissions('quality.manage')
  createDocument(
    @Ctx() ctx: RequestContext,
    @Body(zbody(documentBody)) body: z.infer<typeof documentBody>,
  ) {
    return this.quality.createDocument(ctx, body);
  }

  @Patch('documents/:id')
  @RequirePermissions('quality.manage')
  updateDocument(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(documentPatch)) body: z.infer<typeof documentPatch>,
  ) {
    return this.quality.updateDocument(ctx, id, body);
  }

  @Post('documents/:id/revise')
  @RequirePermissions('quality.manage')
  revise(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(summaryBody)) body: z.infer<typeof summaryBody>,
  ) {
    return this.quality.revise(ctx, id, body.changeSummary);
  }

  @Post('documents/:id/reviewed')
  @RequirePermissions('quality.manage')
  reviewed(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reviewBody)) body: z.infer<typeof reviewBody>,
  ) {
    return this.quality.confirmReview(ctx, id, body.note);
  }

  @Post('documents/:id/obsolete')
  @RequirePermissions('quality.manage')
  obsolete(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reasonBody)) body: z.infer<typeof reasonBody>,
  ) {
    return this.quality.makeObsolete(ctx, id, body.reason);
  }

  @Patch('revisions/:id')
  @RequirePermissions('quality.manage')
  updateRevision(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(summaryBody)) body: z.infer<typeof summaryBody>,
  ) {
    return this.quality.updateRevision(ctx, id, body.changeSummary);
  }

  @Post('revisions/:id/submit')
  @RequirePermissions('quality.manage')
  submitRevision(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quality.submitRevision(ctx, id);
  }

  @Post('revisions/:id/withdraw')
  @RequirePermissions('quality.manage')
  withdrawRevision(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quality.withdrawRevision(ctx, id);
  }

  // NCR ------------------------------------------------------------------------

  @Get('ncrs')
  @RequirePermissions('quality.read')
  ncrs(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('open') open?: string,
    @Query('supplierId') supplierId?: string,
    @Query('tenderId') tenderId?: string,
    @Query('productId') productId?: string,
  ) {
    return this.quality.ncrs(ctx, {
      status,
      open: open === 'true',
      supplierId,
      tenderId,
      productId,
    });
  }

  @Get('ncrs/:id')
  @RequirePermissions('quality.read')
  ncr(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quality.ncr(ctx, id);
  }

  @Post('ncrs')
  @RequirePermissions('quality.ncr.raise')
  createNcr(@Ctx() ctx: RequestContext, @Body(zbody(ncrBody)) body: z.infer<typeof ncrBody>) {
    return this.quality.createNcr(ctx, body);
  }

  @Patch('ncrs/:id')
  @RequirePermissions('quality.manage')
  updateNcr(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(ncrPatch)) body: z.infer<typeof ncrPatch>,
  ) {
    return this.quality.updateNcr(ctx, id, body);
  }

  @Post('ncrs/:id/close')
  @RequirePermissions('quality.manage')
  closeNcr(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(notesBody)) body: z.infer<typeof notesBody>,
  ) {
    return this.quality.closeNcr(ctx, id, body.notes ?? null);
  }

  @Post('ncrs/:id/cancel')
  @RequirePermissions('quality.manage')
  cancelNcr(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reasonBody)) body: z.infer<typeof reasonBody>,
  ) {
    return this.quality.cancelNcr(ctx, id, body.reason);
  }

  // CAPA -----------------------------------------------------------------------

  @Get('capas')
  @RequirePermissions('quality.read')
  capas(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('open') open?: string,
    @Query('mine') mine?: string,
  ) {
    return this.quality.capas(ctx, {
      status,
      open: open === 'true',
      ownerId: mine === 'true' ? ctx.user!.id : undefined,
    });
  }

  @Get('capas/:id')
  @RequirePermissions('quality.read')
  capa(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quality.capa(ctx, id);
  }

  @Post('capas')
  @RequirePermissions('quality.manage')
  createCapa(@Ctx() ctx: RequestContext, @Body(zbody(capaBody)) body: z.infer<typeof capaBody>) {
    return this.quality.createCapa(ctx, body);
  }

  /** The CAPA owner works their CAPA with quality.read; Quality can change anything. */
  @Patch('capas/:id')
  @RequirePermissions('quality.read')
  updateCapa(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(capaPatch)) body: z.infer<typeof capaPatch>,
  ) {
    return this.quality.updateCapa(ctx, id, body, can(ctx));
  }

  @Post('capas/:id/actions')
  @RequirePermissions('quality.read')
  addAction(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(actionBody)) body: z.infer<typeof actionBody>,
  ) {
    return this.quality.addAction(ctx, id, body, can(ctx));
  }

  @Post('capas/:id/actions/:actionId/done')
  @RequirePermissions('quality.read')
  actionDone(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('actionId', ParseUUIDPipe) actionId: string,
    @Body(zbody(notesBody)) body: z.infer<typeof notesBody>,
  ) {
    return this.quality.completeAction(ctx, id, actionId, body.notes ?? null, can(ctx));
  }

  @Post('capas/:id/ready')
  @RequirePermissions('quality.read')
  ready(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.quality.readyForVerification(ctx, id, can(ctx));
  }

  @Post('capas/:id/verify')
  @RequirePermissions('quality.manage')
  verify(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(verifyBody)) body: z.infer<typeof verifyBody>,
  ) {
    return this.quality.verify(ctx, id, body);
  }

  @Post('capas/:id/cancel')
  @RequirePermissions('quality.manage')
  cancelCapa(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reasonBody)) body: z.infer<typeof reasonBody>,
  ) {
    return this.quality.cancelCapa(ctx, id, body.reason);
  }

  // Certificates ---------------------------------------------------------------

  @Get('certificates')
  @RequirePermissions('quality.read')
  certificates(
    @Ctx() ctx: RequestContext,
    @Query('kind') kind?: string,
    @Query('productId') productId?: string,
  ) {
    return this.register.certificates(ctx, { kind, productId });
  }

  @Get('certificates/:id')
  @RequirePermissions('quality.read')
  certificate(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.register.certificate(ctx, id);
  }

  @Post('certificates')
  @RequirePermissions('quality.manage')
  createCertificate(
    @Ctx() ctx: RequestContext,
    @Body(zbody(certificateBody)) body: z.infer<typeof certificateBody>,
  ) {
    return this.register.saveCertificate(ctx, null, body);
  }

  @Patch('certificates/:id')
  @RequirePermissions('quality.manage')
  updateCertificate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(certificateBody)) body: z.infer<typeof certificateBody>,
  ) {
    return this.register.saveCertificate(ctx, id, body);
  }

  @Post('certificates/:id/status')
  @RequirePermissions('quality.manage')
  certificateStatus(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(certStatusBody)) body: z.infer<typeof certStatusBody>,
  ) {
    return this.register.setCertificateStatus(ctx, id, body.status, body.reason ?? null);
  }

  // Audits ---------------------------------------------------------------------

  @Get('audits')
  @RequirePermissions('quality.read')
  audits(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('kind') kind?: string,
    @Query('year') year?: string,
  ) {
    return this.register.audits(ctx, { status, kind, year });
  }

  @Get('audits/:id')
  @RequirePermissions('quality.read')
  audit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.register.auditRecord(ctx, id);
  }

  @Post('audits')
  @RequirePermissions('quality.manage')
  createAudit(@Ctx() ctx: RequestContext, @Body(zbody(auditBody)) body: z.infer<typeof auditBody>) {
    return this.register.saveAudit(ctx, null, body);
  }

  @Patch('audits/:id')
  @RequirePermissions('quality.manage')
  updateAudit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(auditBody)) body: z.infer<typeof auditBody>,
  ) {
    return this.register.saveAudit(ctx, id, body);
  }

  @Post('audits/:id/start')
  @RequirePermissions('quality.manage')
  startAudit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.register.startAudit(ctx, id);
  }

  @Post('audits/:id/findings')
  @RequirePermissions('quality.manage')
  addFinding(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(findingBody)) body: z.infer<typeof findingBody>,
  ) {
    return this.register.addFinding(ctx, id, body);
  }

  @Post('audits/:id/complete')
  @RequirePermissions('quality.manage')
  completeAudit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(summaryText)) body: z.infer<typeof summaryText>,
  ) {
    return this.register.completeAudit(ctx, id, body.summary);
  }

  @Post('audits/:id/close')
  @RequirePermissions('quality.manage')
  closeAudit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.register.closeAudit(ctx, id);
  }

  @Post('audits/:id/cancel')
  @RequirePermissions('quality.manage')
  cancelAudit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reasonBody)) body: z.infer<typeof reasonBody>,
  ) {
    return this.register.cancelAudit(ctx, id, body.reason);
  }

  // Suppliers ------------------------------------------------------------------

  @Get('suppliers')
  @RequirePermissions('quality.read')
  suppliers(@Ctx() ctx: RequestContext) {
    return this.register.supplierRatings(ctx);
  }

  @Get('suppliers/:id')
  @RequirePermissions('quality.read')
  supplier(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const ok = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
    return this.register.supplierFacts(ctx, id, ok(from), ok(to));
  }

  @Post('suppliers/:id/evaluations')
  @RequirePermissions('quality.suppliers.evaluate')
  evaluate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(evaluationBody)) body: z.infer<typeof evaluationBody>,
  ) {
    return this.register.evaluate(ctx, id, body);
  }
}
