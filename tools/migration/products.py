#!/usr/bin/env python3
"""Build the product catalogue from the BOQ lines of the migrated costing sheets.

Every costing tab lists the items SHASHAT quoted (model, description, unit
cost, supplier discount). This groups those lines by model and writes one
product per model, priced from the most recent quote that used it:

    python3 -I tools/migration/products.py batch-costing.json -o products.json

Output: {"products": [<POST /products body>, ...], "skipped": [...]} where each
body has sku, name, description, kind, category, isPurchased, isManufactured,
purchasePrice, costCurrency and supplierDiscountPct. SHASHAT's own lines
(LawnLED displays, SAHM controllers) are finished goods made in-house; works,
installation, licences and warranties are services; everything else is a
bought-in component.

Since the item master standard (ENG-1), the API needs a brand and manufacturer
part number for a new bought-in component and a family (LAWN, SAHM …) for a
new own product; the sheets carry neither, so add them before posting (the
526 products already loaded are cleaned up on the Products screen).
"""
import argparse
import collections
import json
import re

SERVICE = re.compile(r'work|install|service|commission|warrant|support|training|licen[cs]e|design|'
                     r'maintenance|\bamc\b|programming|engineering|labou?r|transport|freight|shipping|'
                     r'cladding|structure|access equipment|configuration|testing|survey|supervision', re.I)
# Section labels typed into the Model column, not products.
NOT_A_PRODUCT = re.compile(r'^(location|option|zone|area|floor|item|site|phase)\s*[-#]?\s*\d+$|^\+|'
                           r'^(additional|control|ps|mounting|spares?|other|misc\.?)$', re.I)
OWN = re.compile(r'^(shashat\s*-\s*)?(lawn ?led|sahm)', re.I)
CATEGORIES = [
    ('LED displays', r'lawn ?led|led (screen|display|module|cabinet)'),
    ('Audio & AV', r'audio|speaker|microphone|micro?phone|\bmic\b|shure|biamp|media player|brightsign|navori|'
                   r'projector|touch|wireless|extender|hdmi|signage'),
    ('Racks, consoles & furniture', r'rack|console|chair|desk'),
    ('Video wall & KVM controllers', r'^sahm|controller|processor|kvm|node|encoder|decoder|splicer'),
    ('Cabling', r'cabl'),
    ('Mounting & structure', r'mount|bracket|structure|stand|frame|cladding|steel'),
    ('Spares', r'spare'),
    ('Power', r'power|ups|pdu|\bdb\b|electrical'),
    ('Network', r'switch|network|router|fiber|fibre|sfp'),
    ('Software & licences', r'software|licen[cs]e'),
    ('Computers & displays', r'\bpc\b|workstation|computer|monitor|\blcd\b|\blfd\b|display'),
    ('Accessories', r'accessor'),
]


def sku_of(model):
    s = re.sub(r'[^A-Za-z0-9._/+-]+', '-', model.strip().upper()).strip('-._/+')
    return s[:60].rstrip('-._/+') or None


def category_of(model, desc):
    for name, rx in CATEGORIES:
        if re.search(rx, model, re.I):
            return name
    for name, rx in CATEGORIES:
        if re.search(rx, desc[:120], re.I):
            return name
    return 'Services' if SERVICE.search(model) else 'Other'


def money(v):
    return None if v in (None, '') or v < 0 else f'{v:.6f}'.rstrip('0').rstrip('.')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('batch', help='costing batch from costing.py')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    with open(a.batch, encoding='utf-8') as fh:
        records = json.load(fh)['records']

    uses = collections.defaultdict(list)  # model key -> [(date, quote, usd_rate, line)]
    for r in records:
        d = r['data']
        for o in d.get('options', []):
            for line in o['lines']:
                model = (line.get('model') or '').strip()
                if line.get('discount_line') or not model:
                    continue
                uses[re.sub(r'\s+', ' ', model).upper()].append((d.get('date') or '', r['reference'], o.get('usd_rate'), line))

    products, skipped, seen = [], [], set()
    for key, rows in sorted(uses.items()):
        rows.sort(key=lambda x: (x[0], x[1]))
        date, quote, usd_rate, line = rows[-1]  # the latest quote sets the cost
        model = re.sub(r'\s+', ' ', line['model'].strip())
        sku = sku_of(model)
        if NOT_A_PRODUCT.search(model):
            skipped.append({'model': model[:120], 'reason': 'section label, not a product'})
            continue
        if not sku or len(model) > 200:
            skipped.append({'model': model[:120], 'reason': 'no usable product code'})
            continue
        base, n = sku, 2
        while sku in seen:
            sku = f'{base[:57]}-{n}'
            n += 1
        seen.add(sku)
        desc = (line.get('description') or line.get('client_description') or '').strip()
        quotes = sorted({q for _, q, _, _ in rows})
        service = bool(SERVICE.search(model)) and not OWN.search(model)
        own = bool(OWN.search(model))
        cost = line.get('unit_cost')
        disc = line.get('supplier_discount')
        body = {
            'sku': sku,
            'name': model,
            'description': (f'{desc}\n\n' if desc else '') + (
                f'From the costing sheets: quoted in {len(quotes)} quotation(s), '
                f'last {quote}{f" ({date})" if date else ""}.'),
            'kind': 'service' if service else ('finished_good' if own else 'component'),
            'category': category_of(model, desc),
            'isPurchased': not own,
            'isManufactured': own,
            # The cost on the sheet. For own products it stays as the costing-sheet
            # cost until Manufacturing sets a standard cost (ENG-4).
            'purchasePrice': money(cost) if isinstance(cost, (int, float)) else None,
            # Costing tabs price bought-in items in USD when they carry a USD rate.
            'costCurrency': 'USD' if usd_rate else 'AED',
        }
        if isinstance(disc, (int, float)) and 0 <= disc < 1:
            body['supplierDiscountPct'] = f'{disc * 100:.4f}'.rstrip('0').rstrip('.')
        products.append(body)
    with open(a.out, 'w', encoding='utf-8') as fh:
        json.dump({'products': products, 'skipped': skipped}, fh, ensure_ascii=False, indent=1)
    kinds = collections.Counter(p['kind'] for p in products)
    cats = collections.Counter(p['category'] for p in products)
    print(json.dumps({'products': len(products), 'skipped': len(skipped), 'kinds': kinds, 'categories': cats}, indent=1))


if __name__ == '__main__':
    main()
