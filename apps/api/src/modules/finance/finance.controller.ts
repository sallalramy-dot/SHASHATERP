import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { day, num, positive, text } from '../procurement/procurement.controller';
import { EMIRATES } from './chart-template';
import { AssetsService } from './assets.service';
import { BankingService } from './banking.service';
import { BillsService } from './bills.service';
import { InvoicesService } from './invoices.service';
import { JournalsService } from './journals.service';
import { PaymentsService } from './payments.service';
import { ReportsService } from './reports.service';
import { FinanceSetupService } from './setup.service';
import { VatService } from './vat.service';
import { StatementService } from './statement.service';
import { ChequesService } from './cheques.service';

const uuid = z.string().uuid();
const currency = z.string().regex(/^[A-Z]{3}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');
const signed = z
  .string()
  .trim()
  .regex(/^-?\d{1,14}(\.\d{1,2})?$/, 'amount with up to 2 decimals');
const price = z
  .string()
  .trim()
  .regex(/^-?\d{1,12}(\.\d{1,6})?$/, 'price with up to 6 decimals');
const rate = positive(6, 8);
const bool = (v?: string) => v === 'true' || v === '1';
const qdate = (v: string | undefined, name: string) => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v))
    throw new BadRequestException(`${name} must be a date as YYYY-MM-DD`);
  return v;
};

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

const accountBody = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[0-9A-Za-z][0-9A-Za-z.-]{0,19}$/)
    .optional(),
  name: z.string().trim().min(1).max(200).optional(),
  type: z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']).optional(),
  subtype: z.string().trim().min(1).max(40).optional(),
  parentId: uuid.nullable().optional(),
  isPostable: z.boolean().optional(),
  isActive: z.boolean().optional(),
  description: text(1000),
});
const accountCreate = accountBody.extend({
  code: z
    .string()
    .trim()
    .regex(/^[0-9A-Za-z][0-9A-Za-z.-]{0,19}$/),
  name: z.string().trim().min(1).max(200),
  type: z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']),
  subtype: z.string().trim().min(1).max(40),
});

const taxCodeBody = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[A-Z0-9][A-Z0-9-]{0,14}$/),
  name: z.string().trim().min(1).max(200),
  direction: z.enum(['output', 'input']),
  kind: z.enum(['standard', 'zero', 'exempt', 'reverse_charge', 'import', 'out_of_scope']),
  rate: num(3, 2),
  isActive: z.boolean().optional(),
});

const settingsBody = z.object({
  defaultEmirate: z.enum(EMIRATES as unknown as [string, ...string[]]).optional(),
  priceTolerancePct: num(3, 2).optional(),
  customerTermsDays: z.number().int().min(0).max(365).optional(),
  supplierTermsDays: z.number().int().min(0).max(365).optional(),
  lockDate: day,
  invoiceFooter: text(2000),
  bankDetails: text(2000),
});

const bankAccountBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  bankName: text(200),
  iban: z
    .string()
    .trim()
    .regex(/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/, 'IBAN')
    .nullable()
    .optional(),
  accountNo: text(50),
  swift: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{8}([A-Z0-9]{3})?$/, 'SWIFT/BIC')
    .nullable()
    .optional(),
  isActive: z.boolean().optional(),
});
const bankAccountCreate = bankAccountBody.extend({
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,19}$/),
  name: z.string().trim().min(1).max(200),
  currency: currency.optional(),
  accountId: uuid.nullable().optional(),
});

const journalLine = z.object({
  accountId: uuid,
  debit: num(14, 2).nullable().optional(),
  credit: num(14, 2).nullable().optional(),
  description: text(500),
  partyType: z.enum(['customer', 'supplier']).nullable().optional(),
  partyId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  wbsId: uuid.nullable().optional(),
  departmentId: uuid.nullable().optional(),
  taxCodeId: uuid.nullable().optional(),
  costCategory: text(40),
});
const journalBody = z.object({
  journalDate: date.optional(),
  description: z.string().trim().min(1).max(500).optional(),
  reference: text(200),
  kind: z.enum(['manual', 'opening']).optional(),
  lines: z.array(journalLine).min(2).max(500).optional(),
});
const journalCreate = journalBody.extend({ description: z.string().trim().min(1).max(500) });

const invoiceLine = z.object({
  description: z.string().trim().min(1).max(1000),
  quantity: positive(12, 4),
  uom: text(20),
  unitPrice: price,
  taxCodeId: uuid.nullable().optional(),
  accountId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  wbsId: uuid.nullable().optional(),
  salesOrderLineId: uuid.nullable().optional(),
});
const invoiceBody = z.object({
  customerId: uuid.optional(),
  salesOrderId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  invoiceDate: day,
  dueDate: day,
  currency: currency.optional(),
  fxRate: rate.nullable().optional(),
  emirate: z
    .enum(EMIRATES as unknown as [string, ...string[]])
    .nullable()
    .optional(),
  customerReference: text(200),
  paymentTerms: text(500),
  notes: text(4000),
  reason: text(1000),
  lines: z.array(invoiceLine).max(500).optional(),
});
const invoiceCreate = invoiceBody.extend({ customerId: uuid });

const billLine = z.object({
  description: text(1000),
  purchaseOrderLineId: uuid.nullable().optional(),
  quantity: positive(12, 4),
  unitPrice: price,
  taxCodeId: uuid.nullable().optional(),
  accountId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  wbsId: uuid.nullable().optional(),
});
const billBody = z.object({
  supplierId: uuid.optional(),
  supplierInvoiceNo: z.string().trim().min(1).max(100).optional(),
  purchaseOrderId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  billDate: day,
  dueDate: day,
  currency: currency.optional(),
  fxRate: rate.nullable().optional(),
  notes: text(4000),
  lines: z.array(billLine).max(500).optional(),
});
const billCreate = billBody.extend({
  supplierId: uuid,
  supplierInvoiceNo: z.string().trim().min(1).max(100),
});

const allocation = z
  .object({
    invoiceId: uuid.nullable().optional(),
    billId: uuid.nullable().optional(),
    amount: positive(14, 2),
  })
  .refine((a) => !!a.invoiceId !== !!a.billId, 'allocate to either an invoice or a bill');
const paymentBody = z.object({
  partyId: uuid.optional(),
  bankAccountId: uuid.optional(),
  paymentDate: day,
  amount: positive(14, 2).optional(),
  fxRate: rate.nullable().optional(),
  method: z.enum(['bank_transfer', 'cheque', 'cash', 'card']).optional(),
  reference: text(200),
  notes: text(2000),
  allocations: z.array(allocation).max(200).optional(),
});
const paymentCreate = paymentBody.extend({
  direction: z.enum(['in', 'out']),
  partyId: uuid,
  bankAccountId: uuid,
  amount: positive(14, 2),
});

const statementBody = z
  .object({
    csv: z.string().max(2_000_000).optional(),
    lines: z
      .array(
        z.object({
          date,
          description: z.string().trim().min(1).max(500),
          reference: text(200),
          amount: signed,
        }),
      )
      .max(5000)
      .optional(),
    statementDate: day,
    openingBalance: signed.nullable().optional(),
    closingBalance: signed.nullable().optional(),
    fileName: text(200),
  })
  .refine((b) => b.csv || b.lines?.length, 'send a CSV or statement lines');

const assetBody = z.object({
  name: z.string().trim().min(1).max(300).optional(),
  category: z.string().trim().min(1).max(100).optional(),
  acquisitionDate: date.optional(),
  inServiceDate: day,
  cost: positive(14, 2).optional(),
  salvageValue: num(14, 2).optional(),
  usefulLifeMonths: z.number().int().min(1).max(1200).optional(),
  assetAccountId: uuid.optional(),
  accumulatedAccountId: uuid.nullable().optional(),
  expenseAccountId: uuid.nullable().optional(),
  departmentId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  vendorBillId: uuid.nullable().optional(),
  serialNo: text(100),
  location: text(300),
  notes: text(2000),
});
const assetCreate = assetBody.extend({
  name: z.string().trim().min(1).max(300),
  category: z.string().trim().min(1).max(100),
  acquisitionDate: date,
  cost: positive(14, 2),
  usefulLifeMonths: z.number().int().min(1).max(1200),
  assetAccountId: uuid,
});

/**
 * Finance: chart of accounts and settings, journals, receivables,
 * payables, payments, banking, fixed assets, VAT and statements.
 */
@Controller('finance')
export class FinanceController {
  constructor(
    private readonly setup: FinanceSetupService,
    private readonly journals: JournalsService,
    private readonly invoices: InvoicesService,
    private readonly bills: BillsService,
    private readonly payments: PaymentsService,
    private readonly banking: BankingService,
    private readonly assets: AssetsService,
    private readonly vat: VatService,
    private readonly reports: ReportsService,
    private readonly statements: StatementService,
    private readonly cheques: ChequesService,
  ) {}

  // ---- Retention (G9) ------------------------------------------------------

  @Post('projects/:projectId/release-retention')
  @RequirePermissions('finance.invoices.manage')
  releaseRetention(
    @Ctx() ctx: RequestContext,
    @Param('projectId', ParseUUIDPipe) projectId: string,
  ) {
    return this.invoices.releaseRetention(ctx, projectId);
  }

  // ---- Statements of account and post-dated cheques (G21) -----------------

  @Get('statements/:customerId')
  @RequirePermissions('finance.read')
  statement(
    @Ctx() ctx: RequestContext,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const d = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
    return this.statements.statement(ctx, customerId, { from: d(from), to: d(to) });
  }

  @Get('statements/:customerId/pdf')
  @RequirePermissions('finance.read')
  async statementPdf(
    @Ctx() ctx: RequestContext,
    @Param('customerId', ParseUUIDPipe) customerId: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.statements.pdf(ctx, customerId);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="${fileName}"`);
    res.send(buffer);
  }

  @Get('cheques')
  @RequirePermissions('finance.read')
  listCheques(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
  ) {
    return this.cheques.list(ctx, {
      status: status && /^[a-z]{1,12}$/.test(status) ? status : undefined,
      customerId: customerId && uuid.safeParse(customerId).success ? customerId : undefined,
    });
  }

  @Post('cheques')
  @RequirePermissions('finance.payments.manage')
  receiveCheque(
    @Ctx() ctx: RequestContext,
    @Body(
      zbody(
        z.object({
          customerId: uuid,
          chequeNo: z.string().trim().min(1).max(50),
          bankName: z.string().trim().min(1).max(200),
          chequeDate: z.string().date(),
          amount: positive(14, 2),
          currency: z
            .string()
            .regex(/^[A-Z]{3}$/)
            .optional(),
          invoiceIds: z.array(uuid).max(50).optional(),
          notes: z.string().max(1000).nullable().optional(),
        }),
      ),
    )
    b: {
      customerId: string;
      chequeNo: string;
      bankName: string;
      chequeDate: string;
      amount: string;
      currency?: string;
      invoiceIds?: string[];
      notes?: string | null;
    },
  ) {
    return this.cheques.create(ctx, b);
  }

  @Post('cheques/:id/status')
  @RequirePermissions('finance.payments.manage')
  chequeStatus(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          status: z.enum(['deposited', 'cleared', 'bounced', 'returned']),
          paymentId: uuid.nullable().optional(),
          notes: z.string().max(1000).nullable().optional(),
        }),
      ),
    )
    b: {
      status: 'deposited' | 'cleared' | 'bounced' | 'returned';
      paymentId?: string | null;
      notes?: string | null;
    },
  ) {
    return this.cheques.setStatus(ctx, id, b);
  }

  // ---- Dashboard and reports ---------------------------------------------

  @Get('dashboard')
  @RequirePermissions('finance.read')
  dashboard(@Ctx() ctx: RequestContext) {
    return this.reports.dashboard(ctx);
  }

  @Get('reports/trial-balance')
  @RequirePermissions('finance.reports.read')
  trialBalance(@Ctx() ctx: RequestContext, @Query('asOf') asOf?: string) {
    return this.reports.trialBalance(ctx, asOf || undefined);
  }

  @Get('reports/profit-and-loss')
  @RequirePermissions('finance.reports.read')
  profitAndLoss(
    @Ctx() ctx: RequestContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.reports.profitAndLoss(ctx, {
      from: from || undefined,
      to: to || undefined,
      projectId: projectId || null,
    });
  }

  @Get('reports/balance-sheet')
  @RequirePermissions('finance.reports.read')
  balanceSheet(@Ctx() ctx: RequestContext, @Query('asOf') asOf?: string) {
    return this.reports.balanceSheet(ctx, asOf || undefined);
  }

  @Get('reports/aging/:kind')
  @RequirePermissions('finance.reports.read')
  aging(@Ctx() ctx: RequestContext, @Param('kind') kind: string, @Query('asOf') asOf?: string) {
    return this.reports.aging(ctx, kind === 'ap' ? 'ap' : 'ar', asOf || undefined);
  }

  @Get('reports/ledger/:accountId')
  @RequirePermissions('finance.reports.read')
  ledger(
    @Ctx() ctx: RequestContext,
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.reports.accountLedger(ctx, accountId, {
      from: from || undefined,
      to: to || undefined,
    });
  }

  // ---- Setup -------------------------------------------------------------

  @Get('accounts')
  @RequirePermissions('finance.read')
  accounts(@Ctx() ctx: RequestContext, @Query('includeInactive') inactive?: string) {
    return this.setup.accounts(ctx.companyId!, { includeInactive: bool(inactive) });
  }

  @Post('accounts')
  @RequirePermissions('finance.settings.manage')
  createAccount(
    @Ctx() ctx: RequestContext,
    @Body(zbody(accountCreate)) body: z.infer<typeof accountCreate>,
  ) {
    return this.setup.createAccount(ctx, body);
  }

  @Patch('accounts/:id')
  @RequirePermissions('finance.settings.manage')
  updateAccount(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(accountBody)) body: z.infer<typeof accountBody>,
  ) {
    return this.setup.updateAccount(ctx, id, body);
  }

  @Get('mappings')
  @RequirePermissions('finance.read')
  mappings(@Ctx() ctx: RequestContext) {
    return this.setup.mappings(ctx.companyId!);
  }

  @Put('mappings/:key')
  @RequirePermissions('finance.settings.manage')
  setMapping(
    @Ctx() ctx: RequestContext,
    @Param('key') key: string,
    @Body(zbody(z.object({ accountId: uuid }))) body: { accountId: string },
  ) {
    return this.setup.setMapping(ctx, key, body.accountId);
  }

  @Get('tax-codes')
  @RequirePermissions('finance.read')
  taxCodes(@Ctx() ctx: RequestContext) {
    return this.setup.taxCodes(ctx.companyId!);
  }

  @Put('tax-codes')
  @RequirePermissions('finance.settings.manage')
  upsertTaxCode(
    @Ctx() ctx: RequestContext,
    @Body(zbody(taxCodeBody)) body: z.infer<typeof taxCodeBody>,
  ) {
    return this.setup.upsertTaxCode(ctx, body);
  }

  @Get('periods')
  @RequirePermissions('finance.read')
  periods(@Ctx() ctx: RequestContext, @Query('year') year?: string) {
    return this.setup.periods(ctx.companyId!, year ? Number(year) : undefined);
  }

  @Post('periods/:id/status')
  @RequirePermissions('finance.settings.manage')
  setPeriodStatus(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ status: z.enum(['open', 'closed']) })))
    body: { status: 'open' | 'closed' },
  ) {
    return this.setup.setPeriodStatus(ctx, id, body.status);
  }

  @Get('settings')
  @RequirePermissions('finance.read')
  settings(@Ctx() ctx: RequestContext) {
    return this.setup.settings(ctx.companyId!);
  }

  @Patch('settings')
  @RequirePermissions('finance.settings.manage')
  updateSettings(
    @Ctx() ctx: RequestContext,
    @Body(zbody(settingsBody)) body: z.infer<typeof settingsBody>,
  ) {
    return this.setup.updateSettings(ctx, body);
  }

  // ---- Bank accounts and reconciliation ----------------------------------

  @Get('bank-accounts')
  @RequirePermissions('finance.read')
  bankAccounts(@Ctx() ctx: RequestContext) {
    return this.setup.bankAccounts(ctx.companyId!);
  }

  @Post('bank-accounts')
  @RequirePermissions('finance.settings.manage')
  createBankAccount(
    @Ctx() ctx: RequestContext,
    @Body(zbody(bankAccountCreate)) body: z.infer<typeof bankAccountCreate>,
  ) {
    return this.setup.createBankAccount(ctx, body);
  }

  @Patch('bank-accounts/:id')
  @RequirePermissions('finance.settings.manage')
  updateBankAccount(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(bankAccountBody)) body: z.infer<typeof bankAccountBody>,
  ) {
    return this.setup.updateBankAccount(ctx, id, body);
  }

  @Get('bank-accounts/:id/reconciliation')
  @RequirePermissions('finance.read')
  reconciliation(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('includeMatched') includeMatched?: string,
  ) {
    return this.banking.reconciliation(ctx, id, { includeMatched: bool(includeMatched) });
  }

  @Post('bank-accounts/:id/statements')
  @RequirePermissions('finance.banking.manage')
  importStatement(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(statementBody)) body: z.infer<typeof statementBody>,
  ) {
    return this.banking.importStatement(ctx, id, body);
  }

  @Post('bank-accounts/:id/auto-match')
  @RequirePermissions('finance.banking.manage')
  autoMatch(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.autoMatch(ctx, id);
  }

  @Post('statement-lines/:id/match')
  @RequirePermissions('finance.banking.manage')
  matchLine(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ entryIds: z.array(uuid).min(1).max(50) }))) body: { entryIds: string[] },
  ) {
    return this.banking.match(ctx, id, body.entryIds);
  }

  @Post('statement-lines/:id/unmatch')
  @RequirePermissions('finance.banking.manage')
  unmatchLine(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.unmatch(ctx, id);
  }

  @Post('statement-lines/:id/ignore')
  @RequirePermissions('finance.banking.manage')
  ignoreLine(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.banking.ignore(ctx, id);
  }

  @Post('statement-lines/:id/book')
  @RequirePermissions('finance.banking.manage')
  bookLine(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          accountId: uuid,
          description: text(500),
          taxCodeId: uuid.nullable().optional(),
        }),
      ),
    )
    body: { accountId: string; description?: string | null; taxCodeId?: string | null },
  ) {
    return this.banking.bookLine(ctx, id, body);
  }

  // ---- Journals ----------------------------------------------------------

  @Get('journals')
  @RequirePermissions('finance.read')
  listJournals(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('kind') kind?: string,
    @Query('search') search?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sourceType') sourceType?: string,
  ) {
    return this.journals.list(ctx, { status, kind, search, from, to, sourceType });
  }

  @Get('journals/:id')
  @RequirePermissions('finance.read')
  getJournal(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.get(ctx, id);
  }

  @Post('journals')
  @RequirePermissions('finance.journals.manage')
  createJournal(
    @Ctx() ctx: RequestContext,
    @Body(zbody(journalCreate)) body: z.infer<typeof journalCreate>,
  ) {
    return this.journals.create(ctx, body);
  }

  @Patch('journals/:id')
  @RequirePermissions('finance.journals.manage')
  updateJournal(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(journalBody)) body: z.infer<typeof journalBody>,
  ) {
    return this.journals.update(ctx, id, body);
  }

  @Post('journals/:id/submit')
  @RequirePermissions('finance.journals.manage')
  submitJournal(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.submit(ctx, id);
  }

  @Post('journals/:id/withdraw')
  @RequirePermissions('finance.journals.manage')
  withdrawJournal(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.withdraw(ctx, id);
  }

  @Post('journals/:id/post')
  @RequirePermissions('finance.journals.manage')
  postJournal(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.post(ctx, id);
  }

  @Post('journals/:id/cancel')
  @RequirePermissions('finance.journals.manage')
  cancelJournal(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.journals.cancel(ctx, id);
  }

  @Post('journals/:id/reverse')
  @RequirePermissions('finance.journals.manage')
  reverseJournal(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ date: day, reason: text(500) })))
    body: { date?: string | null; reason?: string | null },
  ) {
    return this.journals.reverse(ctx, id, body);
  }

  // ---- Customer invoices and credit notes --------------------------------

  @Get('invoices')
  @RequirePermissions('finance.read')
  listInvoices(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('kind') kind?: string,
    @Query('customerId') customerId?: string,
    @Query('projectId') projectId?: string,
    @Query('search') search?: string,
    @Query('open') open?: string,
  ) {
    return this.invoices.list(ctx, {
      status,
      kind,
      customerId,
      projectId,
      search,
      open: bool(open),
    });
  }

  @Get('invoices/:id')
  @RequirePermissions('finance.read')
  getInvoice(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.get(ctx, id);
  }

  @Get('invoices/:id/pdf')
  @RequirePermissions('finance.read')
  async invoicePdf(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.invoices.pdf(ctx, id);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="${fileName}"`);
    res.send(buffer);
  }

  @Post('invoices')
  @RequirePermissions('finance.invoices.manage')
  createInvoice(
    @Ctx() ctx: RequestContext,
    @Body(zbody(invoiceCreate)) body: z.infer<typeof invoiceCreate>,
  ) {
    return this.invoices.create(ctx, body);
  }

  /** A project manager allows a project invoice outside milestone billing. */
  @Post('invoices/:id/allow-without-milestone')
  @RequirePermissions('projects.manage')
  allowWithoutMilestone(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ reason: z.string().trim().min(5).max(1000) }))) body: { reason: string },
  ) {
    return this.invoices.allowWithoutMilestone(ctx, id, body.reason);
  }

  @Post('invoices/from-sales-order/:salesOrderId')
  @RequirePermissions('finance.invoices.manage')
  invoiceFromSalesOrder(
    @Ctx() ctx: RequestContext,
    @Param('salesOrderId', ParseUUIDPipe) salesOrderId: string,
    @Body(
      zbody(
        z.object({
          basis: z.enum(['delivered', 'ordered']).optional(),
          lineIds: z.array(uuid).max(500).optional(),
          goodsIssueId: uuid.nullable().optional(),
        }),
      ),
    )
    body: { basis?: 'delivered' | 'ordered'; lineIds?: string[]; goodsIssueId?: string | null },
  ) {
    return this.invoices.fromSalesOrder(ctx, salesOrderId, body);
  }

  @Post('invoices/from-milestone/:milestoneId')
  @RequirePermissions('finance.invoices.manage')
  invoiceFromMilestone(
    @Ctx() ctx: RequestContext,
    @Param('milestoneId', ParseUUIDPipe) milestoneId: string,
  ) {
    return this.invoices.fromMilestone(ctx, milestoneId);
  }

  @Post('invoices/:id/credit-note')
  @RequirePermissions('finance.invoices.manage')
  creditNote(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          reason: z.string().trim().min(1).max(1000),
          lines: z.array(invoiceLine).max(500).optional(),
        }),
      ),
    )
    body: { reason: string; lines?: z.infer<typeof invoiceLine>[] },
  ) {
    return this.invoices.creditNote(ctx, id, body);
  }

  @Patch('invoices/:id')
  @RequirePermissions('finance.invoices.manage')
  updateInvoice(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(invoiceBody)) body: z.infer<typeof invoiceBody>,
  ) {
    return this.invoices.update(ctx, id, body);
  }

  @Post('invoices/:id/submit')
  @RequirePermissions('finance.invoices.manage')
  submitInvoice(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.submit(ctx, id);
  }

  @Post('invoices/:id/withdraw')
  @RequirePermissions('finance.invoices.manage')
  withdrawInvoice(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.withdraw(ctx, id);
  }

  @Post('invoices/:id/post')
  @RequirePermissions('finance.invoices.manage')
  postInvoice(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.post(ctx, id);
  }

  @Post('invoices/:id/cancel')
  @RequirePermissions('finance.invoices.manage')
  cancelInvoice(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.cancel(ctx, id);
  }

  // ---- Supplier bills ----------------------------------------------------

  @Get('bills')
  @RequirePermissions('finance.read')
  listBills(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('supplierId') supplierId?: string,
    @Query('purchaseOrderId') purchaseOrderId?: string,
    @Query('search') search?: string,
    @Query('open') open?: string,
  ) {
    return this.bills.list(ctx, { status, supplierId, purchaseOrderId, search, open: bool(open) });
  }

  @Get('bills/:id')
  @RequirePermissions('finance.read')
  getBill(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.bills.get(ctx, id);
  }

  @Post('bills')
  @RequirePermissions('finance.bills.manage')
  createBill(
    @Ctx() ctx: RequestContext,
    @Body(zbody(billCreate)) body: z.infer<typeof billCreate>,
  ) {
    return this.bills.create(ctx, body);
  }

  @Post('bills/from-purchase-order/:poId')
  @RequirePermissions('finance.bills.manage')
  billFromPo(
    @Ctx() ctx: RequestContext,
    @Param('poId', ParseUUIDPipe) poId: string,
    @Body(zbody(z.object({ supplierInvoiceNo: z.string().trim().min(1).max(100), billDate: day })))
    body: { supplierInvoiceNo: string; billDate?: string | null },
  ) {
    return this.bills.fromPurchaseOrder(ctx, poId, body);
  }

  @Patch('bills/:id')
  @RequirePermissions('finance.bills.manage')
  updateBill(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(billBody)) body: z.infer<typeof billBody>,
  ) {
    return this.bills.update(ctx, id, body);
  }

  @Post('bills/:id/match')
  @RequirePermissions('finance.bills.manage')
  matchBill(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.bills.match(ctx, id);
  }

  @Post('bills/:id/post')
  @RequirePermissions('finance.bills.manage')
  postBill(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ acceptVariance: z.boolean().optional() })))
    body: { acceptVariance?: boolean },
  ) {
    return this.bills.post(ctx, id, body);
  }

  @Post('bills/:id/cancel')
  @RequirePermissions('finance.bills.manage')
  cancelBill(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ reason: text(500) }))) body: { reason?: string | null },
  ) {
    return this.bills.cancel(ctx, id, body.reason);
  }

  // ---- Payments ----------------------------------------------------------

  @Get('payments')
  @RequirePermissions('finance.read')
  listPayments(
    @Ctx() ctx: RequestContext,
    @Query('direction') direction?: string,
    @Query('status') status?: string,
    @Query('partyId') partyId?: string,
    @Query('search') search?: string,
  ) {
    return this.payments.list(ctx, { direction, status, partyId, search });
  }

  @Get('payments/:id')
  @RequirePermissions('finance.read')
  getPayment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.get(ctx, id);
  }

  @Post('payments')
  @RequirePermissions('finance.payments.manage')
  createPayment(
    @Ctx() ctx: RequestContext,
    @Body(zbody(paymentCreate)) body: z.infer<typeof paymentCreate>,
  ) {
    return this.payments.create(ctx, body);
  }

  @Patch('payments/:id')
  @RequirePermissions('finance.payments.manage')
  updatePayment(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(paymentBody)) body: z.infer<typeof paymentBody>,
  ) {
    return this.payments.update(ctx, id, body);
  }

  @Post('payments/:id/submit')
  @RequirePermissions('finance.payments.manage')
  submitPayment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.submit(ctx, id);
  }

  @Post('payments/:id/withdraw')
  @RequirePermissions('finance.payments.manage')
  withdrawPayment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.withdraw(ctx, id);
  }

  @Post('payments/:id/post')
  @RequirePermissions('finance.payments.manage')
  postPayment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payments.post(ctx, id);
  }

  @Put('payments/:id/allocations')
  @RequirePermissions('finance.payments.manage')
  allocate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ allocations: z.array(allocation).min(1).max(200) })))
    body: { allocations: z.infer<typeof allocation>[] },
  ) {
    return this.payments.allocate(ctx, id, body.allocations);
  }

  @Post('payments/:id/cancel')
  @RequirePermissions('finance.payments.manage')
  cancelPayment(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ reason: text(500) }))) body: { reason?: string | null },
  ) {
    return this.payments.cancel(ctx, id, body.reason);
  }

  // ---- Fixed assets ------------------------------------------------------

  @Get('assets')
  @RequirePermissions('finance.read')
  listAssets(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.assets.list(ctx, { status, search });
  }

  @Get('assets/depreciation-runs')
  @RequirePermissions('finance.read')
  depreciationRuns(@Ctx() ctx: RequestContext) {
    return this.assets.runs(ctx);
  }

  @Get('assets/depreciation-preview')
  @RequirePermissions('finance.read')
  depreciationPreview(@Ctx() ctx: RequestContext, @Query('periodEnd') periodEnd: string) {
    return this.assets.preview(ctx, qdate(periodEnd, 'periodEnd'));
  }

  @Post('assets/depreciation-runs')
  @RequirePermissions('finance.assets.manage')
  runDepreciation(
    @Ctx() ctx: RequestContext,
    @Body(zbody(z.object({ periodEnd: date }))) body: { periodEnd: string },
  ) {
    return this.assets.runDepreciation(ctx, body.periodEnd);
  }

  @Get('assets/:id')
  @RequirePermissions('finance.read')
  getAsset(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.assets.get(ctx, id);
  }

  @Post('assets')
  @RequirePermissions('finance.assets.manage')
  createAsset(
    @Ctx() ctx: RequestContext,
    @Body(zbody(assetCreate)) body: z.infer<typeof assetCreate>,
  ) {
    return this.assets.create(ctx, body);
  }

  @Patch('assets/:id')
  @RequirePermissions('finance.assets.manage')
  updateAsset(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(assetBody)) body: z.infer<typeof assetBody>,
  ) {
    return this.assets.update(ctx, id, body);
  }

  @Post('assets/:id/activate')
  @RequirePermissions('finance.assets.manage')
  activateAsset(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          offsetAccountId: uuid.nullable().optional(),
          accumulatedToDate: num(14, 2).nullable().optional(),
        }),
      ),
    )
    body: { offsetAccountId?: string | null; accumulatedToDate?: string | null },
  ) {
    return this.assets.activate(ctx, id, body);
  }

  @Post('assets/:id/dispose')
  @RequirePermissions('finance.assets.manage')
  disposeAsset(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          date,
          proceeds: num(14, 2).nullable().optional(),
          proceedsAccountId: uuid.nullable().optional(),
          notes: text(2000),
        }),
      ),
    )
    body: {
      date: string;
      proceeds?: string | null;
      proceedsAccountId?: string | null;
      notes?: string | null;
    },
  ) {
    return this.assets.dispose(ctx, id, body);
  }

  // ---- VAT ---------------------------------------------------------------

  @Get('vat-returns')
  @RequirePermissions('finance.read')
  vatReturns(@Ctx() ctx: RequestContext) {
    return this.vat.list(ctx);
  }

  @Get('vat-returns/preview')
  @RequirePermissions('finance.read')
  vatPreview(@Ctx() ctx: RequestContext, @Query('start') start: string, @Query('end') end: string) {
    return this.vat.preview(ctx, qdate(start, 'start'), qdate(end, 'end'));
  }

  @Get('vat-returns/:id')
  @RequirePermissions('finance.read')
  vatReturn(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.vat.get(ctx, id);
  }

  @Post('vat-returns')
  @RequirePermissions('finance.vat.manage')
  createVatReturn(
    @Ctx() ctx: RequestContext,
    @Body(zbody(z.object({ periodStart: date, periodEnd: date })))
    body: { periodStart: string; periodEnd: string },
  ) {
    return this.vat.create(ctx, body);
  }

  @Delete('vat-returns/:id')
  @RequirePermissions('finance.vat.manage')
  deleteVatReturn(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.vat.remove(ctx, id);
  }

  @Post('vat-returns/:id/file')
  @RequirePermissions('finance.vat.manage')
  fileVatReturn(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ filingReference: text(100) })))
    body: { filingReference?: string | null },
  ) {
    return this.vat.file(ctx, id, body);
  }
}
