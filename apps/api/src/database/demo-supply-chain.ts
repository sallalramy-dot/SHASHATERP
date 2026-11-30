import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DEFAULT_LOCATIONS, locationBarcode } from '../modules/inventory/warehouses.service';
import type { DB } from './schema';

/** One warehouse (MAIN) with its standard locations, if the company has none. */
export async function ensureMainWarehouse(trx: Kysely<DB>, companyId: string) {
  const any = await trx
    .selectFrom('warehouses')
    .select('id')
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (any) return any.id;
  const w = await trx
    .insertInto('warehouses')
    .values({ company_id: companyId, code: 'MAIN', name: 'Main warehouse' })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('locations')
    .values(
      DEFAULT_LOCATIONS.map((l) => ({
        company_id: companyId,
        warehouse_id: w.id,
        code: l.code,
        name: l.name,
        kind: l.kind,
        barcode: locationBarcode('MAIN', l.code),
      })),
    )
    .execute();
  return w.id;
}

/**
 * Sample supply-chain data for trying Phase 3 locally: rack locations,
 * three fictitious suppliers (two approved, one prospective) with price
 * lists for the demo products, lot/serial/inspection settings, a little
 * opening stock and two reorder rules. Runs only with demo users, once.
 */
export async function seedDemoSupplyChain(trx: Kysely<DB>, companyId: string, adminId: string) {
  const exists = await trx
    .selectFrom('suppliers')
    .select('id')
    .where('company_id', '=', companyId)
    .where('code', '=', 'DEMO-LED')
    .executeTakeFirst();
  if (exists) return;
  const warehouseId = await ensureMainWarehouse(trx, companyId);
  const wh = await trx
    .selectFrom('warehouses')
    .select('code')
    .where('id', '=', warehouseId)
    .executeTakeFirstOrThrow();

  // Rack A, two shelves, two bins each.
  const bins: Record<string, string> = {};
  for (const shelf of ['01', '02'])
    for (const bin of ['01', '02']) {
      const code = `A-${shelf}-${bin}`;
      const row = await trx
        .insertInto('locations')
        .values({
          company_id: companyId,
          warehouse_id: warehouseId,
          code,
          name: `Rack A, shelf ${shelf}, bin ${bin}`,
          kind: 'storage',
          zone: 'A',
          rack: 'A',
          shelf,
          bin,
          barcode: locationBarcode(wh.code, code),
        })
        .onConflict((oc) => oc.columns(['warehouse_id', 'code']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (row) bins[code] = row.id;
    }

  const product = async (sku: string) =>
    (await trx
      .selectFrom('products')
      .select(['id', 'uom'])
      .where('company_id', '=', companyId)
      .where('sku', '=', sku)
      .executeTakeFirst()) ?? null;

  // LED panels are bought by production batch (colour and brightness bins
  // must match within a wall), so they are lot-tracked and inspected;
  // receiving cards carry serial numbers.
  const settings: [
    string,
    Partial<{ tracking: 'lot' | 'serial'; requires_inspection: boolean }>,
  ][] = [
    ['LawnLED-P1.8S-IN-COB-H', { tracking: 'lot', requires_inspection: true }],
    ['LawnLED-P1.5S-IN-COB-H', { tracking: 'lot', requires_inspection: true }],
    ['DEMO-MOD-P1.8', { tracking: 'lot', requires_inspection: true }],
    ['DEMO-RCV-CARD', { tracking: 'serial' }],
  ];
  for (const [sku, set] of settings)
    await trx
      .updateTable('products')
      .set(set)
      .where('company_id', '=', companyId)
      .where('sku', '=', sku)
      .execute();

  const supplier = async (v: {
    code: string;
    name: string;
    status: 'approved' | 'prospective';
    currency: string;
    country: string;
    category: string;
    payment_terms: string;
    incoterms: string | null;
    lead_time_days: number;
  }) =>
    (
      await trx
        .insertInto('suppliers')
        .values({
          company_id: companyId,
          ...v,
          address: JSON.stringify({ country: v.country }),
          bank_details: '{}',
          created_by: adminId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const led = await supplier({
    code: 'DEMO-LED',
    name: 'Demo LED Display Manufacturing Co.',
    status: 'approved',
    currency: 'USD',
    country: 'China',
    category: 'LED displays and modules',
    payment_terms: '30% advance, 70% before shipment',
    incoterms: 'FOB Shenzhen',
    lead_time_days: 28,
  });
  const metal = await supplier({
    code: 'DEMO-METAL',
    name: 'Demo Metal Works LLC',
    status: 'approved',
    currency: 'AED',
    country: 'United Arab Emirates',
    category: 'Brackets, frames, fabrication',
    payment_terms: '30 days from invoice',
    incoterms: 'Delivered, KIZAD Abu Dhabi',
    lead_time_days: 10,
  });
  const elec = await supplier({
    code: 'DEMO-ELEC',
    name: 'Demo Electronics Trading FZE',
    status: 'prospective',
    currency: 'USD',
    country: 'United Arab Emirates',
    category: 'Power supplies, control cards',
    payment_terms: '100% on delivery',
    incoterms: 'Delivered, Abu Dhabi',
    lead_time_days: 7,
  });

  const prices: [string, string, string, string, boolean][] = [
    // supplier, sku, unit price, currency, preferred
    [led, 'LawnLED-P1.8S-IN-COB-H', '1246.96', 'USD', true],
    [led, 'LawnLED-P1.5S-IN-COB-H', '1654.18', 'USD', true],
    [led, 'DEMO-MOD-P1.8', '38.50', 'USD', true],
    [led, 'DEMO-HUB', '6.20', 'USD', true],
    [led, 'DEMO-RCV-CARD', '18.00', 'USD', false],
    [led, 'DEMO-PSU-200W', '11.40', 'USD', false],
    [elec, 'DEMO-RCV-CARD', '16.50', 'USD', true],
    [elec, 'DEMO-PSU-200W', '10.90', 'USD', true],
    [metal, 'LED-WALL-MOUNT', '3850.00', 'AED', true],
    [metal, 'LED-SURROUND-FRAME', '3850.00', 'AED', true],
    [metal, 'DEMO-CAB-FRAME', '88.00', 'AED', true],
  ];
  for (const [supplierId, sku, price, currency, preferred] of prices) {
    const p = await product(sku);
    if (!p) continue;
    await trx
      .insertInto('supplier_items')
      .values({
        company_id: companyId,
        supplier_id: supplierId,
        product_id: p.id,
        unit_price: price,
        currency,
        is_preferred: preferred,
        lead_time_days: null,
      })
      .execute();
  }

  // Opening stock (illustrative), posted like any other movement so the
  // ledger, balances and average cost agree.
  const opening: [string, string, string, string][] = [
    // sku, bin, quantity, unit cost AED
    ['DEMO-HUB', 'A-01-01', '200', '22.85'],
    ['DEMO-PSU-200W', 'A-01-02', '120', '42.01'],
    ['DEMO-CAB-FRAME', 'A-02-01', '30', '88.00'],
    ['CABLING-1.8PP', 'A-02-02', '2', '3685.00'],
  ];
  const source = (await sql<{ id: string }>`SELECT gen_random_uuid() AS id`.execute(trx)).rows[0]
    .id;
  for (const [sku, bin, qty, cost] of opening) {
    const p = await product(sku);
    const location = bins[bin];
    if (!p || !location) continue;
    const value = new Decimal(qty).times(cost).toFixed(2);
    await trx
      .insertInto('stock_moves')
      .values({
        company_id: companyId,
        move_type: 'adjustment',
        product_id: p.id,
        to_location_id: location,
        quantity: qty,
        uom: p.uom,
        unit_cost: cost,
        value,
        source_type: 'opening_balance',
        source_id: source,
        source_number: 'OPENING-DEMO',
        reason: 'Demo opening stock',
        created_by: adminId,
      })
      .execute();
    await trx
      .insertInto('stock_balances')
      .values({ company_id: companyId, product_id: p.id, location_id: location, quantity: qty })
      .execute();
    await trx
      .insertInto('stock_valuation')
      .values({ company_id: companyId, product_id: p.id, quantity: qty, value, average_cost: cost })
      .execute();
  }

  for (const [sku, min, reorder] of [
    ['DEMO-PSU-200W', '150', '100'],
    ['DEMO-HUB', '50', '200'],
  ] as const) {
    const p = await product(sku);
    if (!p) continue;
    await trx
      .insertInto('reorder_rules')
      .values({
        company_id: companyId,
        product_id: p.id,
        warehouse_id: warehouseId,
        min_qty: min,
        reorder_qty: reorder,
      })
      .execute();
  }
}
