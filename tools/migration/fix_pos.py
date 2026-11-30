#!/usr/bin/env python3
"""Repair the customer POs read from P-IN before (re)loading them.

Customer POs are the customers' own documents, so the extractor often misses
the PO number and date and OCR garbles the customer name. This pass, run
after link.py:

  * number   - when missing, taken from the file name ("PO - 754 ..." -> PO-754,
               "AFRE-PO-000482-1 ..." -> AFRE-PO-000482-1);
  * customer - when the PO's is missing or garbled, the linked quotation's
               customer (the PO's reading is kept as customer_on_po), else flagged;
  * date     - when missing, the file's modified date (flagged);
  * amounts  - net/total that do not agree (total = net + 5% VAT, or no VAT)
               are checked against the linked quote and flagged;
  * payment letters and receipt vouchers filed with the POs are left out;
  * the same PO filed twice keeps the newest file.

Records with a number that was loaded before carry `supersedes`, so the
archive keeps the old reading as an earlier revision.

    python3 -I tools/migration/fix_pos.py batch-phase1.json batch-quotations.json po_mtimes.tsv -o batch-customer-pos.json
"""
import argparse
import json
import re
import zlib
from decimal import Decimal, InvalidOperation

NOT_A_PO = re.compile(r'payment letter|receipt voucher|cheque', re.I)
JUNK_PARTY = re.compile(r'^\W|^(sa[a-z]{1,2}|sale)\b\W*\w{0,6}\W*$|order#|delivery location|vendor code|'
                        r'illuminating|^roup|[0-9٠-٩]{2,}', re.I)


def dec(v):
    try:
        return Decimal(str(v)) if v not in (None, '') else None
    except InvalidOperation:
        return None


def number_from_name(path):
    name = path.rsplit('/', 1)[-1].rsplit('.', 1)[0]
    name = re.sub(r'\d{4}-\d\d-\d\dT[\d.]+', '', name)  # "Print - 2024-09-17T142524.118"
    m = re.match(r'\s*PO\s*-\s*(\d+R?)\b', name, re.I)
    if m:
        return f'PO-{m.group(1).upper()}'
    codes = [c for c in re.findall(r'[A-Za-z0-9]+(?:[-_/][A-Za-z0-9]+)*', name)
             if re.search(r'\d{3,}', c) and not re.fullmatch(r'20\d\d(-\d\d)*(T.*)?', c)]
    if codes:
        return codes[0].replace('_', '-').upper()[:60]
    slug = re.sub(r'[^A-Za-z0-9]+', '-', name).strip('-').upper()
    if len(slug) < 4:  # e.g. an Arabic file name: use the folder and a short hash
        folder = re.sub(r'[^A-Za-z0-9]+', '-', path.rsplit('/', 2)[-2]).strip('-').upper()
        slug = f'{folder[:40]}-{zlib.crc32(name.encode()) % 10000:04d}'
    return f'CPO-{slug[:50]}'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('batch')
    ap.add_argument('quotations')
    ap.add_argument('mtimes', help='TSV: YYYY-MM-DD <tab> path relative to the source root')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    batch = json.load(open(a.batch, encoding='utf-8'))
    quotes = {r['reference']: r['data'] for r in json.load(open(a.quotations, encoding='utf-8'))['records']
              if r['recordType'] == 'quotation' and r.get('reference')}
    mtime = {}
    for line in open(a.mtimes, encoding='utf-8'):
        if '\t' in line:
            d, p = line.rstrip('\n').split('\t', 1)
            mtime[p] = d

    out, skipped = {}, []
    for r in batch['records']:
        if r['recordType'] != 'customer_po':
            continue
        d, flags = dict(r['data']), list(r['flags'])
        path = r['sourcePath']
        if NOT_A_PO.search(path.rsplit('/', 1)[-1]):
            skipped.append(f'{path}: not a purchase order')
            continue
        had_number = bool(d.get('number')) and d.get('number') != 'should'
        if not had_number:
            d['number'] = number_from_name(path)
            flags.append('PO number taken from the file name')
        q = quotes.get(d.get('quotation') or '')
        # The quote's customer is sometimes the end client: use it only when the PO's is unreadable.
        if not d.get('customer') or JUNK_PARTY.search(d['customer']):
            d['customer_on_po'] = d.get('customer')
            d['customer'] = q.get('customer') if q else None
            if q and q.get('customer_trn') and not d.get('customer_trn'):
                d['customer_trn'] = q['customer_trn']
            flags.append('Customer taken from the linked quote: the PO was not readable'
                         if d['customer'] else 'Customer could not be read: set it')
        if not d.get('date'):
            d['date'] = mtime.get(path)
            if d['date']:
                flags.append("Date is the file's modified date: the PO date was not readable")
        net, total = dec(d.get('net')), dec(d.get('total'))
        consistent = net is not None and total is not None and (
            abs(total - net * Decimal('1.05')) <= 2 or abs(total - net) <= max(5, net * Decimal('0.001')))
        if not consistent:
            qn, qt = (dec(q.get('net')), dec(q.get('total'))) if q else (None, None)
            if total is not None and qt and abs(total - qt) <= qt * Decimal('0.01'):
                d['net'] = str(qn or (total / Decimal('1.05')).quantize(Decimal('0.01')))
                flags.append('Net taken from the linked quote: the PO net was not readable')
            elif net is not None and qn and abs(net - qn) <= qn * Decimal('0.01'):
                d['total'] = str(qt or (net * Decimal('1.05')).quantize(Decimal('0.01')))
                flags.append('Total taken from the linked quote: the PO total was not readable')
            elif net is not None and total is not None and net > 1000 and total < net:
                d['total'] = str((net * Decimal('1.05')).quantize(Decimal('0.01')))
                flags.append('Total was below the net: set to net + 5% VAT, check the file')
            else:
                flags.append('Amounts could not be read reliably: check the file')
        if had_number:
            d['supersedes'] = True
        rec = {**r, 'data': d, 'flags': list(dict.fromkeys(flags)), 'reference': d['number']}
        prev = out.get(d['number'])
        if prev and (mtime.get(prev['sourcePath']) or '') >= (mtime.get(path) or ''):
            skipped.append(f'{path}: older copy of {d["number"]}')
            continue
        if prev:
            skipped.append(f'{prev["sourcePath"]}: older copy of {d["number"]}')
        out[d['number']] = rec

    res = {'name': 'Customer POs (repaired)', 'source': batch.get('source', 'OneDrive'),
           'extractor': 'fix_pos 0.1', 'records': list(out.values())}
    json.dump(res, open(a.out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(json.dumps({'records': len(out), 'skipped': skipped}, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
