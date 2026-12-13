import { as, bidDecided, createUser, setup, teardown, TestContext, REVIEW_OK } from './helpers';

/**
 * Phase 2 commercial flow against a real database: CRM, products and BoMs,
 * quotations costed like SHASHAT's QT-571 sheet, approval, re-approval,
 * PDF, revisions and conversion to a sales order.
 */
describe('commercial modules (e2e)', () => {
  let t: TestContext;
  let customerId: string;
  let contactId: string;
  let opportunityId: string;

  const SALES = 'sales@test.local';
  const EST = 'estimator@test.local';
  const MGR = 'manager@test.local';
  const OPS = 'ops@test.local';
  const ENG = 'engineer@test.local';

  beforeAll(async () => {
    t = await setup();
    const managerId = await createUser(t, MGR, ['manager']);
    const opsId = await createUser(t, OPS, ['ops_director']);
    await createUser(t, SALES, ['sales_engineer'], { managerId });
    await createUser(t, EST, ['estimator'], { managerId });
    await createUser(t, ENG, ['engineer'], { managerId: opsId });
    await createUser(t, 'employee@test.local', ['employee']);
  });
  afterAll(() => teardown(t));

  // -------------------------------------------------------------------------
  describe('CRM', () => {
    it('creates a customer with an automatic code and a primary contact', async () => {
      const sales = await as(t, SALES);
      const c = await sales
        .post('/customers')
        .send({
          name: 'Gulf Media Communications',
          billingAddress: { line1: 'Corniche Road', city: 'Abu Dhabi' },
          vatTrn: '100000000000003',
        })
        .expect(201);
      expect(c.body.code).toBe('SHA-CUS-0001');
      customerId = c.body.id;
      const contact = await sales
        .post(`/customers/${customerId}/contacts`)
        .send({ name: 'Layla Haddad', email: 'layla@example.com', isPrimary: true })
        .expect(201);
      contactId = contact.body.id;
      const second = await sales
        .post(`/customers/${customerId}/contacts`)
        .send({ name: 'Omar', isPrimary: true })
        .expect(201);
      const detail = await sales.get(`/customers/${customerId}`).expect(200);
      const primaries = detail.body.contacts.filter((x: { is_primary: boolean }) => x.is_primary);
      expect(primaries.map((x: { id: string }) => x.id)).toEqual([second.body.id]);
      await sales
        .post('/customers')
        .send({ name: 'Bad TRN', vatTrn: '1'.repeat(41) })
        .expect(400);
    });

    it('keeps opportunities as read-only history (CRM-3)', async () => {
      const sales = await as(t, SALES);
      // One requirement, one deal: new opportunities and edits are refused.
      const refused = await sales
        .post('/opportunities')
        .send({ customerId, title: 'Indoor LED video wall' })
        .expect(410);
      expect(refused.body.message).toMatch(/open a deal/);
      // An opportunity from before (made here directly, as the go-live did).
      const o = await t.db
        .insertInto('opportunities')
        .values({
          company_id: t.companyId,
          number: 'OPP-26-0001',
          customer_id: customerId,
          contact_id: contactId,
          title: 'Indoor LED video wall',
          project_reference: 'SHA-26-001-GULF-IN',
          stage: 'lead',
          probability: 10,
          estimated_value: '120000',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      opportunityId = o.id;
      await sales.patch(`/opportunities/${opportunityId}`).send({ stage: 'lost' }).expect(410);
      const read = await sales.get(`/opportunities/${opportunityId}`).expect(200);
      expect(read.body).toMatchObject({ number: 'OPP-26-0001', deal: null });
      const pipeline = await sales.get('/opportunities/pipeline').expect(200);
      const lead = pipeline.body.find((s: { stage: string }) => s.stage === 'lead');
      expect(lead).toMatchObject({ count: 1, value: '120000.00', weighted_value: '12000.00' });
      // Its requirements stay readable but cannot be changed there.
      await sales.get(`/opportunities/${opportunityId}/requirements`).expect(200);
      await sales
        .put(`/opportunities/${opportunityId}/requirements`)
        .send({ version: 0, data: {} })
        .expect(410);
    });

    it('keeps CRM away from users without CRM permissions', async () => {
      const emp = await as(t, 'employee@test.local');
      await emp.get('/customers').expect(403);
      await emp.post('/customers').send({ name: 'X' }).expect(403);
    });
  });

  // -------------------------------------------------------------------------
  describe('products and bills of material', () => {
    let module: string;
    let kit: string;
    let cabinet: string;

    it('creates SKUs and refuses duplicates', async () => {
      const eng = await as(t, ENG);
      const make = async (sku: string, kind: string, cost?: string, currency = 'USD') =>
        (
          await eng
            .post('/products')
            .send({
              sku,
              name: sku,
              kind,
              purchasePrice: cost ?? null,
              costCurrency: currency,
              ...(kind === 'assembly' ? { family: 'LAWN' } : { brand: 'Acme', mpn: sku }),
            })
            .expect(201)
        ).body.id as string;
      module = await make('MOD-P1.8', 'component', '40');
      await make('HUB', 'component', '10');
      kit = await make('KIT-P1.8', 'assembly');
      cabinet = await make('CAB-P1.8', 'assembly');
      await make('FRAME', 'component', '92.12', 'AED');
      await eng
        .post('/products')
        .send({ sku: 'MOD-P1.8', name: 'dup', brand: 'Acme', mpn: 'OTHER' })
        .expect(409);
      const sales = await as(t, SALES);
      await sales.post('/products').send({ sku: 'X1', name: 'x' }).expect(403);
    });

    it('runs a BoM revision through review, approval and release', async () => {
      const eng = await as(t, ENG);
      const products = (await eng.get('/products').expect(200)).body as {
        id: string;
        sku: string;
      }[];
      const id = (sku: string) => products.find((p) => p.sku === sku)!.id;

      const draft = await eng.post(`/products/${kit}/boms`).send({}).expect(201);
      expect(draft.body).toMatchObject({ revision: 1, status: 'draft' });
      await eng.post(`/boms/${draft.body.id}/submit`).send({}).expect(422); // no lines
      await eng
        .put(`/boms/${draft.body.id}`)
        .send({
          lines: [
            { componentProductId: module, quantity: '4', scrapPct: '2.5' },
            { componentProductId: id('HUB'), quantity: '1' },
          ],
        })
        .expect(200);
      const submitted = await eng.post(`/boms/${draft.body.id}/submit`).send({}).expect(201);
      expect(submitted.body.status).toBe('in_review');
      await eng.put(`/boms/${draft.body.id}`).send({ notes: 'x' }).expect(409);

      const ops = await as(t, OPS);
      const inbox = await ops.get('/approvals/inbox').expect(200);
      const request = inbox.body.find(
        (r: { document_id: string }) => r.document_id === draft.body.id,
      );
      expect(request.document_type).toBe('bom');
      await ops.post(`/approvals/requests/${request.id}/approve`).send({}).expect(200);

      await eng.post(`/boms/${draft.body.id}/release`).send({}).expect(403); // engineer can't release
      const released = await ops.post(`/boms/${draft.body.id}/release`).send({}).expect(201);
      expect(released.body.status).toBe('released');
      // 4 × 1.025 × 40 USD + 10 USD = 174 USD × 3.685
      expect(released.body.rolled_cost.unitCost).toBe('641.190000');
    });

    it('explodes multi-level structures and rolls up cost', async () => {
      const eng = await as(t, ENG);
      const ops = await as(t, OPS);
      const products = (await eng.get('/products').expect(200)).body as {
        id: string;
        sku: string;
      }[];
      const frame = products.find((p) => p.sku === 'FRAME')!.id;
      const b = await eng.post(`/products/${cabinet}/boms`).send({}).expect(201);
      await eng
        .put(`/boms/${b.body.id}`)
        .send({
          baseQuantity: '2',
          lines: [
            { componentProductId: kit, quantity: '2' },
            { componentProductId: frame, quantity: '2' },
          ],
        })
        .expect(200);
      await eng.post(`/boms/${b.body.id}/submit`).send({}).expect(201);
      const inbox = await ops.get('/approvals/inbox').expect(200);
      const req = inbox.body.find((r: { document_id: string }) => r.document_id === b.body.id);
      await ops.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
      const rel = await ops.post(`/boms/${b.body.id}/release`).send({}).expect(201);

      expect(
        rel.body.tree.map((r: { level: number; sku: string; extended_quantity: string }) => [
          r.level,
          r.sku,
          r.extended_quantity,
        ]),
      ).toEqual([
        [1, 'KIT-P1.8', '1'],
        [2, 'MOD-P1.8', '4.1'],
        [2, 'HUB', '1'],
        [1, 'FRAME', '1'],
      ]);
      // per cabinet: one kit (641.19) + one frame (92.12 AED)
      expect(rel.body.rolled_cost.unitCost).toBe('733.310000');
    });

    it('refuses loops and keeps released revisions frozen', async () => {
      const eng = await as(t, ENG);
      const ops = await as(t, OPS);
      const product = await eng.get(`/products/${kit}`).expect(200);
      const releasedId = product.body.boms.find(
        (b: { status: string }) => b.status === 'released',
      ).id;
      await eng.put(`/boms/${releasedId}`).send({ notes: 'change' }).expect(409);

      const rev2 = await eng
        .post(`/products/${kit}/boms`)
        .send({ changeSummary: 'more modules' })
        .expect(201);
      expect(rev2.body.revision).toBe(2);
      expect(rev2.body.lines).toHaveLength(2); // copied from the released revision
      await eng
        .put(`/boms/${rev2.body.id}`)
        .send({ lines: [{ componentProductId: cabinet, quantity: '1' }] })
        .expect(400); // cabinet contains kit
      await eng
        .put(`/boms/${rev2.body.id}`)
        .send({ lines: [{ componentProductId: kit, quantity: '1' }] })
        .expect(400); // itself
      await eng
        .put(`/boms/${rev2.body.id}`)
        .send({ lines: [{ componentProductId: module, quantity: '6' }] })
        .expect(200);
      await eng.post(`/products/${kit}/boms`).send({}).expect(409); // one open revision at a time
      await eng.post(`/boms/${rev2.body.id}/submit`).send({}).expect(201);
      const inbox = await ops.get('/approvals/inbox').expect(200);
      const req = inbox.body.find((r: { document_id: string }) => r.document_id === rev2.body.id);
      await ops.post(`/approvals/requests/${req.id}/approve`).send({}).expect(200);
      await ops.post(`/boms/${rev2.body.id}/release`).send({}).expect(201);
      const after = await eng.get(`/products/${kit}`).expect(200);
      expect(
        after.body.boms.map((b: { revision: number; status: string }) => [b.revision, b.status]),
      ).toEqual([
        [2, 'released'],
        [1, 'obsolete'],
      ]);
    });
  });

  // -------------------------------------------------------------------------
  describe('quotations', () => {
    let quotationId: string;
    const usd = (model: string, unitCost: string, marginPct: string, extra = {}) => ({
      model,
      description: `${model} description`,
      quantity: '1',
      unitCost,
      costCurrency: 'USD',
      supplierDiscountPct: '0',
      shippingPct: '20',
      marginPct,
      ...extra,
    });
    const option1 = {
      name: 'Option 1',
      description: '1.8 mm pixel pitch',
      discountPct: '10',
      sections: [
        {
          title: 'FULL HD LED Video Wall',
          description: '(6x6 of 1.8 mm LawnLED video wall configuration)',
          lines: [
            usd('LawnLED-P1.8S-IN-COB-H', '9090.3384', '55'),
            usd('Cabling 1.8 PP', '1000', '52'),
            usd('LED Wall Mount', '1045', '52'),
            usd('Surrounding Frame', '1045', '52'),
            usd('Spare Parts', '1818.06768', '52', { printMode: 'hidden' }),
          ],
        },
      ],
    };

    it('costs a quotation exactly like the QT-571 sheet', async () => {
      const est = await as(t, EST);
      const res = await est
        .post('/quotations')
        .send({
          customerId,
          contactId,
          opportunityId,
          projectName: 'Gulf Media – Indoor LED VW',
          options: [option1],
        })
        .expect(201);
      quotationId = res.body.id;
      expect(res.body.number).toMatch(/^SHA-QT-\d{2}-\d+-01$/);
      expect(res.body.project_reference).toBe('SHA-26-001-GULF-IN'); // from the opportunity
      expect(res.body.payment_terms).toContain('50% in advance');
      const o = res.body.options[0];
      expect(o).toMatchObject({
        subtotal: '134543.30',
        discount_amount: '13454.33',
        net_total: '121088.97',
        vat_amount: '6054.45',
        grand_total: '127143.42',
        cost_ex_works: '51584.13',
      });
      expect(o.sections[0].total).toBe('134543.30');
      expect(res.body.approval_amount).toBe('121088.97');
    });

    it('hides costs and margins from a sales engineer, and keeps them when they save', async () => {
      const sales = await as(t, SALES);
      const q = await sales.get(`/quotations/${quotationId}`).expect(200);
      const line = q.body.options[0].sections[0].lines[0];
      expect(line.unit_price).toBe('89327.73');
      for (const f of [
        'unit_cost',
        'margin_pct',
        'line_cost',
        'shipping_pct',
        'unit_cost_delivered',
      ])
        expect(line).not.toHaveProperty(f);
      expect(q.body.options[0]).not.toHaveProperty('margin_pct');
      expect(q.body.options[0]).not.toHaveProperty('cost_ex_works');
      expect(q.body).not.toHaveProperty('fx_rates');
      expect(q.body.can_see_costs).toBe(false);
      const list = await sales.get('/quotations').expect(200);
      expect(list.body[0]).not.toHaveProperty('min_margin_pct');

      // Save the tree back as the sales engineer sees it, trying to change a cost.
      const options = q.body.options.map((o: Record<string, unknown> & { sections: [] }) => ({
        id: o.id,
        name: o.name,
        discountPct: o.discount_pct,
        sections: o.sections.map((s: { title: string; lines: Record<string, string>[] }) => ({
          title: s.title,
          lines: s.lines.map((l) => ({
            id: l.id,
            model: l.model,
            description: l.description,
            quantity: l.quantity,
            printMode: l.print_mode,
            unitCost: '1',
          })),
        })),
      }));
      const saved = await sales.put(`/quotations/${quotationId}`).send({ options }).expect(200);
      expect(saved.body.options[0].net_total).toBe('121088.97');

      await sales.get(`/quotations/${quotationId}/pdf?variant=internal`).expect(403);
      const pdf = await sales.get(`/quotations/${quotationId}/pdf`).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
      const est = await as(t, EST);
      await est.get(`/quotations/${quotationId}/pdf?variant=internal`).expect(200);
    });

    it('prints the proposal summary and key figures, and keeps them when lines are saved', async () => {
      const sales = await as(t, SALES);
      const pages = (pdf: Buffer) =>
        (pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;
      const before = pages((await sales.get(`/quotations/${quotationId}/pdf`).expect(200)).body);
      const q = await sales.get(`/quotations/${quotationId}`).expect(200);
      const options = q.body.options.map(
        (o: Record<string, unknown> & { sections: Record<string, unknown>[] }) => ({
          id: o.id,
          name: o.name,
          discountPct: o.discount_pct,
          highlights: 'Pixel pitch: 1.5 mm\nBrightness: 800 nits',
          sections: o.sections.map((s) => ({
            title: s.title,
            lines: (s.lines as Record<string, string>[]).map((l) => ({
              id: l.id,
              model: l.model,
              description: l.description,
              quantity: l.quantity,
              printMode: l.print_mode,
            })),
          })),
        }),
      );
      const saved = await sales
        .put(`/quotations/${quotationId}`)
        .send({ summary: 'A seamless LED video wall for the atrium.', options })
        .expect(200);
      expect(saved.body.summary).toBe('A seamless LED video wall for the atrium.');
      expect(saved.body.options[0].highlights).toBe('Pixel pitch: 1.5 mm\nBrightness: 800 nits');
      // The summary page comes after the cover.
      const after = pages((await sales.get(`/quotations/${quotationId}/pdf`).expect(200)).body);
      expect(after).toBe(before + 1);

      // Saving the lines without the key figures keeps them.
      const again = await sales
        .put(`/quotations/${quotationId}`)
        .send({ options: options.map(({ highlights: _h, ...o }: Record<string, unknown>) => o) })
        .expect(200);
      expect(again.body.options[0].highlights).toBe('Pixel pitch: 1.5 mm\nBrightness: 800 nits');
    });

    it("needs the Sales Manager's bid decision on the deal first (G1)", async () => {
      const sales = await as(t, SALES);
      const q = await sales.get(`/quotations/${quotationId}`).expect(200);
      const dealId = q.body.deal.id;
      const blocked = await sales.post(`/quotations/${quotationId}/submit`).send({}).expect(422);
      expect(blocked.body.code).toBe('bid_decision_needed');
      // The salesperson cannot decide it, and the decision needs a reason.
      await sales
        .post(`/tenders/${dealId}/bid-decision`)
        .send({ decision: 'bid', reason: 'Known customer, good fit' })
        .expect(403);
      const mgr = await as(t, MGR);
      await mgr.post(`/tenders/${dealId}/bid-decision`).send({ decision: 'bid' }).expect(400);
      const decided = await mgr
        .post(`/tenders/${dealId}/bid-decision`)
        .send({ decision: 'bid', reason: 'Known customer, good fit' })
        .expect(201);
      expect(decided.body).toMatchObject({
        bid_decision: 'bid',
        bid_decision_reason: 'Known customer, good fit',
        bid_decided_by_name: expect.any(String),
      });
      await mgr
        .post(`/tenders/${dealId}/bid-decision`)
        .send({ decision: 'bid', reason: 'Again' })
        .expect(409);
    });

    it('routes for approval by amount and becomes approved', async () => {
      const sales = await as(t, SALES);
      const submitted = await sales.post(`/quotations/${quotationId}/submit`).send({}).expect(201);
      expect(submitted.body.status).toBe('pending_approval');
      expect(submitted.body.approval.steps.map((s: { name: string }) => s.name)).toEqual([
        'Line manager',
        'Operations Director',
      ]);
      await sales.put(`/quotations/${quotationId}`).send({ notes: 'x' }).expect(409);
      const req = await sales.get(`/approvals/requests/${submitted.body.approval.id}`).expect(200);
      // The approval record never exposes costs, only a hash of them.
      expect(JSON.stringify(req.body.material_snapshot)).not.toContain('9090.3384');
      expect(req.body.material_snapshot.cost_hash).toMatch(/^[0-9a-f]{64}$/);

      await (
        await as(t, MGR)
      )
        .post(`/approvals/requests/${submitted.body.approval.id}/approve`)
        .send({})
        .expect(200);
      await (
        await as(t, OPS)
      )
        .post(`/approvals/requests/${submitted.body.approval.id}/approve`)
        .send({})
        .expect(200);
      const q = await sales.get(`/quotations/${quotationId}`).expect(200);
      expect(q.body.status).toBe('approved');
    });

    it('needs re-approval after a material change, but not after an internal note', async () => {
      const est = await as(t, EST);
      const note = await est
        .put(`/quotations/${quotationId}`)
        .send({ internalNotes: 'checked with supplier' })
        .expect(200);
      expect(note.body.status).toBe('approved');

      const warn = await est
        .put(`/quotations/${quotationId}`)
        .send({ paymentTerms: '100% in advance' })
        .expect(409); // G23: an approved quote is not sent back to draft silently
      expect(warn.body.code).toBe('approval_reset');
      const terms = await est
        .put(`/quotations/${quotationId}`)
        .send({ paymentTerms: '100% in advance', confirmReset: true })
        .expect(200);
      expect(terms.body.status).toBe('draft');
      await est.post(`/quotations/${quotationId}/send`).send({}).expect(409);

      // Approve again (line manager + Operations Director).
      const sales = await as(t, SALES);
      const sub = await sales.post(`/quotations/${quotationId}/submit`).send({}).expect(201);
      for (const who of [MGR, OPS]) {
        await (
          await as(t, who)
        )
          .post(`/approvals/requests/${sub.body.approval.id}/approve`)
          .send({})
          .expect(200);
      }
      expect((await sales.get(`/quotations/${quotationId}`)).body.status).toBe('approved');
    });

    it('returns to draft when the approver returns it', async () => {
      const est = await as(t, EST);
      const q = await est.get(`/quotations/${quotationId}`).expect(200);
      // A cost change alone also invalidates the approval.
      const options = q.body.options.map((o: Record<string, unknown> & { sections: [] }) => ({
        id: o.id,
        name: o.name,
        discountPct: o.discount_pct,
        sections: o.sections.map((s: { title: string; lines: Record<string, string>[] }) => ({
          title: s.title,
          description: (s as unknown as { description: string }).description,
          lines: s.lines.map((l, i) => ({
            id: l.id,
            model: l.model,
            description: l.description,
            quantity: l.quantity,
            printMode: l.print_mode,
            unitCost: l.unit_cost,
            costCurrency: l.cost_currency,
            supplierDiscountPct: l.supplier_discount_pct,
            shippingPct: l.shipping_pct,
            marginPct: i === 0 ? '54' : l.margin_pct,
          })),
        })),
      }));
      const changed = await est
        .put(`/quotations/${quotationId}`)
        .send({ options, confirmReset: true })
        .expect(200);
      expect(changed.body.status).toBe('draft');
      expect(changed.body.options[0].net_total).not.toBe('121088.97');

      const sub = await est.post(`/quotations/${quotationId}/submit`).send({}).expect(201);
      await (
        await as(t, MGR)
      )
        .post(`/approvals/requests/${sub.body.approval.id}/return`)
        .send({ comment: 'Keep the 55% margin' })
        .expect(200);
      expect((await est.get(`/quotations/${quotationId}`)).body.status).toBe('draft');

      // Back to the original figures and approved again.
      const restored = options.map((o: { sections: { lines: { marginPct: string }[] }[] }) => ({
        ...o,
        sections: o.sections.map((s) => ({
          ...s,
          lines: s.lines.map((l, i) => ({ ...l, marginPct: i === 0 ? '55' : l.marginPct })),
        })),
      }));
      await est.put(`/quotations/${quotationId}`).send({ options: restored }).expect(200);
      const again = await est.post(`/quotations/${quotationId}/submit`).send({}).expect(201);
      for (const who of [MGR, OPS]) {
        await (
          await as(t, who)
        )
          .post(`/approvals/requests/${again.body.approval.id}/approve`)
          .send({})
          .expect(200);
      }
    });

    it('sends the approved quotation, keeps the PDF and freezes it', async () => {
      const sales = await as(t, SALES);
      const sent = await sales.post(`/quotations/${quotationId}/send`).send({}).expect(201);
      expect(sent.body.status).toBe('sent');
      expect(sent.body.sent_document_id).toBeTruthy();
      await sales.put(`/quotations/${quotationId}`).send({ notes: 'late change' }).expect(409);
      const opp = await sales.get(`/opportunities/${opportunityId}`).expect(200);
      expect(opp.body.stage).toBe('proposal');
      const docs = await sales
        .get(`/documents?entityType=quotation&entityId=${quotationId}`)
        .expect(200);
      expect(docs.body[0].content_type).toBe('application/pdf');
    });

    it('converts the accepted option to a sales order', async () => {
      const sales = await as(t, SALES);
      const mgr = await as(t, MGR);
      const q = await sales.get(`/quotations/${quotationId}`).expect(200);
      const optionId = q.body.options[0].id;
      // The order review (G3) is the Sales Manager's, not the salesperson's.
      await sales
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId, review: REVIEW_OK })
        .expect(403);
      // Order review (G3, SO-1): every point compared with the quote, and
      // what differs written down.
      const unreviewed = await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId })
        .expect(422);
      expect(unreviewed.body.code).toBe('order_review');
      const review = REVIEW_OK.map((r) =>
        r.key === 'delivery_date' ? { ...r, matches: false } : r,
      );
      const silent = await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId, review })
        .expect(422);
      expect(silent.body.message).toMatch(/differs from the quote for delivery date/);
      const note = 'PO asks for delivery 2 weeks earlier; production confirmed';
      const made = await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({
          optionId,
          customerPoNumber: 'PO-9Y-0091',
          customerPoDate: '2026-11-20',
          review: review.map((r) => (r.key === 'delivery_date' ? { ...r, note } : r)),
        })
        .expect(201);
      // As the salesperson sees it: selling prices only.
      const so = await sales.get(`/sales-orders/${made.body.id}`).expect(200);
      expect(so.body.review_checklist).toContainEqual({
        key: 'delivery_date',
        label: 'Delivery date',
        matches: false,
        note,
      });
      expect(so.body.review_checklist).toHaveLength(5);
      expect(so.body.reviewed_by_name).toBeTruthy();
      // The deal ID runs through the quote and the order numbers.
      const dealNo = q.body.deal.deal_no;
      expect(q.body.number).toMatch(new RegExp(`^SHA-QT-\\d{2}-${dealNo}-01$`));
      expect(so.body.number).toMatch(new RegExp(`^SHA-SO-\\d{2}-${dealNo}-001$`));
      expect(so.body).toMatchObject({
        quotation_number: q.body.number,
        net_total: '121088.97',
        grand_total: '127143.42',
        customer_po_number: 'PO-9Y-0091',
        customer_po_date: '2026-11-20',
      });
      expect(so.body).not.toHaveProperty('cost_total');
      expect(so.body.lines).toHaveLength(5); // hidden spare parts are delivered too
      expect(so.body.lines[0]).not.toHaveProperty('unit_cost');
      expect(so.body.approval_request_id).toBe(q.body.approval.id);

      await mgr
        .post(`/quotations/${quotationId}/convert`)
        .send({ optionId, review: REVIEW_OK })
        .expect(409);
      const after = await sales.get(`/quotations/${quotationId}`).expect(200);
      expect(after.body.status).toBe('accepted');
      expect(after.body.sales_order.number).toBe(so.body.number);
      const opp = await sales.get(`/opportunities/${opportunityId}`).expect(200);
      expect(opp.body.stage).toBe('won');
      // The order wins the deal for this quote.
      const deal = await sales.get(`/tenders/${q.body.deal.id}`).expect(200);
      expect(deal.body.status).toBe('won');
      // The project reference is SHA-YY-DEAL.
      expect(deal.body.deal_ref).toMatch(new RegExp(`^SHA-\\d{2}-${dealNo}$`));
      expect(deal.body.quotations.map((x: { number: string }) => x.number)).toContain(
        q.body.number,
      );

      const est = await as(t, EST);
      const internal = await est.get(`/sales-orders/${so.body.id}`).expect(200);
      expect(internal.body.cost_total).toBe('61900.95');
      await sales.patch(`/sales-orders/${so.body.id}`).send({ status: 'completed' }).expect(409);
      await sales.patch(`/sales-orders/${so.body.id}`).send({ status: 'in_progress' }).expect(200);
    });

    it('revises a quotation into a new draft revision', async () => {
      const est = await as(t, EST);
      const created = await est
        .post('/quotations')
        .send({ customerId, projectName: 'Small job', options: [{ ...option1, discountPct: '0' }] })
        .expect(201);
      const id = created.body.id;
      await bidDecided(t, id);
      // Under AED 100,000? No: 134k, so manager + Ops Director again.
      const sub = await est.post(`/quotations/${id}/submit`).send({}).expect(201);
      await (
        await as(t, MGR)
      )
        .post(`/approvals/requests/${sub.body.approval.id}/reject`)
        .send({ comment: 'Customer is on credit hold' })
        .expect(200);
      expect((await est.get(`/quotations/${id}`)).body.status).toBe('rejected');
      await est.put(`/quotations/${id}`).send({ notes: 'x' }).expect(409);

      const rev = await est
        .post(`/quotations/${id}/revise`)
        .send({ reason: 'new pricing' })
        .expect(201);
      expect(rev.body).toMatchObject({ number: created.body.number, revision: 1, status: 'draft' });
      expect(rev.body.options[0].net_total).toBe(created.body.options[0].net_total);
      expect(
        rev.body.revisions.map((r: { revision: number; status: string }) => [r.revision, r.status]),
      ).toEqual([
        [1, 'draft'],
        [0, 'superseded'],
      ]);
      const list = await est.get('/quotations').expect(200);
      expect(
        list.body.filter((q: { number: string }) => q.number === created.body.number),
      ).toHaveLength(1);
    });

    it('prices a warranty extension as a percentage of COGS', async () => {
      const est = await as(t, EST);
      const res = await est.post('/quotations').send({
        customerId,
        projectName: 'Warranty check',
        options: [
          {
            name: 'Option 1',
            sections: [
              {
                title: 'Wall',
                priceDisplay: 'itemized',
                lines: [
                  usd('LED', '9090.3384', '55', { shippingPct: '0' }),
                  {
                    model: 'Warranty',
                    description: '1 year additional warranty',
                    quantity: '1',
                    costMethod: 'percent_of_cogs',
                    costPercent: '9',
                    costCurrency: 'AED',
                    shippingPct: '0',
                    marginPct: '15',
                  },
                ],
              },
            ],
          },
        ],
      });
      expect(res.status).toBe(201);
      const lines = res.body.options[0].sections[0].lines;
      // 9 % × 9,090.3384 USD × 3.685 = 3,014.81 AED cost, ÷ (1 − 15 %)
      expect(lines[1].unit_cost_ex_works).toBe('3014.810730');
      expect(lines[1].line_total).toBe('3546.84');
    });
  });
});
