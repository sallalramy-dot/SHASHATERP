import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from './api';
import { downloadXlsx, type SheetColumn } from './excel';
import { ask, confirmAction, toast } from './feedback';
import { t } from './i18n';
import { Icon } from './icons';
import { useSheetKeys } from './sheet';
import { money } from './ui';

/**
 * Smart list used by every register: search, filter chips, sorting,
 * grouping with subtotals, column chooser, density, saved views (personal
 * or shared), Excel export, row selection with bulk actions, and totals.
 *
 * Everything works on the rows the page already loaded; the API still
 * decides what the reader may see.
 */

export interface Column<T> {
  key: string;
  label: string;
  /** Plain value used to sort, filter, group and export. */
  value: (row: T) => string | number | null | undefined;
  /** How the cell looks. Defaults to the value. */
  render?: (row: T) => ReactNode;
  kind?: 'text' | 'number' | 'money' | 'date' | 'status';
  /** Offer this column's values as filter chips and as a grouping. */
  facet?: boolean;
  /** Hidden until someone adds it with the column chooser. */
  hidden?: boolean;
  /** Add a total of this column under the list and per group. */
  total?: boolean;
  /**
   * Editable in sheet mode. `save` goes through the normal API, so the
   * server's validation, permissions and audit trail apply to each cell.
   */
  edit?: {
    type?: 'text' | 'number' | 'select';
    options?: { value: string; label: string }[];
    /** Value shown in the cell for editing (defaults to the column value). */
    raw?: (row: T) => string;
    save: (row: T, value: string) => Promise<unknown>;
  };
}

export interface ViewState {
  q?: string;
  filters?: Record<string, string[]>;
  sort?: { key: string; dir: 'asc' | 'desc' } | null;
  group?: string | null;
  hidden?: string[];
  shown?: string[];
  density?: 'compact' | 'comfortable';
}

export interface Preset {
  name: string;
  state: ViewState;
}

export interface BulkAction<T> {
  label: string;
  tone?: 'primary' | 'danger';
  /** Return a message for the toast, or nothing. */
  run: (rows: T[]) => Promise<string | void>;
}

interface SavedView {
  id: string;
  name: string;
  state: ViewState;
  shared: boolean;
  owner_id: string;
  owner_name: string;
}

const LIMIT_HINT = 500;

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private window */
  }
};

/** The ?view= part of the current hash route. */
function viewParam() {
  const q = window.location.hash.split('?')[1];
  return q ? new URLSearchParams(q).get('view') : null;
}
function setViewParam(id: string | null) {
  const [path] = window.location.hash.split('?');
  const next = id ? `${path}?view=${id}` : path;
  if (next !== window.location.hash) history.replaceState(null, '', next || '#/');
}

const same = (a: ViewState, b: ViewState) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
function norm(s: ViewState): ViewState {
  const filters = Object.fromEntries(
    Object.entries(s.filters ?? {})
      .filter(([, v]) => v.length)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return {
    q: s.q ?? '',
    filters,
    sort: s.sort ?? null,
    group: s.group ?? null,
    hidden: [...(s.hidden ?? [])].sort(),
    shown: [...(s.shown ?? [])].sort(),
    density: s.density ?? 'comfortable',
  };
}

export function DataTable<T>({
  listKey,
  title,
  rows,
  columns,
  rowKey,
  onOpen,
  presets = [],
  actions,
  bulk = [],
  exportName,
  empty,
  error,
  userId,
  intro,
  canEdit = false,
  onEdited,
}: {
  listKey: string;
  title: string;
  rows: T[] | null;
  columns: Column<T>[];
  rowKey: (row: T) => string;
  onOpen?: (row: T) => void;
  presets?: Preset[];
  actions?: ReactNode;
  bulk?: BulkAction<T>[];
  exportName?: string;
  empty?: string;
  error?: string | null;
  /** Signed-in user, to tell own views from shared ones. */
  userId?: string;
  intro?: ReactNode;
  /** The reader may edit cells in sheet mode. */
  canEdit?: boolean;
  /** Called after a cell is saved (to reload the rows). */
  onEdited?: () => void;
}) {
  const storeKey = `erp.list.${listKey}`;
  const [state, setState] = useState<ViewState>(() => {
    try {
      return (JSON.parse(read(storeKey) ?? '{}') as ViewState) ?? {};
    } catch {
      return {};
    }
  });
  const [active, setActive] = useState<string>(() => viewParam() ?? read(`${storeKey}.view`) ?? '');
  const [saved, setSaved] = useState<SavedView[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<'filter' | 'columns' | 'group' | 'view' | null>(null);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const editable = canEdit && columns.some((c) => c.edit);
  const [sheet, setSheet] = useState(false);
  useSheetKeys(tableRef, {
    enabled: sheet,
    onExtraRows: (extra) =>
      toast(
        t('{n} pasted rows went past the end of the list and were not used.', { n: extra.length }),
        'info',
      ),
  });

  const loadViews = useCallback(async () => {
    try {
      setSaved(await api<SavedView[]>(`/views?list=${listKey}`));
    } catch {
      setSaved([]);
    }
  }, [listKey]);
  useEffect(() => {
    void loadViews();
  }, [loadViews]);

  // A link with ?view= opens that view once the saved views have loaded.
  useEffect(() => {
    const id = viewParam();
    const v = id && saved.find((s) => s.id === id);
    if (v) {
      setActive(v.id);
      setState(v.state);
    }
  }, [saved]);

  useEffect(() => write(storeKey, JSON.stringify(state)), [storeKey, state]);
  useEffect(() => {
    write(`${storeKey}.view`, active);
    setViewParam(active && !active.startsWith('preset:') ? active : null);
  }, [storeKey, active]);

  // "/" jumps to the search box, as in most modern apps.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(el.tagName) && !el.isContentEditable) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  const isShown = (c: Column<T>) =>
    c.hidden ? !!state.shown?.includes(c.key) : !state.hidden?.includes(c.key);
  const visibleCols = columns.filter(isShown);
  const facetCols = columns.filter((c) => c.facet);
  const text = (c: Column<T>, r: T) => {
    const v = c.value(r);
    return v === null || v === undefined ? '' : String(v);
  };

  const filtered = useMemo(() => {
    if (!rows) return null;
    const q = (state.q ?? '').trim().toLowerCase();
    const filters = Object.entries(state.filters ?? {}).filter(([, v]) => v.length);
    let out = rows.filter((r) => {
      for (const [key, values] of filters) {
        const c = columns.find((x) => x.key === key);
        if (c && !values.includes(text(c, r))) return false;
      }
      if (!q) return true;
      return columns.some((c) => text(c, r).toLowerCase().includes(q));
    });
    const sort = state.sort;
    const sc = sort && columns.find((c) => c.key === sort.key);
    if (sort && sc) {
      const numeric = sc.kind === 'number' || sc.kind === 'money';
      out = [...out].sort((a, b) => {
        const x = sc.value(a);
        const y = sc.value(b);
        if (x === y) return 0;
        if (x === null || x === undefined || x === '') return 1;
        if (y === null || y === undefined || y === '') return -1;
        const d = numeric ? Number(x) - Number(y) : String(x).localeCompare(String(y));
        return sort.dir === 'asc' ? d : -d;
      });
    }
    return out;
  }, [rows, state, columns]);

  const groupCol = state.group ? columns.find((c) => c.key === state.group) : undefined;
  const groups = useMemo(() => {
    if (!filtered) return [];
    if (!groupCol) return [{ key: '', rows: filtered }];
    const map = new Map<string, T[]>();
    for (const r of filtered) {
      const k = text(groupCol, r) || '—';
      map.set(k, [...(map.get(k) ?? []), r]);
    }
    return [...map.entries()].map(([key, rows]) => ({ key, rows }));
  }, [filtered, groupCol]);

  const totalCols = visibleCols.filter((c) => c.total);
  const sum = (c: Column<T>, list: T[]) => list.reduce((s, r) => s + (Number(c.value(r)) || 0), 0);

  const update = (patch: Partial<ViewState>) => setState((s) => ({ ...s, ...patch }));
  const toggleFilter = (key: string, value: string) => {
    const cur = state.filters?.[key] ?? [];
    const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
    update({ filters: { ...state.filters, [key]: next } });
  };
  const toggleSort = (key: string) => {
    const s = state.sort;
    update({
      sort: s?.key !== key ? { key, dir: 'asc' } : s.dir === 'asc' ? { key, dir: 'desc' } : null,
    });
  };
  const toggleColumn = (c: Column<T>) => {
    if (c.hidden) {
      const shown = state.shown ?? [];
      update({
        shown: shown.includes(c.key) ? shown.filter((k) => k !== c.key) : [...shown, c.key],
      });
    } else {
      const hidden = state.hidden ?? [];
      update({
        hidden: hidden.includes(c.key) ? hidden.filter((k) => k !== c.key) : [...hidden, c.key],
      });
    }
  };

  const activeSaved = saved.find((v) => v.id === active);
  const activePreset = active.startsWith('preset:')
    ? presets.find((p) => `preset:${p.name}` === active)
    : undefined;
  const baseline = activeSaved?.state ?? activePreset?.state ?? (active ? undefined : {});
  const dirty = !baseline || !same(state, baseline);
  const mine = activeSaved && (!userId || activeSaved.owner_id === userId);

  const pick = (id: string, s: ViewState) => {
    setActive(id);
    setState(s);
    setSelected(new Set());
    setMenu(null);
  };

  const saveAs = async () => {
    setMenu(null);
    const name = await ask(t('Save this view'), {
      label: t('Name'),
      required: true,
      confirm: t('Save view'),
      body: t('Saves the filters, columns, sorting and grouping you see now.'),
    });
    if (!name) return;
    try {
      const v = await api<SavedView>('/views', {
        method: 'POST',
        body: JSON.stringify({ list_key: listKey, name, state }),
      });
      await loadViews();
      setActive(v.id);
      toast(t('View saved'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const patchView = async (body: object, done: string) => {
    if (!activeSaved) return;
    setMenu(null);
    try {
      await api(`/views/${activeSaved.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      await loadViews();
      toast(done);
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const deleteView = async () => {
    if (!activeSaved) return;
    setMenu(null);
    if (
      !(await confirmAction(t('Delete the view "{name}"?', { name: activeSaved.name }), {
        danger: true,
        confirm: t('Delete'),
      }))
    )
      return;
    try {
      await api(`/views/${activeSaved.id}`, { method: 'DELETE' });
      await loadViews();
      pick('', {});
      toast(t('View deleted'));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };

  const chosen = filtered?.filter((r) => selected.has(rowKey(r))) ?? [];
  const exportRows = async (list: T[]) => {
    const cols = visibleCols;
    const sheetCols: SheetColumn[] = cols.map((c) => ({
      label: c.label,
      kind: c.kind === 'status' ? 'text' : (c.kind ?? 'text'),
    }));
    try {
      await downloadXlsx(
        `${exportName ?? listKey}-${new Date().toISOString().slice(0, 10)}`,
        title,
        sheetCols,
        list.map((r) => cols.map((c) => c.value(r))),
      );
      toast(t('Exported {n} rows to Excel', { n: list.length }));
    } catch (e) {
      toast((e as Error).message, 'bad');
    }
  };
  const runBulk = async (a: BulkAction<T>) => {
    setBusy(true);
    try {
      const msg = await a.run(chosen);
      toast(msg || t('Done'));
      setSelected(new Set());
    } catch (e) {
      toast((e as Error).message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const selectable = bulk.length > 0;
  const allChosen = !!filtered?.length && filtered.every((r) => selected.has(rowKey(r)));
  const filterChips = Object.entries(state.filters ?? {}).flatMap(([key, values]) =>
    values.map((v) => ({ key, v, label: columns.find((c) => c.key === key)?.label ?? key })),
  );
  const colSpan = visibleCols.length + (selectable ? 1 : 0);
  const density = state.density ?? 'comfortable';

  return (
    <section className={`datatable density-${density}`}>
      <div className="dt-head">
        <div className="dt-title">
          <h2>{title}</h2>
          {filtered && (
            <span className="count">
              {filtered.length === rows?.length
                ? filtered.length
                : t('{n} of {m}', { n: filtered.length, m: rows?.length ?? 0 })}
            </span>
          )}
        </div>
        <span className="grow" />
        {actions}
      </div>
      {intro}

      <div className="views" role="tablist" aria-label={t('Views')}>
        <button
          role="tab"
          aria-selected={active === ''}
          className={`view-chip${active === '' ? ' on' : ''}`}
          onClick={() => pick('', {})}
        >
          {t('All')}
        </button>
        {presets.map((p) => (
          <button
            key={p.name}
            role="tab"
            aria-selected={active === `preset:${p.name}`}
            className={`view-chip${active === `preset:${p.name}` ? ' on' : ''}`}
            onClick={() => pick(`preset:${p.name}`, p.state)}
          >
            {t(p.name)}
          </button>
        ))}
        {saved.map((v) => (
          <button
            key={v.id}
            role="tab"
            aria-selected={active === v.id}
            className={`view-chip saved${active === v.id ? ' on' : ''}`}
            onClick={() => pick(v.id, v.state)}
            title={
              v.shared ? t('Shared by {name}', { name: v.owner_name }) : t('Only you see this view')
            }
          >
            {v.shared && <Icon name="share" size={13} />}
            {v.name}
          </button>
        ))}
        {dirty && (
          <button className="view-chip add" onClick={saveAs}>
            <Icon name="plus" size={13} /> {t('Save view')}
          </button>
        )}
        {activeSaved && (
          <div className="pop-wrap">
            <button
              className="icon ghost sm"
              aria-label={t('View options')}
              onClick={() => setMenu(menu === 'view' ? null : 'view')}
            >
              ⋯
            </button>
            {menu === 'view' && (
              <div className="pop" onMouseLeave={() => setMenu(null)}>
                {mine && dirty && (
                  <button onClick={() => patchView({ state }, t('View updated'))}>
                    {t('Update "{name}" with these changes', { name: activeSaved.name })}
                  </button>
                )}
                {mine && (
                  <button
                    onClick={() =>
                      patchView(
                        { shared: !activeSaved.shared },
                        activeSaved.shared
                          ? t('View is now private')
                          : t('View shared with the company'),
                      )
                    }
                  >
                    {activeSaved.shared ? t('Make private') : t('Share with everyone')}
                  </button>
                )}
                {mine && (
                  <button
                    onClick={async () => {
                      const name = await ask(t('Rename view'), {
                        label: t('Name'),
                        required: true,
                        initial: activeSaved.name,
                        confirm: t('Rename'),
                      });
                      if (name) await patchView({ name }, t('View renamed'));
                    }}
                  >
                    {t('Rename')}
                  </button>
                )}
                <button
                  onClick={() => {
                    setMenu(null);
                    void navigator.clipboard?.writeText(window.location.href);
                    toast(t('Link copied'));
                  }}
                >
                  {t('Copy link')}
                </button>
                {mine && (
                  <button className="danger" onClick={deleteView}>
                    {t('Delete view')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="dt-bar">
        <label className="dt-search">
          <Icon name="search" size={16} />
          <input
            ref={searchRef}
            type="search"
            placeholder={t('Search this list')}
            value={state.q ?? ''}
            onChange={(e) => update({ q: e.target.value })}
            aria-label={t('Search this list')}
          />
          <kbd>/</kbd>
        </label>
        {facetCols.length > 0 && (
          <div className="pop-wrap">
            <button
              className={filterChips.length ? 'on' : ''}
              onClick={() => setMenu(menu === 'filter' ? null : 'filter')}
              aria-expanded={menu === 'filter'}
            >
              <Icon name="filter" size={16} /> {t('Filter')}
              {filterChips.length > 0 && <span className="pill">{filterChips.length}</span>}
            </button>
            {menu === 'filter' && rows && (
              <div className="pop wide" onMouseLeave={() => setMenu(null)}>
                {facetCols.map((c) => {
                  const counts = new Map<string, number>();
                  for (const r of rows) {
                    const v = text(c, r);
                    if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
                  }
                  const values = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
                  return (
                    <fieldset key={c.key}>
                      <legend>{c.label}</legend>
                      {values.map(([v, n]) => (
                        <label key={v} className="check">
                          <input
                            type="checkbox"
                            checked={!!state.filters?.[c.key]?.includes(v)}
                            onChange={() => toggleFilter(c.key, v)}
                          />
                          <span>{c.kind === 'status' ? t(v.replace(/_/g, ' ')) : v}</span>
                          <span className="muted">{n}</span>
                        </label>
                      ))}
                    </fieldset>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {facetCols.length > 0 && (
          <div className="pop-wrap">
            <button
              className={groupCol ? 'on' : ''}
              onClick={() => setMenu(menu === 'group' ? null : 'group')}
              aria-expanded={menu === 'group'}
            >
              <Icon name="group" size={16} /> {groupCol ? groupCol.label : t('Group')}
            </button>
            {menu === 'group' && (
              <div className="pop" onMouseLeave={() => setMenu(null)}>
                <button onClick={() => (update({ group: null }), setMenu(null))}>
                  {t('No grouping')}
                </button>
                {facetCols.map((c) => (
                  <button
                    key={c.key}
                    className={state.group === c.key ? 'on' : ''}
                    onClick={() => (update({ group: c.key }), setMenu(null))}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="pop-wrap">
          <button
            className="icon"
            aria-label={t('Columns')}
            title={t('Columns')}
            onClick={() => setMenu(menu === 'columns' ? null : 'columns')}
            aria-expanded={menu === 'columns'}
          >
            <Icon name="columns" size={16} />
          </button>
          {menu === 'columns' && (
            <div className="pop end" onMouseLeave={() => setMenu(null)}>
              {columns.map((c) => (
                <label key={c.key} className="check">
                  <input type="checkbox" checked={isShown(c)} onChange={() => toggleColumn(c)} />
                  <span>{c.label}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        {editable && (
          <button
            className={sheet ? 'on' : ''}
            aria-pressed={sheet}
            onClick={() => setSheet(!sheet)}
            title={t('Edit the list like a spreadsheet')}
          >
            <Icon name="grid" size={16} /> {t('Sheet')}
          </button>
        )}
        <button
          className="icon"
          aria-label={t('Row density')}
          title={density === 'compact' ? t('Comfortable rows') : t('Compact rows')}
          onClick={() => update({ density: density === 'compact' ? 'comfortable' : 'compact' })}
        >
          <Icon name="density" size={16} />
        </button>
        <button
          className="icon"
          aria-label={t('Export to Excel')}
          title={t('Export to Excel')}
          disabled={!filtered?.length}
          onClick={() => filtered && exportRows(filtered)}
        >
          <Icon name="download" size={16} />
        </button>
      </div>

      {filterChips.length > 0 && (
        <div className="chips">
          {filterChips.map((f) => (
            <button
              key={`${f.key}:${f.v}`}
              className="chip"
              onClick={() => toggleFilter(f.key, f.v)}
            >
              <span className="muted">{f.label}:</span> {f.v.replace(/_/g, ' ')}
              <Icon name="x" size={12} />
            </button>
          ))}
          <button className="link" onClick={() => update({ filters: {} })}>
            {t('Clear filters')}
          </button>
        </div>
      )}

      {error && <p className="error">{error}</p>}
      {sheet && (
        <div className="sheet-hint">
          <Icon name="grid" size={15} />
          <span>
            {t(
              'Sheet mode: type in a cell to change it. Enter moves down, Ctrl+D copies the cell above, and a block pasted from Excel fills across and down. Each cell saves on its own and is checked like any other change.',
            )}
          </span>
        </div>
      )}

      {selectable && chosen.length > 0 && (
        <div className="bulkbar" role="region" aria-label={t('Selected rows')}>
          <b>{t('{n} selected', { n: chosen.length })}</b>
          {bulk.map((a) => (
            <button
              key={a.label}
              className={a.tone === 'primary' ? 'primary' : a.tone === 'danger' ? 'danger' : ''}
              disabled={busy}
              onClick={() => runBulk(a)}
            >
              {a.label}
            </button>
          ))}
          <button disabled={busy} onClick={() => exportRows(chosen)}>
            <Icon name="download" size={15} /> {t('Export')}
          </button>
          <span className="grow" />
          <button className="link" onClick={() => setSelected(new Set())}>
            {t('Clear')}
          </button>
        </div>
      )}

      <div className="dt-scroll">
        <table className={`dt${sheet ? ' sheet' : ''}`} ref={tableRef}>
          <thead>
            <tr>
              {selectable && (
                <th className="sel">
                  <input
                    type="checkbox"
                    aria-label={t('Select all')}
                    checked={allChosen}
                    onChange={() =>
                      setSelected(allChosen ? new Set() : new Set(filtered?.map(rowKey) ?? []))
                    }
                  />
                </th>
              )}
              {visibleCols.map((c) => {
                const s = state.sort?.key === c.key ? state.sort.dir : null;
                return (
                  <th
                    key={c.key}
                    className={c.kind === 'number' || c.kind === 'money' ? 'num' : ''}
                    aria-sort={s === 'asc' ? 'ascending' : s === 'desc' ? 'descending' : 'none'}
                  >
                    <button className="th-sort" onClick={() => toggleSort(c.key)}>
                      {c.label}
                      <span className={`arrow${s ? ' on' : ''}`}>{s === 'desc' ? '↓' : '↑'}</span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {!filtered &&
              !error &&
              Array.from({ length: 6 }, (_, i) => (
                <tr key={`sk${i}`} className="skeleton">
                  {Array.from({ length: colSpan }, (_, j) => (
                    <td key={j}>
                      <span />
                    </td>
                  ))}
                </tr>
              ))}
            {groups.map((g) => (
              <GroupRows key={g.key || '_'}>
                {groupCol && (
                  <tr className="group-row">
                    <td colSpan={colSpan}>
                      <b>{groupCol.kind === 'status' ? t(g.key.replace(/_/g, ' ')) : g.key}</b>
                      <span className="muted"> · {g.rows.length}</span>
                      {totalCols.map((c) => (
                        <span key={c.key} className="muted">
                          {' '}
                          · {c.label} {money(sum(c, g.rows))}
                        </span>
                      ))}
                    </td>
                  </tr>
                )}
                {g.rows.map((r) => {
                  const k = rowKey(r);
                  return (
                    <tr
                      key={k}
                      className={`${onOpen ? 'click' : ''}${selected.has(k) ? ' selected' : ''}`}
                      onClick={(e) => {
                        if (sheet || (e.target as HTMLElement).closest('input,button,a,select'))
                          return;
                        onOpen?.(r);
                      }}
                      onKeyDown={(e) =>
                        !sheet && e.key === 'Enter' && e.target === e.currentTarget && onOpen?.(r)
                      }
                      tabIndex={onOpen && !sheet ? 0 : undefined}
                    >
                      {selectable && (
                        <td className="sel">
                          <input
                            type="checkbox"
                            aria-label={t('Select')}
                            checked={selected.has(k)}
                            onChange={() => {
                              const next = new Set(selected);
                              if (next.has(k)) next.delete(k);
                              else next.add(k);
                              setSelected(next);
                            }}
                          />
                        </td>
                      )}
                      {visibleCols.map((c) => (
                        <td
                          key={c.key}
                          data-label={c.label}
                          className={c.kind === 'number' || c.kind === 'money' ? 'num' : ''}
                        >
                          {sheet && c.edit ? (
                            <SheetCell
                              initial={c.edit.raw ? c.edit.raw(r) : text(c, r)}
                              edit={c.edit}
                              row={r}
                              label={c.label}
                              onSaved={onEdited}
                            />
                          ) : c.render ? (
                            c.render(r)
                          ) : c.kind === 'money' ? (
                            money(c.value(r))
                          ) : (
                            text(c, r)
                          )}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </GroupRows>
            ))}
            {filtered?.length === 0 && (
              <tr>
                <td colSpan={colSpan} className="empty">
                  <div>
                    <Icon name="search" size={22} />
                    <b>
                      {rows?.length
                        ? t('Nothing matches this view')
                        : (empty ?? t('Nothing here yet'))}
                    </b>
                    {rows?.length ? (
                      <button className="link" onClick={() => pick('', {})}>
                        {t('Show everything')}
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            )}
          </tbody>
          {totalCols.length > 0 && filtered && filtered.length > 1 && (
            <tfoot>
              <tr>
                {selectable && <td />}
                {visibleCols.map((c, i) => (
                  <td key={c.key} className={c.total ? 'num' : ''}>
                    {c.total ? money(sum(c, filtered)) : i === 0 ? t('Total') : ''}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {rows && rows.length >= LIMIT_HINT && (
        <p className="muted small">
          {t('Showing the latest {n}. Narrow the search to find older records.', {
            n: rows.length,
          })}
        </p>
      )}
    </section>
  );
}

/** One editable cell: saves shortly after the last change, or when you leave it. */
function SheetCell<T>({
  initial,
  edit,
  row,
  label,
  onSaved,
}: {
  initial: string;
  edit: NonNullable<Column<T>['edit']>;
  row: T;
  label: string;
  onSaved?: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const saved = useRef(initial);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const el = useRef<HTMLInputElement & HTMLSelectElement>(null);
  // Take a newer value from the server (after a reload) unless the cell is being edited.
  useEffect(() => {
    if (initial !== saved.current && document.activeElement !== el.current) {
      saved.current = initial;
      setValue(initial);
    }
  }, [initial]);
  const commit = async (v: string) => {
    if (timer.current) clearTimeout(timer.current);
    if (v === saved.current) return;
    setState('saving');
    try {
      await edit.save(row, v);
      saved.current = v;
      setState('saved');
      setProblem(null);
      setTimeout(() => setState((s) => (s === 'saved' ? 'idle' : s)), 1200);
      onSaved?.();
    } catch (e) {
      setState('error');
      setProblem((e as Error).message);
    }
  };
  const change = (v: string) => {
    setValue(v);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void commit(v), 700);
  };
  const common = {
    ref: el,
    className: `sheet-cell ${state}`,
    'aria-label': label,
    'aria-invalid': state === 'error' || undefined,
    title: problem ?? undefined,
    onBlur: () => void commit(value),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setValue(saved.current);
        if (timer.current) clearTimeout(timer.current);
        setState('idle');
      }
    },
  };
  return edit.type === 'select' ? (
    <select {...common} value={value} onChange={(e) => change(e.target.value)}>
      {edit.options?.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ) : (
    <input
      {...common}
      inputMode={edit.type === 'number' ? 'decimal' : undefined}
      value={value}
      onChange={(e) => change(e.target.value)}
    />
  );
}

function GroupRows({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
