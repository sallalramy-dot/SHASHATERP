#!/usr/bin/env python3
"""Extract SHASHAT costing sheets (the QT-NNN workbook behind each quotation).

Each inquiry folder (Inquires/SHA-QT-YY-NNN ...) holds a workbook with one or
more costing tabs (header row: Model | Description | Quantity | Unit Cost
(Dist.) | Supplier Discount | Shipping Estimate Cost % | Margin | U.P. Exworks
| ...) and a customer quote tab per option. This reads every costing tab:
its lines (model, description, quantity, unit cost, discount, shipping %,
margin, prices) and its totals (total cost, total price, gross margin, USD
rate), and writes one `costing_sheet` record per quotation number to a batch
file for the Data migration review screen.

    python3 -I tools/migration/costing.py "<OneDrive root>" -o batch-costing.json [--pick picks.tsv]

Without --pick, it chooses one workbook per QT number: the latest one whose
name contains "Quote", else the latest QT workbook in the folder. Needs openpyxl.
"""
import argparse
import collections
import datetime as dt
import json
import os
import re
import sys

import openpyxl

VERSION = 'shashat-costing 0.1'
SKIP_DIRS = re.compile(r'engineering forms|/\d\d-[a-z]', re.I)

# Header text -> field. Matched in order; the first rule that fits a header wins.
COLUMNS = [
    ('article_id', r'^article'),
    ('client_description', r'client desc'),
    ('model', r'^model|part n'),
    ('description', r'description'),
    ('quantity', r'^qty|quantity'),
    ('unit_cost', r'^unit cost'),
    ('supplier_discount', r'supplier disc'),
    ('discounted_unit_cost', r'^discounted unit'),
    ('shipping_pct', r'shipping estimate cost|shipping %'),
    ('unit_cost_delivered', r'^u\.?\s*c\.?.*shipping'),
    ('total_cost_delivered', r'total discounted cost incl'),
    ('total_cost', r'^total discounted cost'),
    ('margin', r'^margin'),
    ('unit_price_exworks', r'^u\.?\s*p\.?\s*ex'),
    ('unit_price_delivered', r'^u\.?\s*p\.?.*incl'),
    ('total_price_delivered', r'^total \(?incl|^total.*shipping'),
    ('total_aed', r'aed'),
    ('total_price_exworks', r'^total ex'),
    ('comments', r'comment'),
]
NUMERIC = {'quantity', 'unit_cost', 'supplier_discount', 'discounted_unit_cost', 'shipping_pct',
           'unit_cost_delivered', 'total_cost', 'total_cost_delivered', 'margin', 'unit_price_exworks',
           'unit_price_delivered', 'total_price_exworks', 'total_price_delivered', 'total_aed'}


def num(v):
    if isinstance(v, (int, float)):
        return round(float(v), 4)
    try:
        return round(float(str(v).replace(',', '').strip()), 4)
    except (TypeError, ValueError):
        return None


def text(v):
    return re.sub(r'\s+', ' ', str(v)).strip() if v not in (None, '') else None


def header_map(row):
    cols = {}
    for i, v in enumerate(row):
        h = text(v)
        if not h:
            continue
        for field, rx in COLUMNS:
            if field not in cols and re.search(rx, h, re.I):
                cols[field] = i
                break
    return cols


def label_value(rows, label, below=False):
    """First number to the right of (or below) a cell whose text matches label."""
    for r, row in enumerate(rows):
        for c, v in enumerate(row):
            if isinstance(v, str) and re.search(label, v, re.I):
                if below and r + 1 < len(rows):
                    x = num(rows[r + 1][c]) if c < len(rows[r + 1]) else None
                    if x is not None:
                        return x
                for w in row[c + 1:]:
                    x = num(w)
                    if x is not None:
                        return x
    return None


def costing_tab(ws):
    rows = [list(r) for r in ws.iter_rows(values_only=True)]
    head = next((i for i, r in enumerate(rows[:15])
                 if sum(1 for v in r if isinstance(v, str) and re.search(r'unit cost|quantity|margin', v, re.I)) >= 3), None)
    if head is None:
        return None
    cols = header_map(rows[head])
    if 'quantity' not in cols or not ({'unit_cost', 'total_cost'} & set(cols)):
        return None
    lines, end = [], len(rows)
    for i in range(head + 1, len(rows)):
        r = rows[i]
        joined = ' '.join(str(v) for v in r if v is not None)
        if re.search(r'shipping & customs estimates|total cost', joined, re.I):
            end = i
            break
        line = {}
        for f, c in cols.items():
            v = r[c] if c < len(r) else None
            line[f] = num(v) if f in NUMERIC else text(v)
        # Later templates put the AED total incl. shipping under the Comments heading.
        if num(line.get('comments')) is not None:
            line['total_aed_delivered'] = num(line.pop('comments'))
        if not (line.get('model') or line.get('description')) or line.get('quantity') is None:
            continue
        if re.search(r'special project discount', str(line.get('description') or line.get('model')), re.I):
            line['discount_line'] = True
        lines.append({k: v for k, v in line.items() if v is not None})
    tail = rows[end:]
    summary = {
        'total_cost': label_value(tail, r'^total cost$'),
        'total_price': label_value(tail, r'^total price$'),
        'gross_margin_exworks': label_value(tail, r'gross margin\s*\(?ex'),
        'gross_margin_delivered': label_value(tail, r'gross margin incl'),
        'usd_rate': label_value(tail, r'usd exchange rate', below=True),
    }
    # The extended-warranty block sits below the totals; keep it as extra lines.
    extra = []
    for r in tail:
        joined = ' '.join(str(v) for v in r if v is not None)
        if re.search(r'warranty', joined, re.I) and any(num(v) for v in r):
            extra.append(joined[:200])
    sheet = {'tab': ws.title, 'lines': lines, **{k: v for k, v in summary.items() if v is not None}}
    if extra:
        sheet['notes'] = extra
    return sheet


def quote_tab(ws):
    """Project name, date and the customer-facing total from a quote tab."""
    rows = [list(r) for r in ws.iter_rows(values_only=True, max_row=80)]
    flat = [(i, j, v) for i, r in enumerate(rows) for j, v in enumerate(r) if v not in (None, '')]
    if not any(isinstance(v, str) and v.strip().upper() == 'QUOTATION' for _, _, v in flat):
        return None
    out = {'tab': ws.title}
    for _, _, v in flat:
        if isinstance(v, str):
            m = re.search(r'Project Name:\s*(.+)', v)
            if m and 'project' not in out:
                out['project'] = text(m.group(1))
            m = re.search(r'Quote Ref:\s*(SHA-QT-\d\d-\d+)', v)
            if m:
                out['quote_ref'] = m.group(1)
        if isinstance(v, (dt.datetime, dt.date)) and 'date' not in out:
            out['date'] = v.date().isoformat() if isinstance(v, dt.datetime) else v.isoformat()
    for i, j, v in flat:
        if isinstance(v, str) and re.search(r'total amount|grand total|after discount|^\s*total\s*$', v, re.I):
            vals = [num(x) for x in rows[i][j + 1:] if num(x)]
            if vals:
                out['total'] = vals[-1]
    return out


def pick_workbooks(root):
    by = collections.defaultdict(list)
    for dp, _, fs in os.walk(os.path.join(root, 'Inquires')):
        rel_dir = os.path.relpath(dp, root).replace(os.sep, '/')
        if SKIP_DIRS.search(rel_dir):
            continue
        for f in fs:
            if not re.search(r'\.xls[xm]$', f, re.I) or f.startswith('~$'):
                continue
            rel = f'{rel_dir}/{f}'
            m = re.search(r'SHA-QT-(\d\d)-(\d{3})', rel_dir) or re.search(r'QT-?(\d\d)-(\d{3})', rel, re.I)
            if not m:
                continue
            key = f'SHA-QT-{m.group(1)}-{m.group(2)}'
            mtime = os.path.getmtime(os.path.join(root, rel))
            by[key].append(('quote' in f.lower(), mtime, rel))
    return {k: max(v)[2] for k, v in by.items()}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('root')
    ap.add_argument('-o', '--out', required=True)
    ap.add_argument('--pick', help='TSV of "SHA-QT-YY-NNN<TAB>relative path" to use instead of choosing')
    ap.add_argument('--name', default=None)
    a = ap.parse_args()
    if a.pick:
        picks = dict(l.rstrip('\n').split('\t')[:2] for l in open(a.pick, encoding='utf-8') if '\t' in l)
    else:
        picks = pick_workbooks(a.root)
    records, stats = [], collections.Counter()
    for ref, rel in sorted(picks.items()):
        flags = []
        try:
            wb = openpyxl.load_workbook(os.path.join(a.root, rel), data_only=True, read_only=True)
        except Exception as e:  # an odd or protected workbook must not stop the batch
            records.append({'recordType': 'costing_sheet', 'reference': ref, 'sourcePath': rel, 'confidence': 0.1,
                            'data': {'number': ref, 'quotation': ref}, 'flags': [f'Could not open the workbook: {e}']})
            stats['unreadable'] += 1
            continue
        options, quotes = [], []
        for ws in wb.worksheets:
            try:
                c = costing_tab(ws)
                if c and c['lines']:
                    options.append(c)
                    continue
                q = quote_tab(ws)
                if q:
                    quotes.append(q)
            except Exception as e:  # noqa: BLE001
                flags.append(f'Tab "{ws.title}" could not be read: {e}')
        wb.close()
        if not options:
            flags.append('No costing tab found in this workbook: open it to check')
        refs = {q.get('quote_ref') for q in quotes if q.get('quote_ref')}
        if refs and ref not in refs:
            flags.append(f'Quote tabs carry {", ".join(sorted(refs))}, not {ref}: the workbook may be reused from another quote')
        project = next((q['project'] for q in quotes if q.get('project')), None)
        best = options[0] if options else {}  # the first costing tab is the main option
        # Costs are kept in the supplier currency (mostly USD); the AED column, when
        # the tab has one, is what the customer was quoted ex works.
        aed = sum(l.get('total_aed') or 0 for l in best.get('lines', []) if not l.get('discount_line'))
        data = {'number': ref, 'quotation': ref, 'title': project,
                'date': next((q['date'] for q in quotes if q.get('date')), None),
                'currency': 'AED' if aed else ('USD' if best.get('usd_rate') else 'AED'),
                'net': f"{aed:.2f}" if aed else (f"{best['total_price']:.2f}" if best.get('total_price') else None),
                'gross_margin': best.get('gross_margin_exworks'),
                'options': options, 'quote_tabs': quotes,
                'option_count': len(options), 'line_count': sum(len(o['lines']) for o in options)}
        records.append({'recordType': 'costing_sheet', 'reference': ref, 'sourcePath': rel,
                        'confidence': 0.9 if options and not flags else 0.6,
                        'data': {k: v for k, v in data.items() if v not in (None, [], '')}, 'flags': flags})
        stats['with costing' if options else 'no costing tab'] += 1
    out = {'name': a.name or 'OneDrive costing sheets (inquiry workbooks)', 'source': os.path.basename(os.path.abspath(a.root)),
           'extractor': VERSION, 'records': records}
    with open(a.out, 'w', encoding='utf-8') as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1, default=str)
    print(json.dumps(stats), file=sys.stderr)


if __name__ == '__main__':
    main()
