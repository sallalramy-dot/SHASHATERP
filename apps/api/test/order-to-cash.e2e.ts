import { sql } from 'kysely';
import { EMAIL_SENDER, type EmailMessage } from '../src/modules/notifications/email-sender';
import { as, createUser, setup, teardown, TestContext, REVIEW_OK, bidDecided } from './helpers';

/**
 * The golden path: one job from inquiry to cash through the real services,
 * with no shortcuts into the database. Quotation → approval → emailed to the
 * customer → customer PO converts it to a sales order → Order
 * Acknowledgement emailed → project → shortage requisitioned → PO approved
 * and emailed to the supplier → goods received → delivered with a Delivery
 * Note, emailed and signed → tax invoice posted and emailed → customer pays →
 * order completed. Every document the customer or supplier sees is a PDF
 * that went out by email and is kept with its record.
 */
describe('order to cash (e2e)', () => {
  let t: TestContext;
  const ADMIN = 'admin@test.local';
  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const MGR = 'manager@test.local';
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const PROC = 'procurement@test.local';
  const BUYER = 'buyer@test.local';
  const WHM = 'warehouse@test.local';
  const STORES = 'stores@test.local';
  const FIN = 'finance@test.local';
  const ACC = 'accountant@test.local';
  const PM = 'pm@test.local';
  const TRS = 'treasury@test.local';
  const APPROVERS = [MGR, OPS, CEO, PROC, FIN, WHM];

  let today: string;
  let sent: EmailMessage[];
  let failNext: string | null = null;
  let warehouseId: string;
  const loc: Record<string, string> = {};
  let moduleId: string;
  let customerId: string;
  let contactId: string;
  let supplierId: string;
  let quotationId: string;
  let soId: string;
  let prId: string;
  let poId: string;
  let giId: string;
  let invoiceId: string;
  let projectId: string;

  /** Approve every pending step of a document, whoever it is waiting on. */
  const approveAll = async (documentId: string) => {
    for (let round = 0; round < 6; round++) {
      let progressed = false;
      for (const who of APPROVERS) {
        const api = await as(t, who);
        const inbox = await api.get('/approvals/inbox').expect(200);
        const req = inbox.body.find((r: { document_id: string }) => r.document_id === documentId);
        if (!req) continue;
        await api.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
        progressed = true;
      }
      if (!progressed) return;
    }
  };

  const pdfOk = (res: { headers: Record<string, string>; body: Buffer }) => {
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
  };
  /** Pages in a PDFKit file (page objects are never compressed). */
  const pages = (pdf: Buffer) =>
    (pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;
  /** supertest leaves binary bodies alone only with a parser. */
  const binary = (res: NodeJS.ReadableStream, cb: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  beforeAll(async () => {
    t = await setup();
    const opsId = await createUser(t, OPS, ['ops_director']);
    const ceoId = await createUser(t, CEO, ['ceo'], { group: true });
    const mgrId = await createUser(t, MGR, ['manager'], { managerId: opsId });
    await createUser(t, SALES, ['sales_engineer'], { managerId: mgrId });
    await createUser(t, EST, ['estimator'], { managerId: mgrId });
    const procId = await createUser(t, PROC, ['procurement_manager'], { managerId: opsId });
    await createUser(t, BUYER, ['buyer'], { managerId: procId });
    const whmId = await createUser(t, WHM, ['warehouse_manager'], { managerId: opsId });
    await createUser(t, STORES, ['storekeeper'], { managerId: whmId });
    const finId = await createUser(t, FIN, ['finance_manager'], { managerId: ceoId });
    await createUser(t, ACC, ['accountant'], { managerId: finId });
    await createUser(t, PM, ['project_manager'], { managerId: opsId });
    await createUser(t, TRS, ['treasury'], { managerId: finId });

    // Capture outgoing email instead of sending it.
    sent = [];
    const sender = t.app.get(EMAIL_SENDER) as { send: (m: EmailMessage) => Promise<void> };
    jest.spyOn(sender, 'send').mockImplementation(async (m) => {
      if (failNext) {
        const msg = failNext;
        failNext = null;
        throw new Error(msg);
      }
      sent.push(m);
    });

    const r = await sql<{
      d: string;
    }>`SELECT (now() AT TIME ZONE 'Asia/Dubai')::date::text AS d`.execute(t.db);
    today = r.rows[0].d;

    const admin = await as(t, ADMIN);
    const whs = await admin.get('/warehouses').expect(200);
    warehouseId = whs.body[0].id;
    const wh = await admin.get(`/warehouses/${warehouseId}`).expect(200);
    for (const l of wh.body.locations) loc[l.code] = l.id;
    moduleId = (
      await admin
        .post('/products')
        .send({
          sku: 'LED-MOD-P1.8',
          name: 'LED module P1.8',
          kind: 'component',
          purchasePrice: '400',
          costCurrency: 'AED',
          brand: 'Acme',
          mpn: 'LED-MOD-P1.8',
        })
        .expect(201)
    ).body.id;

    const buyer = await as(t, BUYER);
    supplierId = (
      await buyer
        .post('/suppliers')
        .send({
          name: 'Panel Supplies Trading',
          currency: 'AED',
          email: 'orders@panel-supplies.example',
          vatTrn: '100000000000003',
        })
        .expect(201)
    ).body.id;
    await (await as(t, FIN)).post(`/suppliers/${supplierId}/approve`).send({}).expect(200);
    await buyer
      .put(`/suppliers/${supplierId}/items`)
      .send({ productId: moduleId, unitPrice: '400', isPreferred: true })
      .expect(200);
  });
  afterAll(() => teardown(t));

  it('quotes the customer and gets the quotation approved', async () => {
    const sales = await as(t, SALES);
    const c = await sales
      .post('/customers')
      .send({
        name: 'Harbour Events LLC',
        email: 'accounts@harbour-events.example',
        billingAddress: { line1: 'Marina Walk', city: 'Abu Dhabi' },
        vatTrn: '100000000000011',
      })
      .expect(201);
    customerId = c.body.id;
    contactId = (
      await sales
        .post(`/customers/${customerId}/contacts`)
        .send({ name: 'Mona Saleh', email: 'mona@harbour-events.example', isPrimary: true })
        .expect(201)
    ).body.id;

    const est = await as(t, EST);
    const line = (extra: object) => ({
      productId: moduleId,
      model: 'LED-MOD-P1.8',
      description: 'LED module P1.8, indoor',
      unitCost: '400',
      costCurrency: 'AED',
      supplierDiscountPct: '0',
      shippingPct: '0',
      marginPct: '50',
      ...extra,
    });
    const q = await est
      .post('/quotations')
      .send({
        customerId,
        contactId,
        projectName: 'Harbour Events – lobby screen',
        options: [
          {
            name: 'Option 1',
            sections: [
              {
                title: 'Lobby LED screen',
                lines: [line({ quantity: '4' }), line({ quantity: '1', printMode: 'hidden' })],
              },
            ],
          },
        ],
      })
      .expect(201);
    quotationId = q.body.id;
    expect(q.body.options[0]).toMatchObject({ net_total: '4000.00', grand_total: '4200.00' });

    // Not approved yet: it cannot go to the customer.
    const draft = await sales
      .get(`/outbound-email/draft?documentType=quotation&documentId=${quotationId}`)
      .expect(200);
    expect(draft.body.blocked).toMatch(/approved/);
    await sales
      .post('/outbound-email')
      .send({
        documentType: 'quotation',
        documentId: quotationId,
        to: ['mona@harbour-events.example'],
        subject: 'x',
        body: 'x',
      })
      .expect(409);

    await bidDecided(t, quotationId);
    await sales.post(`/quotations/${quotationId}/submit`).send({}).expect(201);
    await approveAll(quotationId);
    expect((await sales.get(`/quotations/${quotationId}`)).body.status).toBe('approved');
  });

  it('emails the approved quotation to the contact, which marks it sent', async () => {
    const sales = await as(t, SALES);
    const draft = await sales
      .get(`/outbound-email/draft?documentType=quotation&documentId=${quotationId}`)
      .expect(200);
    expect(draft.body).toMatchObject({
      to: ['mona@harbour-events.example'],
      blocked: null,
      canSend: true,
      attachmentName: expect.stringMatching(/^SHA-QT-/),
    });
    expect(draft.body.body).toContain('Dear Mona Saleh');
    const res = await sales
      .post('/outbound-email')
      .send({
        documentType: 'quotation',
        documentId: quotationId,
        to: draft.body.to,
        cc: ['Sales@Shashat.example'],
        subject: draft.body.subject,
        body: draft.body.body,
      })
      .expect(201);
    expect(res.body.status).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: ['mona@harbour-events.example'],
      cc: ['sales@shashat.example'],
      replyTo: SALES,
    });
    expect(sent[0].attachments![0].content.subarray(0, 5).toString()).toBe('%PDF-');

    const q = await sales.get(`/quotations/${quotationId}`).expect(200);
    expect(q.body.status).toBe('sent');
    const timeline = await sales
      .get(`/timeline?entityType=quotation&entityId=${quotationId}`)
      .expect(200);
    expect(timeline.body.map((e: { action?: string }) => e.action)).toContain('quotation.emailed');
  });

  it('turns the customer PO into a sales order and acknowledges it', async () => {
    const sales = await as(t, SALES);
    const q = await sales.get(`/quotations/${quotationId}`).expect(200);
    const so = await (
      await as(t, MGR)
    )
      .post(`/quotations/${quotationId}/convert`)
      .send({
        optionId: q.body.options[0].id,
        customerPoNumber: 'HE-PO-7781',
        customerPoDate: today,
        review: REVIEW_OK,
      })
      .expect(201);
    soId = so.body.id;
    expect(so.body.lines).toHaveLength(2);
    expect(so.body.acknowledged_at).toBeNull();

    const oa = await sales
      .get(`/sales-orders/${soId}/acknowledgement`)
      .buffer(true)
      .parse(binary as never)
      .expect(200);
    pdfOk(oa);

    const draft = await sales
      .get(`/outbound-email/draft?documentType=sales_order&documentId=${soId}`)
      .expect(200);
    expect(draft.body.subject).toBe(`Order Acknowledgement ${so.body.number} – your PO HE-PO-7781`);
    await sales
      .post('/outbound-email')
      .send({
        documentType: 'sales_order',
        documentId: soId,
        to: draft.body.to,
        subject: draft.body.subject,
        body: draft.body.body,
      })
      .expect(201);
    expect(sent.at(-1)!.attachments![0].filename).toBe(`${so.body.number}-OA.pdf`);
    const after = await sales.get(`/sales-orders/${soId}`).expect(200);
    expect(after.body.acknowledged_at).toBeTruthy();
  });

  it('opens the project and requisitions what is not in stock', async () => {
    const pm = await as(t, PM);
    // The customer's PO on file before kick-off (order review).
    await pm
      .post('/documents')
      .field('entityType', 'sales_order')
      .field('entityId', soId)
      .field('category', 'contract')
      .attach('file', Buffer.from('%PDF-1.4 PO'), { filename: 'PO.pdf' })
      .expect(201);
    const project = await pm.post(`/projects/from-sales-order/${soId}`).send({}).expect(201);
    projectId = project.body.id;
    // Billing follows the winning quote's payment terms (the default 50/50 here).
    const so = await t.db
      .selectFrom('sales_orders')
      .select('payment_terms')
      .where('id', '=', soId)
      .executeTakeFirstOrThrow();
    expect(so.payment_terms).toContain('50%');
    expect(
      project.body.milestones.map((m: { billing_pct: string; stage: number }) => [
        Number(m.billing_pct),
        m.stage,
      ]),
    ).toEqual([
      [50, 1],
      [50, 5],
    ]);
    // A project from a deal's order takes the deal's reference, SHA-YY-DEAL.
    expect(project.body.code).toMatch(/^SHA-\d{2}-\d+$/);
    expect(project.body.code).toBe(`SHA-${project.body.code.slice(4, 6)}-${project.body.deal_no}`);
    const templates = await pm.get(`/projects/${project.body.id}/milestone-templates`).expect(200);
    expect(templates.body[0].key).toBe('terms');

    const whm = await as(t, WHM);
    const res = await whm.post(`/sales-orders/${soId}/reserve`).send({ warehouseId }).expect(201);
    // The hidden spare is delivered too, so 4 + 1 are short.
    const short = res.body.reduce((n: number, r: { short: string }) => n + Number(r.short), 0);
    expect(short).toBe(5);
    const pr = await whm
      .post(`/sales-orders/${soId}/requisition`)
      .send({ warehouseId })
      .expect(201);
    prId = pr.body.id;
    expect(
      pr.body.lines.reduce((n: number, l: { quantity: string }) => n + Number(l.quantity), 0),
    ).toBe(5);
    await whm.post(`/purchase-requisitions/${prId}/submit`).expect(201);
    await approveAll(prId);
    expect((await whm.get(`/purchase-requisitions/${prId}`)).body.status).toBe('approved');
  });

  it('orders from the supplier and emails the approved PO, which issues it', async () => {
    const buyer = await as(t, BUYER);
    const po = await buyer
      .post(`/purchase-requisitions/${prId}/purchase-order`)
      .send({ supplierId })
      .expect(201);
    expect(po.status).toBe(201);
    poId = po.body.id;
    await buyer.post(`/purchase-orders/${poId}/submit`).expect(201);
    await approveAll(poId);
    expect((await buyer.get(`/purchase-orders/${poId}`)).body.status).toBe('approved');

    const draft = await buyer
      .get(`/outbound-email/draft?documentType=purchase_order&documentId=${poId}`)
      .expect(200);
    expect(draft.body.to).toEqual(['orders@panel-supplies.example']);
    await buyer
      .post('/outbound-email')
      .send({
        documentType: 'purchase_order',
        documentId: poId,
        to: draft.body.to,
        subject: draft.body.subject,
        body: draft.body.body,
      })
      .expect(201);
    const issued = await buyer.get(`/purchase-orders/${poId}`).expect(200);
    expect(issued.body.status).toBe('issued');
    expect(issued.body.issued_document_id).toBeTruthy();
  });

  it('receives the goods and delivers them with a delivery note', async () => {
    const stores = await as(t, STORES);
    const po = await stores.get(`/purchase-orders/${poId}`).expect(200);
    const grn = await stores
      .post('/goods-receipts')
      .send({
        purchaseOrderId: poId,
        deliveryNote: 'SUP-DN-55',
        lines: po.body.lines.map((l: { id: string; quantity: string }) => ({
          purchaseOrderLineId: l.id,
          quantity: l.quantity,
        })),
      })
      .expect(201);
    // Goods bought for a customer order are inspected before use (G18) …
    for (const l of grn.body.lines as {
      id: string;
      quantity: string;
      inspection_status: string;
    }[]) {
      expect(l.inspection_status).toBe('pending');
      await stores
        .post(`/goods-receipts/${grn.body.id}/lines/${l.id}/inspect`)
        .send({ acceptedQty: l.quantity, rejectedQty: '0' })
        .expect(201);
    }
    // … and, once accepted, reserved to the order.
    const held = await stores.get(`/stock-reservations?salesOrderId=${soId}`).expect(200);
    expect(held.body.length).toBeGreaterThan(0);

    const so = await (await as(t, SALES)).get(`/sales-orders/${soId}`).expect(200);
    const gi = await stores
      .post('/goods-issues')
      .send({
        salesOrderId: soId,
        deliveryAddress: 'Harbour Events, Marina Walk, Abu Dhabi – loading bay 2',
        lines: so.body.lines.map((l: { id: string; quantity: string }) => ({
          productId: moduleId,
          quantity: l.quantity,
          locationId: loc.STOCK,
          salesOrderLineId: l.id,
        })),
      })
      .expect(201);
    giId = gi.body.id;
    const dn = await stores
      .get(`/goods-issues/${giId}/delivery-note`)
      .buffer(true)
      .parse(binary as never)
      .expect(200);
    pdfOk(dn);
    expect(dn.headers['content-disposition']).toContain(`${gi.body.number}-DN.pdf`);
  });

  it('emails the delivery note and files the signed copy', async () => {
    const whm = await as(t, WHM);
    const draft = await whm
      .get(`/outbound-email/draft?documentType=goods_issue&documentId=${giId}`)
      .expect(200);
    expect(draft.body.to).toEqual(['mona@harbour-events.example']);
    await whm
      .post('/outbound-email')
      .send({
        documentType: 'goods_issue',
        documentId: giId,
        to: draft.body.to,
        subject: draft.body.subject,
        body: draft.body.body,
      })
      .expect(201);

    const stores = await as(t, STORES);
    // Received before it left: refused.
    await stores
      .post(`/goods-issues/${giId}/proof-of-delivery`)
      .attach('file', Buffer.from('%PDF-1.4 signed'), 'signed-dn.pdf')
      .field('receivedByName', 'Ali (Harbour Events)')
      .field('receivedOn', '2000-01-01')
      .expect(422);
    const pod = await stores
      .post(`/goods-issues/${giId}/proof-of-delivery`)
      .attach('file', Buffer.from('%PDF-1.4 signed'), 'signed-dn.pdf')
      .field('receivedByName', 'Ali (Harbour Events)')
      .field('receivedOn', today)
      .expect(201);
    expect(pod.body).toMatchObject({
      received_by_name: 'Ali (Harbour Events)',
      received_on: today,
    });
    expect(pod.body.pod_document_id).toBeTruthy();
    // A second signed copy becomes a new version of the same document.
    const again = await stores
      .post(`/goods-issues/${giId}/proof-of-delivery`)
      .attach('file', Buffer.from('%PDF-1.4 signed and stamped'), 'signed-dn-2.pdf')
      .field('receivedByName', 'Ali (Harbour Events)')
      .field('receivedOn', today)
      .expect(201);
    const docs = await t.db
      .selectFrom('documents')
      .select(['document_key', 'version'])
      .where('id', 'in', [pod.body.pod_document_id, again.body.pod_document_id])
      .orderBy('version')
      .execute();
    expect(docs.map((d) => d.version)).toEqual([1, 2]);
    expect(docs[0].document_key).toBe(docs[1].document_key);
  });

  it('invoices what was delivered and emails the tax invoice once posted', async () => {
    const acc = await as(t, ACC);
    const inv = await acc
      .post(`/finance/invoices/from-sales-order/${soId}`)
      .send({ basis: 'delivered' })
      .expect(201);
    invoiceId = inv.body.id;
    expect(inv.body).toMatchObject({ subtotal: '4000.00', vat_amount: '200.00', total: '4200.00' });

    const blocked = await acc
      .get(`/outbound-email/draft?documentType=customer_invoice&documentId=${invoiceId}`)
      .expect(200);
    expect(blocked.body.blocked).toMatch(/posted/);

    // The order has a project billed by milestones: the project manager
    // allows this delivered-goods invoice as an exception.
    await (
      await as(t, PM)
    )
      .post(`/finance/invoices/${invoiceId}/allow-without-milestone`)
      .send({ reason: 'Goods-only order, billed on delivery' })
      .expect(201);
    const posted = await acc.post(`/finance/invoices/${invoiceId}/post`).expect(201);
    expect(posted.body.number).toMatch(/^SHA-INV-/);
    const draft = await acc
      .get(`/outbound-email/draft?documentType=customer_invoice&documentId=${invoiceId}`)
      .expect(200);
    // Invoices go to the accounts address on the customer.
    expect(draft.body.to).toEqual(['accounts@harbour-events.example']);
    expect(draft.body.body).toContain('AED 4,200.00');

    // The mail server refuses: the user is told, and the attempt is logged.
    failNext = 'Mailbox unavailable';
    const failed = await acc
      .post('/outbound-email')
      .send({
        documentType: 'customer_invoice',
        documentId: invoiceId,
        to: draft.body.to,
        subject: draft.body.subject,
        body: draft.body.body,
      })
      .expect(502);
    expect(failed.body.message).toContain('Mailbox unavailable');
    await acc
      .post('/outbound-email')
      .send({
        documentType: 'customer_invoice',
        documentId: invoiceId,
        to: draft.body.to,
        subject: draft.body.subject,
        body: draft.body.body,
      })
      .expect(201);
    const history = await acc
      .get(`/outbound-email?documentType=customer_invoice&documentId=${invoiceId}`)
      .expect(200);
    expect(history.body.map((h: { status: string }) => h.status)).toEqual(['sent', 'failed']);

    // A storekeeper may not email invoices, nor read their drafts.
    const stores = await as(t, STORES);
    await stores
      .get(`/outbound-email/draft?documentType=customer_invoice&documentId=${invoiceId}`)
      .expect(403);
  });

  it('receives the payment and completes the order', async () => {
    const fin = await as(t, FIN);
    const bank = await fin
      .post('/finance/bank-accounts')
      .send({ code: 'BANK-AED', name: 'Current account', bankName: 'Test Bank', currency: 'AED' })
      .expect(201);
    const acc = await as(t, ACC);
    // Receipts are recorded by treasury, not the accountant who invoiced.
    const trs = await as(t, TRS);
    const pay = await trs
      .post('/finance/payments')
      .send({
        direction: 'in',
        partyId: customerId,
        bankAccountId: bank.body.id,
        amount: '4200.00',
        reference: 'TT-HE-1',
        allocations: [{ invoiceId, amount: '4200.00' }],
      })
      .expect(201);
    await trs.post(`/finance/payments/${pay.body.id}/post`).expect(201);
    expect((await acc.get(`/finance/invoices/${invoiceId}`)).body.status).toBe('paid');

    const sales = await as(t, SALES);
    // Not complete while its project is not handed over (G17).
    const early = await sales
      .patch(`/sales-orders/${soId}`)
      .send({ status: 'completed' })
      .expect(409);
    expect(early.body.message).toMatch(/not handed over/);
    const pm = await as(t, PM);
    // Stage gates (G5): no handover before the budget is approved and the
    // customer has signed the installation off (G8).
    const gated = await pm.post(`/projects/${projectId}/stage`).send({ stage: 7 }).expect(409);
    expect(gated.body.message).toMatch(/budget/);
    await pm.post(`/projects/${projectId}/submit`).send({}).expect(201);
    await approveAll(projectId);
    await pm
      .put(`/projects/${projectId}/drawing-approval`)
      .send({ required: false, note: 'Supply of standard items, no shop drawings' })
      .expect(200);
    await pm.post(`/projects/${projectId}/stage`).send({ stage: 5 }).expect(201);
    const noSignOff = await pm.post(`/projects/${projectId}/stage`).send({ stage: 7 }).expect(409);
    expect(noSignOff.body.message).toMatch(/signed off/);
    let p = (await pm.post(`/projects/${projectId}/installation`).send({}).expect(201)).body;
    for (const [index] of p.installation.checklist.entries())
      p = (
        await pm
          .post(`/projects/${projectId}/installation/check`)
          .send({ index, done: true })
          .expect(201)
      ).body;
    p = (
      await pm
        .post(`/projects/${projectId}/snags`)
        .send({ description: 'Scratch on the frame, bay 2' })
        .expect(201)
    ).body;
    const cert = await pm
      .post('/documents')
      .field('entityType', 'project')
      .field('entityId', projectId)
      .field('category', 'tc_certificate')
      .attach('file', Buffer.from('%PDF-1.4 SAT'), { filename: 'SAT-signed.pdf' })
      .expect(201);
    const signOff = { customerSignatory: 'Facilities manager', documentId: cert.body.id };
    await pm.post(`/projects/${projectId}/installation/sign-off`).send(signOff).expect(409);
    await pm
      .post(`/projects/${projectId}/snags/${p.installation.snags[0].id}/close`)
      .send({ note: 'Touched up' })
      .expect(201);
    await pm.post(`/projects/${projectId}/installation/sign-off`).send(signOff).expect(201);
    await pm.post(`/projects/${projectId}/stage`).send({ stage: 7 }).expect(201);
    const done = await sales
      .patch(`/sales-orders/${soId}`)
      .send({ status: 'completed' })
      .expect(200);
    expect(
      done.body.lines.every(
        (l: { quantity: string; delivered_qty: string }) =>
          Number(l.delivered_qty) === Number(l.quantity),
      ),
    ).toBe(true);

    // Five documents went out by email, each kept with its record. The
    // quotation is a cover, its price schedule and the terms page; the other
    // documents each fit on one page (no blank trailing page).
    expect(sent).toHaveLength(5);
    expect(sent.map((m) => pages(m.attachments![0].content))).toEqual([3, 1, 1, 1, 1]);
    const kept = await t.db
      .selectFrom('outbound_emails')
      .select(['document_type', 'status'])
      .where('status', '=', 'sent')
      .orderBy('sent_at')
      .execute();
    expect(kept.map((k) => k.document_type)).toEqual([
      'quotation',
      'sales_order',
      'purchase_order',
      'goods_issue',
      'customer_invoice',
    ]);
  });
});
