#!/usr/bin/env python3
"""Link migrated POs and invoices to their project (the quotation / lead).

Before the ERP, a SHASHAT job was tracked by its quotation number: the quote
SHA-QT-YY-NNN carries the project ID SHA-YY-NNN-..., which then appears on the
customer's PO and on every tax invoice. This step reads the quotations batch
and adds a suggested link to each customer PO, invoice and supplier PO in
another batch:

    python3 -I tools/migration/link.py batch-quotations.json batch-phase1.json -o batch-phase1.json

Each linked document gets `quotation` (SHA-QT-YY-NNN), `project_id` (the quote's
project ID, which the ERP stores as the archive's project reference),
`linked_project` (the quote's title) and `link_basis` (how the link was found).
Links printed on the document itself (project ID, quote number, PO number) are
trusted; links found by name, customer and amount are flagged for the reviewer
to confirm; documents with no match are flagged to be linked by hand. The
reviewer can correct `quotation` and `project_id` on the review screen.
"""
import argparse
import collections
import json
import math
import re
from decimal import Decimal, InvalidOperation

STOP = set('''
sha qt inv po lpo pdf signed sign done tax invoice payment proforma the and of for to at in on a an by with
new upgrade project projects order purchase revised revise final rev cancelled canceled hold onhold stopped
milestone advance delivery quote quotation option opt copy scan scanned print received submission part
r r1 r2 r3 v1 v2 v3 v4 llc l l c co ltd limited company sole proprietorship est fz fze uae main
supply installation install works work services service system systems first second third final note
aed usd total vw led screen screens display displays video wall walls p1 p2 p3 inquires inquries
'''.split())
# Supplier POs for SHASHAT's own premises, factory, marketing or stock: no customer project.
INTERNAL = re.compile(r'\bKLP\d?\b|kizad|kezad|warehouse|factory|mezzanine|toilet|pantry|elevator|fire|\bISO\b|compressor|'
                      r'\bAC\b|duct|marketing|social media|exhibition|\bstand\b|umex|sign ?board|workers|clean room|'
                      r'aging|ageing|racks?\b|samples?\b|raw material|SHASHAT', re.I)
GENERIC_CUSTOMER = re.compile(r'illuminating|^sat|^safe$|^sa[ft]e\s*\d|^\W*$', re.I)


def money(s):
    try:
        return Decimal(str(s)) if s not in (None, '') else None
    except InvalidOperation:
        return None


def tokens(*parts):
    out = []
    for p in parts:
        for w in re.findall(r'[a-z][a-z0-9]+|\d{3,}', (p or '').lower()):
            if w not in STOP and not re.fullmatch(r'(?:sha|qt|inv|po)?\d{1,2}', w):
                out.append(w)
    return set(out)


def quote_no(yy, nnn):
    return f'SHA-QT-{yy}-{int(nnn):03d}'


def refs_in(s):
    """Quote numbers printed as SHA-QT-YY-NNN, QT-YY-NNN or project IDs SHA-YY-NNN."""
    found = [quote_no(a, b) for a, b in re.findall(r'(?:SHA-)?QT-?(\d\d)-(\d{3})', s or '', re.I)]
    found += [quote_no(a, b) for a, b in re.findall(r'\bSHA-(\d\d)-(\d{3})(?!\d)', s or '', re.I)]
    return list(dict.fromkeys(found))


def party_key(name):
    w = [x for x in tokens(name) if len(x) > 2]
    return w[0] if w else None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('quotations', help='batch file holding the quotation records')
    ap.add_argument('batch', help='batch file with POs and invoices to link')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()

    with open(a.quotations, encoding='utf-8') as fh:
        quotes = {r['reference']: r for r in json.load(fh)['records']
                  if r['recordType'] == 'quotation' and r.get('reference')}
    with open(a.batch, encoding='utf-8') as fh:
        batch = json.load(fh)
    docs = [r for r in batch['records'] if r['recordType'] in ('customer_po', 'customer_invoice', 'supplier_po')]

    # Searchable profile of each quote: words of its title and folder, customer, amounts.
    profile = {}
    for no, q in quotes.items():
        d = q['data']
        folder = q['sourcePath'].split('/')
        folder = next((f for f in reversed(folder[:-1]) if re.search(r'QT-?\d\d-\d{3}', f)), '')
        profile[no] = {'words': tokens(d.get('title'), re.sub(r'SHA-QT-\d\d-\d+', '', folder)),
                       'customer': party_key(d.get('customer')),
                       'amounts': {x for x in (money(d.get('net')), money(d.get('total'))) if x},
                       'date': d.get('date')}
    df = collections.Counter(w for p in profile.values() for w in p['words'])
    idf = {w: math.log(len(profile) / c) for w, c in df.items()}

    def link(r, no, basis, trusted):
        q = quotes[no]['data']
        d = r['data']
        d['quotation'] = no
        if r['recordType'] != 'customer_invoice' or not d.get('project_id'):
            d['project_id'] = q.get('project_id') or no
        d['linked_project'] = q.get('title')
        d['link_basis'] = basis
        if not trusted:
            r['flags'].append(f'Suggested project: {no} "{q.get("title")}" ({basis}). Confirm, or correct the quotation')
            r['confidence'] = min(r['confidence'], 0.7)

    # 1. Links printed on the document: the invoice's project ID, the quote number on a PO.
    stats = collections.Counter()
    for r in docs:
        d = r['data']
        own = d.get('number') if r['recordType'] == 'supplier_po' else None
        printed = [x for x in refs_in(' '.join(str(d.get(k) or '') for k in ('project_id', 'quotation')))
                   if x in quotes]
        if r['recordType'] != 'supplier_po':
            printed += [x for x in refs_in(r['sourcePath']) if x in quotes and x not in printed]
        else:  # a supplier PO's own number (SHA-YY-NN) looks like a project ID; only take QT- references
            printed += [quote_no(m[0], m[1]) for m in re.findall(r'QT-?(\d\d)-(\d{3})', r['sourcePath'] + ' ' + str(d.get('project') or ''), re.I)
                        if quote_no(m[0], m[1]) in quotes and quote_no(m[0], m[1]) != own]
        if not printed and r['recordType'] != 'supplier_po':
            # The project ID or quote number is printed, but that quote's PDF is not in OneDrive.
            missing = refs_in(' '.join(str(d.get(k) or '') for k in ('project_id', 'quotation')))
            if missing:
                d['quotation'] = missing[0]
                d.setdefault('project_id', missing[0])
                d['link_basis'] = 'printed on the document (the quote file itself is not in OneDrive)'
                stats['printed, quote missing'] += 1
                continue
        if printed:
            src = 'project ID on the invoice' if r['recordType'] == 'customer_invoice' and d.get('project_id') else 'quote number on the document'
            link(r, printed[0], src, True)
            if len(set(printed)) > 1:
                r['flags'].append(f'Document mentions several quotes ({", ".join(dict.fromkeys(printed))}): check the link')
            stats['printed'] += 1

    # 2. The customer's PO number printed on an invoice ties the PO and the invoice together.
    by_po = collections.defaultdict(list)
    for r in docs:
        if r['recordType'] == 'customer_invoice' and r['data'].get('po_reference'):
            by_po[re.sub(r'\W', '', r['data']['po_reference']).lower()].append(r)
    for r in docs:
        if r['recordType'] != 'customer_po' or not r['data'].get('number'):
            continue
        invs = by_po.get(re.sub(r'\W', '', r['data']['number']).lower(), [])
        linked = [i['data']['quotation'] for i in invs if i['data'].get('quotation')]
        if linked and not r['data'].get('quotation'):
            link(r, linked[0], f'invoice {invs[0]["data"].get("number")} quotes this PO number', True)
            stats['via invoice'] += 1
        elif r['data'].get('quotation'):
            for i in invs:
                if not i['data'].get('quotation'):
                    link(i, r['data']['quotation'], f'customer PO {r["data"]["number"]} on the invoice', True)
                    stats['via PO'] += 1

    # 3. Suggestions by name, customer and amount for the rest.
    for r in docs:
        d = r['data']
        if d.get('quotation'):
            continue
        if r['recordType'] == 'supplier_po' and INTERNAL.search(r['sourcePath'] + ' ' + str(d.get('project') or '')):
            d['link_basis'] = 'internal purchase (premises, factory, stock or marketing)'
            stats['internal supplier_po'] += 1
            continue
        words = tokens(*r['sourcePath'].split('/')[1:], d.get('project'), d.get('end_client'))
        cust = party_key(d.get('customer')) if not GENERIC_CUSTOMER.search(d.get('customer') or '') else None
        amt = {x for x in (money(d.get('net')), money(d.get('total'))) if x}
        best = []
        for no, p in profile.items():
            if d.get('date') and p['date'] and p['date'][:4] > d['date'][:4]:
                continue  # a quote cannot postdate the PO or invoice by a year
            s = sum(idf.get(w, 0) for w in words & p['words'])
            reasons = []
            if s:
                reasons.append('name')
            if cust and cust == p['customer']:
                s += 2
                reasons.append('customer')
            if amt and any(abs(x - y) <= 1 for x in amt for y in p['amounts']):
                s += 6
                reasons.append('amount')
            if s:
                best.append((s, no, reasons))
        best.sort(reverse=True)
        if best and best[0][0] >= (6 if 'amount' in best[0][2] or 'customer' in best[0][2] else 9) and (len(best) == 1 or best[0][0] >= best[1][0] * 1.5):
            link(r, best[0][1], 'matched on ' + ' + '.join(best[0][2]), False)
            stats['suggested'] += 1
        else:
            d['link_basis'] = 'not found'
            if r['recordType'] == 'supplier_po':
                r['flags'].append('No customer project found: set the quotation if this was bought for a project; '
                                  'leave it empty for stock, production or overhead')
            else:
                r['flags'].append('No project found: set the quotation (SHA-QT-YY-NNN) this belongs to')
                r['confidence'] = min(r['confidence'], 0.7)
            stats['not found ' + r['recordType']] += 1

    with open(a.out, 'w', encoding='utf-8') as fh:
        json.dump(batch, fh, ensure_ascii=False, indent=1)
    print(json.dumps(stats, indent=1))


if __name__ == '__main__':
    main()
