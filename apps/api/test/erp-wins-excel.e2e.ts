import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import ExcelJS from 'exceljs';
import { readQuoteSheet } from '../src/modules/sales/quote-sheet';
import { as, bidDecided, createUser, setup, teardown, TestContext } from './helpers';

/**
 * QUO-1 and DOC-1 (rules agreed with Rami on 3 Dec 2026): the ERP wins over
 * Excel. A new deal gets its folder in OneDrive; every save of a quote
 * rewrites the ERP's costing copy in that folder; the PDF the customer
 * received is saved there; a sheet saved in Excel never changes the quote by
 * itself but waits for a person to compare it and import it or dismiss it.
 * A fake Microsoft Graph stands in for OneDrive.
 */
describe('ERP wins over Excel: costing copy and deal folder in OneDrive (e2e)', () => {
  let t: TestContext;
  let graph: Server;
  let base = '';
  const ADMIN = 'admin@test.local';
  const MGR = 'manager@test.local';
  const OPS = 'ops@test.local';
  const CEO = 'ceo@test.local';
  const EST = 'estimator@test.local';
  const SALES = 'sales@test.local';
  let salesId: string;
  let customerId: string;

  // A small OneDrive: folders and files by id, each save a new version.
  interface Node {
    id: string;
    name: string;
    parent: string | null;
    folder: boolean;
    content: Buffer | null;
    v: number;
  }
  const drive = new Map<string, Node>();
  let seq = 0;
  let refuseWrites = false;
  let pendingDelta: Node[] = [];

  const add = (
    parent: string | null,
    name: string,
    folder: boolean,
    content: Buffer | null = null,
  ) => {
    const n: Node = { id: parent ? `I${++seq}` : 'ROOT', name, parent, folder, content, v: 1 };
    drive.set(n.id, n);
    return n;
  };
  const kids = (id: string) => [...drive.values()].filter((n) => n.parent === id);
  const pathOf = (n: Node): string =>
    n.parent === null ? '' : [pathOf(drive.get(n.parent)!), n.name].filter(Boolean).join('/');
  const byPath = (path: string) => [...drive.values()].find((n) => pathOf(n) === path);
  const item = (n: Node) => ({
    id: n.id,
    name: n.name,
    size: n.content?.length ?? 0,
    cTag: `c-${n.id}-${n.v}`,
    eTag: `e-${n.id}-${n.v}`,
    webUrl: `https://shashat.sharepoint.com/sites/x/${encodeURI(pathOf(n) || n.name)}`,
    lastModifiedDateTime: new Date(Date.UTC(2026, 11, 1) + n.v * 60_000).toISOString(),
    ...(n.folder ? { folder: { childCount: kids(n.id).length } } : { file: {} }),
    parentReference: { driveId: 'D1', ...(n.parent ? { id: n.parent } : {}) },
  });

  const body = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, base);
    const p = url.pathname;
    const send = (status: number, b: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    const fail = (status: number, message: string) => send(status, { error: { message } });
    if (p.endsWith('/oauth2/v2.0/token'))
      return send(200, { access_token: 'tok', expires_in: 3600 });
    if (req.headers.authorization !== 'Bearer tok') return fail(401, 'No token');
    if (p.startsWith('/v1.0/shares/')) return send(200, item(drive.get('ROOT')!));
    if (p === '/v1.0/drives/D1/root/delta') {
      const value = url.searchParams.get('token') === 'latest' ? [] : pendingDelta.map(item);
      pendingDelta = [];
      return send(200, { value, '@odata.deltaLink': `${base}/v1.0/drives/D1/root/delta?token=T` });
    }
    if ((req.method === 'PUT' || req.method === 'POST') && refuseWrites)
      return fail(403, 'Access denied');
    const named = (n: Node, name: string) => n.name.toLowerCase() === name.toLowerCase();
    let m = /^\/v1\.0\/drives\/D1\/items\/([^/:]+):\/(.+):\/content$/.exec(p);
    if (m && req.method === 'PUT') {
      const parent = drive.get(m[1]!);
      if (!parent?.folder) return fail(404, 'No such folder');
      const name = decodeURIComponent(m[2]!);
      const content = await body(req);
      let n = kids(parent.id).find((k) => named(k, name));
      if (n) {
        n.content = content;
        n.v++;
      } else n = add(parent.id, name, false, content);
      return send(200, item(n));
    }
    m = /^\/v1\.0\/drives\/D1\/items\/([^/:]+):\/(.+)$/.exec(p);
    if (m && req.method === 'GET') {
      const n = kids(m[1]!).find((k) => named(k, decodeURIComponent(m![2]!)));
      return n ? send(200, item(n)) : fail(404, 'Not found');
    }
    m = /^\/v1\.0\/drives\/D1\/items\/([^/:]+)\/children$/.exec(p);
    if (m && req.method === 'GET') return send(200, { value: kids(m[1]!).map(item) });
    if (m && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString()) as { name: string };
      if (kids(m[1]!).some((k) => named(k, b.name))) return fail(409, 'Name already exists');
      return send(201, item(add(m[1]!, b.name, true)));
    }
    m = /^\/v1\.0\/drives\/D1\/items\/([^/:]+)\/content$/.exec(p);
    if (m) {
      const n = drive.get(m[1]!);
      if (!n || n.folder) return fail(404, 'Not found');
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(n.content);
      }
      if (req.method === 'PUT') {
        const match = req.headers['if-match'];
        if (match && match !== item(n).eTag) return fail(412, 'The file changed');
        n.content = await body(req);
        n.v++;
        return send(200, item(n));
      }
    }
    m = /^\/v1\.0\/drives\/D1\/items\/([^/:]+)$/.exec(p);
    if (m && req.method === 'GET') {
      const n = drive.get(m[1]!);
      return n ? send(200, item(n)) : fail(404, 'Not found');
    }
    fail(404, `Not found: ${req.method} ${p}`);
  }

  /** A person saves the file in Excel (OneDrive reports it in the next delta unless `unseen`). */
  async function saveInExcel(id: string, edit: (ws: ExcelJS.Worksheet) => void, unseen = false) {
    const n = drive.get(id)!;
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(n.content! as unknown as ArrayBuffer);
    edit(book.worksheets[0]!);
    n.content = Buffer.from(await book.xlsx.writeBuffer());
    n.v++;
    if (!unseen) pendingDelta.push(n);
  }
  const sync = async () => (await as(t, ADMIN)).post('/onedrive/sync').expect(200);
  const sheetOf = async (id: string) => (await readQuoteSheet(drive.get(id)!.content!))!;

  const quoteBody = (tenderId: string, qty = '3') => ({
    tenderId,
    customerId,
    salespersonId: salesId,
    projectName: 'Mall screens',
    fxRates: { USD: '3.6725' },
    options: [
      {
        name: 'Option 1',
        sections: [
          {
            title: 'Display',
            lines: [
              {
                model: 'P2.5',
                description: 'LED wall 4 x 2 m',
                quantity: qty,
                unitCost: '1000',
                costCurrency: 'USD',
                marginPct: '50',
              },
              {
                model: 'INSTALL',
                description: 'Installation',
                quantity: '1',
                unitCost: '500',
                costCurrency: 'AED',
                marginPct: '40',
              },
            ],
          },
        ],
      },
    ],
  });

  /** Submit and approve through whatever steps the policy gives. */
  async function approve(id: string) {
    const sub = await (await as(t, EST)).post(`/quotations/${id}/submit`).send({}).expect(201);
    const requestId = sub.body.approval.id as string;
    for (let i = 0; i < 6; i++) {
      const q = await (await as(t, EST)).get(`/quotations/${id}`).expect(200);
      if (q.body.status === 'approved') return;
      for (const who of [MGR, OPS, CEO])
        await (await as(t, who)).post(`/approvals/requests/${requestId}/approve`).send({});
    }
    throw new Error('The quote was not approved');
  }

  let inquires: Node;
  let deal: { id: string; deal_no: string; deal_ref: string };
  let folderPath = '';
  let quoteId = '';
  let number = '';
  let copyId = '';
  const copyPath = () => `${folderPath}/${number} Costing (ERP).xlsx`;

  beforeAll(async () => {
    add(null, 'SHA-Pre-Sales-Orders', true);
    inquires = add('ROOT', 'Inquires', true);
    add(inquires.id, 'SHA-QT-25-0700 Tower B', true);
    graph = createServer((req, res) => {
      void handle(req, res).catch((e: Error) => {
        res.writeHead(500);
        res.end(e.message);
      });
    });
    await new Promise<void>((r) => graph.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(graph.address() as AddressInfo).port}`;
    Object.assign(process.env, {
      ONEDRIVE_TENANT_ID: 'tenant',
      ONEDRIVE_CLIENT_ID: 'client',
      ONEDRIVE_CLIENT_SECRET: 'secret',
      GRAPH_BASE_URL: `${base}/v1.0`,
      GRAPH_LOGIN_URL: base,
    });
    delete process.env.MIGRATION_SOURCE_ROOT;
    t = await setup();
    const managerId = await createUser(t, MGR, ['manager']);
    await createUser(t, OPS, ['ops_director']);
    await createUser(t, CEO, ['ceo']);
    await createUser(t, EST, ['estimator'], { managerId });
    salesId = await createUser(t, SALES, ['sales_engineer'], { managerId });
    customerId = (
      await (await as(t, SALES)).post('/customers').send({ name: 'Mall Owner LLC' }).expect(201)
    ).body.id;
    const admin = await as(t, ADMIN);
    await admin
      .post('/onedrive/connect')
      .send({ folderUrl: 'https://shashat.sharepoint.com/:f:/s/x/abc' })
      .expect(201);
    await sync();
  });
  afterAll(async () => {
    await teardown(t);
    graph.close();
  });

  it("makes a new deal's folder in the deals folder, named like SHASHAT's folders", async () => {
    const est = await as(t, EST);
    deal = (await est.post('/tenders').send({ title: 'Mall screens' }).expect(201)).body;
    await sync();
    const yy = deal.deal_ref.split('-')[1];
    folderPath = `Inquires/SHA-QT-${yy}-${deal.deal_no} Mall screens`;
    expect(byPath(folderPath)?.folder).toBe(true);
    const got = (await est.get(`/tenders/${deal.id}`).expect(200)).body;
    expect(got).toMatchObject({ folder_path: folderPath });
    expect(got.folder_web_url).toContain('sharepoint.com');
    // Asked again, the same folder: none is made twice.
    await sync();
    expect(kids(inquires.id).filter((k) => k.name.includes(`-${deal.deal_no} `))).toHaveLength(1);
  });

  it("writes the ERP's costing copy into the deal folder and rewrites it on every save", async () => {
    const est = await as(t, EST);
    const q = (await est.post('/quotations').send(quoteBody(deal.id)).expect(201)).body;
    quoteId = q.id;
    number = q.number;
    await sync();
    const copy = byPath(copyPath());
    expect(copy).toBeDefined();
    copyId = copy!.id;
    let sheet = await sheetOf(copyId);
    expect(sheet).toMatchObject({
      quotationId: q.id,
      number,
      revision: 0,
      fxRates: { USD: '3.6725' },
    });
    expect(sheet.options).toHaveLength(1);
    expect(
      sheet.options[0]!.lines.map((l) => [l.model, l.quantity, l.unitCost, l.marginPct]),
    ).toEqual([
      ['P2.5', '3', '1000', '50'],
      ['INSTALL', '1', '500', '40'],
    ]);
    let st = (await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body;
    expect(st).toMatchObject({
      connected: true,
      copy: { path: copyPath(), current: true, revision: 0 },
      edit: null,
      deal_folder: { path: folderPath },
    });
    expect(st.writes).toEqual([
      expect.objectContaining({ kind: 'costing_sheet', status: 'done', last_error: null }),
    ]);

    // Saved again in the ERP: the same file (by its id) takes the new figures.
    await est.put(`/quotations/${quoteId}`).send(quoteBody(deal.id, '4')).expect(200);
    await sync();
    expect(drive.get(copyId)!.v).toBe(2);
    sheet = await sheetOf(copyId);
    expect(sheet.options[0]!.lines[0]!.quantity).toBe('4');
    // OneDrive reports the ERP's own write: not an edit.
    pendingDelta.push(drive.get(copyId)!);
    await sync();
    // A save in the ERP with nothing new for the sheet writes nothing.
    await est.put(`/quotations/${quoteId}`).send({ notes: 'Lead time 6 weeks' }).expect(200);
    await sync();
    expect(drive.get(copyId)!.v).toBe(2);
    // Opened and saved in Excel with no change: not an edit either.
    await saveInExcel(copyId, () => undefined);
    await sync();
    st = (await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body;
    expect(st.edit).toBeNull();
  });

  it('keeps a sheet saved in Excel for a person; the quote changes only when it is imported', async () => {
    const est = await as(t, EST);
    await saveInExcel(copyId, (ws) => {
      ws.getCell('E9').value = 5;
    });
    await sync();
    const q = (await est.get(`/quotations/${quoteId}`).expect(200)).body;
    expect(q.options[0].sections[0].lines[0].quantity).toBe('4.0000');
    const st = (await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body;
    expect(st.edit).toMatchObject({ source: 'erp_copy', path: copyPath() });
    const note = await t.db
      .selectFrom('notifications')
      .select(['link'])
      .where('user_id', '=', salesId)
      .where('type', '=', 'quotation.sheet_edited')
      .executeTakeFirst();
    expect(note).toEqual({ link: `/quotations/${quoteId}` });

    // The salesperson sees it is waiting but cannot compare costs.
    const sales = await as(t, SALES);
    await sales.get(`/quotations/${quoteId}/sheet`).expect(200);
    await sales.get(`/quotations/${quoteId}/sheet/edit`).expect(403);

    const diff = (await est.get(`/quotations/${quoteId}/sheet/edit`).expect(200)).body;
    expect(diff).toMatchObject({ target: { kind: 'this' }, held: null, changed: true });
    expect(diff.options[0].lines).toEqual([
      expect.objectContaining({
        kind: 'changed',
        model: 'P2.5',
        changes: [expect.objectContaining({ field: 'quantity', before: '4', after: '5' })],
      }),
    ]);
    // 1000 USD x 3.6725 plus the 20% shipping estimate, at 50% margin, is
    // 8,814.00 a unit; the installation 833.33.
    expect(diff.options[0]).toMatchObject({ before_net: '36089.33', after_net: '44903.33' });

    const imported = (
      await est
        .post(`/quotations/${quoteId}/sheet/edit/import`)
        .send({ editId: diff.edit.id })
        .expect(201)
    ).body;
    expect(imported).toMatchObject({ id: quoteId, status: 'draft' });
    expect(imported.options[0].net_total).toBe('44903.33');
    // Imported once only.
    await est
      .post(`/quotations/${quoteId}/sheet/edit/import`)
      .send({ editId: diff.edit.id })
      .expect(409);
    await sync();
    expect((await sheetOf(copyId)).options[0]!.lines[0]!.quantity).toBe('5');
    expect((await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body.edit).toBeNull();
    const audit = await t.db
      .selectFrom('audit_log')
      .select('action')
      .where('entity_id', '=', quoteId)
      .where('action', 'in', ['quotation.sheet_edit_found', 'quotation.sheet_imported'])
      .execute();
    expect(audit.map((a) => a.action).sort()).toEqual([
      'quotation.sheet_edit_found',
      'quotation.sheet_imported',
    ]);
  });

  it("dismissing keeps the quote's figures and writes the sheet again", async () => {
    const est = await as(t, EST);
    await saveInExcel(copyId, (ws) => {
      ws.getCell('K9').value = 0.3;
    });
    await sync();
    await saveInExcel(copyId, (ws) => {
      ws.getCell('K9').value = 0.35;
    });
    await sync();
    // One notice for a run of saves (the first test's edit had its own).
    const notes = await t.db
      .selectFrom('notifications')
      .select('id')
      .where('user_id', '=', salesId)
      .where('type', '=', 'quotation.sheet_edited')
      .execute();
    expect(notes).toHaveLength(2);
    const st = (await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body;
    expect(st.edit).not.toBeNull();
    await est
      .post(`/quotations/${quoteId}/sheet/edit/dismiss`)
      .send({ editId: st.edit.id, note: '' })
      .expect(400);
    const after = (
      await est
        .post(`/quotations/${quoteId}/sheet/edit/dismiss`)
        .send({ editId: st.edit.id, note: 'The margin stays at 50%' })
        .expect(201)
    ).body;
    expect(after.edit).toBeNull();
    await sync();
    expect((await sheetOf(copyId)).options[0]!.lines[0]!.marginPct).toBe('50');
    const q = (await est.get(`/quotations/${quoteId}`).expect(200)).body;
    expect(q.options[0].net_total).toBe('44903.33');

    // Changed in Excel and changed back: nothing waits any more.
    await saveInExcel(copyId, (ws) => {
      ws.getCell('E9').value = 9;
    });
    await sync();
    expect((await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body.edit).not.toBeNull();
    await saveInExcel(copyId, (ws) => {
      ws.getCell('E9').value = 5;
    });
    await sync();
    expect((await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body.edit).toBeNull();
  });

  it('keeps an Excel save the ERP has not read yet before writing over the file', async () => {
    const est = await as(t, EST);
    await saveInExcel(
      copyId,
      (ws) => {
        ws.getCell('E10').value = 2;
      },
      true, // the delta has not brought it yet
    );
    await est.put(`/quotations/${quoteId}`).send(quoteBody(deal.id, '6')).expect(200);
    await sync();
    const sheet = await sheetOf(copyId);
    expect(sheet.options[0]!.lines.map((l) => l.quantity)).toEqual(['6', '1']);
    const diff = (await est.get(`/quotations/${quoteId}/sheet/edit`).expect(200)).body;
    expect(diff.options[0].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: 'INSTALL',
          changes: [expect.objectContaining({ field: 'quantity', before: '1', after: '2' })],
        }),
      ]),
    );
    await est
      .post(`/quotations/${quoteId}/sheet/edit/dismiss`)
      .send({ editId: diff.edit.id, note: 'One installation only' })
      .expect(201);
  });

  it('saves the PDF sent to the customer in the deal folder, and imports into a new revision once sent', async () => {
    const est = await as(t, EST);
    await bidDecided(t, quoteId);
    await approve(quoteId);
    await est.post(`/quotations/${quoteId}/send`).send({}).expect(201);
    await sync();
    expect(byPath(`${folderPath}/${number}.pdf`)?.content?.subarray(0, 4).toString()).toBe('%PDF');
    let st = (await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body;
    expect(st.writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'quote_pdf',
          status: 'done',
          path: `${folderPath}/${number}.pdf`,
        }),
      ]),
    );

    await saveInExcel(copyId, (ws) => {
      ws.getCell('E9').value = 7;
    });
    await sync();
    const diff = (await est.get(`/quotations/${quoteId}/sheet/edit`).expect(200)).body;
    expect(diff.target).toMatchObject({ kind: 'new_revision' });
    const rev = (
      await est
        .post(`/quotations/${quoteId}/sheet/edit/import`)
        .send({ editId: diff.edit.id })
        .expect(201)
    ).body;
    expect(rev).toMatchObject({ number, revision: 1, status: 'draft' });
    expect(rev.id).not.toBe(quoteId);
    expect(rev.options[0].sections[0].lines.map((l: { quantity: string }) => l.quantity)).toEqual([
      '7.0000',
      '1.0000',
    ]);
    const old = (await est.get(`/quotations/${quoteId}`).expect(200)).body;
    expect(old.status).toBe('superseded');
    await sync();
    // The same copy, now of revision 1.
    const sheet = await sheetOf(copyId);
    expect(sheet).toMatchObject({ quotationId: rev.id, revision: 1 });
    st = (await est.get(`/quotations/${rev.id}/sheet`).expect(200)).body;
    expect(st).toMatchObject({ copy: { current: true, revision: 1 }, edit: null });
    quoteId = rev.id;
  });

  it('keeps a refused write waiting with the reason and retries it', async () => {
    const est = await as(t, EST);
    refuseWrites = true;
    await est.put(`/quotations/${quoteId}`).send(quoteBody(deal.id, '8')).expect(200);
    await sync();
    let st = (await est.get(`/quotations/${quoteId}/sheet`).expect(200)).body;
    const failed = st.writes.find((w: { kind: string }) => w.kind === 'costing_sheet');
    expect(failed).toMatchObject({ status: 'pending', attempts: 1 });
    expect(failed.last_error).toMatch(/Files\.ReadWrite\.All/);
    refuseWrites = false;
    st = (await est.post(`/quotations/${quoteId}/sheet/write`).send({}).expect(201)).body;
    expect(st.writes.find((w: { kind: string }) => w.kind === 'costing_sheet')).toMatchObject({
      status: 'done',
      last_error: null,
    });
    expect((await sheetOf(copyId)).options[0]!.lines[0]!.quantity).toBe('8');
  });

  it("tells the ERP's spreadsheet that the costing copy is read-only", async () => {
    const admin = await as(t, ADMIN);
    const res = await admin
      .get(`/onedrive/item?path=${encodeURIComponent(copyPath())}`)
      .expect(200);
    expect(res.body.erp_copy).toEqual({ quotation_id: quoteId, number });
  });

  it('uses the folder a deal already has from before the ERP', async () => {
    const est = await as(t, EST);
    const old = (await est.post('/tenders').send({ title: 'Old tower' }).expect(201)).body;
    // The deal number SHASHAT's folder carries (deals from before the ERP keep theirs).
    await t.db
      .updateTable('tenders')
      .set({ deal_no: '700', number: '700' })
      .where('id', '=', old.id)
      .execute();
    const q = (await est.post('/quotations').send(quoteBody(old.id)).expect(201)).body;
    await sync();
    // Found by its quote number, whatever its year and wording: no second folder.
    expect(
      kids(inquires.id)
        .filter((k) => /-0*700\b/.test(k.name))
        .map((k) => k.name),
    ).toEqual(['SHA-QT-25-0700 Tower B']);
    expect(byPath(`Inquires/SHA-QT-25-0700 Tower B/${q.number} Costing (ERP).xlsx`)).toBeDefined();
    const got = (await est.get(`/tenders/${old.id}`).expect(200)).body;
    expect(got.folder_path).toBe('Inquires/SHA-QT-25-0700 Tower B');
  });
});
