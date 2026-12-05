import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Permission } from '@shashat/shared';
import { DATABASE, Database } from '../../database/database';
import type { OutboundDocumentType } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { DocumentsService } from '../documents/documents.service';
import { InvoicesService } from '../finance/invoices.service';
import { StatementService } from '../finance/statement.service';
import { StockService } from '../inventory/stock.service';
import { EMAIL_SENDER, EmailSender } from '../notifications/email-sender';
import { poRef } from '../procurement/po-pdf';
import { PurchaseOrdersService } from '../procurement/purchase-orders.service';
import { quoteRef } from '../sales/quotation-pdf';
import { QuotationsService } from '../sales/quotations.service';
import { SalesOrdersService } from '../sales/sales-orders.service';

export const OUTBOUND_TYPES = [
  'quotation',
  'sales_order',
  'goods_issue',
  'customer_invoice',
  'purchase_order',
  'customer_statement',
] as const satisfies readonly OutboundDocumentType[];

/** What it takes to read and to email each kind of document. */
const RULES: Record<OutboundDocumentType, { read: Permission; send: Permission; label: string }> = {
  quotation: {
    read: 'sales.quotations.read',
    send: 'sales.quotations.manage',
    label: 'Quotation',
  },
  sales_order: {
    read: 'sales.orders.read',
    send: 'sales.orders.manage',
    label: 'Order Acknowledgement',
  },
  goods_issue: {
    read: 'inventory.stock.read',
    send: 'inventory.movements.manage',
    label: 'Delivery Note',
  },
  customer_invoice: {
    read: 'finance.read',
    send: 'finance.invoices.manage',
    label: 'Tax Invoice',
  },
  purchase_order: {
    read: 'procurement.orders.read',
    send: 'procurement.orders.manage',
    label: 'Purchase Order',
  },
  // G21: the statement of account doubles as the payment reminder.
  customer_statement: {
    read: 'finance.read',
    send: 'finance.invoices.manage',
    label: 'Statement of Account',
  },
};

interface Target {
  number: string;
  /** Who the email goes to by default: the contact first, then the party. */
  to: string[];
  greeting: string;
  subject: string;
  intro: string;
  /** Why the document cannot be emailed yet, if it cannot. */
  blocked: string | null;
}

export interface SendInput {
  documentType: OutboundDocumentType;
  documentId: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
}

/**
 * Emails a customer or supplier document from its record: Quotation, Order
 * Acknowledgement, Delivery Note, Tax Invoice or Purchase Order. The PDF that
 * went out is kept in the document store, every send is logged (sent or
 * failed) and shows on the record's timeline.
 *
 * An approved quotation or PO becomes "sent" / "issued" when it is emailed,
 * exactly as if the Send or Issue button had been used.
 *
 * ASSUMPTION: the email is sent at once (not through the notification
 * outbox), so the user sees a failure straight away and can retry. Replies go
 * to the sender's own mailbox.
 */
@Injectable()
export class OutboundService {
  private readonly logger = new Logger(OutboundService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    private readonly audit: AuditService,
    private readonly documents: DocumentsService,
    private readonly quotations: QuotationsService,
    private readonly orders: SalesOrdersService,
    private readonly stock: StockService,
    private readonly invoices: InvoicesService,
    private readonly purchaseOrders: PurchaseOrdersService,
    private readonly statements: StatementService,
  ) {}

  /** A ready-to-send draft: recipients, subject and message. */
  async draft(ctx: RequestContext, type: OutboundDocumentType, id: string) {
    this.need(ctx, RULES[type].read);
    const t = await this.target(ctx, type, id);
    const company = await this.company(ctx);
    const sender = ctx.user!.displayName ?? '';
    return {
      documentType: type,
      documentId: id,
      documentNumber: t.number,
      label: RULES[type].label,
      to: t.to,
      cc: [] as string[],
      subject: t.subject,
      body: `Dear ${t.greeting},\n\n${t.intro}\n\nPlease let me know if you have any questions.\n\nBest regards,\n${sender}\n${company}`,
      attachmentName: `${t.number}.pdf`,
      blocked: t.blocked,
      canSend: !!ctx.permissions?.has(RULES[type].send),
      history: await this.history(ctx, type, id),
    };
  }

  history(ctx: RequestContext, type: OutboundDocumentType, id: string) {
    this.need(ctx, RULES[type].read);
    return this.db
      .selectFrom('outbound_emails as e')
      .innerJoin('users as u', 'u.id', 'e.sent_by')
      .select([
        'e.id',
        'e.to_addresses',
        'e.cc_addresses',
        'e.subject',
        'e.attachment_name',
        'e.attachment_document_id',
        'e.status',
        'e.error',
        'e.sent_at',
        'u.display_name as sent_by_name',
      ])
      .where('e.company_id', '=', ctx.companyId!)
      .where('e.document_type', '=', type)
      .where('e.document_id', '=', id)
      .orderBy('e.sent_at', 'desc')
      .limit(50)
      .execute();
  }

  async send(ctx: RequestContext, input: SendInput) {
    const type = input.documentType;
    const id = input.documentId;
    this.need(ctx, RULES[type].send);
    const t = await this.target(ctx, type, id);
    if (t.blocked) throw new ConflictException(t.blocked);

    // An approved quotation or PO is released by emailing it.
    if (type === 'quotation') {
      const q = await this.db
        .selectFrom('quotations')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      if (q.status === 'approved') await this.quotations.send(ctx, id);
    }
    if (type === 'purchase_order') {
      const po = await this.db
        .selectFrom('purchase_orders')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      if (po.status === 'approved') await this.purchaseOrders.issue(ctx, id);
    }

    const { buffer, fileName } = await this.pdf(ctx, type, id);
    const stored = await this.documents.upload(
      ctx,
      { originalname: fileName, mimetype: 'application/pdf', size: buffer.length, buffer },
      { entityType: type, entityId: id, category: 'emailed' },
    );
    let error: string | null = null;
    try {
      await this.email.send({
        to: input.to,
        cc: input.cc ?? [],
        replyTo: ctx.user!.email ?? undefined,
        subject: input.subject,
        text: input.body,
        attachments: [{ filename: fileName, content: buffer, contentType: 'application/pdf' }],
      });
    } catch (e) {
      error = (e as Error).message.slice(0, 500) || 'The mail server refused the email';
      this.logger.warn(`Emailing ${type} ${t.number} failed: ${error}`);
    }

    const row = await this.db.transaction().execute(async (trx) => {
      const rec = await trx
        .insertInto('outbound_emails')
        .values({
          company_id: ctx.companyId!,
          document_type: type,
          document_id: id,
          document_number: t.number,
          to_addresses: input.to,
          cc_addresses: input.cc ?? [],
          subject: input.subject,
          body: input.body,
          attachment_name: fileName,
          attachment_document_id: stored.id,
          status: error ? 'failed' : 'sent',
          error,
          sent_by: ctx.user!.id,
        })
        .returning(['id', 'status', 'sent_at'])
        .executeTakeFirstOrThrow();
      if (!error) {
        if (type === 'sales_order')
          await trx
            .updateTable('sales_orders')
            .set({ acknowledged_at: new Date() })
            .where('id', '=', id)
            .where('acknowledged_at', 'is', null)
            .execute();
        await this.audit.record(trx, ctx, {
          action: `${type}.emailed`,
          entityType: type,
          entityId: id,
          after: {
            to: input.to,
            cc: input.cc ?? [],
            document_id: stored.id,
            note: `${RULES[type].label} ${t.number} emailed to ${[...input.to, ...(input.cc ?? [])].join(', ')}`,
          },
        });
      }
      return rec;
    });
    if (error)
      throw new BadGatewayException({
        message: `The email was not sent: ${error}`,
        code: 'email_failed',
        id: row.id,
      });
    return { ...row, documentNumber: t.number, attachmentDocumentId: stored.id };
  }

  // -------------------------------------------------------------------------

  private need(ctx: RequestContext, p: Permission) {
    if (!ctx.permissions?.has(p)) throw new ForbiddenException(`Missing permission: ${p}`);
  }

  private async company(ctx: RequestContext) {
    const c = await this.db
      .selectFrom('companies')
      .select('legal_name')
      .where('id', '=', ctx.companyId!)
      .executeTakeFirstOrThrow();
    return c.legal_name;
  }

  private pdf(ctx: RequestContext, type: OutboundDocumentType, id: string) {
    switch (type) {
      case 'quotation':
        return this.quotations.pdf(ctx, id, 'customer');
      case 'sales_order':
        return this.orders.acknowledgementPdf(ctx, id);
      case 'goods_issue':
        return this.stock.deliveryNotePdf(ctx, id);
      case 'customer_invoice':
        return this.invoices.pdf(ctx, id);
      case 'purchase_order':
        return this.purchaseOrders.pdf(ctx, id);
      case 'customer_statement':
        return this.statements.pdf(ctx, id);
    }
  }

  private async target(
    ctx: RequestContext,
    type: OutboundDocumentType,
    id: string,
  ): Promise<Target> {
    const companyId = ctx.companyId!;
    const emails = (...xs: (string | null | undefined)[]) => [
      ...new Set(xs.filter((x): x is string => !!x && x.includes('@'))),
    ];
    switch (type) {
      case 'quotation': {
        const q = await this.db
          .selectFrom('quotations as q')
          .innerJoin('customers as c', 'c.id', 'q.customer_id')
          .leftJoin('contacts as ct', 'ct.id', 'q.contact_id')
          .select([
            'q.number',
            'q.revision',
            'q.status',
            'q.project_name',
            'c.name as customer',
            'c.email as customer_email',
            'ct.name as contact',
            'ct.email as contact_email',
          ])
          .where('q.id', '=', id)
          .where('q.company_id', '=', companyId)
          .executeTakeFirst();
        if (!q) throw new NotFoundException('Quotation not found');
        const ref = quoteRef(q as never);
        return {
          number: ref,
          to: emails(q.contact_email ?? q.customer_email),
          greeting: q.contact ?? q.customer,
          subject: `Quotation ${ref}${q.project_name ? ` – ${q.project_name}` : ''}`,
          intro: `Please find attached our quotation ${ref}${q.project_name ? ` for ${q.project_name}` : ''}.`,
          blocked: ['approved', 'sent', 'accepted'].includes(q.status)
            ? null
            : 'Only an approved quotation can be emailed to the customer',
        };
      }
      case 'sales_order': {
        const o = await this.db
          .selectFrom('sales_orders as so')
          .innerJoin('customers as c', 'c.id', 'so.customer_id')
          .leftJoin('contacts as ct', 'ct.id', 'so.contact_id')
          .select([
            'so.number',
            'so.status',
            'so.customer_po_number',
            'so.project_name',
            'c.name as customer',
            'c.email as customer_email',
            'ct.name as contact',
            'ct.email as contact_email',
          ])
          .where('so.id', '=', id)
          .where('so.company_id', '=', companyId)
          .executeTakeFirst();
        if (!o) throw new NotFoundException('Sales order not found');
        const po = o.customer_po_number ? ` for your PO ${o.customer_po_number}` : '';
        return {
          number: o.number,
          to: emails(o.contact_email ?? o.customer_email),
          greeting: o.contact ?? o.customer,
          subject: `Order Acknowledgement ${o.number}${o.customer_po_number ? ` – your PO ${o.customer_po_number}` : ''}`,
          intro: `Thank you for your order. Please find attached our Order Acknowledgement ${o.number}${po}${o.project_name ? ` (${o.project_name})` : ''}.`,
          blocked: o.status === 'cancelled' ? 'A cancelled order cannot be acknowledged' : null,
        };
      }
      case 'goods_issue': {
        const g = await this.db
          .selectFrom('goods_issues as g')
          .leftJoin('sales_orders as so', 'so.id', 'g.sales_order_id')
          .leftJoin('customers as c', 'c.id', 'so.customer_id')
          .leftJoin('contacts as ct', 'ct.id', 'so.contact_id')
          .select([
            'g.number',
            'so.number as order_number',
            'so.customer_po_number',
            'c.name as customer',
            'c.email as customer_email',
            'ct.name as contact',
            'ct.email as contact_email',
          ])
          .where('g.id', '=', id)
          .where('g.company_id', '=', companyId)
          .executeTakeFirst();
        if (!g) throw new NotFoundException('Goods issue not found');
        return {
          number: g.number,
          to: emails(g.contact_email ?? g.customer_email),
          greeting: g.contact ?? g.customer ?? 'Sir or Madam',
          subject: `Delivery Note ${g.number}${g.customer_po_number ? ` – your PO ${g.customer_po_number}` : ''}`,
          intro: `Please find attached Delivery Note ${g.number}${g.order_number ? ` for our order ${g.order_number}` : ''}.`,
          blocked: g.order_number
            ? null
            : 'Only a delivery against a sales order goes to a customer',
        };
      }
      case 'customer_invoice': {
        const i = await this.db
          .selectFrom('customer_invoices as i')
          .innerJoin('customers as c', 'c.id', 'i.customer_id')
          .leftJoin('sales_orders as so', 'so.id', 'i.sales_order_id')
          .leftJoin('contacts as ct', 'ct.id', 'so.contact_id')
          .select([
            'i.number',
            'i.kind',
            'i.status',
            'i.total',
            'i.currency',
            'i.due_date',
            'i.customer_reference',
            'c.name as customer',
            'c.email as customer_email',
            'ct.name as contact',
            'ct.email as contact_email',
          ])
          .where('i.id', '=', id)
          .where('i.company_id', '=', companyId)
          .executeTakeFirst();
        if (!i) throw new NotFoundException('Invoice not found');
        const label = i.kind === 'credit_note' ? 'Tax Credit Note' : 'Tax Invoice';
        const posted = ['posted', 'partially_paid', 'paid'].includes(i.status);
        const number = i.number ?? 'draft';
        const total = Number(i.total).toLocaleString('en-US', { minimumFractionDigits: 2 });
        return {
          number,
          // Invoices go to the customer's accounts address first.
          to: emails(i.customer_email ?? i.contact_email),
          greeting: i.customer,
          subject: `${label} ${number}${i.customer_reference ? ` – your ref ${i.customer_reference}` : ''}`,
          intro:
            `Please find attached our ${label} ${number} for ${i.currency} ${total}` +
            (i.kind === 'invoice' && i.due_date ? `, due on ${i.due_date}.` : '.'),
          blocked: posted ? null : `Only a posted ${label.toLowerCase()} can be emailed`,
        };
      }
      case 'customer_statement': {
        const st = await this.statements.statement(ctx, id);
        const c = st.customer;
        const f = (v: string) => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2 });
        const overdue = Number(st.overdue) > 0;
        return {
          number: c.code,
          to: emails(c.email),
          greeting: c.name,
          subject: overdue
            ? `Payment reminder – ${st.currency} ${f(st.overdue)} overdue`
            : `Statement of account as of ${st.to}`,
          intro: overdue
            ? `Please find attached your statement of account. According to our records ${st.currency} ${f(st.overdue)} is overdue (balance ${st.currency} ${f(st.closing_balance)}). We would be grateful for your payment, or a note of any item you dispute.`
            : `Please find attached your statement of account as of ${st.to}, showing a balance of ${st.currency} ${f(st.closing_balance)}.`,
          blocked: st.lines.length ? null : "There is nothing on this customer's account yet",
        };
      }
      case 'purchase_order': {
        const po = await this.db
          .selectFrom('purchase_orders as po')
          .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
          .select([
            'po.number',
            'po.revision',
            'po.status',
            's.name as supplier',
            's.email as supplier_email',
            's.contact_name',
            's.contact_email',
          ])
          .where('po.id', '=', id)
          .where('po.company_id', '=', companyId)
          .executeTakeFirst();
        if (!po) throw new NotFoundException('Purchase order not found');
        const ref = poRef(po);
        return {
          number: ref,
          to: emails(po.contact_email ?? po.supplier_email),
          greeting: po.contact_name ?? po.supplier,
          subject: `Purchase Order ${ref}`,
          intro: `Please find attached our Purchase Order ${ref}. Kindly confirm receipt, price and delivery date, and quote our PO number on your delivery note and invoice.`,
          blocked: ['approved', 'issued', 'partially_received', 'received'].includes(po.status)
            ? null
            : 'Only an approved purchase order can be sent to the supplier',
        };
      }
    }
  }
}
