import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { BillStatus, DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { likePattern } from '../../common/columns';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { PurchaseOrdersService } from '../procurement/purchase-orders.service';
import { fxToBase } from '../procurement/suppliers.service';
import { ProjectsService } from '../projects/projects.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { addDays } from './invoices.service';
import { PostingService, type PostingLine } from './posting.service';
import { lineAmounts, toBase } from './settlement';

export interface BillLineInput {
  description?: string | null;
  purchaseOrderLineId?: string | null;
  quantity: string;
  unitPrice: string;
  taxCodeId?: string | null;
  accountId?: string | null;
  projectId?: string | null;
  wbsId?: string | null;
}

export interface BillInput {
  supplierId?: string;
  supplierInvoiceNo?: string;
  purchaseOrderId?: string | null;
  projectId?: string | null;
  billDate?: string | null;
  dueDate?: string | null;
  currency?: string;
  fxRate?: string | null;
  notes?: string | null;
  lines?: BillLineInput[];
}

type Bill = Awaited<ReturnType<BillsService['lock']>>;
export interface MatchIssue {
  line_no: number;
  issue: string;
}

/**
 * Supplier bills (accounts payable) with three-way match.
 *
 * A bill line against a PO line may not bill more than has been received
 * and not yet billed, and its price (in AED) may differ from the PO price
 * only within the tolerance in Finance settings; beyond that the bill is
 * held until a finance manager accepts the variance. Posting clears goods
 * received not invoiced at the PO price and puts any difference to price
 * variance; lines without a PO go to their expense, asset or accrual
 * account (a freight forwarder's invoice clears the landed-cost accrual).
 * Reverse-charge and import VAT is self-assessed (input and output).
 */
@Injectable()
export class BillsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly posting: PostingService,
    private readonly orders: PurchaseOrdersService,
    private readonly projects: ProjectsService,
    private readonly salesSettings: SalesSettingsService,
  ) {}

  list(
    ctx: RequestContext,
    f: {
      status?: string;
      supplierId?: string;
      search?: string;
      open?: boolean;
      purchaseOrderId?: string;
    },
  ) {
    let q = this.db
      .selectFrom('vendor_bills as b')
      .innerJoin('suppliers as s', 's.id', 'b.supplier_id')
      .leftJoin('purchase_orders as po', 'po.id', 'b.purchase_order_id')
      .selectAll('b')
      .select(['s.name as supplier_name', 's.code as supplier_code', 'po.number as po_number'])
      .where('b.company_id', '=', ctx.companyId!)
      .orderBy('b.bill_date', 'desc')
      .orderBy('b.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('b.status', '=', f.status as BillStatus);
    if (f.supplierId) q = q.where('b.supplier_id', '=', f.supplierId);
    if (f.purchaseOrderId) q = q.where('b.purchase_order_id', '=', f.purchaseOrderId);
    if (f.open) q = q.where('b.status', 'in', ['posted', 'partially_paid']);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('b.number', 'ilike', like),
          eb('b.supplier_invoice_no', 'ilike', like),
          eb('s.name', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const b = await this.db
      .selectFrom('vendor_bills as b')
      .innerJoin('suppliers as s', 's.id', 'b.supplier_id')
      .leftJoin('purchase_orders as po', 'po.id', 'b.purchase_order_id')
      .leftJoin('projects as p', 'p.id', 'b.project_id')
      .leftJoin('journals as j', 'j.id', 'b.journal_id')
      .selectAll('b')
      .select([
        's.name as supplier_name',
        's.code as supplier_code',
        'po.number as po_number',
        'p.code as project_code',
        'j.number as journal_number',
      ])
      .where('b.id', '=', id)
      .where('b.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!b) throw new NotFoundException('Bill not found');
    const lines = await this.db
      .selectFrom('vendor_bill_lines as l')
      .innerJoin('tax_codes as t', 't.id', 'l.tax_code_id')
      .leftJoin('accounts as a', 'a.id', 'l.account_id')
      .leftJoin('purchase_order_lines as pol', 'pol.id', 'l.purchase_order_line_id')
      .leftJoin('purchase_orders as po', 'po.id', 'pol.purchase_order_id')
      .leftJoin('projects as p', 'p.id', 'l.project_id')
      .leftJoin('project_wbs as w', 'w.id', 'l.wbs_id')
      .selectAll('l')
      .select([
        't.code as tax_code',
        't.rate as vat_rate',
        't.kind as tax_kind',
        'a.code as account_code',
        'a.name as account_name',
        'po.number as po_number',
        'pol.line_no as po_line_no',
        'pol.unit_price as po_unit_price',
        'pol.quantity as po_quantity',
        'pol.received_qty as po_received_qty',
        'pol.billed_qty as po_billed_qty',
        'p.code as project_code',
        'w.code as wbs_code',
      ])
      .where('l.bill_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const payments = await this.db
      .selectFrom('payment_allocations as pa')
      .innerJoin('payments as pay', 'pay.id', 'pa.payment_id')
      .select([
        'pa.id',
        'pa.amount',
        'pay.id as payment_id',
        'pay.number as payment_number',
        'pay.payment_date',
        'pay.status as payment_status',
      ])
      .where('pa.bill_id', '=', id)
      .execute();
    return { ...b, balance: new Decimal(b.total).minus(b.amount_paid).toFixed(2), lines, payments };
  }

  async create(
    ctx: RequestContext,
    input: BillInput & { supplierId: string; supplierInvoiceNo: string },
  ) {
    const id = await this.db.transaction().execute((trx) => this.createIn(trx, ctx, input));
    return this.get(ctx, id);
  }

  /** Draft bill for what has been received on a PO and not yet billed. */
  async fromPurchaseOrder(
    ctx: RequestContext,
    poId: string,
    input: { supplierInvoiceNo: string; billDate?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const po = await trx
        .selectFrom('purchase_orders')
        .selectAll()
        .where('id', '=', poId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!po) throw new NotFoundException('Purchase order not found');
      const lines = await trx
        .selectFrom('purchase_order_lines')
        .selectAll()
        .where('purchase_order_id', '=', poId)
        .orderBy('line_no')
        .execute();
      const open = lines
        .map((l) => ({ l, qty: new Decimal(l.received_qty).minus(l.billed_qty) }))
        .filter((x) => x.qty.gt(0));
      if (!open.length)
        throw new UnprocessableEntityException(
          'Nothing received on this PO is waiting to be billed',
        );
      const projectId = await this.posting.projectFor(trx, companyId, {
        projectReference: po.project_reference,
        salesOrderId: po.sales_order_id,
      });
      const tax = await this.posting.taxCode(
        trx,
        companyId,
        new Decimal(po.vat_rate).gt(0) ? 'SR-P' : 'ZR-P',
      );
      return this.createIn(trx, ctx, {
        supplierId: po.supplier_id,
        supplierInvoiceNo: input.supplierInvoiceNo,
        billDate: input.billDate,
        purchaseOrderId: po.id,
        projectId,
        currency: po.currency,
        fxRate: po.fx_rate,
        lines: open.map(({ l, qty }) => ({
          description: l.description,
          purchaseOrderLineId: l.id,
          quantity: qty.toString(),
          unitPrice: l.unit_price,
          taxCodeId: tax.id,
        })),
      });
    });
    return this.get(ctx, id);
  }

  private async createIn(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: BillInput & { supplierId: string; supplierInvoiceNo: string },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(trx, companyId);
    const supplier = await trx
      .selectFrom('suppliers')
      .select(['id', 'name', 'currency', 'status'])
      .where('id', '=', input.supplierId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!supplier) throw new UnprocessableEntityException('Unknown supplier');
    await this.assertNotDuplicate(trx, companyId, supplier.id, input.supplierInvoiceNo);
    if (input.projectId) await this.projects.assertOpenProject(trx, companyId, input.projectId);
    const currency = input.currency ?? supplier.currency;
    const fx =
      input.fxRate ??
      (
        await fxToBase(this.salesSettings, trx, companyId, currency, input.billDate ?? undefined)
      ).toString();
    const number = await this.sequences.next(trx, companyId, 'vendor_bill');
    const row = await trx
      .insertInto('vendor_bills')
      .values({
        company_id: companyId,
        number,
        supplier_id: supplier.id,
        supplier_invoice_no: input.supplierInvoiceNo,
        purchase_order_id: input.purchaseOrderId ?? null,
        project_id: input.projectId ?? null,
        ...(input.billDate && { bill_date: input.billDate }),
        due_date: input.dueDate ?? null,
        currency,
        fx_rate: fx,
        notes: input.notes ?? null,
        created_by: ctx.user!.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const bill = await this.lock(trx, companyId, row.id);
    await this.writeLines(trx, bill, input.lines ?? []);
    await this.audit.record(trx, ctx, {
      action: 'vendor_bill.created',
      entityType: 'vendor_bill',
      entityId: row.id,
      after: { number, supplier: supplier.name, supplier_invoice_no: input.supplierInvoiceNo },
    });
    return row.id;
  }

  async update(ctx: RequestContext, id: string, input: BillInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const b = await this.lock(trx, companyId, id);
      if (b.status !== 'draft')
        throw new ConflictException(`A ${b.status.replace('_', ' ')} bill cannot be edited`);
      if (input.supplierInvoiceNo && input.supplierInvoiceNo !== b.supplier_invoice_no)
        await this.assertNotDuplicate(
          trx,
          companyId,
          input.supplierId ?? b.supplier_id,
          input.supplierInvoiceNo,
          id,
        );
      if (input.projectId) await this.projects.assertOpenProject(trx, companyId, input.projectId);
      const set = {
        ...(input.supplierId !== undefined && { supplier_id: input.supplierId }),
        ...(input.supplierInvoiceNo !== undefined && {
          supplier_invoice_no: input.supplierInvoiceNo,
        }),
        ...(input.projectId !== undefined && { project_id: input.projectId }),
        ...(input.billDate && { bill_date: input.billDate }),
        ...(input.dueDate !== undefined && { due_date: input.dueDate }),
        ...(input.currency !== undefined && { currency: input.currency }),
        ...(input.fxRate && { fx_rate: input.fxRate }),
        ...(input.notes !== undefined && { notes: input.notes }),
        updated_at: new Date(),
      };
      await trx.updateTable('vendor_bills').set(set).where('id', '=', id).execute();
      const current = await this.lock(trx, companyId, id);
      if (input.lines) await this.writeLines(trx, current, input.lines);
      else await this.recalc(trx, current);
      await this.audit.record(trx, ctx, {
        action: 'vendor_bill.updated',
        entityType: 'vendor_bill',
        entityId: id,
        after: { ...set, updated_at: undefined, lines: input.lines?.length },
      });
    });
    return this.get(ctx, id);
  }

  /** Run the three-way match without posting. */
  async match(ctx: RequestContext, id: string) {
    const b = await this.lock(this.db, ctx.companyId!, id);
    return { issues: await this.matchIssues(this.db, b) };
  }

  async post(ctx: RequestContext, id: string, opts: { acceptVariance?: boolean } = {}) {
    const companyId = ctx.companyId!;
    if (opts.acceptVariance && !ctx.permissions?.has('finance.settings.manage'))
      throw new ForbiddenException('Only a finance manager can accept a price variance');
    const result = await this.db.transaction().execute(async (trx) => {
      const b = await this.lock(trx, companyId, id);
      if (b.status !== 'draft')
        throw new ConflictException(`This bill is ${b.status.replace('_', ' ')}`);
      const lines = await this.lines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line first');
      const issues = await this.matchIssues(trx, b);
      const blocking = issues.filter((i) => !(opts.acceptVariance && i.issue.startsWith('Price')));
      if (blocking.length) return { issues };
      const supplier = await trx
        .selectFrom('suppliers')
        .select(['id', 'name'])
        .where('id', '=', b.supplier_id)
        .executeTakeFirstOrThrow();
      const settings = await this.posting.settings(trx, companyId);
      const fx = new Decimal(b.fx_rate);
      const pols = new Map(
        (
          await this.orders.linesForBilling(
            trx,
            companyId,
            lines.map((l) => l.purchase_order_line_id).filter((x): x is string => !!x),
          )
        ).map((l) => [l.id, l]),
      );
      const gl: PostingLine[] = [];
      let payable = new Decimal(0);
      for (const l of lines) {
        const tax = await this.posting.taxCode(trx, companyId, l.tax_code_id);
        const net = toBase(l.line_total, fx);
        const charged = toBase(l.vat_amount, fx);
        payable = payable.plus(net).plus(charged);
        const common = {
          description: l.description,
          currency: b.currency,
          fxRate: fx,
          taxCodeId: tax.id,
        };
        if (l.purchase_order_line_id) {
          const pol = pols.get(l.purchase_order_line_id)!;
          const grni = toBase(new Decimal(l.quantity).times(pol.unit_price), pol.fx_rate);
          const projectId = await this.posting.projectFor(trx, companyId, {
            projectReference: pol.project_reference,
            salesOrderId: pol.sales_order_id,
          });
          gl.push({
            account: { key: 'grni' },
            debit: grni,
            ...common,
            amountCurrency: l.line_total,
          });
          if (!net.minus(grni).isZero())
            gl.push({
              account: { key: 'price_variance' },
              debit: net.minus(grni),
              description: `Price variance ${pol.po_number}/${pol.line_no}`,
              projectId,
              costCategory: projectId ? 'materials' : null,
            });
          await this.orders.applyBilled(trx, pol.id, new Decimal(l.quantity));
        } else {
          gl.push({
            account: l.account_id!,
            debit: net,
            ...common,
            amountCurrency: l.line_total,
            projectId: l.project_id ?? b.project_id,
            wbsId: l.wbs_id,
            costCategory: (l.project_id ?? b.project_id) ? 'subcontract' : null,
          });
        }
        if (!charged.isZero())
          gl.push({
            account: { key: 'vat_input' },
            debit: charged,
            ...common,
            description: `VAT: ${l.description}`.slice(0, 300),
            isTax: true,
            amountCurrency: l.vat_amount,
          });
        if (['reverse_charge', 'import'].includes(tax.kind)) {
          const self = net.times(tax.rate).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          if (self.gt(0)) {
            gl.push({
              account: { key: 'vat_input' },
              debit: self,
              taxCodeId: tax.id,
              isTax: true,
              description: `Reverse charge VAT: ${l.description}`.slice(0, 300),
            });
            gl.push({
              account: { key: 'vat_output' },
              credit: self,
              taxCodeId: tax.id,
              isTax: true,
              description: `Reverse charge VAT: ${l.description}`.slice(0, 300),
            });
          }
        }
      }
      gl.push({
        account: { key: 'payable' },
        credit: payable,
        description: `${supplier.name}: ${b.supplier_invoice_no}`,
        partyType: 'supplier',
        partyId: supplier.id,
        currency: b.currency,
        amountCurrency: b.total,
        fxRate: fx,
      });
      const journal = await this.posting.post(trx, ctx, {
        date: b.bill_date,
        sourceType: 'vendor_bill',
        sourceId: id,
        sourceNumber: b.number,
        description: `Bill ${b.number}: ${supplier.name} ${b.supplier_invoice_no}`,
        reference: b.supplier_invoice_no,
        lines: gl,
      });
      await trx
        .updateTable('vendor_bills')
        .set({
          status: 'posted',
          due_date: b.due_date ?? addDays(b.bill_date, settings.supplier_terms_days),
          total_base: payable.toFixed(2),
          match_issues: JSON.stringify(issues),
          journal_id: journal?.id ?? null,
          posted_at: new Date(),
          posted_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'vendor_bill.posted',
        entityType: 'vendor_bill',
        entityId: id,
        after: {
          total: b.total,
          total_base: payable.toFixed(2),
          journal: journal?.number,
          accepted_issues: issues,
        },
      });
      await emitEvent(trx, {
        companyId,
        type: 'vendor_bill.posted',
        aggregateType: 'vendor_bill',
        aggregateId: id,
        payload: {
          number: b.number,
          supplier_id: b.supplier_id,
          total: b.total,
          currency: b.currency,
        },
      });
      return { issues: [] as MatchIssue[] };
    });
    if (result.issues.length) {
      await this.db
        .updateTable('vendor_bills')
        .set({ match_issues: JSON.stringify(result.issues) })
        .where('id', '=', id)
        .execute();
      throw new UnprocessableEntityException({
        message: `The bill does not match the purchase order: ${result.issues.map((i) => `line ${i.line_no}: ${i.issue}`).join('; ')}`,
        issues: result.issues.map((i) => ({ path: `lines.${i.line_no}`, message: i.issue })),
      });
    }
    return this.get(ctx, id);
  }

  /** Cancel a draft, or void a posted bill that nothing has been paid on (reverses its journal). */
  async cancel(ctx: RequestContext, id: string, reason?: string | null) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const b = await this.lock(trx, companyId, id);
      if (b.status === 'cancelled') throw new ConflictException('The bill is already cancelled');
      if (['partially_paid', 'paid'].includes(b.status))
        throw new ConflictException('Payments are allocated to this bill');
      const pending = await trx
        .selectFrom('payment_allocations as pa')
        .innerJoin('payments as p', 'p.id', 'pa.payment_id')
        .select('p.number')
        .where('pa.bill_id', '=', id)
        .where('p.status', 'not in', ['cancelled', 'rejected'])
        .executeTakeFirst();
      if (pending)
        throw new ConflictException(`Payment ${pending.number} is planned for this bill`);
      if (b.status === 'posted') {
        if (b.journal_id)
          await this.posting.reverse(trx, ctx, b.journal_id, { reason: reason ?? 'Bill voided' });
        for (const l of await this.lines(trx, id))
          if (l.purchase_order_line_id)
            await this.orders.applyBilled(
              trx,
              l.purchase_order_line_id,
              new Decimal(l.quantity).neg(),
            );
      }
      await trx
        .updateTable('vendor_bills')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: b.status === 'posted' ? 'vendor_bill.voided' : 'vendor_bill.cancelled',
        entityType: 'vendor_bill',
        entityId: id,
        before: { status: b.status },
        after: { reason: reason ?? null },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------

  private async matchIssues(executor: Kysely<DB>, b: Bill): Promise<MatchIssue[]> {
    const lines = await this.lines(executor, b.id);
    const settings = await this.posting.settings(executor, b.company_id);
    const tolerance = new Decimal(settings.price_tolerance_pct);
    const pols = await this.orders.linesForBilling(
      executor,
      b.company_id,
      lines.map((l) => l.purchase_order_line_id).filter((x): x is string => !!x),
    );
    const issues: MatchIssue[] = [];
    const billedHere = new Map<string, Decimal>();
    for (const l of lines) {
      if (!l.purchase_order_line_id) continue;
      const pol = pols.find((p) => p.id === l.purchase_order_line_id);
      if (!pol) {
        issues.push({ line_no: l.line_no, issue: 'The PO line no longer exists' });
        continue;
      }
      if (pol.supplier_id !== b.supplier_id)
        issues.push({ line_no: l.line_no, issue: `${pol.po_number} is for another supplier` });
      const sum = (billedHere.get(pol.id) ?? new Decimal(0)).plus(l.quantity);
      billedHere.set(pol.id, sum);
      const billable = new Decimal(pol.received_qty).minus(pol.billed_qty);
      if (sum.gt(billable))
        issues.push({
          line_no: l.line_no,
          issue: `Quantity: ${sum} billed but only ${billable} received and not yet billed on ${pol.po_number} line ${pol.line_no}`,
        });
      const poPrice = new Decimal(pol.unit_price).times(pol.fx_rate);
      const billPrice = new Decimal(l.unit_price).times(b.fx_rate);
      if (poPrice.gt(0)) {
        const diff = billPrice.minus(poPrice).div(poPrice).times(100);
        if (diff.abs().gt(tolerance))
          issues.push({
            line_no: l.line_no,
            issue: `Price ${diff.gt(0) ? 'above' : 'below'} the PO by ${diff.abs().toFixed(2)}% (tolerance ${tolerance.toString()}%)`,
          });
      }
    }
    return issues;
  }

  private async assertNotDuplicate(
    executor: Kysely<DB>,
    companyId: string,
    supplierId: string,
    invoiceNo: string,
    exceptId?: string,
  ) {
    const dup = await executor
      .selectFrom('vendor_bills')
      .select('number')
      .where('company_id', '=', companyId)
      .where('supplier_id', '=', supplierId)
      .where((eb) => eb(eb.fn('lower', ['supplier_invoice_no']), '=', invoiceNo.toLowerCase()))
      .where('status', '!=', 'cancelled')
      .$if(!!exceptId, (q) => q.where('id', '!=', exceptId!))
      .executeTakeFirst();
    if (dup)
      throw new ConflictException(
        `Supplier invoice ${invoiceNo} is already entered as ${dup.number}`,
      );
  }

  private lines(executor: Kysely<DB>, billId: string) {
    return executor
      .selectFrom('vendor_bill_lines')
      .selectAll()
      .where('bill_id', '=', billId)
      .orderBy('line_no')
      .execute();
  }

  private async writeLines(trx: Kysely<DB>, b: Bill, lines: BillLineInput[]) {
    const companyId = b.company_id;
    const defaultTax = await this.posting.taxCode(trx, companyId, 'SR-P');
    const pols = new Map(
      (
        await this.orders.linesForBilling(
          trx,
          companyId,
          lines.map((l) => l.purchaseOrderLineId).filter((x): x is string => !!x),
        )
      ).map((p) => [p.id, p]),
    );
    const prepared = [];
    for (const [i, l] of lines.entries()) {
      const tax = l.taxCodeId
        ? await this.posting.taxCode(trx, companyId, l.taxCodeId)
        : defaultTax;
      if (tax.direction !== 'input')
        throw new UnprocessableEntityException(`Line ${i + 1}: ${tax.code} is a sales tax code`);
      let description = l.description ?? null;
      if (l.purchaseOrderLineId) {
        const pol = pols.get(l.purchaseOrderLineId);
        if (!pol) throw new UnprocessableEntityException(`Line ${i + 1}: unknown PO line`);
        if (pol.supplier_id !== b.supplier_id)
          throw new UnprocessableEntityException(
            `Line ${i + 1}: ${pol.po_number} is for another supplier`,
          );
        if (pol.currency !== b.currency)
          throw new UnprocessableEntityException(
            `Line ${i + 1}: ${pol.po_number} is in ${pol.currency}, the bill in ${b.currency}`,
          );
        description = description ?? `${pol.po_number}/${pol.line_no}: ${pol.description}`;
      } else {
        if (!l.accountId)
          throw new UnprocessableEntityException(`Line ${i + 1}: choose an account or a PO line`);
        const acc = await trx
          .selectFrom('accounts')
          .select(['code', 'is_postable', 'is_active', 'subtype'])
          .where('id', '=', l.accountId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!acc || !acc.is_postable || !acc.is_active)
          throw new UnprocessableEntityException(
            `Line ${i + 1}: the account does not accept postings`,
          );
        if (['receivable', 'payable', 'bank'].includes(acc.subtype))
          throw new UnprocessableEntityException(
            `Line ${i + 1}: account ${acc.code} cannot be used on a bill`,
          );
        if (!description)
          throw new UnprocessableEntityException(`Line ${i + 1}: add a description`);
      }
      const projectId = l.projectId ?? null;
      if (projectId) await this.projects.assertOpenProject(trx, companyId, projectId);
      if (l.wbsId) {
        const p = projectId ?? b.project_id;
        if (!p)
          throw new UnprocessableEntityException(`Line ${i + 1}: a WBS element needs its project`);
        await this.projects.assertWbs(trx, p, l.wbsId);
      }
      // Reverse-charge and import VAT is not charged by the supplier.
      const charged = ['reverse_charge', 'import'].includes(tax.kind) ? '0' : tax.rate;
      const { net, vat } = lineAmounts(l.quantity, l.unitPrice, charged);
      prepared.push({
        bill_id: b.id,
        line_no: (i + 1) * 10,
        description: description!,
        purchase_order_line_id: l.purchaseOrderLineId ?? null,
        quantity: l.quantity,
        unit_price: l.unitPrice,
        line_total: net.toFixed(2),
        tax_code_id: tax.id,
        vat_amount: vat.toFixed(2),
        account_id: l.purchaseOrderLineId ? null : l.accountId!,
        project_id: projectId,
        wbs_id: l.wbsId ?? null,
      });
    }
    await trx.deleteFrom('vendor_bill_lines').where('bill_id', '=', b.id).execute();
    if (prepared.length) await trx.insertInto('vendor_bill_lines').values(prepared).execute();
    await this.recalc(trx, b);
  }

  private async recalc(trx: Kysely<DB>, b: Bill) {
    const lines = await this.lines(trx, b.id);
    const subtotal = lines.reduce((s, l) => s.plus(l.line_total), new Decimal(0));
    const vat = lines.reduce((s, l) => s.plus(l.vat_amount), new Decimal(0));
    const total = subtotal.plus(vat);
    await trx
      .updateTable('vendor_bills')
      .set({
        subtotal: subtotal.toFixed(2),
        vat_amount: vat.toFixed(2),
        total: total.toFixed(2),
        total_base: toBase(total, b.fx_rate).toFixed(2),
        updated_at: new Date(),
      })
      .where('id', '=', b.id)
      .execute();
  }

  async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const b = await executor
      .selectFrom('vendor_bills')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!b) throw new NotFoundException('Bill not found');
    return b;
  }
}
