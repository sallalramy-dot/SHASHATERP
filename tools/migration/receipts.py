#!/usr/bin/env python3
"""Read payments received from SHASHAT's statement-of-account workbooks.

The statements in P-IN (SHA- Statement of account.xlsx, SHA- Statement of
Project <year>.xlsx, SHA- OUT IN <month year>.xlsx) list per customer PO the
amount, the payment received, the invoice number(s) and what remains. Each
payment line becomes one POST /tenders/receipts body: the invoice numbers and
PO it pays, the amount, the statement period and the file and tab it was read
from. (The "Date" on these statements is =TODAY(), so it is not used.)
Statement tabs overlap (a yearly statement and the full one list the same PO),
so each PO is taken from one statement only: the newest file, and in it the
last tab. Outward tabs (payments to suppliers, "OUT") are skipped.

    python3 -I tools/migration/receipts.py "<OneDrive folder>" -o receipts.json
"""
import argparse
import glob
import json
import os
import re

import openpyxl

INV = re.compile(r'SHA-\s*(?:P-)?INV-?\s*\d\d-\s*\d{1,4}', re.I)


def num(v):
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        s = v.replace(',', '').replace('AED', '').strip()
        if re.fullmatch(r'-?\d+(\.\d+)?', s):
            return float(s)
    return None


def tab_receipts(path, rel, ws):
    rows = [list(r) for r in ws.iter_rows(values_only=True)]
    period, head, out = None, None, []
    for i, r in enumerate(rows):
        cells = [str(c).strip() if c is not None else '' for c in r]
        if period is None:
            period = next((re.sub(r'\s+', ' ', c.split(':', 1)[1]).strip() for c in cells
                           if c.lower().startswith('statement duration') and ':' in c), None)
        if head is None and any('po number' in c.lower() for c in cells) and any('invoice' in c.lower() for c in cells):
            low = [c.lower() for c in cells]
            find = lambda *keys: next((j for j, c in enumerate(low) if any(k in c for k in keys)), None)
            head = {
                'po': find('po number'),
                'project': find('project', 'description'),
                'payment': find('payment', 'amount sent'),
                'invoice': find('invoice number'),
                'date': find('invoice date', 'last invoice', 'last payment'),
            }
            start = i + 1
            break
    if head is None or head['payment'] is None or head['invoice'] is None:
        return []
    po = project = None
    for r in rows[start:]:
        cells = [str(c).strip() if c is not None else '' for c in r]
        if any(c.lower().startswith('total') for c in cells):
            break
        if head['po'] is not None and cells[head['po']]:
            po = cells[head['po']]
            project = cells[head['project']] if head['project'] is not None else None
        pay = num(r[head['payment']]) if head['payment'] < len(r) else None
        invoices = sorted({re.sub(r'\s+', '', m.group(0)).upper() for m in INV.finditer(cells[head['invoice']])})
        if not pay or pay <= 0 or (not invoices and not po):
            continue
        out.append({
            'invoiceNumbers': invoices,
            'poNumber': po,
            'amount': f'{pay:.2f}',
            'sourcePath': rel,
            'note': (f'Statement "{ws.title}"' + (f' ({period})' if period else '')
                     + (f': {project}' if project else ''))[:2000],
            '_rank': None,
        })
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('root')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    found = []
    # Newest workbook last, so its statements win.
    for path in sorted(glob.glob(os.path.join(a.root, 'P-IN', '*.xlsx')), key=os.path.getmtime):
        rel = os.path.relpath(path, a.root).replace(os.sep, '/')
        if 'statement' not in rel.lower() and ' in ' not in rel.lower():
            continue
        wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
        for ti, ws in enumerate(wb.worksheets):
            t = ws.title.lower()
            if 'out' in t.split() or not ('statement' in t or re.search(r'\bin\b', t)):
                continue
            for r in tab_receipts(path, rel, ws):
                r['_rank'] = (rel, ti)
                found.append(r)
    # Each PO from one statement only: the last one read (newest file, last tab).
    po_key = lambda r: re.sub(r'[\s/_-]+', '', r['poNumber'] or '').upper() or tuple(r['invoiceNumbers'])
    source = {}
    for r in found:
        source[po_key(r)] = r['_rank']
    receipts = [r for r in found if source[po_key(r)] == r['_rank']]
    for r in found:
        r.pop('_rank', None)
    json.dump({'receipts': receipts}, open(a.out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(json.dumps({'lines read': len(found), 'receipts': len(receipts),
                      'amount': round(sum(float(r['amount']) for r in receipts), 2)}, indent=1))


if __name__ == '__main__':
    main()
