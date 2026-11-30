#!/usr/bin/env python3
"""Repair the customer invoices read from P-IN before (re)loading them.

Run after link.py. Emits only the invoices that change, each carrying
`supersedes` so the archive keeps the earlier reading as an older revision:

  * a tax invoice printed with a proforma number (SHA-P-INV-YY-NNN, a template
    slip) whose file is named SHA-INV-YY-NNN gets the tax invoice number; the
    wrongly numbered archive row is listed in `void` to be removed from the lists;
  * VAT that does not match total - net while total = net + 5% is corrected;
  * a missing net/VAT is derived from the total at 5%;
  * an invoice whose file or folder says "cancelled" is marked cancelled
    (shown, not counted);
  * an invoice with no number read takes it from the file name; a copy of an
    invoice already present is dropped.

    python3 -I tools/migration/fix_invoices.py batch-phase1.json -o batch-invoices-fix.json
"""
import argparse
import collections
import json
import re
from decimal import Decimal, InvalidOperation

FIVE = Decimal('1.05')


def dec(v):
    try:
        return Decimal(str(v)) if v not in (None, '') else None
    except InvalidOperation:
        return None


def q2(v):
    return str(v.quantize(Decimal('0.01')))


def file_number(path):
    m = re.search(r'SHA-INV-(\d\d)-0*(\d{1,3})(?!\d)', path.rsplit('/', 1)[-1], re.I)
    return f'SHA-INV-{m.group(1)}-{int(m.group(2)):03d}' if m else None


def score(r):
    d, p = r['data'], r['sourcePath'].lower()
    return (d.get('total') is not None, 'sample' not in p, 'binded' not in p, len(p))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('batch')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    recs = [r for r in json.load(open(a.batch, encoding='utf-8'))['records'] if r['recordType'] == 'customer_invoice']
    out, void, notes = [], [], collections.Counter()
    numbers = {r['data'].get('number') for r in recs}

    for r in recs:
        d, flags, changed = dict(r['data']), list(r['flags']), False
        path = r['sourcePath']
        num = d.get('number')
        if num and num.startswith('SHA-P-INV-') and re.search(r'SHA-INV-', path.rsplit('/', 1)[-1]):
            d['printed_number'] = num
            d['number'] = 'SHA-INV-' + num[len('SHA-P-INV-'):]
            void.append({'number': num, 'reason': f'printed proforma number on tax invoice {d["number"]}'})
            flags.append(f'Printed as {num} on a TAX INVOICE: filed as {d["number"]}')
            notes['renumbered from P-INV'] += 1
            changed = True
        elif not num:
            fn = file_number(path)
            if not fn or (fn in numbers and fn is not None and re.search(r'sap', path, re.I)):
                notes['dropped (copy or unreadable)'] += 1
                continue
            d['number'] = fn
            flags.append('Invoice number taken from the file name')
            notes['number from file name'] += 1
            changed = True
        net, vat, total = dec(d.get('net')), dec(d.get('vat')), dec(d.get('total'))
        if net is not None and total is not None and abs(total - net * FIVE) <= 2 and (
                vat is None or abs(net + vat - total) > 1):
            d['vat'] = q2(total - net)
            flags.append(f'VAT corrected to {d["vat"]} (total - net); it read {vat}')
            notes['VAT corrected'] += 1
            changed = True
        elif total is not None and net is None:
            d['net'] = q2(total / FIVE)
            d['vat'] = q2(total - total / FIVE)
            flags.append('Net and VAT derived from the total at 5%')
            notes['net derived'] += 1
            changed = True
        if re.search(r'cancel', path, re.I) and not d.get('cancelled'):
            d['cancelled'] = True
            flags.append('Marked cancelled (file name): shown, not counted')
            notes['cancelled'] += 1
            changed = True
        if changed:
            d['supersedes'] = True
            out.append({**r, 'reference': d['number'], 'data': d, 'flags': list(dict.fromkeys(flags))})

    # One record per number: the best-read file wins; a reissue ("…R") replaces the original.
    best = {}
    for r in out:
        k = r['data']['number']
        if k not in best or score(r) > score(best[k]) or re.search(r'\dR\b', r['sourcePath']):
            best[k] = r
    res = {'name': 'Customer invoices (repaired)', 'source': 'OneDrive', 'extractor': 'fix_invoices 0.1',
           'records': list(best.values()), 'void': void}
    json.dump(res, open(a.out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(json.dumps({'records': len(best), 'void': len(void), **notes}, indent=1))


if __name__ == '__main__':
    main()
