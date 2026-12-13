import { sql, type Kysely } from 'kysely';
import { costOption, type CostingLineInput } from '../modules/sales/costing';
import type { DB } from './schema';

/**
 * Sample commercial data for trying Phase 2 locally: an indoor LED video
 * wall costed with the figures of SHASHAT's QT-571 costing sheet (both
 * options), so the ERP's totals can be compared with the spreadsheet. The
 * customer is fictitious. Runs only with demo users, and only once.
 *
 * The small "DEMO-" BoM is illustrative (made-up components and costs) to
 * show a multi-level structure; replace it with real engineering data.
 */
export async function seedDemoCommercial(trx: Kysely<DB>, companyId: string, adminId: string) {
  const exists = await trx
    .selectFrom('customers')
    .select('id')
    .where('company_id', '=', companyId)
    .where('code', '=', 'DEMO-MEDIA')
    .executeTakeFirst();
  if (exists) return;

  const sales = await trx
    .selectFrom('users')
    .select('id')
    .where('email', '=', 'sales@shashat.local')
    .executeTakeFirst();
  const owner = sales?.id ?? adminId;

  const customer = await trx
    .insertInto('customers')
    .values({
      company_id: companyId,
      code: 'DEMO-MEDIA',
      name: 'Demo Media Communications LLC',
      status: 'active',
      industry: 'Media & communications',
      billing_address: JSON.stringify({
        line1: 'Corniche Road',
        city: 'Abu Dhabi',
        country: 'United Arab Emirates',
      }),
      shipping_address: '{}',
      payment_terms: '50% in advance (upon P.O.); 50% prior to pickup',
      account_manager_id: owner,
      created_by: adminId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const opportunity = await trx
    .insertInto('opportunities')
    .values({
      company_id: companyId,
      number: 'OPP-DEMO-0571',
      customer_id: customer.id,
      title: 'Indoor LED video wall (6x6, 7.29 m²)',
      project_reference: 'SHA-25-571-DEMO-IN',
      stage: 'proposal',
      probability: 50,
      estimated_value: '121088.97',
      owner_id: owner,
      source: 'Direct',
      created_by: adminId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  // Products (bought-in, priced in USD per the sheet)
  const ledSpecs = (pitch: string, density: string, res: string) =>
    `SHASHAT's LawnLED IN represent a high-brightness indoor LED display, with the proposed video wall specs below.\n` +
    `The "S" model stands for a very slim LED cabinet of only 40 mm thickness for panel + LED module.\n` +
    `H series stands for high refresh rate & brightness.\n` +
    `Real fine pixel pitch: ${pitch} mm\nPixel density (dots/m²): ${density}\nLED technology: COB flip-chip\n` +
    `Cabinet size (mm): 600 x 337.5\nCabinet resolution (pixels): ${res}\n` +
    `Brightness: >1000 nits (after calibration)\nRefresh rate: 7680 Hz\n` +
    `Power consumption: max ≤420 W/m² (full white, 100% brightness); typical ≤140 W/m²\n` +
    `Weight: 4.5 kg per cabinet\nLifetime: 100,000 hrs`;
  const products = [
    {
      sku: 'LawnLED-P1.8S-IN-COB-H',
      name: 'LawnLED indoor COB P1.8 mm slim, high refresh',
      description: ledSpecs('1.8', '284,444', '321 x 180 px'),
      kind: 'finished_good' as const,
      uom: 'm²',
      purchase_price: '1246.96',
      category: 'LED displays',
      is_manufactured: true,
      is_purchased: false,
      family: 'LAWN',
      part_seq: 1,
      part_revision: 'A',
    },
    {
      sku: 'LawnLED-P1.5S-IN-COB-H',
      name: 'LawnLED indoor COB P1.5 mm slim, high refresh',
      description: ledSpecs('1.5', '409,600', '384 x 216 px'),
      kind: 'finished_good' as const,
      uom: 'm²',
      purchase_price: '1654.18',
      category: 'LED displays',
      is_manufactured: true,
      is_purchased: false,
      family: 'LAWN',
      part_seq: 2,
      part_revision: 'A',
    },
    {
      sku: 'CABLING-1.8PP',
      name: 'Cabling set, 1.8 mm pitch',
      description:
        'Internal cabling between LED cabinets, 10 m cables to connect to a nearby power socket.\n' +
        'LED internal controller & accessories, to support HDMI or wireless content on the screen.',
      kind: 'component' as const,
      uom: 'set',
      purchase_price: '1000',
      category: 'Accessories',
      brand: 'Generic',
      mpn: 'CABLING-1.8PP',
    },
    {
      sku: 'CABLING-1.5PP',
      name: 'Cabling set, 1.5 mm pitch',
      description:
        'Internal cabling between LED cabinets, 10 m cables to connect to a nearby power socket.\n' +
        'LED internal controller & accessories, to support HDMI or wireless content on the screen.',
      kind: 'component' as const,
      uom: 'set',
      purchase_price: '2000',
      category: 'Accessories',
      brand: 'Generic',
      mpn: 'CABLING-1.5PP',
    },
    {
      sku: 'LED-WALL-MOUNT',
      name: 'LED wall mount bracket',
      description:
        'LED mount bracket to mount and hang LawnLED-S series directly on the wall (hard wall at site, not gypsum board).\n' +
        'Side frames around the video wall.',
      kind: 'component' as const,
      uom: 'set',
      purchase_price: '1045',
      category: 'Mounting & structure',
      brand: 'Generic',
      mpn: 'LED-WALL-MOUNT',
    },
    {
      sku: 'LED-SURROUND-FRAME',
      name: 'Surrounding frame',
      description: 'All-sides surrounding frame for the video wall to give it a trim look.',
      kind: 'component' as const,
      uom: 'set',
      purchase_price: '1045',
      category: 'Mounting & structure',
      brand: 'Generic',
      mpn: 'LED-SURROUND-FRAME',
    },
  ];
  const ids: Record<string, string> = {};
  for (const p of products) {
    const row = await trx
      .insertInto('products')
      .values({ company_id: companyId, cost_currency: 'USD', created_by: adminId, ...p })
      .onConflict((oc) => oc.columns(['company_id', 'sku']).doNothing())
      .returning('id')
      .executeTakeFirst();
    ids[p.sku] =
      row?.id ??
      (
        await trx
          .selectFrom('products')
          .select('id')
          .where('company_id', '=', companyId)
          .where('sku', '=', p.sku)
          .executeTakeFirstOrThrow()
      ).id;
  }

  // Illustrative two-level BoM: cabinet → module kit → modules.
  let partSeq = 2;
  const demo = async (
    sku: string,
    name: string,
    kind: 'assembly' | 'component',
    cost: string | null,
  ) =>
    (
      await trx
        .insertInto('products')
        .values({
          company_id: companyId,
          sku,
          name,
          kind,
          uom: 'pcs',
          purchase_price: cost,
          cost_currency: 'USD',
          is_manufactured: cost === null,
          is_purchased: cost !== null,
          // Own assemblies get LAWN part numbers; bought-in parts a brand + part number.
          ...(cost === null
            ? { family: 'LAWN', part_seq: ++partSeq, part_revision: 'A' }
            : { brand: 'Generic', mpn: sku }),
          category: 'Other',
          created_by: adminId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const cabinet = await demo('DEMO-CAB-P1.8', 'DEMO LED cabinet 600x337.5, P1.8', 'assembly', null);
  const kit = await demo('DEMO-MODKIT-P1.8', 'DEMO module kit (4 modules + hub)', 'assembly', null);
  const mod = await demo('DEMO-MOD-P1.8', 'DEMO COB module 300x168.75, P1.8', 'component', '38.50');
  const hub = await demo('DEMO-HUB', 'DEMO hub board', 'component', '6.20');
  const card = await demo('DEMO-RCV-CARD', 'DEMO receiving card', 'component', '18.00');
  const psu = await demo('DEMO-PSU-200W', 'DEMO power supply 200 W', 'component', '11.40');
  const frame = await demo('DEMO-CAB-FRAME', 'DEMO die-cast cabinet frame', 'component', '24.00');
  const bom = async (productId: string, lines: [string, string, string?][]) => {
    const b = await trx
      .insertInto('boms')
      .values({
        company_id: companyId,
        product_id: productId,
        revision: 1,
        status: 'released',
        released_at: new Date(),
        released_by: adminId,
        notes: 'Demo structure (illustrative costs)',
        created_by: adminId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('bom_lines')
      .values(
        lines.map(([component, quantity, scrap], i) => ({
          bom_id: b.id,
          line_no: (i + 1) * 10,
          component_product_id: component,
          quantity,
          scrap_pct: scrap ?? '0',
        })),
      )
      .execute();
  };
  await trx
    .updateTable('product_families')
    .set({ next_seq: sql`GREATEST(next_seq, ${partSeq + 1})` })
    .where('company_id', '=', companyId)
    .where('code', '=', 'LAWN')
    .execute();
  await bom(kit, [
    [mod, '4', '2'],
    [hub, '1'],
  ]);
  await bom(cabinet, [
    [kit, '1'],
    [card, '1'],
    [psu, '1'],
    [frame, '1'],
  ]);

  // Quotation SHA-QT-25-571, both options as costed in the sheet.
  const ctx = { currency: 'AED', fxRates: { USD: '3.685' }, vatRate: '5' };
  type L = {
    product: string | null;
    model: string;
    description: string;
    client?: string;
    unitCost: string;
    margin: string;
    print?: 'hidden';
  };
  const optionLines = (pitch: '1.8' | '1.5'): L[] => {
    const led = products.find((p) => p.sku === `LawnLED-P${pitch}S-IN-COB-H`)!;
    const ledCost = (7.29 * Number(led.purchase_price)).toFixed(6);
    const cabling = products.find((p) => p.sku === `CABLING-${pitch}PP`)!;
    const m = pitch === '1.8' ? ['55', '52', '52', '52', '52'] : ['55', '55', '55', '52', '52'];
    return [
      {
        product: ids[led.sku],
        model: led.sku,
        description: led.description,
        client: 'VW-01',
        unitCost: ledCost,
        margin: m[0],
      },
      {
        product: ids[cabling.sku],
        model: `Cabling ${pitch} PP`,
        description: cabling.description,
        unitCost: cabling.purchase_price,
        margin: m[1],
      },
      {
        product: ids['LED-WALL-MOUNT'],
        model: 'LED Wall Mount',
        description: products[4].description,
        unitCost: '1045',
        margin: m[2],
      },
      {
        product: ids['LED-SURROUND-FRAME'],
        model: 'Surrounding Frame',
        description: products[5].description,
        unitCost: '1045',
        margin: m[3],
      },
      {
        product: null,
        model: 'Spare Parts',
        description: 'Spare parts (sheet: 20% of the LED wall cost)',
        unitCost: (Number(ledCost) * 0.2).toFixed(6),
        margin: m[4],
        print: 'hidden',
      },
    ];
  };

  const quotation = await trx
    .insertInto('quotations')
    .values({
      company_id: companyId,
      number: 'SHA-QT-25-571',
      revision: 0,
      status: 'draft',
      customer_id: customer.id,
      opportunity_id: opportunity.id,
      project_name: 'Demo Media – Indoor LED VW',
      project_reference: 'SHA-25-571-DEMO-IN',
      quote_date: '2025-09-25',
      validity_days: 30,
      currency: 'AED',
      fx_rates: JSON.stringify(ctx.fxRates),
      vat_rate: '5',
      incoterms: 'Client site, Abu Dhabi, United Arab Emirates',
      payment_terms: '50% in advance (upon P.O.); 50% prior to pickup',
      delivery_terms: '04–06 weeks (actual delivery time frame to be confirmed upon order)',
      warranty_terms:
        '24 months from the date of purchase unless otherwise agreed. T&C apply; refer to the Terms and Conditions document.',
      notes:
        'Professional services are excluded from this quotation.\n' +
        'Client scope: civil work, existing walls or space preparation for the LED video wall installation. ' +
        'Power and network works, hardware and services to be handled by the client.',
      internal_notes:
        'Sample loaded from the QT-571 costing sheet. Mount: 20, Tool: 376, PS: 72, Controller: 600, +1 controller as spare.',
      contact_email: null,
      salesperson_id: owner,
      created_by: adminId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  let maxNet = 0;
  for (const [i, pitch] of (['1.8', '1.5'] as const).entries()) {
    const lines = optionLines(pitch);
    const input: CostingLineInput[] = lines.map((l) => ({
      quantity: '1',
      costMethod: 'manual',
      unitCost: l.unitCost,
      costCurrency: 'USD',
      supplierDiscountPct: '0',
      shippingPct: '20',
      marginPct: l.margin,
    }));
    const r = costOption({ priceBasis: 'delivered', discountPct: '10', lines: input }, ctx);
    maxNet = Math.max(maxNet, Number(r.netTotal));
    const option = await trx
      .insertInto('quotation_options')
      .values({
        quotation_id: quotation.id,
        sort: i + 1,
        name: `Option ${i + 1}`,
        description: `${pitch} mm pixel pitch`,
        discount_pct: '10',
        discount_label:
          'Special project discount 10% · Additional one-year warranty (3 years in total)',
        cost_ex_works: r.costExWorks,
        cost_delivered: r.costDelivered,
        price_ex_works: r.priceExWorks,
        subtotal: r.subtotal,
        discount_amount: r.discountAmount,
        net_total: r.netTotal,
        vat_amount: r.vatAmount,
        grand_total: r.grandTotal,
        margin_pct: r.marginPct,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const section = await trx
      .insertInto('quotation_sections')
      .values({
        option_id: option.id,
        sort: 1,
        title: 'FULL HD LED Video Wall',
        description:
          pitch === '1.8'
            ? '(6x6 of 1.8 mm LawnLED video wall configuration)\nVW size (WxH): 3,600 x 2,025 mm, equivalent to 7.29 m²\nVW resolution (WxH): 1,920 x 1,080 px'
            : '(6x6 of 1.5 mm LawnLED video wall configuration)\nVW size (WxH): 3,600 x 2,025 mm, equivalent to 7.29 m²\nVW resolution (WxH): 2,304 x 1,296 px',
        price_display: 'lump_sum',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('quotation_lines')
      .values(
        lines.map((l, j) => ({
          section_id: section.id,
          sort: j + 1,
          product_id: l.product,
          model: l.model,
          description: l.description,
          client_reference: l.client ?? null,
          quantity: '1',
          uom: 'EA',
          print_mode: l.print ?? 'show',
          unit_cost: l.unitCost,
          cost_currency: 'USD',
          supplier_discount_pct: '0',
          shipping_pct: '20',
          margin_pct: l.margin,
          unit_cost_ex_works: r.lines[j].unitCostExWorks,
          unit_cost_delivered: r.lines[j].unitCostDelivered,
          unit_price: r.lines[j].unitPrice,
          line_cost: r.lines[j].lineCost,
          line_total: r.lines[j].lineTotal,
        })),
      )
      .execute();
  }
  await trx
    .updateTable('quotations')
    .set({ approval_amount: maxNet.toFixed(2) })
    .where('id', '=', quotation.id)
    .execute();
}
