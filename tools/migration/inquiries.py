#!/usr/bin/env python3
"""Build inquiries (tenders) from the inquiry master sheets.

Input: the quote tabs read by master_sheets.py (one JSON line per tab: quote
ref, option, customer / integrator, terms and totals) and the archived
quotations batch. For every quote number with more than one quote (several
integrators and/or several options), and for every other inquiry folder
(one quote, or no workbook read at all), this writes one POST /tenders body:
title and project ref from the sheet, one bid per integrator and option with
its value and terms, the master sheet path, and needs_review with the reason
when the grouping is uncertain:

  * several integrators, and a tab with no customer name (taken from the
    archived quote, or unknown);
  * no quote total read at all.
A quote to the end client itself (police, ministry, ADNOC, ...) next to
integrators' quotes is a budgetary price: it is marked kind 'budgetary', which
keeps it on the inquiry but out of the pipeline value and win/loss.
Other values for the same integrator and option in other workbooks
(revisions) are listed in the notes.

    python3 -I tools/migration/inquiries.py master_sheets.jsonl batch-quotations.json \
        --folders inq_dirs.txt -o inquiries.json

inq_dirs.txt is the list of folders under Inquires/ (find Inquires -type d). An
inquiry with no quote read gets no bid and is flagged; a folder named
"Cancelled" is closed as cancelled (closeAs).
"""
import argparse
import collections
import json
import re

LEGAL = re.compile(r'\b(l\.?\s?l\.?\s?c|ltd|limited|fz-?llc|fze|fz|s\.?p\.?c|co|company|est|o\.?p\.?c|sole\s+propriet\w*)\b\.?', re.I)
# Words that mark a direct end client (government, operator, owner) rather than an integrator.
END_CLIENT = re.compile(r'police|ministry|municipal|council|authority|department|government|adnoc|customs|'
                        r'\bcentre\b|\bcenter\b|university|hospital|airport|resort|[؀-ۿ]', re.I)
JUNK = re.compile(r'^\W|^(tal|total|amount)\b|^\d|procurement department', re.I)


def norm(name):
    s = LEGAL.sub('', (name or '').lower())
    return re.sub(r'[^a-z0-9؀-ۿ]', '', s)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('tabs')
    ap.add_argument('quotations')
    ap.add_argument('--folders', help='folder list under Inquires/ (find Inquires -type d)')
    ap.add_argument('-o', '--out', required=True)
    a = ap.parse_args()
    tabs = [json.loads(l) for l in open(a.tabs, encoding='utf-8')]
    tabs = [t for t in tabs if t.get('tab') and t.get('number')]
    archive = {r['data']['number']: r for r in json.load(open(a.quotations, encoding='utf-8'))['records']
               if r['recordType'] == 'quotation' and r.get('data', {}).get('number')}

    by_number = collections.defaultdict(list)
    for t in tabs:
        by_number[t['number']].append(t)
    folders = {}
    for d in (l.rstrip('\n') for l in open(a.folders, encoding='utf-8')) if a.folders else []:
        m = re.search(r'QT-(\d\d)-(\d{3})', d.rsplit('/', 1)[-1])
        if m:
            n = f'SHA-QT-{m[1]}-{m[2]}'
            if n not in folders or len(d) < len(folders[n]):
                folders[n] = d
    for n in set(folders) | set(archive):
        by_number.setdefault(n, [])

    out, stats = [], collections.Counter()
    for number, ts in sorted(by_number.items()):
        q = archive.get(number, {}).get('data', {})
        key = re.search(r'QT-(\d\d)-(\d{3})', number)
        # Workbooks in the inquiry's own folder come first; reference copies elsewhere last.
        own = lambda t: bool(key and re.search(rf'QT-{key[1]}-{key[2]}', t['path'].split('/')[-2] if '/' in t['path'] else ''))
        ts.sort(key=lambda t: (own(t), t.get('mtime') or ''), reverse=True)
        bids, review = {}, []
        for t in ts:
            cust = t.get('customer')
            if cust and JUNK.search(cust):
                cust = None
            note = None
            if not cust:
                cust = q.get('customer')
                note = 'customer from the archived quote (not on the sheet tab)' if cust else None
            if not cust:
                cust = 'Customer not on the sheet'
                note = 'no customer on the sheet tab or the quote'
            k = (norm(cust), t.get('option') or '')
            value = t.get('net') if t.get('net') is not None else t.get('total')
            if value is None and t.get('total_incl_vat') is not None:
                value = round(t['total_incl_vat'] / 1.05, 2)  # only the VAT-inclusive total is printed
            if k in bids:
                prev = bids[k]
                if value is not None and prev['value'] is not None and abs(float(prev['value']) - value) > 1:
                    prev.setdefault('_alt', []).append(f'{value:,.2f} in {t["path"].rsplit("/", 1)[-1]}')
                continue
            bids[k] = {
                'integratorName': cust[:300],
                'quoteNumber': number,
                'legacyQuoteNumber': number if number in archive else None,
                'optionLabel': t.get('option'),
                'value': f'{value:.2f}' if isinstance(value, (int, float)) and value >= 0 else None,
                'currency': q.get('currency') or 'AED',
                'bidDate': t.get('date') if re.match(r'\d{4}-\d\d-\d\d$', t.get('date') or '') else q.get('date'),
                'sourcePath': t['path'],
                'details': {k2: t.get(k2) for k2 in ('project_id', 'attention', 'address', 'incoterms', 'payment',
                                                     'validity', 'delivery', 'warranty', 'your_contact', 'ref_note')
                            if t.get(k2)} | {'sheet_tab': t['tab']},
                '_note': note,
            }
        folder = folders.get(number)
        fname = re.sub(r'^.*?QT-\d\d-\d{3}\s*[-_]?\s*', '', folder.rsplit('/', 1)[-1]).strip() if folder else ''
        if not bids and number in archive:
            # No quote tab read from a workbook: the archived quote (PDF) is the bid.
            bids[('archive', '')] = {'legacyQuoteNumber': number, '_note': None}
        if not bids:
            review.append('no quote was read in the inquiry folder: add the quote(s) sent')
        stats['single quote' if len(bids) == 1 else 'no quote read' if not bids else 'several quotes'] += 1
        integrators = {k[0] for k in bids if k[0] != 'archive'}
        # One integrator: a customer taken from the archived quote is just the older sheet layout.
        if len(integrators) > 1 and any(b['_note'] for b in bids.values()):
            review.append('; '.join(sorted({f"{b['integratorName']}: {b['_note']}" for b in bids.values() if b['_note']})))
        ends = {k[0] for k, b in bids.items() if END_CLIENT.search(b.get('integratorName') or '')}
        if ends and integrators - ends:
            for k, b in bids.items():
                if k[0] in ends:
                    b['kind'] = 'budgetary'
            stats['budgetary quotes'] += sum(1 for k in bids if k[0] in ends)
            integrators = integrators - ends
        alts = [f"{b['integratorName']} option {b['optionLabel'] or '-'}: also {', '.join(b['_alt'])}"
                for b in bids.values() if b.get('_alt')]
        if len(integrators) <= 1 and any(b.get('integratorName') == 'Customer not on the sheet' for b in bids.values()):
            review.append('no customer on the sheet or the archived quote: name the customer')
        if ts and bids and not any(b.get('value') for b in bids.values()):
            review.append('no quote total was read from the sheet: enter the values')
        info = ('Other workbooks show other values (revisions): ' + '; '.join(alts))[:1500] if alts else ''
        for b in bids.values():
            b.pop('_note', None)
            b.pop('_alt', None)
            if not b.get('legacyQuoteNumber'):
                b.pop('legacyQuoteNumber', None)
        end_client = next((b['integratorName'] for b in bids.values() if b.get('kind') == 'budgetary'), None)
        title = (ts[0].get('project_name') if ts else None) or q.get('title') or fname or number
        stats['inquiries'] += 1
        stats['multi-integrator'] += len(integrators) > 1
        stats['multi-option'] += len(bids) > len(integrators)
        stats['needs review'] += bool(review)
        out.append({
            'title': title[:300],
            'projectRef': number,
            'endClient': end_client[:300] if end_client else None,
            'masterSheetPath': ts[0]['path'] if ts else None,
            'needsReview': bool(review),
            'reviewNote': ' · '.join(review)[:2000] or None,
            'notes': ((f'Grouped from the inquiry workbooks ({len({t["path"] for t in ts})} file(s), '
                       f'{len(ts)} quote tab(s)). ' if ts else 'No inquiry workbook read. ')
                      + (f'Folder: {folder}. ' if folder else 'No folder under Inquires. ') + info).strip()[:4000],
            'bids': list(bids.values())[:50],
            **({'closeAs': {'outcome': 'cancelled', 'reason': 'The inquiry folder is marked Cancelled'}}
               if re.search(r'cancel', fname, re.I) else {}),
        })
    json.dump({'tenders': out}, open(a.out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print(json.dumps(stats, indent=1))


if __name__ == '__main__':
    main()
