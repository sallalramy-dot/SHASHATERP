#!/usr/bin/env python3
"""Read SHASHAT's bank statements and match each line to invoices and POs.

Statements: ADIB e-statement PDFs (read with `pdftotext -layout`) and bank
CSV exports (any bank: the columns are found by their headings, e.g. Date,
Description/Narration/Details, Debit/Withdrawal, Credit/Deposit, Balance, or
one signed Amount column). A PDF line's direction (money in or out) comes from
the running balance, so it does not depend on the column layout.

Matching (each match says why, and how sure it is):
  money in   1. an invoice number in the narration (SHA-INV-25-041) -> that
                invoice, plus other open invoices of the same customer when
                the amount is their sum;
             2. the amount equals one open invoice total (+/- 1 AED), invoice
                dated before the payment -> that invoice ("likely" when the
                payer's name matches the customer, else "check");
             3. the amount equals the sum of 2-3 open invoices of one customer;
             4. the payer's name matches a customer -> on account.
  money out  payroll (WPS, salary, overtime), petty cash, bank charges and
             VAT on them, else a supplier PO whose total, or 50/40/30/20/10% of
             it, equals the amount (supplier name in the narration: "likely").
Every invoice is used once; earlier payments take it first.

    python3 -I tools/migration/bank.py --docs <dir with batch-*.json> \\
        -o bank-match.xlsx --json bank-receipts.json <statement.pdf|.csv> ...

The JSON holds one POST /tenders/receipts body per money-in line matched to
invoices ("sure" and "likely" only), dated with the bank date.
"""
import argparse
import csv
import datetime as dt
import glob
import json
import os
import re
import subprocess
from itertools import combinations

import openpyxl
from openpyxl.styles import Font, PatternFill

DATE = re.compile(r'^\s{0,12}(\d{2})[-/](\d{2})[-/](\d{4})\s+(.*)$')
AMT = re.compile(r'(?<![\w.])-?\d{1,3}(?:,\d{3})*\.\d{2}(?![\d])')
INV = re.compile(r'(?:SHA[-\s]*)?(P[-\s]*)?INV[-\s]*(\d{2})[-\s]*(\d{1,4})', re.I)


def money(s):
    return round(float(s.replace(',', '')), 2)


# ---------------------------------------------------------------- statements

def read_pdf(path):
    """ADIB layout: date, narration, amount, balance; wrapped narration lines below."""
    txt = subprocess.run(['pdftotext', '-layout', path, '-'], capture_output=True, text=True,
                         check=True).stdout
    account = next(iter(re.findall(r'\b(\d{8,})\s+CUR\b', txt)), None)
    lines, bal, last = [], None, None
    for raw in txt.splitlines():
        m = re.search(r'(Opening Balance|Balance Brought Forward)\s+(-?[\d,]+\.\d{2})', raw)
        if m:
            bal = money(m[2])
            last = None
            continue
        d = DATE.match(raw)
        if d:
            rest = d[4]
            amts = list(AMT.finditer(rest))
            if len(amts) < 2 or bal is None:
                last = None
                continue
            amount, balance = money(amts[-2][0]), money(amts[-1][0])
            narr = re.sub(r'\s{2,}', ' ', rest[:amts[-2].start()]).strip()
            if abs(bal - amount - balance) < 0.015:
                debit, credit = amount, 0.0
            elif abs(bal + amount - balance) < 0.015:
                debit, credit = 0.0, amount
            else:  # balance not continuous (page order): trust the delta
                delta = round(balance - bal, 2)
                debit, credit = (-delta, 0.0) if delta < 0 else (0.0, delta)
            bal = balance
            last = {'date': f'{d[3]}-{d[2]}-{d[1]}', 'narration': narr, 'debit': debit,
                    'credit': credit, 'balance': balance, 'account': account,
                    'source': os.path.basename(path)}
            lines.append(last)
        elif last and raw.startswith(' ' * 15) and raw.strip() and not AMT.search(raw) \
                and len(raw.strip()) < 60 and 'page' not in raw.lower() and 'Continued' not in raw:
            last['narration'] += ' ' + raw.strip()
            last = None  # ADIB wraps once
    return lines


def parse_date(s):
    s = str(s).strip()
    for fmt in ('%d/%m/%Y', '%d-%m-%Y', '%Y-%m-%d', '%d-%b-%Y', '%d %b %Y', '%d/%m/%y', '%d-%b-%y',
                '%m/%d/%Y'):
        try:
            return dt.datetime.strptime(s[:11].strip(), fmt).date().isoformat()
        except ValueError:
            pass
    return None


def read_csv(path):
    rows = list(csv.reader(open(path, encoding='utf-8-sig', errors='replace')))
    head_i = next(i for i, r in enumerate(rows)
                  if any('date' in c.lower() for c in r)
                  and any(k in ' '.join(r).lower() for k in ('debit', 'credit', 'amount', 'withdraw')))
    low = [c.strip().lower() for c in rows[head_i]]
    col = lambda *ks: next((j for j, c in enumerate(low) if any(k in c for k in ks)), None)
    c_date = col('transaction date', 'posting date', 'date')
    c_desc = col('description', 'narrative', 'narration', 'details', 'particular', 'remarks')
    c_ref = col('reference')
    c_deb, c_cred = col('debit', 'withdraw'), col('credit', 'deposit')
    c_amt, c_bal = col('amount'), col('balance')
    num = lambda v: money(v) if v and re.fullmatch(r'-?[\d,]+(\.\d+)?', v.strip()) else 0.0
    out = []
    for r in rows[head_i + 1:]:
        if len(r) <= max(x for x in (c_date, c_desc) if x is not None):
            continue
        d = parse_date(r[c_date])
        if not d:
            continue
        if c_deb is not None and c_cred is not None:
            debit, credit = abs(num(r[c_deb])), abs(num(r[c_cred]))
        else:
            a = num(r[c_amt])
            debit, credit = (-a, 0.0) if a < 0 else (0.0, a)
        out.append({'date': d, 'narration': r[c_desc].strip(), 'debit': debit, 'credit': credit,
                    'balance': num(r[c_bal]) if c_bal is not None else None,
                    'reference': r[c_ref].strip() if c_ref is not None else None,
                    'account': None, 'source': os.path.basename(path)})
    return out


# ---------------------------------------------------------------- documents

STOP = {'llc', 'l.l.c', 'fz', 'fzc', 'fze', 'co', 'company', 'general', 'trading', 'contracting',
        'services', 'technologies', 'technology', 'the', 'and', 'of', 'for', 'est', 'group',
        'limited', 'ltd', 'systems', 'solutions', 'projects', 'engineering', 'international',
        'integration', 'integrated', 'media', 'smart', 'sole', 'proprietorship', 'information',
        'infrm', 'sys', 'trans', 'transfer', 'payment', 'shashat', 'ref', 'chq', 'dep', 'drawn'}


def tokens(name):
    return {w for w in re.findall(r'[a-z0-9&]{3,}', (name or '').lower()) if w not in STOP}


def load_docs(folder):
    """Latest record per number from the batch files (a later file wins)."""
    inv, spo = {}, {}
    for f in sorted(glob.glob(os.path.join(folder, 'batch-*.json')), key=os.path.getmtime):
        for r in json.load(open(f)).get('records', []):
            d = r.get('data') or {}
            n = d.get('number') or r.get('reference')
            if not n:
                continue
            if r['recordType'] == 'customer_invoice':
                inv[invoice_key(n)] = {**d, 'number': invoice_key(n)}
            elif r['recordType'] == 'supplier_po':
                spo[n] = {**d, 'number': n}
    amt = lambda d: float(d.get('total') or 0) or float(d.get('net') or 0) * 1.05
    invoices = [{'number': k, 'date': d.get('date'), 'customer': d.get('customer'),
                 'quotation': d.get('quotation'), 'total': round(amt(d), 2)}
                for k, d in inv.items() if amt(d) > 0 and not d.get('cancelled')]
    pos = [{'number': k, 'date': d.get('date'), 'supplier': d.get('supplier'),
            'total': round(amt(d), 2), 'currency': d.get('currency') or 'AED'}
           for k, d in spo.items() if amt(d) > 0]
    return invoices, pos


def invoice_key(n):
    m = INV.search(n.replace(' ', ''))
    if not m:
        return n.strip().upper()
    return f"SHA-{'P-' if m[1] else ''}INV-{m[2]}-{int(m[3]):03d}"


# ---------------------------------------------------------------- matching

PAYROLL = re.compile(r'SAL-WPS|WPS|SALARY|OVERTIME|\bSAL\b', re.I)
PETTY = re.compile(r'PETTY', re.I)
CHARGES = re.compile(r'VAT ON CHARGES|CHARGE|COMMISSION|MONTHLY CHARGES|FEE', re.I)


def match(lines, invoices, pos):
    open_inv = {i['number']: i for i in invoices}
    used_po = set()
    for ln in sorted(lines, key=lambda x: x['date']):
        n = ln['narration']
        ln.update(kind='', match='', confidence='', why='', invoices=[], quotation='')
        if ln['credit']:
            ln['kind'] = 'money in'
            amt = ln['credit']
            named = [invoice_key(m[0]) for m in INV.finditer(n)]
            named = [k for k in named if k in open_inv]
            # Invoices from 18 months before the payment to 31 days after (advance cheques).
            day = dt.date.fromisoformat(ln['date'])
            lo, hi = (day - dt.timedelta(days=548)).isoformat(), (day + dt.timedelta(days=31)).isoformat()
            prior = [i for i in open_inv.values() if i['date'] and lo <= i['date'] <= hi]
            who = tokens(n)
            # When the narration names a customer, only that customer's invoices.
            score = lambda i: len(tokens(i['customer']) & who)
            best_score = max((score(i) for i in prior), default=0)
            if best_score:
                prior = [i for i in prior if score(i) == best_score]
            if named:
                cust = open_inv[named[0]]['customer']
                pick = named
                total = sum(open_inv[k]['total'] for k in pick)
                if abs(total - amt) > 1:
                    same = [i for i in prior if i['customer'] == cust and i['number'] not in pick]
                    for r in (1, 2):
                        hit = next((c for c in combinations(same, r)
                                    if abs(total + sum(i['total'] for i in c) - amt) <= 1), None)
                        if hit:
                            pick = pick + [i['number'] for i in hit]
                            break
                total = sum(open_inv[k]['total'] for k in pick)
                ln.update(confidence='sure' if abs(total - amt) <= 1 else 'part',
                          why='invoice number in the narration'
                          + ('' if len(pick) == len(named) else ' + same customer invoices adding up'))
                take(ln, pick, open_inv, amt)
                continue
            one = [i for i in prior if abs(i['total'] - amt) <= 1]
            if one:
                best = sorted(one, key=lambda i: (-len(tokens(i['customer']) & who), i['date'] or ''))[0]
                ln.update(confidence='likely' if tokens(best['customer']) & who else 'check',
                          why='amount equals the invoice total'
                          + (' and payer = customer' if tokens(best['customer']) & who else ''))
                take(ln, [best['number']], open_inv, amt)
                continue
            by_cust = {}
            for i in prior:
                by_cust.setdefault(i['customer'], []).append(i)
            hit = None
            for cust, its in by_cust.items():
                if len(its) > 12:
                    its = sorted(its, key=lambda i: i['date'] or '')[-12:]
                for r in (2, 3):
                    hit = next((c for c in combinations(its, r)
                                if abs(sum(i['total'] for i in c) - amt) <= 1), None)
                    if hit:
                        break
                if hit:
                    break
            if hit:
                ok = tokens(hit[0]['customer']) & who
                ln.update(confidence='likely' if ok else 'check',
                          why=f'amount equals {len(hit)} invoices of one customer')
                take(ln, [i['number'] for i in hit], open_inv, amt)
                continue
            cust = prior[0]['customer'] if best_score else None
            if cust:
                ln.update(match=f'on account: {cust}', confidence='check',
                          why='payer name matches a customer; no invoice adds up')
            else:
                ln.update(confidence='unmatched', why='no invoice number, amount or payer match')
        else:
            ln['kind'] = 'money out'
            amt = ln['debit']
            if PAYROLL.search(n):
                ln.update(match='Payroll', confidence='sure', why='salary / WPS / overtime')
            elif PETTY.search(n):
                ln.update(match='Petty cash', confidence='sure', why='petty cash transfer')
            elif CHARGES.search(n) and amt < 500:
                ln.update(match='Bank charges', confidence='sure', why='bank charge or VAT on it')
            else:
                who = tokens(n)
                cands = []
                for p in pos:
                    if p['currency'] != 'AED':
                        continue
                    for share in (1, .5, .4, .3, .2, .1):
                        if abs(p['total'] * share - amt) <= 1:
                            cands.append((len(tokens(p['supplier']) & who), share, p))
                cands.sort(key=lambda c: (-c[0], c[1] != 1, c[2]['number'] in used_po))
                if cands:
                    s, share, p = cands[0]
                    used_po.add(p['number'])
                    ln.update(match=f"{p['number']} {p['supplier'] or ''}".strip(),
                              confidence='likely' if s else 'check',
                              why=('PO total' if share == 1 else f'{int(share * 100)}% of the PO')
                              + (' and payee = supplier' if s else ''))
                else:
                    ln.update(confidence='unmatched', why='no supplier PO amount fits')
    return lines


def take(ln, numbers, open_inv, amt):
    its = [open_inv.pop(k) for k in numbers if k in open_inv]
    ln['invoices'] = [i['number'] for i in its]
    ln['quotation'] = ', '.join(sorted({i['quotation'] for i in its if i.get('quotation')}))
    ln['match'] = ', '.join(f"{i['number']} ({i['total']:,.2f})" for i in its) + \
        (f" · {its[0]['customer']}" if its and its[0].get('customer') else '')


# ---------------------------------------------------------------- output

def write_xlsx(lines, path):
    wb = openpyxl.Workbook()
    fills = {'sure': 'C6EFCE', 'likely': 'DDEBF7', 'part': 'FFF2CC', 'check': 'FFF2CC',
             'unmatched': 'F8CBAD'}
    head = ['Date', 'Account', 'Narration', 'Money in', 'Money out', 'Balance', 'Matched to',
            'Quotation', 'Confidence', 'Why', 'Source']
    for title, kind in (('Money in', 'money in'), ('Money out', 'money out')):
        ws = wb.create_sheet(title)
        ws.append(head)
        for c in ws[1]:
            c.font = Font(bold=True)
        for ln in lines:
            if ln['kind'] != kind:
                continue
            ws.append([ln['date'], ln['account'], ln['narration'], ln['credit'] or None,
                       ln['debit'] or None, ln['balance'], ln['match'], ln['quotation'],
                       ln['confidence'], ln['why'], ln['source']])
            f = fills.get(ln['confidence'])
            if f:
                ws.cell(ws.max_row, 9).fill = PatternFill('solid', fgColor=f)
        for col, w in zip('ABCDEFGHIJK', (11, 11, 60, 14, 14, 15, 55, 16, 11, 45, 30)):
            ws.column_dimensions[col].width = w
        ws.freeze_panes = 'A2'
    s = wb.active
    s.title = 'Summary'
    s.append(['', 'Lines', 'Amount', 'Sure', 'Likely', 'Check / part', 'Unmatched'])
    for kind, k in (('money in', 'credit'), ('money out', 'debit')):
        ls = [x for x in lines if x['kind'] == kind]
        by = lambda *c: round(sum(x[k] for x in ls if x['confidence'] in c), 2)
        s.append([kind, len(ls), round(sum(x[k] for x in ls), 2), by('sure'), by('likely'),
                  by('check', 'part'), by('unmatched')])
    if lines:
        s.append([])
        s.append(['Period', min(x['date'] for x in lines), max(x['date'] for x in lines)])
    wb.save(path)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('statements', nargs='+')
    ap.add_argument('--docs', required=True, help='folder with the batch-*.json extractions')
    ap.add_argument('-o', '--out', required=True)
    ap.add_argument('--json')
    a = ap.parse_args()
    lines = []
    for p in a.statements:
        lines += read_pdf(p) if p.lower().endswith('.pdf') else read_csv(p)
    # Exports of overlapping periods repeat lines: keep each once.
    seen, unique = set(), []
    for ln in lines:
        k = (ln['date'], ln.get('reference') or ln['narration'], ln['debit'], ln['credit'], ln['balance'])
        if k not in seen:
            seen.add(k)
            unique.append(ln)
    lines = unique
    invoices, pos = load_docs(a.docs)
    match(lines, invoices, pos)
    write_xlsx(lines, a.out)
    if a.json:
        rec = [{'invoiceNumbers': ln['invoices'], 'amount': f"{ln['credit']:.2f}",
                'receivedOn': ln['date'], 'sourcePath': f"bank/{ln['source']}",
                'note': f"Bank {ln['date']}: {ln['narration']} ({ln['why']})"[:2000]}
               for ln in lines if ln['kind'] == 'money in' and ln['invoices']
               and ln['confidence'] in ('sure', 'likely')]
        json.dump({'receipts': rec}, open(a.json, 'w'), indent=1, ensure_ascii=False)
    cnt = lambda kind, c: sum(1 for x in lines if x['kind'] == kind and x['confidence'] == c)
    print(json.dumps({k: {c: cnt(k, c) for c in ('sure', 'likely', 'part', 'check', 'unmatched')}
                      for k in ('money in', 'money out')}, indent=1))


if __name__ == '__main__':
    main()
