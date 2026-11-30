#!/usr/bin/env python3
"""Extract SHASHAT records from the pre-ERP OneDrive folders into an ERP import batch.

Usage:
    python3 tools/migration/extract.py <root folder> -o batch.json --own-trn <TRN> [--limit N] [--only P-IN/Invoices ...]
            [--state state.json]

Incremental runs: with --state, files whose content (SHA-256) is already in the
state file are skipped, so the batch holds only new and changed files (a delta).
A document number that was extracted before (same file changed, or a new
file) becomes a revision: it is marked `supersedes` so loading it replaces the archived copy.
Customers and suppliers already extracted are not repeated. The state file is
updated at the end of the run; keep one state file per source folder.

It reads, never writes, the source folder. The output is a JSON file in the
shape POST /api/v1/migration/batches expects; upload it on the ERP's
Administration > Data migration screen, then review it there.

What it reads (SHASHAT's own templates, see docs/data-migration.md):
  * P-IN/Invoices/**/SHA-INV-YY-NNN*.pdf    tax invoices          -> customer_invoice + customer
  * P-IN/PO YY/*.pdf                         customer POs          -> customer_po + customer
  * P-OUT/PO's/Purchase Orders (...)/*/PO *.pdf  supplier POs       -> supplier_po + supplier
  * Inquires/**/QT-NNN *.pdf                 quotations            -> quotation
Everything else is counted in the inventory but not turned into records.

Needs `pdftotext` and `pdftoppm` (poppler-utils). PDFs with no text layer are
read with OCR when `tesseract` is installed (English + Arabic); OCR records are
flagged so every number is checked against the PDF. Without tesseract they are
reported as flagged records to read by hand.
"""
import argparse
import hashlib
import collections
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from decimal import Decimal, InvalidOperation

VERSION = 'shashat-extract 0.1'
# The company's own TRN appears on every document; it is never a counterparty.
# Pass it with --own-trn (it is not kept in the repository).
OWN_TRN = os.environ.get('SHASHAT_TRN', '')
MONTHS = '(?:January|February|March|April|May|June|July|August|September|October|November|December)'
SKIP_EXT = {'exe', 'msp', 'rar', 'zip', 'bak', 'log', 'ini', 'std', 'lnk'}


def text_of(path):
    try:
        return subprocess.run(['pdftotext', '-layout', path, '-'], capture_output=True,
                              text=True, timeout=60).stdout
    except (subprocess.SubprocessError, OSError):
        return ''


def ocr_text(path, pages=4):
    """Text of a scanned PDF via tesseract (first few pages), or '' if OCR is unavailable."""
    if not shutil.which('tesseract') or not shutil.which('pdftoppm'):
        return ''
    with tempfile.TemporaryDirectory() as d:
        try:
            subprocess.run(['pdftoppm', '-r', '300', '-gray', '-png', '-l', str(pages), path, os.path.join(d, 'p')],
                           capture_output=True, timeout=600)
            out = []
            for img in sorted(os.listdir(d)):
                out.append(subprocess.run(['tesseract', os.path.join(d, img), 'stdout', '-l', 'eng+ara', '--psm', '6',
                                           '-c', 'preserve_interword_spaces=1'],
                                          capture_output=True, text=True, timeout=600,
                                          env={**os.environ, 'OMP_THREAD_LIMIT': '1'}).stdout)
            return '\n'.join(out)
        except (subprocess.SubprocessError, OSError):
            return ''


def find(rx, t, flags=re.I):
    m = re.search(rx, t, flags)
    return m.group(1).strip() if m else None


def money(s):
    if s is None:
        return None
    m = re.search(r'-?[\d,]+(?:\.\d+)?', str(s))
    if not m:
        return None
    try:
        return Decimal(m.group(0).replace(',', ''))
    except InvalidOperation:
        return None


def fmt(d):
    return None if d is None else str(d.quantize(Decimal('0.01')))


def iso(s):
    if not s:
        return None
    for f in ('%B %d, %Y', '%d %b %Y', '%d/%m/%Y', '%m/%d/%y', '%d-%b-%Y', '%d/%m/%y'):
        try:
            return dt.datetime.strptime(s.strip(), f).date().isoformat()
        except ValueError:
            pass
    return None


def counterparty_trns(t):
    # UAE TRNs are 15 digits starting with 1; the label is not always next to the number.
    # A labelled number is taken even when a digit is missing or extra on the document
    # (e.g. 14 digits): the reviewer is told to check it (see trn_flags).
    labelled = [re.sub(r'[\s-]', '', x) for x in
                re.findall(r'(?:TRN|Tax\s*Reg(?:istration)?\.?\s*(?:No\.?|Number)?)\s*[:#.]?\s*(\d[\d\s-]{11,20}\d)', t, re.I)]
    found = [x for x in labelled if 13 <= len(x) <= 16] + re.findall(r'\b(1\d{14})\b', t)
    return list(dict.fromkeys(x for x in found if x != OWN_TRN))


def trn_flags(trn):
    return [] if not trn or re.fullmatch(r'1\d{14}', trn) else [
        f'TRN {trn} as printed has {len(trn)} digits (a UAE TRN has 15): check it with the customer']


def clean_name(name):
    """Collapse a word printed twice in a row ("Emirates Emirates SDEIRA ...")."""
    return re.sub(r'\b(\w+)(?:\s+\1\b)+', r'\1', name, flags=re.I) if name else name


def vat_checks(net, vat, total, flags):
    if net is not None and vat is not None and abs(net * Decimal('0.05') - vat) > Decimal('1'):
        if abs(net / 21 - vat) <= Decimal('2'):
            flags.append(f'VAT {vat} is 1/21 of {net} (4.76%), not 5%: the PDF template seems to back VAT out of the subtotal')
        else:
            flags.append(f'VAT {vat} is not 5% of {net}')
    if net is not None and vat is not None and total is not None and abs(net + vat - total) > Decimal('1'):
        flags.append(f'Total {total} is not net {net} + VAT {vat}')


class Batch:
    def __init__(self):
        self.records = []
        self.parties = {}

    def party(self, kind, name, trn, src, **extra):
        # OCR and loose layouts sometimes hand us a slogan or a label instead of a name.
        if not name or len(name.strip(' .,:')) < 4 or re.search(r'illuminating the future|bank address|^shashat', name, re.I):
            return
        name = name.strip(' .,:')
        key = (kind, trn or name.strip().lower())
        if key in self.parties:
            return
        rec = {'recordType': kind, 'reference': name, 'sourcePath': src, 'confidence': 0.9,
               'data': {'name': name, 'trn': trn, **{k: v for k, v in extra.items() if v}},
               'flags': [] if trn or kind == 'supplier' else ['No customer TRN printed on this document: if the customer already exists under another name, use that one']}
        self.parties[key] = rec
        self.records.append(rec)

    def add(self, kind, ref, data, src, flags, base=0.95):
        conf = base if not flags else min(base, 0.7)
        self.records.append({'recordType': kind, 'reference': ref, 'sourcePath': src,
                             'confidence': conf, 'data': {k: v for k, v in data.items() if v is not None},
                             'flags': flags})


def customer_invoice(b, t, src):
    flags = []
    lines = [l for l in t.splitlines() if l.strip()]
    i = next((i for i, l in enumerate(lines) if 'Bill To' in l), None)
    cust = re.sub(r'^\s*(To:|Name:)\s*', '', lines[i + 1]).strip() if i is not None and i + 1 < len(lines) else None
    cust = re.split(r'\s{2,}', cust)[0] if cust else None
    cust = clean_name(re.sub(r'^(?:M/S|Company Name)\s*:?\s*', '', cust).strip()) if cust else None
    trns = counterparty_trns(t)
    flags += trn_flags(trns[0] if trns else None)
    num = find(r'Invoice\s*#\s*:\s*(SHA-(?:P-)?INV-\d\d-\d+)', t)
    date = iso(find(r'Date\s*:\s*(' + MONTHS + r' \d{1,2}, \d{4})', t) or find(r'\b(' + MONTHS + r' \d{1,2}, \d{4})', t, 0))
    net = money(find(r'Taxable Amount\s*:\s*AED\s*([\d,\.]+)', t))
    vat = money(find(r'VAT 5%\s*AED\s*([\d,\.]+)', t))
    total = money(find(r'Total (?:Payment|Invoice|Invoice Due) Amount \(Including VAT\)\s*:\s*AED\s*([\d,\.]+)', t))
    if net is None and vat is not None:
        net = total - vat if total is not None else vat / Decimal('0.05')
        flags.append(f'Taxable amount not printed; derived as {fmt(net)}')
    if not num:
        flags.append('Invoice number not found')
    if not date:
        flags.append('Invoice date not found')
    if not trns:
        flags.append('Customer TRN not found')
    if re.search(r'cancel', src, re.I):
        flags.append('File name says cancelled')
    vat_checks(net, vat, total, flags)
    b.party('customer', cust, trns[0] if trns else None, src, address=find(r'Address:\s*(.+)', t))
    b.add('customer_invoice', num, {
        'number': num, 'date': date, 'customer': cust, 'customer_trn': trns[0] if trns else None,
        'project_id': find(r'Project ID:\s*(.+)', t), 'po_reference': find(r'PO Reference:\s*([^,\n]+)', t),
        'currency': 'AED', 'net': fmt(net), 'vat': fmt(vat), 'total': fmt(total)}, src, flags)


SKIP_HEAD = re.compile(r'purchase order|work order|^#|^(?:PO|LPO|Ref|Date|Supplier|To\b|Our Ref)|:$', re.I)


def next_line_col(lines, label, col):
    """Text in column `col` (0 = left, -1 = right) of the first line after the one holding `label`."""
    for i, l in enumerate(lines):
        if label.lower() in l.lower() and i + 1 < len(lines):
            parts = [p for p in re.split(r'\s{2,}', lines[i + 1].strip()) if p]
            return parts[col] if parts else None
    return None


def buyer_name(t):
    lines = [l for l in t.splitlines() if l.strip()]
    cands = [find(r'Registered Name:?\s+(.+?)(?:\s{2,}|$)', t, re.M),
             next_line_col(lines, 'Issued By (BUYER)', 0),
             next_line_col(lines, 'Bill To:', -1)]
    for l in lines[:8]:
        l = l.strip()
        if SKIP_HEAD.search(l) or len(re.findall(r'[A-Za-z]', l)) < 4:
            continue
        cands.append(re.split(r'\s{2,}|\sTRN', l)[0].strip())
        break
    for c in cands:
        if c:
            c = re.sub(r'^(?:M/S|Company Name)\s*:?\s*', '', c).strip()
            if re.fullmatch(r'accounts? payables?', c, re.I):
                continue
            if c and 'shashat' not in c.lower() and len(re.findall(r'[A-Za-z]', c)) >= 4:
                return c
    return None


def customer_po(b, t, src):
    flags = []
    cust = clean_name(buyer_name(t))
    if not cust:
        flags.append('Customer name not found: fill it in from the PDF')
    trns = counterparty_trns(t)
    num = (find(r'\b(PO-\d\d-\d{5})\b', t) or find(r'PURCHASE ORDER NUMBER:?\s+(\S+)', t) or find(r'LPO No\.?\s+(\S+)', t) or find(r'#\s*(PO-\d+)', t) or find(r'LPO Number\s+(LPO\s*\d+)', t)
           or find(r'(?:PO|LPO|Order)\s*(?:No\.?|Number|#)\s*[:#]?\s*([A-Z0-9][\w/-]{3,})', t))
    net = total = vat = None
    rows = re.findall(r'^\s{0,4}(\d{1,2})\s+.*?([\d,]+\.\d\d)\s+([\d,]+\.\d\d)\s+([\d,]+\.\d\d)\s+([\d,]+\.\d\d)\s*$', t, re.M)
    if 'Tax %' in t:
        net = money(find(r'Sub Total\s+([\d,\.]+)', t))
        total = money(find(r'^\s*Total\s*AED\s*([\d,]+\.\d\d)', t, re.M))
    elif rows:
        net = sum(money(r[2]) for r in rows)
        vat = sum(money(r[3]) for r in rows)
        total = sum(money(r[4]) for r in rows)
    else:
        total = money(find(r'Total Order Value AED\s*([\d,\.]+)', t))
        vat = money(find(r'VAT 5%\s*([\d,\.]+)', t))
        if total is None:
            total = line_amount(t, r'total', r'sub\s*-?total|before|excl')
            vat = vat if vat is not None else line_amount(t, r'\bVAT\b|value added tax', r'total|excl|TRN|Reg')
            net = line_amount(t, r'sub\s*-?total|total (?:before|excl)')
        if total is not None and vat is not None and net is None:
            net = total - vat
    if net is not None and total is not None and vat is None:
        vat = total - net
    if not num:
        flags.append('PO number not found')
    if total is None:
        flags.append('PO total not found')
    vat_checks(net, vat, total, flags)
    end = find(r'Project:\s*([A-Z][A-Z ]+?)\s*$', t, re.M)
    if end and cust and end.lower() not in cust.lower():
        flags.append(f'Bought by {cust} for end client {end.title()}')
    quote = find(r'(SHA-QT-\d\d-\d+)', t)
    if re.search(r'cancel|stopped|onhold|on hold', src, re.I):
        flags.append('File name says cancelled, stopped or on hold')
    b.party('customer', cust, trns[0] if trns else None, src)
    raw = find(r'Order Date\s*[:\n].*?(\d{1,2}/\d{1,2}/\d{2,4})', t, re.I | re.S)
    date = iso(raw) or iso(find(r'Date\s*:\s*(\d{1,2} \w{3} \d{4})', t))
    if raw and all(int(x) <= 12 for x in raw.split('/')[:2]) and raw.split('/')[0] != raw.split('/')[1]:
        flags.append(f'Order date {raw} could be day/month or month/day: read as {date}')
    b.add('customer_po', num, {'number': num, 'date': date, 'customer': cust, 'customer_trn': trns[0] if trns else None,
                               'end_client': end, 'quotation': quote, 'currency': 'AED',
                               'net': fmt(net), 'vat': fmt(vat), 'total': fmt(total)}, src, flags, 0.9)


AMOUNT = r'([\d,]+\.\d\d)\b'
CUR_AMOUNT = r'(?:AED|USD|US\$|\$)\s*([\d,]+(?:\.\d+)?)'


def line_amount(t, include, exclude=None, pattern=AMOUNT):
    """Last amount on the last line matching `include` (and not `exclude`)."""
    hit = None
    for line in t.splitlines():
        if re.search(include, line, re.I) and not (exclude and re.search(exclude, line, re.I)):
            amounts = re.findall(pattern, line)
            if amounts:
                hit = amounts[-1]
    return money(hit)


def supplier_po(b, t, src):
    flags = []
    sup = next((n.strip() for n in re.findall(r'Name\s*:\s*(.+?)(?:\s{2,}|$)', t, re.I | re.M)
                if 'shashat' not in n.lower()), None)
    num = (find(r'PO#\s*:\s*(\S+)', t) or '').strip(' .,;') or None
    cur = 'USD' if re.search(r'\bUSD\b', t) else 'AED'
    def pa(inc, exc=None):
        return line_amount(t, inc, exc) or line_amount(t, inc, exc, CUR_AMOUNT)
    total = pa(r'total', r'sub\s*-?total|before|excl')
    net = pa(r'sub\s*-?total|total (?:before|excl)')
    if net is None and re.search(r'total[^\n]*includ\w*\s*vat', t, re.I):
        net = pa(r'^\s*Total Amount\s*(?:\((?:AED|USD)\))?\s*:')
    vat = pa(r'\bVAT\b|value added tax', r'total|excl|TRN')
    trn = next(iter(counterparty_trns(t)), None)
    date = iso(find(r'^\s*Date\s*:\s*([A-Za-z]+ \d{1,2}, \d{4}|[\d/]+)', t, re.M))
    if not num:
        flags.append('PO number not found')
    if total is None:
        flags.append('PO total not found: take it from the PO workbook')
    if net is None and vat is not None and total is not None:
        net = total - vat
    vat_checks(net, vat, total, flags) if vat is not None else None
    b.party('supplier', sup, trn, src, address=find(r'^Address:\s*(.+?)(?:\s{2,}|$)', t, re.M),
            contact=find(r'^Conta\w* Person:\s*(.+?)(?:\s{2,}|$)', t, re.M), currency=cur)
    b.add('supplier_po', num, {'number': num, 'date': date, 'supplier': sup, 'supplier_trn': trn,
                               'currency': cur, 'net': fmt(net), 'vat': fmt(vat), 'total': fmt(total),
                               'supplier_pi': find(r'PI Number:\s*(\S+)', t), 'incoterms': find(r'Incoterms:\s*([^\n]+)', t),
                               'payment_terms': find(r'Payment(?: Terms)?:\s*([^\n]+)', t),
                               'project': find(r'Project:\s*([^\n]+)', t)}, src, flags, 0.85)


def unlabelled_total(t, vat, flags):
    """Old templates print the total as a bare 'AED 389,200' line with no 'Total' word.
    Take the last bare amount line and cross-check it against the line prices and VAT."""
    lines = t.splitlines()
    bare = [i for i, l in enumerate(lines) if re.fullmatch(r'(?:\s*' + CUR_AMOUNT + r')+\s*', l)]
    if not bare:
        return None, None, vat
    i = bare[-1]
    amount = money(re.findall(CUR_AMOUNT, lines[i])[-1])  # AED is printed last when USD is shown too
    if vat is not None:
        net = amount - vat
        flags.append(f'Total line has no label: read {fmt(amount)} as the total incl. VAT (net {fmt(net)})')
        return net, amount, vat
    prices = [money(x) * (-1 if re.search(r'discount', l, re.I) else 1)
              for l in lines[:i] if not re.search(r'vat', l, re.I) for x in re.findall(CUR_AMOUNT + r'\s*$', l)]
    s = sum(prices) if prices else None
    check = 'matches the sum of the line prices' if s is not None and abs(s - amount) <= 1 else \
        f'does NOT match the sum of the line prices ({fmt(s)})' if s is not None else 'line prices not found to check'
    excl = re.search(r'exclud\w* any vat|excl\.? vat', t, re.I)
    flags.append(f'Total line has no label: read {fmt(amount)} as the total ({check})' +
                 ('; quote says excluding VAT' if excl else ''))
    return amount, amount, None


def quotation(b, t, src):
    flags = []
    ref = find(r'Quote Ref:\s*(SHA-QT-\d\d-\d+)', t)
    if not ref:
        m = re.search(r'QT-(\d\d)-(\d{3})', src)
        ref = f'SHA-QT-{m.group(1)}-{m.group(2)}' if m else None
        flags.append('Quote reference taken from the folder name')
    title = find(r'Project Name:\s*(.+?)(?:\s{2,}|$)', t, re.M)
    to = find(r'^\s*To:[ \t]*(\S.*?)(?:\s{2,}|$)', t, re.M)
    attn = find(r'Attention:\s*(.+?)(?:\s{2,}|$)', t, re.M)
    cust, contact = None, None
    if attn and re.search(r'M/S', attn):
        cust = re.sub(r'^.*?M/S\s*:?\s*', '', attn).strip(' .')
    elif to:
        cust, contact = re.sub(r'^(?:Attention:\s*)?(?:M/S\s*:?\s*)?', '', to).strip(' .'), attn
    else:
        contact = attn
        if title and ' - ' in title:
            cust = title.split(' - ')[0].strip()
            flags.append(f'Customer guessed from the project name as "{cust}": confirm it')
        else:
            flags.append('Customer name not found: fill it in from the PDF')
    date = iso(find(r'Date\s*:\s*(' + MONTHS + r' \d{1,2}, \d{4})', t))
    if not re.search(r'quotation|quote ref|proposal', t, re.I):
        what = 'a site acceptance test (SAT) form' if re.search(r'SITE ACCEPTANCE TEST', t) else 'not a quotation'
        b.add('quotation', ref, {'number': ref, 'revision': os.path.basename(src)}, src,
              [f'This file is {what}, not the quote: the real {ref} PDF is not in OneDrive. Reject, or attach the right file'], 0.1)
        return
    cur = 'USD' if re.search(r'Total[^\n]*\b(?:USD|US\$)', t) else 'AED'
    def qa(inc, exc=None):
        return line_amount(t, inc, exc) or line_amount(t, inc, exc, CUR_AMOUNT)
    net = (qa(r'Total Amount\s*\(?After Discount\)?') or qa(r'Discounted Total') or qa(r'Total Project Value') or
           qa(r'^\s*Sub\s*-?\s*Total\b', r'includ|with vat') or
           qa(r'^\s*(?:Grand )?Total(?: Amount| Price)?\s*(?:\((?:USD|AED)\))?\s*(?::|(?:AED|USD|US\$|\$)?\s*[\d,]+(?:\.\d+)?\s*$)', r'includ|in total|discount'))
    vat = qa(r'^\s*VAT\b', r'exclu')
    total = qa(r'total[^\n]*(?:includ\w*|with|incl\.?)\s*vat') or (net + vat if net is not None and vat is not None else net)
    if net is None and total is not None and vat is not None:
        net = total - vat
        flags.append(f'Subtotal not printed; derived as {fmt(net)} from the total less VAT')
    if net is None and total is None:
        net, total, vat = unlabelled_total(t, vat, flags)
    if net is None:
        flags.append('Quote total not found')
    if not date:
        flags.append('Quote date not found')
    if vat is not None:
        vat_checks(net, vat, total, flags)
    b.party('customer', cust, None, src, contact=contact,
            address=find(r'^Address:\s*(.+?)(?:\s{2,}|$)', t, re.M))
    b.add('quotation', ref, {'number': ref, 'date': date, 'customer': cust, 'contact': contact,
                             'project_id': find(r'Project ID:\s*(.+?)(?:\s{2,}|$)', t, re.M), 'title': title,
                             'currency': cur, 'net': fmt(net), 'vat': fmt(vat), 'total': fmt(total),
                             'payment_terms': find(r'Payment\s*:\s*([^\n]+)', t),
                             'validity': find(r'Validity\s*:\s*([^\n]+)', t), 'revision': os.path.basename(src)},
          src, flags, 0.8)


def classify(rel):
    q = rel.lower()
    n = os.path.basename(q)
    ext = n.rsplit('.', 1)[-1] if '.' in n else ''
    if ext in SKIP_EXT:
        return 'skip'
    if ext != 'pdf':
        return 'other'
    if q.startswith('p-in/invoices/') and re.search(r'sha-inv-\d\d', n):
        return 'customer_invoice'
    if re.match(r'p-in/po ', q):
        return 'customer_po'
    if q.startswith("p-out/po's/purchase orders") and re.match(r'po[ _-]', n):
        return 'supplier_po'
    if q.startswith('inquires/') and re.match(r'(sha-)?qt-\d', n):
        return 'quotation'
    return 'other'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('root')
    ap.add_argument('-o', '--out', required=True)
    ap.add_argument('--name', default=None)
    ap.add_argument('--limit', type=int, default=0, help='at most N files per document type (for a dry run)')
    ap.add_argument('--only', nargs='*', default=[], help='only paths starting with these prefixes')
    ap.add_argument('--state', default=None, help='state file for incremental (delta) runs; created if missing')
    ap.add_argument('--own-trn', default=None, help="SHASHAT's own TRN, so it is never read as a customer's")
    a = ap.parse_args()
    global OWN_TRN
    OWN_TRN = a.own_trn or OWN_TRN
    if not OWN_TRN:
        ap.error('give --own-trn (or set SHASHAT_TRN)')
    state = {'version': 1, 'files': {}, 'documents': {}, 'parties': []}
    if a.state and os.path.exists(a.state):
        with open(a.state, encoding='utf-8') as fh:
            state = json.load(fh)
    known_hashes = {v['sha256'] for v in state['files'].values()}
    b = Batch()
    for k in state['parties']:
        b.parties[tuple(k)] = None  # already extracted in an earlier run
    skipped = collections.Counter()
    file_hash = {}
    seen = collections.Counter()
    inventory = collections.Counter()
    for dp, _, fs in os.walk(a.root):
        for f in sorted(fs):
            p = os.path.join(dp, f)
            rel = os.path.relpath(p, a.root).replace(os.sep, '/')
            if a.only and not any(rel.startswith(x) for x in a.only):
                continue
            kind = classify(rel)
            inventory[kind] += 1
            if kind in ('skip', 'other') or (a.limit and seen[kind] >= a.limit):
                continue
            seen[kind] += 1
            with open(p, 'rb') as fh:
                h = hashlib.sha256(fh.read()).hexdigest()
            if h in known_hashes:
                skipped['unchanged' if state['files'].get(rel, {}).get('sha256') == h else 'copy of a known file'] += 1
                continue
            known_hashes.add(h)
            file_hash[rel] = h
            t = text_of(p)
            ocr = False
            if not t.strip():
                t, ocr = ocr_text(p), True
            if not t.strip():
                b.add(kind, os.path.basename(rel), {}, rel, ['No text layer (scanned PDF): needs OCR or manual entry'], 0.1)
                continue
            before = len(b.records)
            try:
                {'customer_invoice': customer_invoice, 'customer_po': customer_po,
                 'supplier_po': supplier_po, 'quotation': quotation}[kind](b, t, rel)
            except Exception as e:  # keep going: one odd file must not stop the batch
                b.add(kind, os.path.basename(rel), {}, rel, [f'Could not parse: {e}'], 0.1)
            if ocr:
                for r in b.records[before:]:
                    r['flags'].insert(0, 'Read by OCR from a scan: check every name and number against the PDF')
                    r['confidence'] = min(r['confidence'], 0.5)
                    r['data']['ocr'] = True
    # The same document often exists several times (signed copy, revision): flag repeats.
    refs = collections.defaultdict(list)
    for r in b.records:
        if r['recordType'] not in ('customer', 'supplier') and r['reference']:
            refs[(r['recordType'], r['reference'])].append(r)
    for (_, ref), rs in refs.items():
        if len(rs) > 1:
            for r in rs:
                r['flags'].append(f'{len(rs)} files carry number {ref}: approve one, reject the others')
                r['confidence'] = min(r['confidence'], 0.6)
    # Revisions: a number extracted before from another file replaces the archived copy.
    for r in b.records:
        if r['recordType'] in ('customer', 'supplier') or not r['reference']:
            continue
        prev = state['documents'].get(f"{r['recordType']}|{r['reference']}")
        if prev:
            r['data']['supersedes'] = True
            r['flags'].append(f'Changed file: {r["reference"]} was extracted before; loading this replaces it' if prev == r['sourcePath']
                              else f'Revision: {r["reference"]} was extracted before from {prev}; loading this replaces it')
            r['confidence'] = min(r['confidence'], 0.7)
    if a.state:
        for r in b.records:
            if r['recordType'] in ('customer', 'supplier'):
                continue
            if r['reference']:
                state['documents'][f"{r['recordType']}|{r['reference']}"] = r['sourcePath']
        for rel, h in file_hash.items():
            state['files'][rel] = {'sha256': h, 'extracted': dt.date.today().isoformat()}
        state['parties'] = sorted({tuple(k) for k in b.parties}, key=lambda k: (k[0], k[1] or ''))
        state['parties'] = [list(k) for k in state['parties']]
        with open(a.state, 'w', encoding='utf-8') as fh:
            json.dump(state, fh, ensure_ascii=False, indent=0)
    out = {'name': a.name or f'Import {dt.date.today().isoformat()}', 'source': os.path.basename(os.path.abspath(a.root)),
           'extractor': VERSION, 'records': b.records}
    with open(a.out, 'w', encoding='utf-8') as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    kinds = collections.Counter(r['recordType'] for r in b.records)
    print(json.dumps({'inventory': inventory, 'records': kinds, 'skipped': skipped,
                      'flagged': sum(1 for r in b.records if r['flags'])}, indent=1), file=sys.stderr)


if __name__ == '__main__':
    main()
