import { useEffect, useState } from 'react';
import { api } from './api';
import { signedInAccount, signIn, type MicrosoftApp } from './excel/graphEdit';
import { writeCostingToExcel, type LayoutTab, type Option } from './excel/costingWriteBack';
import { toast } from './feedback';
import { OpenInExcel } from './OneDrive';
import { Card, ErrorText, Status, money, post, useAction, useApi } from './ui';

/**
 * The costing workbook behind a quotation (Rami, 2026-12-04: quotes are made
 * and edited in the ERP, with the workbook a click away). Saving the quote
 * in the ERP writes the changed inputs into the workbook when the person is
 * signed in with Microsoft; a save in Excel comes back into the quote by
 * itself (a new draft revision once the quote was sent).
 */

export interface WorkbookFile {
  path: string;
  web_url: string | null;
  drive_id: string;
  item_id: string;
  microsoft: MicrosoftApp | null;
}

export function useQuoteWorkbook(path: string | null | undefined) {
  const [file, setFile] = useState<WorkbookFile | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    setFile(null);
    if (!path) return;
    let live = true;
    api<WorkbookFile>(`/onedrive/item?path=${encodeURIComponent(path)}`)
      .then(async (f) => {
        if (!live) return;
        setFile(f);
        if (f.microsoft) {
          const a = await signedInAccount(f.microsoft);
          if (live) setAccount(a?.username ?? null);
        }
      })
      .catch(() => undefined); // OneDrive not connected: the quote stands alone.
    return () => {
      live = false;
    };
  }, [path]);
  return {
    path: path ?? null,
    file,
    account,
    signIn: async () => {
      if (!file?.microsoft) return;
      try {
        setAccount((await signIn(file.microsoft)).username);
      } catch (e) {
        toast((e as Error).message, 'bad');
      }
    },
  };
}
export type QuoteWorkbook = ReturnType<typeof useQuoteWorkbook>;

/** Buttons beside the quote: the workbook in the ERP's sheet, Excel online and the desktop app. */
export function WorkbookLinks({ wb, canCost }: { wb: QuoteWorkbook; canCost: boolean }) {
  if (!wb.path) return null;
  if (!wb.file?.web_url)
    return (
      <span className="muted" title={wb.path}>
        Costing workbook: {wb.path.split('/').pop()}
      </span>
    );
  return (
    <span className="toolbar-group">
      <OpenInExcel webUrl={wb.file.web_url} path={wb.path} />
      {canCost && wb.file.microsoft && !wb.account && (
        <button
          className="link"
          title="Sign in so that saving the quote here also updates the workbook"
          onClick={() => void wb.signIn()}
        >
          Sign in with Microsoft
        </button>
      )}
    </span>
  );
}

interface QuoteLine {
  model: string | null;
  description: string;
  quantity: string;
  unit_cost?: string;
  supplier_discount_pct?: string;
  shipping_pct?: string;
  margin_pct?: string;
  source_ref?: number | null;
}
interface QuoteOption {
  source_tab?: string | null;
  sections: { lines: QuoteLine[] }[];
}

const num = (v: string | undefined) => (v === undefined || v === '' ? null : Number(v));
const frac = (v: string | undefined) => (v === undefined || v === '' ? null : Number(v) / 100);

/**
 * Write a saved quote's inputs into its workbook. Lines read from the
 * workbook go back to their rows; new lines are added; removed ones deleted.
 * Rows the quote never took in (discount rows, rows with no quantity)
 * are left as they are.
 */
export async function writeQuoteToWorkbook(
  wb: QuoteWorkbook,
  quotationId: string,
  options: QuoteOption[],
) {
  if (!wb.path || !wb.file?.microsoft) return;
  if (!wb.account) {
    toast(
      'Saved in the ERP only. Sign in with Microsoft on the quote to also update the Excel workbook.',
      'bad',
    );
    return;
  }
  try {
    const base = await api<{ path: string | null; options: Option[] }>(
      `/quotations/${quotationId}/workbook`,
    );
    if (!base.path) return;
    const layout = await api<{ tabs: LayoutTab[] }>(
      `/onedrive/costing-layout?path=${encodeURIComponent(base.path)}`,
    );
    const after: Option[] = base.options.map((tab) => {
      const o = options.find((x) => x.source_tab === tab.tab);
      if (!o) return { ...tab, lines: tab.lines.map((l, i) => ({ ...l, _src: i })) };
      // Rows the quote never took in (discount rows, rows with no quantity) stay as they are.
      const untouched = tab.lines
        .map((l, i) => ({ ...l, _src: i }) as Record<string, unknown> & { _src: number })
        .filter(
          (l) => l.discount_line === true || !(typeof l.quantity === 'number' && l.quantity > 0),
        );
      const lines = o.sections
        .flatMap((s) => s.lines)
        .map((l) => {
          const src = typeof l.source_ref === 'number' ? l.source_ref : undefined;
          const was = src !== undefined ? tab.lines[src] : undefined;
          return {
            ...(was ?? {}),
            ...(src !== undefined ? { _src: src } : {}),
            model: l.model,
            description: l.description,
            quantity: num(l.quantity),
            unit_cost: num(l.unit_cost),
            supplier_discount: frac(l.supplier_discount_pct),
            shipping_pct: frac(l.shipping_pct),
            margin: frac(l.margin_pct),
          };
        });
      return { ...tab, lines: [...lines, ...untouched] };
    });
    const res = await writeCostingToExcel(
      wb.file.microsoft,
      wb.file,
      layout.tabs,
      base.options,
      after,
    );
    if (res.cells || res.added || res.removed)
      await api(`/quotations/${quotationId}/workbook-written`, { method: 'POST', body: '{}' });
    if (res.skipped.length)
      toast(`Saved in the ERP. Not written to Excel: ${res.skipped.join('; ')}`, 'bad');
    else if (res.cells || res.added || res.removed)
      toast('Saved in the ERP and in the Excel workbook');
  } catch (e) {
    toast(
      `Saved in the ERP, but the Excel workbook was not updated: ${(e as Error).message}`,
      'bad',
    );
  }
}

interface ReviewRow {
  id: string;
  number: string;
  revision: number;
  status: string;
  project_name: string;
  customer: string;
  quoted: string;
  placeholder: boolean;
  workbook: string | null;
  tabs: { tab: string; ex_works: string | null; delivered: string | null }[];
  reason: string | null;
}

/**
 * Quotes whose costing workbook was held back because no tab matches what
 * was quoted (many workbooks were copied from an older quote and still carry
 * its tabs). Pick the tab that is this quote, or link the workbook as it is.
 */
export function WorkbookReview() {
  const rows = useApi<ReviewRow[]>('/quotations/workbook-review');
  const action = useAction();
  const [open, setOpen] = useState(false);
  if (rows.error) return null; // No costing permission.
  const list = rows.data ?? [];
  const link = (r: ReviewRow, tab: string | null) =>
    action.run(async () => {
      await post(`/quotations/${r.id}/workbook-link`, { tab });
      toast(
        tab ? `${r.number} now has the lines of tab ${tab}` : `${r.number} linked to its workbook`,
      );
      await rows.reload();
    });
  return (
    <Card
      title={`Quotes to check against their workbook (${list.length})`}
      actions={
        list.length > 0 && <button onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>
      }
    >
      <p className="muted">
        The workbook of these quotes has no tab whose total matches what was quoted, often because
        it was copied from another quote. Pick the tab that is this quote (its lines replace the
        one-line quote), or link the workbook as it is so Excel opens from the quote.
      </p>
      <ErrorText error={action.error} />
      {open && (
        <table>
          <thead>
            <tr>
              <th>Quote</th>
              <th>Status</th>
              <th>Customer / project</th>
              <th className="num">Quoted</th>
              <th>Workbook tabs (AED, ex works)</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.id}>
                <td>
                  <a href={`#/quotations/${r.id}`}>{r.number}</a>
                  {r.revision > 0 && <span className="muted"> Rev {r.revision}</span>}
                </td>
                <td>
                  <Status value={r.status} />
                </td>
                <td>
                  {r.customer}
                  <div className="muted">{r.project_name}</div>
                </td>
                <td className="num">{money(r.quoted)}</td>
                <td>
                  {r.tabs.map((t) => (
                    <button
                      key={t.tab}
                      className="link"
                      disabled={action.busy}
                      title={`Use tab ${t.tab} for this quote`}
                      onClick={() => void link(r, t.tab)}
                    >
                      {t.tab}: {money(t.ex_works ?? t.delivered)}
                    </button>
                  ))}
                </td>
                <td>
                  <button disabled={action.busy} onClick={() => void link(r, null)}>
                    Link as it is
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
