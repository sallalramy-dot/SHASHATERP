import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import ExcelJS from 'exceljs';
import { as, setup, teardown, TestContext } from './helpers';

/**
 * Live OneDrive link through Microsoft Graph (a fake Graph server here): the
 * folder is indexed from its link, a costing workbook saved in Excel online
 * comes back as the next revision of its costing sheet, and project files are
 * listed and opened from OneDrive with their Excel-online address.
 */
describe('OneDrive live sync (e2e)', () => {
  let t: TestContext;
  let graph: Server;
  let base = '';
  const ADMIN = 'admin@test.local';
  const FOLDER = 'SHA-QT-25-901 Gulf Signs LED';
  const FILE = `Inquires/${FOLDER}/QT-901 Quote.xlsx`;
  let workbook: Buffer;
  let ctag = 'c1';
  let modified = new Date(Date.now() + 60_000).toISOString();
  let pendingDelta: unknown[] = [];
  let deltaCalls = 0;
  let costingId: string;

  const fileItem = () => ({
    id: 'F1',
    name: 'QT-901 Quote.xlsx',
    size: workbook.length,
    cTag: ctag,
    webUrl: `https://shashat.sharepoint.com/sites/x/${encodeURI(FILE)}`,
    lastModifiedDateTime: modified,
    file: {},
    parentReference: { driveId: 'D1', id: 'Q901' },
  });

  async function makeWorkbook(qty: number) {
    const book = new ExcelJS.Workbook();
    const ws = book.addWorksheet('Option A');
    ws.addRow(['Model', 'Description', 'Quantity', 'Unit Cost (Dist.)', 'Margin', 'Total AED']);
    ws.addRow([
      'P10',
      'LED panel',
      qty,
      100,
      0.5,
      { formula: 'C2*D2/(1-E2)*3.6725', result: qty * 734.5 },
    ]);
    ws.addRow([]);
    ws.addRow(['Total Cost', '', '', qty * 100]);
    ws.addRow(['Total Price', '', '', qty * 200]);
    ws.addRow(['USD Exchange Rate']);
    ws.addRow([3.6725]);
    const q = book.addWorksheet('Quote');
    q.addRow(['QUOTATION']);
    q.addRow(['Project Name: Gulf Signs LED wall']);
    q.addRow(['Quote Ref: SHA-QT-25-901']);
    workbook = Buffer.from(await book.xlsx.writeBuffer());
  }

  beforeAll(async () => {
    await makeWorkbook(10);
    graph = createServer((req, res) => {
      const url = new URL(req.url!, base);
      const send = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const p = url.pathname;
      if (p.endsWith('/oauth2/v2.0/token')) return send({ access_token: 'tok', expires_in: 3600 });
      if (req.headers.authorization !== 'Bearer tok') {
        res.writeHead(401);
        return res.end('{}');
      }
      if (p.startsWith('/v1.0/shares/'))
        return send({
          id: 'ROOT',
          name: 'SHA-Pre-Sales-Orders',
          folder: { childCount: 1 },
          webUrl: 'https://shashat.sharepoint.com/sites/x/SHA-Pre-Sales-Orders',
          parentReference: { driveId: 'D1' },
        });
      if (p === '/v1.0/drives/D1/root/delta') {
        if (url.searchParams.get('token') === 'latest')
          return send({
            value: [],
            '@odata.deltaLink': `${base}/v1.0/drives/D1/root/delta?token=T1`,
          });
        deltaCalls++;
        const value = pendingDelta;
        pendingDelta = [];
        return send({
          value,
          '@odata.deltaLink': `${base}/v1.0/drives/D1/root/delta?token=T${deltaCalls + 1}`,
        });
      }
      const children: Record<string, unknown[]> = {
        ROOT: [{ id: 'INQ', name: 'Inquires', folder: {}, parentReference: { id: 'ROOT' } }],
        INQ: [{ id: 'Q901', name: FOLDER, folder: {}, parentReference: { id: 'INQ' } }],
        Q901: [fileItem()],
      };
      const m = /^\/v1\.0\/drives\/D1\/items\/([^/]+)\/(children|content)$/.exec(p);
      if (m && m[2] === 'children') return send({ value: children[m[1]!] ?? [] });
      if (m && m[2] === 'content' && m[1] === 'F1') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(workbook);
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Not found: ${p}` } }));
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
    // A quote and its costing sheet, as the OneDrive import loaded them.
    const quote = await t.db
      .insertInto('legacy_documents')
      .values({
        company_id: t.companyId,
        document_type: 'quotation',
        number: 'SHA-QT-25-901',
        project_ref: 'SHA-QT-25-901',
        data: JSON.stringify({ number: 'SHA-QT-25-901' }),
        source_path: `Inquires/${FOLDER}/QT-901.pdf`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect(quote.id).toBeTruthy();
    const c = await t.db
      .insertInto('legacy_documents')
      .values({
        company_id: t.companyId,
        document_type: 'costing_sheet',
        number: 'SHA-QT-25-901',
        project_ref: 'SHA-QT-25-901',
        data: JSON.stringify({
          number: 'SHA-QT-25-901',
          options: [{ tab: 'Option A', fx: { EUR: 4.1 }, lines: [{ model: 'P10', quantity: 8 }] }],
        }),
        source_path: FILE,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    costingId = c.id;
  });
  afterAll(async () => {
    await teardown(t);
    graph.close();
  });

  const latest = () =>
    t.db
      .selectFrom('legacy_documents')
      .selectAll()
      .where('document_type', '=', 'costing_sheet')
      .where('number', '=', 'SHA-QT-25-901')
      .orderBy('revision', 'desc')
      .executeTakeFirstOrThrow();

  it('validates Microsoft change-notification subscriptions without sign-in', async () => {
    const { default: request } = await import('supertest');
    const res = await request(t.app.getHttpServer())
      .post('/api/v1/onedrive/notifications?validationToken=hello%20graph')
      .expect(200);
    expect(res.text).toBe('hello graph');
    expect(res.headers['content-type']).toMatch(/text\/plain/);
  });

  it('connects the folder from its link and catches up with a workbook saved since the import', async () => {
    const admin = await as(t, ADMIN);
    let res = await admin.get('/onedrive/status').expect(200);
    expect(res.body).toMatchObject({ configured: true, source: null });
    await admin
      .post('/onedrive/connect')
      .send({ folderUrl: 'https://shashat.sharepoint.com/:f:/s/x/abc' })
      .expect(201);
    res = await admin.post('/onedrive/sync').expect(200);
    expect(res.body.source).toMatchObject({
      status: 'live',
      files: 1,
      folders: 2,
      last_error: null,
    });

    const doc = await latest();
    expect(doc.revision).toBe(1);
    expect(doc.source_path).toBe(FILE);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- free-form JSON
    const data = doc.data as Record<string, any>;
    expect(data.options[0].lines[0]).toMatchObject({ model: 'P10', quantity: 10, unit_cost: 100 });
    expect(data.options[0].usd_rate).toBe(3.6725);
    expect(data.options[0].fx).toEqual({ EUR: 4.1 }); // kept from the ERP
    expect(data.title).toBe('Gulf Signs LED wall');
    expect(data.edit_note).toBe('Saved in Excel');
  });

  it('turns the next save in Excel online into a new revision, and ignores a save with no change', async () => {
    const admin = await as(t, ADMIN);
    const before = await admin.get('/onedrive/changes').expect(200);
    await makeWorkbook(12);
    ctag = 'c2';
    modified = new Date(Date.now() + 120_000).toISOString();
    pendingDelta = [fileItem()];
    await admin.post('/onedrive/sync').expect(200);
    const doc = await latest();
    expect(doc.revision).toBe(2);
    expect(
      (doc.data as { options: { lines: { quantity: number }[] }[] }).options[0]!.lines[0]!.quantity,
    ).toBe(12);
    const ch = await admin.get(`/onedrive/changes?since=${before.body.seq}`).expect(200);
    expect(ch.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'costing',
          number: 'SHA-QT-25-901',
          id: doc.id,
          revision: 2,
        }),
        expect.objectContaining({ kind: 'file', path: FILE }),
      ]),
    );

    ctag = 'c3'; // saved again, same figures
    pendingDelta = [fileItem()];
    await admin.post('/onedrive/sync').expect(200);
    expect((await latest()).revision).toBe(2);
  });

  it('lists and opens project files from OneDrive, with their Excel-online address', async () => {
    const admin = await as(t, ADMIN);
    const files = await admin.get(`/migration/history/${costingId}/files`).expect(200);
    expect(files.body.master_sheet).toBe(FILE);
    expect(files.body.files[0].web_url).toContain('sharepoint.com');
    const doc = await admin.get(`/migration/history/${(await latest()).id}`).expect(200);
    expect(doc.body.source_web_url).toContain('QT-901');
    const file = await admin
      .get(`/migration/project-file?path=${encodeURIComponent(FILE)}`)
      .buffer(true)
      .expect(200);
    expect(file.headers['content-type']).toContain('spreadsheetml');
  });

  it('gives the in-ERP spreadsheet the workbook it edits in Excel', async () => {
    const admin = await as(t, ADMIN);
    const res = await admin.get(`/onedrive/item?path=${encodeURIComponent(FILE)}`).expect(200);
    expect(res.body).toMatchObject({
      path: FILE,
      name: 'QT-901 Quote.xlsx',
      drive_id: 'D1',
      item_id: 'F1',
      microsoft: { tenant_id: 'tenant', client_id: 'client' },
    });
    expect(res.body.web_url).toContain('sharepoint.com');
    await admin.get('/onedrive/item?path=Inquires/missing.xlsx').expect(404);
  });

  it('tells the costing screen where each line sits, to write an ERP edit back into Excel', async () => {
    const admin = await as(t, ADMIN);
    const res = await admin
      .get(`/onedrive/costing-layout?path=${encodeURIComponent(FILE)}`)
      .expect(200);
    expect(res.body.tabs).toEqual([
      {
        tab: 'Option A',
        header_row: 1,
        columns: expect.objectContaining({ model: 0, quantity: 2, unit_cost: 3, margin: 4 }),
        lines: [{ row: 2, model: 'P10', description: 'LED panel', formulas: ['total_aed'] }],
        end_row: 4,
        usd_rate_cell: { row: 7, col: 0 },
      },
    ]);
  });

  it('follows a renamed inquiry folder and forgets a deleted file', async () => {
    const admin = await as(t, ADMIN);
    pendingDelta = [
      {
        id: 'Q901',
        name: 'SHA-QT-25-901 Gulf Signs (won)',
        folder: {},
        parentReference: { id: 'INQ' },
      },
    ];
    await admin.post('/onedrive/sync').expect(200);
    const row = await t.db
      .selectFrom('onedrive_items')
      .select('path')
      .where('item_id', '=', 'F1')
      .executeTakeFirstOrThrow();
    expect(row.path).toBe('Inquires/SHA-QT-25-901 Gulf Signs (won)/QT-901 Quote.xlsx');
    pendingDelta = [{ id: 'F1', deleted: {}, parentReference: { id: 'Q901' } }];
    await admin.post('/onedrive/sync').expect(200);
    const gone = await t.db
      .selectFrom('onedrive_items')
      .select('path')
      .where('item_id', '=', 'F1')
      .executeTakeFirst();
    expect(gone).toBeUndefined();
  });
});
