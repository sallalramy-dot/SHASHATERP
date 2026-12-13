import { as, createUser, setup, teardown, TestContext } from './helpers';

/**
 * Item master to the standard agreed on 3 Dec 2026 (docs/standards.md §4,
 * ENG-1) and the purchase price / standard cost split (ENG-4).
 */
describe('item master (e2e)', () => {
  let t: TestContext;
  const ENG = 'engineer@test.local';
  const OPS = 'ops@test.local';
  const SALES = 'sales@test.local';

  beforeAll(async () => {
    t = await setup();
    await createUser(t, ENG, ['engineer']);
    await createUser(t, OPS, ['ops_director']);
    await createUser(t, SALES, ['sales_engineer']);
  });
  afterAll(() => teardown(t));

  const bought = (sku: string, extra: object = {}) => ({
    sku,
    name: `${sku} item`,
    kind: 'component',
    brand: 'Shure',
    mpn: sku,
    ...extra,
  });

  it('gives every item a permanent SHA-ITM code', async () => {
    const eng = await as(t, ENG);
    const a = await eng.post('/products').send(bought('MXA910')).expect(201);
    const b = await eng.post('/products').send(bought('MXA920')).expect(201);
    expect(a.body.item_code).toBe('SHA-ITM-00001');
    expect(b.body.item_code).toBe('SHA-ITM-00002');
    // Products written by scripts get one too, and nobody can change it.
    await t.db
      .insertInto('products')
      .values({ company_id: t.companyId, sku: 'SCRIPTED', name: 'Scripted item' })
      .execute();
    const scripted = await t.db
      .selectFrom('products')
      .select('item_code')
      .where('sku', '=', 'SCRIPTED')
      .executeTakeFirstOrThrow();
    expect(scripted.item_code).toBe('SHA-ITM-00003');
    await expect(
      t.db
        .updateTable('products')
        .set({ item_code: 'SHA-ITM-99999' })
        .where('sku', '=', 'SCRIPTED')
        .execute(),
    ).rejects.toThrow(/never changes/);
    const found = await eng.get('/products?search=ITM-00002').expect(200);
    expect(found.body.map((p: { sku: string }) => p.sku)).toEqual(['MXA920']);
  });

  it('keeps units and categories to the agreed lists', async () => {
    const eng = await as(t, ENG);
    const each = await eng
      .post('/products')
      .send(bought('U-EA', { uom: 'EA' }))
      .expect(201);
    expect(each.body.uom).toBe('pcs');
    const area = await eng
      .post('/products')
      .send(bought('U-M2', { uom: 'm2' }))
      .expect(201);
    expect(area.body.uom).toBe('m²');
    const kg = await eng
      .post('/products')
      .send(bought('U-KG', { uom: 'kg' }))
      .expect(422);
    expect(kg.body.message).toMatch(/pcs, m, m², set, lot, hour, day/);

    await eng
      .post('/products')
      .send(bought('C-1', { category: 'Gadgets' }))
      .expect(422);
    const ok = await eng
      .post('/products')
      .send(bought('C-2', { category: 'Audio & AV' }))
      .expect(201);
    expect(ok.body.category).toBe('Audio & AV');

    const lists = await eng.get('/item-master').expect(200);
    expect(lists.body.units).toEqual(['pcs', 'm', 'm²', 'set', 'lot', 'hour', 'day']);
    expect(lists.body.families.map((f: { code: string }) => f.code)).toEqual([
      'BCMS',
      'BVMS',
      'LAWN',
      'SAHM',
    ]);
    // The lists belong to settings: the Operations Director edits them here.
    await eng.post('/item-master/categories').send({ name: 'Gadgets' }).expect(403);
    const ops = await as(t, OPS);
    await ops.post('/item-master/categories').send({ name: 'Gadgets' }).expect(201);
    await ops.post('/item-master/categories').send({ name: 'Gadgets' }).expect(409);
    await eng
      .post('/products')
      .send(bought('C-1', { category: 'Gadgets' }))
      .expect(201);
    await ops.patch('/item-master/categories/Gadgets').send({ isActive: false }).expect(200);
    await eng
      .post('/products')
      .send(bought('C-3', { category: 'Gadgets' }))
      .expect(422);
  });

  it('identifies bought-in items by brand + manufacturer part number', async () => {
    const eng = await as(t, ENG);
    const missing = await eng
      .post('/products')
      .send({ sku: 'NO-BRAND', name: 'Something', kind: 'component' })
      .expect(422);
    expect(missing.body.message).toMatch(/brand and the manufacturer part number/);
    // Services need neither.
    await eng
      .post('/products')
      .send({ sku: 'INSTALL', name: 'Installation', kind: 'service' })
      .expect(201);
    // Spaces and letter case do not make a different item.
    const dup = await eng
      .post('/products')
      .send(bought('MXA910-COPY', { brand: 'SHURE', mpn: 'mxa 910' }))
      .expect(409);
    expect(dup.body.message).toMatch(/already item SHA-ITM-00001/);
  });

  it('numbers own products FAMILY-NNNN-REV in their family', async () => {
    const eng = await as(t, ENG);
    const own = (sku: string, extra: object = {}) => ({
      sku,
      name: sku,
      kind: 'finished_good',
      isManufactured: true,
      isPurchased: false,
      ...extra,
    });
    const noFamily = await eng.post('/products').send(own('LAWNLED-P1.8')).expect(422);
    expect(noFamily.body.message).toMatch(/need a family/);
    const p18 = await eng
      .post('/products')
      .send(own('LAWNLED-P1.8', { family: 'LAWN' }))
      .expect(201);
    expect(p18.body.part_number).toBe('LAWN-0001-A');
    const p15 = await eng
      .post('/products')
      .send(own('LAWNLED-P1.5', { family: 'LAWN' }))
      .expect(201);
    expect(p15.body.part_number).toBe('LAWN-0002-A');
    // An existing number can be entered; the counter moves past it.
    const old = await eng
      .post('/products')
      .send(own('LAWNLED-P2.5', { partNumber: 'LAWN-0012-A' }))
      .expect(201);
    expect(old.body).toMatchObject({ family: 'LAWN', part_number: 'LAWN-0012-A' });
    const next = await eng
      .post('/products')
      .send(own('LAWNLED-P3.9', { family: 'LAWN' }))
      .expect(201);
    expect(next.body.part_number).toBe('LAWN-0013-A');
    await eng
      .post('/products')
      .send(own('LAWNLED-COPY', { partNumber: 'LAWN-0012-A' }))
      .expect(409);
    // Software: no revision letter; the version is a field.
    const vms = await eng
      .post('/products')
      .send(own('BARQVMS-SERVER', { kind: 'service', family: 'BVMS', softwareVersion: '2.0' }))
      .expect(201);
    expect(vms.body).toMatchObject({ part_number: 'BVMS-0001', software_version: '2.0' });
    // Bought-in items have no SHASHAT part number.
    await eng
      .post('/products')
      .send(bought('NOT-OURS', { family: 'LAWN' }))
      .expect(422);

    // The revision letter only moves forward.
    const b = await eng.patch(`/products/${p18.body.id}`).send({ partRevision: 'B' }).expect(200);
    expect(b.body.part_number).toBe('LAWN-0001-B');
    await eng.patch(`/products/${p18.body.id}`).send({ partRevision: 'A' }).expect(422);
    await eng.patch(`/products/${p18.body.id}`).send({ partRevision: 'I' }).expect(400);

    // A family with part numbers keeps its software flag.
    const ops = await as(t, OPS);
    await ops.patch('/item-master/families/LAWN').send({ isSoftware: true }).expect(409);
    await ops.post('/item-master/families').send({ code: 'TEST', name: 'Test series' }).expect(201);
    await ops.post('/item-master/families').send({ code: 'TEST', name: 'Again' }).expect(409);
  });

  it('splits the purchase price from the standard cost Manufacturing sets (ENG-4)', async () => {
    const eng = await as(t, ENG);
    const ops = await as(t, OPS);
    const part = await eng
      .post('/products')
      .send(
        bought('MOD-P1.8', { purchasePrice: '40', costCurrency: 'AED', supplierDiscountPct: '10' }),
      )
      .expect(201);
    const cost = await ops.get(`/products/${part.body.id}/cost`).expect(200);
    expect(cost.body).toMatchObject({
      unitCost: '36.000000',
      source: 'purchase_price',
      currency: 'AED',
    });

    // The old field name is refused with a pointer to the right place.
    const old = await eng
      .post('/products')
      .send(bought('OLD-FIELD', { standardCost: '10' }))
      .expect(400);
    expect(JSON.stringify(old.body)).toMatch(/set by Manufacturing/);

    // An own product without a standard cost uses the costing-sheet cost carried over.
    const screen = await eng
      .post('/products')
      .send({
        sku: 'LAWNLED-P2.0',
        name: 'LawnLED P2.0',
        kind: 'finished_good',
        isManufactured: true,
        isPurchased: false,
        family: 'LAWN',
        purchasePrice: '1000',
        costCurrency: 'AED',
      })
      .expect(201);
    let screenCost = await ops.get(`/products/${screen.body.id}/cost`).expect(200);
    expect(screenCost.body).toMatchObject({ unitCost: '1000.000000', source: 'purchase_price' });

    await eng
      .put(`/products/${screen.body.id}/standard-cost`)
      .send({ standardCost: '850', note: 'BoM + 3 h assembly' })
      .expect(403);
    await ops
      .put(`/products/${screen.body.id}/standard-cost`)
      .send({ standardCost: '850', note: '' })
      .expect(400);
    const set = await ops
      .put(`/products/${screen.body.id}/standard-cost`)
      .send({ standardCost: '850', note: 'BoM + 3 h assembly' })
      .expect(200);
    expect(set.body).toMatchObject({
      standard_cost: '850.000000',
      standard_cost_note: 'BoM + 3 h assembly',
    });
    screenCost = await ops.get(`/products/${screen.body.id}/cost`).expect(200);
    expect(screenCost.body).toMatchObject({ unitCost: '850.000000', source: 'standard_cost' });
    const page = await eng.get(`/products/${screen.body.id}`).expect(200);
    expect(page.body.standard_cost_set_by_name).toBeTruthy();
    // An engineer's edit cannot touch it.
    await eng.patch(`/products/${screen.body.id}`).send({ standardCost: '1' }).expect(400);
  });

  it('finds imported duplicates and marks the one to drop', async () => {
    const eng = await as(t, ENG);
    const keep = await eng
      .post('/products')
      .send(bought('BS-XT1144', { brand: 'BrightSign' }))
      .expect(201);
    const drop = await eng
      .post('/products')
      .send({ sku: 'BS.XT1144', name: 'XT1144 player', kind: 'service' })
      .expect(201);
    let list = await eng.get('/products').expect(200);
    const flag = (id: string) =>
      list.body.find((p: { id: string }) => p.id === id).possible_duplicates as number;
    expect(flag(keep.body.id)).toBe(1);
    expect(flag(drop.body.id)).toBe(1);
    const page = await eng.get(`/products/${drop.body.id}`).expect(200);
    expect(page.body.duplicate_candidates).toEqual([
      expect.objectContaining({ id: keep.body.id, reason: 'same model code' }),
    ]);

    // Not while a BoM still uses it.
    const kit = await eng
      .post('/products')
      .send({ sku: 'PLAYER-KIT', name: 'Player kit', kind: 'assembly', family: 'LAWN' })
      .expect(201);
    const bom = await eng.post(`/products/${kit.body.id}/boms`).send({}).expect(201);
    await eng
      .put(`/boms/${bom.body.id}`)
      .send({ lines: [{ componentProductId: keep.body.id, quantity: '1' }] })
      .expect(200);
    const used = await eng
      .post(`/products/${keep.body.id}/duplicate-of`)
      .send({ keepId: drop.body.id })
      .expect(409);
    expect(used.body.message).toMatch(/component of PLAYER-KIT rev 1/);

    const marked = await eng
      .post(`/products/${drop.body.id}/duplicate-of`)
      .send({ keepId: keep.body.id })
      .expect(201);
    expect(marked.body.duplicate_of).toBe(keep.body.id);
    list = await eng.get('/products').expect(200);
    expect(flag(keep.body.id)).toBe(0);
    const dropped = await eng.get(`/products/${drop.body.id}`).expect(200);
    expect(dropped.body).toMatchObject({
      status: 'inactive',
      duplicate_of_item_code: keep.body.item_code,
    });
    await eng.patch(`/products/${drop.body.id}`).send({ status: 'active' }).expect(409);
    await eng.post(`/products/${drop.body.id}/duplicate-of`).send({ keepId: null }).expect(201);
    expect((await eng.get(`/products/${drop.body.id}`).expect(200)).body.status).toBe('active');
    const sales = await as(t, SALES);
    await sales
      .post(`/products/${drop.body.id}/duplicate-of`)
      .send({ keepId: keep.body.id })
      .expect(403);
  });
});
