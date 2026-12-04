import { useEffect, useState } from 'react';
import { api } from './api';
import { signedInAccount, signIn, type MicrosoftApp } from './excel/graphEdit';
import { writeCostingToExcel, type LayoutTab, type Option } from './excel/costingWriteBack';
import { toast } from './feedback';
import { OpenInExcel } from './OneDrive';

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
