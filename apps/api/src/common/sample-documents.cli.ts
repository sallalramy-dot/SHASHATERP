/**
 * Render every printed document with made-up demo data, to check the design
 * without a database: `pnpm --filter @shashat/api docs:samples [out-dir]`.
 * No real customer, supplier or TRN appears here.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { renderQuotationPdf, type PdfData, type PdfOption } from '../modules/sales/quotation-pdf';
import {
  renderAcknowledgementPdf,
  renderDeliveryNotePdf,
} from '../modules/sales/order-documents-pdf';
import { renderInvoicePdf } from '../modules/finance/invoice-pdf';
import { renderPoPdf } from '../modules/procurement/po-pdf';

const company = {
  legal_name: 'SHASHAT Electronic Manufacturing Ltd',
  vat_trn: '100000000000003',
  address: {
    line1: 'KIZAD',
    city: 'Abu Dhabi',
    country: 'United Arab Emirates',
    phone: '+971 2 000 0000',
    email: 'sales@shashat.net',
    website: 'www.shashat.net',
  },
};
const customer = {
  code: 'C-DEMO',
  name: 'Demo Systems Integrator LLC',
  vat_trn: '100000000000004',
  billing_address: { line1: 'Business Bay', city: 'Dubai', country: 'UAE' },
};

type Line = PdfOption['sections'][number]['lines'][number];
const line = (
  model: string,
  description: string,
  q: number,
  unit: number,
  hidden = false,
): Line => ({
  model,
  description,
  quantity: String(q),
  uom: 'EA',
  print_mode: hidden ? 'hidden' : 'show',
  unit_price: String(unit),
  line_total: String(q * unit),
  unit_cost_delivered: String(unit / 2),
  line_cost: String((q * unit) / 2),
});

function option(
  name: string,
  description: string,
  cab: string,
  cabPrice: number,
  rec: boolean,
  highlights: string,
): PdfOption {
  const sections: PdfOption['sections'] = [
    {
      title: 'LED display system',
      description:
        'Fine-pitch indoor LED video wall, 6.00 m × 3.375 m (16:9), front-serviceable cabinets, calibrated as one surface at the factory.',
      price_display: 'lump_sum',
      lines: [
        {
          ...line(
            cab,
            'LED cabinet 600 × 337.5 mm, die-cast aluminium, front service',
            100,
            cabPrice,
          ),
          part_number: 'LAWN-0012-A',
        },
        line('SPR-MOD', 'Spare LED modules and power supplies (3%)', 1, 14500, true),
        line('CAL-01', 'Factory colour and brightness calibration of the full wall', 1, 9500),
      ],
    },
    {
      title: 'Video processing and control',
      description: '4K video processor with redundant sending cards and remote monitoring.',
      price_display: 'lump_sum',
      lines: [
        line('VP-4K', '4K LED video processor, 4 × HDMI 2.0 / DP inputs, genlock', 1, 38500),
        line('SC-2', 'Sending card with hot backup', 2, 4200),
        line('MON-01', 'Remote monitoring and brightness sensor kit', 1, 6800),
      ],
    },
    {
      title: 'Mounting structure',
      description: 'Wall-mounted steel frame with adjustable brackets, designed for this site.',
      price_display: 'lump_sum',
      lines: [
        line('STR-WM', 'Custom wall-mount structure, galvanised, incl. shop drawings', 1, 42000),
      ],
    },
    {
      title: 'Installation, testing and commissioning',
      description: 'On-site installation, alignment, commissioning and operator training.',
      price_display: 'lump_sum',
      lines: [
        line('INST', 'Installation and alignment by SHASHAT engineers', 1, 36000),
        line('T&C', 'Testing, commissioning and handover documents', 1, 12000),
        line('TRN', 'Operator training, 1 day on site', 1, 4500),
      ],
    },
    {
      title: 'Extended warranty',
      description: null,
      price_display: 'itemized',
      lines: [line('EW-12', 'Extended warranty, additional 12 months (total 36 months)', 1, 27500)],
    },
  ];
  const subtotal = sections.flatMap((s) => s.lines).reduce((a, l) => a + Number(l.line_total), 0);
  const discount = Math.round(subtotal * 10) / 100;
  const net = subtotal - discount;
  const vat = Math.round(net * 5) / 100;
  return {
    name,
    description,
    recommended: rec,
    highlights,
    discount_pct: '10',
    discount_label: null,
    subtotal: String(subtotal),
    discount_amount: String(discount),
    net_total: String(net),
    vat_amount: String(vat),
    grand_total: String(net + vat),
    cost_ex_works: String(subtotal * 0.42),
    cost_delivered: String(subtotal * 0.5),
    price_ex_works: String(subtotal * 0.9),
    margin_pct: '44.4',
    sections,
  };
}

export const SAMPLE_QUOTE: PdfData = {
  variant: 'customer',
  watermark: null,
  company,
  proposal: {
    why_us:
      'Made in the UAE: Assembled and calibrated in our KIZAD facility, so lead times and spares stay local.\n' +
      'One accountable team: Design, supply, installation and after-sales support from one company.\n' +
      'Fast local service: Spare parts held in Abu Dhabi and engineers on site across the UAE.',
    references:
      'Corporate headquarters lobby | Abu Dhabi | Indoor P1.5, 18 m²\n' +
      'Retail flagship store | Dubai | Indoor P2.5, 32 m²\n' +
      'Government command centre | Abu Dhabi | Indoor P1.2, 24 m²',
  },
  quotation: {
    number: 'SHA-QT-26-735',
    revision: 0,
    quote_date: '2026-12-05',
    valid_until: '2027-01-04',
    validity_days: 30,
    currency: 'AED',
    vat_rate: '5',
    project_name: 'Grand Atrium LED Video Wall',
    project_reference: 'SHA-26-735-DEMO',
    customer_reference: 'RFQ-2026-118',
    summary:
      'We propose a fine-pitch indoor LED video wall for the grand atrium: a seamless 6 m × 3.4 m 4K canvas, bright enough for a daylight atrium, assembled and calibrated by SHASHAT in Abu Dhabi and installed by our own engineers. Two pixel pitches are offered so you can choose between maximum sharpness for close viewing and the best value for viewing from the main floor.',
    incoterms: 'DAP client site, Dubai',
    payment_terms: '50% advance with PO, 50% before delivery',
    delivery_terms: '4–6 weeks from PO and advance payment',
    warranty_terms: '24 months standard, 36 months with the extended warranty',
    notes:
      'Client scope: power supply (3-phase) and data cabling up to the screen location\n' +
      'Civil and wall works, access and permits at site\n' +
      'Content and content management system unless listed above',
    contact_email: 'sales@shashat.net',
    salesperson_name: 'Sales Engineer (demo)',
  },
  customer: {
    name: customer.name,
    vat_trn: customer.vat_trn,
    address: customer.billing_address,
    contact_name: 'Project Manager',
    contact_email: null,
    contact_phone: null,
  },
  options: [
    option(
      'Option 1 · P1.5',
      'Fine pitch, the sharpest image for close viewing',
      'SH-IN15-600',
      4850,
      true,
      'Pixel pitch: 1.5 mm\nResolution: 3840 × 2160 (4K)\nScreen size: 6.00 × 3.375 m\nBest viewing distance: from 1.5 m\nBrightness: 800 nits',
    ),
    option(
      'Option 2 · P1.9',
      'Best value for viewing from 2 m and beyond',
      'SH-IN19-600',
      3650,
      false,
      'Pixel pitch: 1.9 mm\nResolution: 3072 × 1728\nScreen size: 6.00 × 3.375 m\nBest viewing distance: from 2 m\nBrightness: 800 nits',
    ),
  ],
};

async function main() {
  const out = resolve(process.argv[2] ?? 'document-samples');
  mkdirSync(out, { recursive: true });
  const write = (name: string, b: Buffer) => writeFileSync(join(out, name), b);

  write('quotation.pdf', await renderQuotationPdf(SAMPLE_QUOTE));
  write(
    'quotation-one-option.pdf',
    await renderQuotationPdf({
      ...SAMPLE_QUOTE,
      watermark: 'DRAFT',
      proposal: { why_us: null, references: null },
      options: [{ ...SAMPLE_QUOTE.options[0], name: 'Option 1' }],
    }),
  );
  write('costing-sheet.pdf', await renderQuotationPdf({ ...SAMPLE_QUOTE, variant: 'internal' }));

  const o = SAMPLE_QUOTE.options[0];
  write(
    'order-acknowledgement.pdf',
    await renderAcknowledgementPdf({
      company,
      customer,
      contactName: 'Project Manager',
      watermark: null,
      order: {
        number: 'SHA-SO-26-036',
        order_date: '2026-12-10',
        customer_po_number: 'PO-778812',
        customer_po_date: '2026-12-09',
        quotation_ref: 'SHA-QT-26-735',
        option_name: o.name,
        project_name: SAMPLE_QUOTE.quotation.project_name,
        project_reference: 'SHA-26-735-DEMO',
        requested_delivery: '2027-01-20',
        currency: 'AED',
        vat_rate: '5',
        incoterms: SAMPLE_QUOTE.quotation.incoterms,
        payment_terms: SAMPLE_QUOTE.quotation.payment_terms,
        delivery_terms: SAMPLE_QUOTE.quotation.delivery_terms,
        warranty_terms: SAMPLE_QUOTE.quotation.warranty_terms,
        subtotal: o.subtotal,
        discount_amount: o.discount_amount,
        net_total: o.net_total,
        vat_amount: o.vat_amount,
        grand_total: o.grand_total,
        notes: null,
      },
      sections: o.sections.map((s) => ({
        ...s,
        total: String(s.lines.reduce((a, l) => a + Number(l.line_total), 0)),
      })),
      footer: null,
    }),
  );
  write(
    'delivery-note.pdf',
    await renderDeliveryNotePdf({
      company,
      customer,
      contactName: 'Project Manager',
      note: {
        number: 'SHA-DN-26-041',
        date: '2027-01-18',
        sales_order_number: 'SHA-SO-26-036',
        customer_po_number: 'PO-778812',
        project_name: SAMPLE_QUOTE.quotation.project_name,
        project_reference: 'SHA-26-735-DEMO',
        delivery_address: 'Grand Atrium, Business Bay, Dubai',
        issued_to: 'Site engineer',
        notes: null,
        received_by_name: null,
        received_on: null,
      },
      lines: [
        {
          model: 'SH-IN15-600',
          description: 'LED cabinet 600 × 337.5 mm',
          quantity: '100',
          uom: 'EA',
          tracking: 'Serials SH15-0001 to SH15-0100',
        },
        {
          model: 'VP-4K',
          description: '4K LED video processor',
          quantity: '1',
          uom: 'EA',
          tracking: 'VP4K-22981',
        },
        {
          model: 'SC-2',
          description: 'Sending card with hot backup',
          quantity: '2',
          uom: 'EA',
          tracking: null,
        },
      ],
    }),
  );
  write(
    'tax-invoice.pdf',
    await renderInvoicePdf({
      watermark: null,
      company,
      invoice: {
        kind: 'invoice',
        number: 'SHA-INV-26-070',
        invoice_date: '2026-12-12',
        due_date: '2027-01-11',
        currency: 'AED',
        fx_rate: '1',
        customer_reference: 'PO-778812',
        payment_terms: '50% advance with PO',
        project_code: 'SHA-26-735-DEMO',
        sales_order_number: 'SHA-SO-26-036',
        original_invoice_number: null,
        reason: null,
        notes: null,
        subtotal: '308115.00',
        vat_amount: '15405.75',
        total: '323520.75',
        total_base: '323520.75',
      },
      customer,
      lines: [
        {
          line_no: 1,
          description:
            'Advance payment 50% – Grand Atrium LED Video Wall (Option 1), per PO-778812',
          quantity: '1',
          uom: 'LOT',
          unit_price: '308115.00',
          line_total: '308115.00',
          vat_rate: '5',
          vat_amount: '15405.75',
        },
      ],
      footer: 'Thank you for your business.',
      bankDetails:
        'Bank: Demo Bank PJSC · Account name: SHASHAT Electronic Manufacturing Ltd\nIBAN: AE00 0000 0000 0000 0000 000 · SWIFT: DEMOAEAA',
    }),
  );
  write(
    'purchase-order.pdf',
    await renderPoPdf({
      watermark: null,
      company,
      po: {
        number: 'SHA-PO-26-120',
        revision: 0,
        order_date: '2026-12-11',
        expected_delivery: '2027-01-05',
        currency: 'USD',
        vat_rate: '0',
        incoterms: 'FOB Shenzhen',
        payment_terms: '30% advance, 70% before shipment',
        delivery_address: 'SHASHAT, KIZAD, Abu Dhabi',
        supplier_reference: 'PI-2026-5531',
        project_reference: 'SHA-26-735-DEMO',
        notes: null,
        subtotal: '182000.00',
        vat_amount: '0.00',
        total: '182000.00',
        buyer_name: 'Buyer (demo)',
        buyer_email: 'procurement@example.com',
      },
      supplier: {
        code: 'S-DEMO',
        name: 'Demo LED Components Co., Ltd',
        vat_trn: null,
        address: { line1: 'Industrial Park', city: 'Shenzhen', country: 'China' },
        contact_name: 'Sales Manager',
        contact_email: null,
      },
      lines: [
        {
          line_no: 1,
          sku: 'SH-IN15-600',
          supplier_sku: 'P1.56-600',
          description: 'Indoor LED cabinet P1.5, 600 × 337.5 mm',
          quantity: '100',
          uom: 'EA',
          unit_price: '1650.00',
          line_total: '165000.00',
          expected_delivery: null,
        },
        {
          line_no: 2,
          sku: 'VP-4K',
          supplier_sku: 'X4K',
          description: '4K LED video processor',
          quantity: '1',
          uom: 'EA',
          unit_price: '9800.00',
          line_total: '9800.00',
          expected_delivery: null,
        },
        {
          line_no: 3,
          sku: 'SC-2',
          supplier_sku: 'MSD600',
          description: 'Sending card',
          quantity: '2',
          uom: 'EA',
          unit_price: '3600.00',
          line_total: '7200.00',
          expected_delivery: null,
        },
      ],
    }),
  );
  console.log(`Samples written to ${out}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
