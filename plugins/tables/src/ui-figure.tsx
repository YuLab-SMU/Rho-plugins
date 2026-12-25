// Live figure-linked table view built on Rho's AG Grid TableView styling and controls.
// Displays the full bound dataset of an interactive figure (or only its brushed/Agent-marked
// subset), with sorting, filtering, column pinning/search and live bidirectional brushing back
// onto the figure's SVG marks.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TableGrid, useGridFrame } from './ui-grid.js';
import type { ColDef, GridApi, IDatasource, RowSelectedEvent } from 'ag-grid-community';
import { formatCell } from './ui-card-model.js';
import { ensureTableStyles } from './ui-styles.js';
import { checkboxSelection, defaultColDef, estimateColWidth, opLabel, pageRows, readDensity, rowHeights, themes, typedValue, writeDensity, type Density, type TableColumn, type TableFilter } from './ui-shared.js';

export interface FigureTableRow {
  __id: string;
  __marks: string[];
  [column: string]: unknown;
}

export interface FigureTableViewProps {
  viewId: string;
  figureLabel: string;
  origin?: string;
  columns: TableColumn[];
  rows: FigureTableRow[];
  keyColumn?: string | null;
  selectedMarks: ReadonlySet<string>;
  selection?: { count: number; summary: string; isAgent: boolean; who?: string; note?: string } | null;
  onSelectMarks: (marks: string[]) => void;
  onAsk?: () => void;
  onClear?: () => void;
  active: boolean;
  headerTarget?: HTMLElement | null;
}

const Empty = () => <span className="rho-table-empty">empty</span>;
const FilterIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>;
const ColumnsIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></svg>;
const PinIcon = () => <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z" /></svg>;
const DensityIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>;
const wideThreshold = 24;
const autoPinThreshold = 10;

function matchesFilter(row: FigureTableRow, filter: TableFilter): boolean {
  const v = row[filter.column];
  if (filter.op === 'isNull') return v === null || v === undefined || v === '';
  if (v === null || v === undefined) return false;
  if (filter.op === 'eq') return v === filter.value || String(v) === String(filter.value);
  const a = typeof v === 'number' ? v : Number(v), b = typeof filter.value === 'number' ? filter.value : Number(filter.value);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return filter.op === 'lt' ? a < b : a > b;
}

const clickSelection = { ...checkboxSelection, enableClickSelection: true } as const;

function compareValues(a: unknown, b: unknown, dir: 'asc' | 'desc'): number {
  const an = a === null || a === undefined, bn = b === null || b === undefined;
  if (an && bn) return 0;
  if (an) return 1;
  if (bn) return -1;
  let d = 0;
  if (typeof a === 'number' && typeof b === 'number') d = a - b;
  else if (typeof a === 'boolean' && typeof b === 'boolean') d = Number(a) - Number(b);
  else d = String(a).localeCompare(String(b), undefined, { numeric: true });
  return dir === 'desc' ? -d : d;
}

export function FigureTableView({
  viewId, figureLabel, origin, columns, rows, keyColumn = null,
  selectedMarks, selection, onSelectMarks, onAsk, onClear, active, headerTarget,
}: FigureTableViewProps) {
  ensureTableStyles();
  const hasSelection = selectedMarks.size > 0;
  const [scope, setScope] = useState<'selected' | 'all'>(() => hasSelection ? 'selected' : 'all');
  const [filter, setFilter] = useState<TableFilter | null>(null);
  const [draft, setDraft] = useState<{ column: string; op: TableFilter['op']; value: string } | null>(null);
  const [filterColQuery, setFilterColQuery] = useState('');
  const [colsOpen, setColsOpen] = useState(false);
  const [colQuery, setColQuery] = useState('');
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());
  const [pinnedCols, setPinnedCols] = useState<Set<string> | null>(null);
  const [flashCol, setFlashCol] = useState<string | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpDraft, setJumpDraft] = useState('');
  const [viewRange, setViewRange] = useState<{ from: number; to: number } | null>(null);
  const [density, setDensity] = useState<Density>(readDensity);
  const [more, setMore] = useState(false);
  const [scrolledLeft, setScrolledLeft] = useState(false);

  const api = useRef<GridApi | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const filterWrap = useRef<HTMLDivElement | null>(null);
  const filterValueInput = useRef<HTMLInputElement | null>(null);
  const colsWrap = useRef<HTMLDivElement | null>(null);
  const colSearchInput = useRef<HTMLInputElement | null>(null);
  const jumpWrap = useRef<HTMLDivElement | null>(null);
  const jumpInput = useRef<HTMLInputElement | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const syncing = useRef(false);
  const ownChange = useRef(false);
  const densityRef = useRef(density); densityRef.current = density;

  // When a fresh selection arrives from the figure while previously empty, switch smoothly to
  // Selected unless the user is actively picking rows inside All mode.
  const prevSelectedCount = useRef(selectedMarks.size);
  useEffect(() => {
    if (selectedMarks.size === 0 && scope === 'selected') setScope('all');
    else if (prevSelectedCount.current === 0 && selectedMarks.size > 0 && !ownChange.current) setScope('selected');
    prevSelectedCount.current = selectedMarks.size;
  }, [selectedMarks.size, scope]);

  const effectiveScope: 'selected' | 'all' = hasSelection ? scope : 'all';
  const rowSelected = useCallback((r: FigureTableRow) => r.__marks.some(m => selectedMarks.has(m)), [selectedMarks]);
  const selectedRowCount = useMemo(() => {
    if (!hasSelection) return 0;
    let n = 0;
    for (const r of rows) if (r.__marks.some(m => selectedMarks.has(m))) n++;
    return n;
  }, [rows, selectedMarks, hasSelection]);

  const filteredRows = useMemo(() => {
    let list = effectiveScope === 'selected' ? rows.filter(r => r.__marks.some(m => selectedMarks.has(m))) : rows;
    if (filter) list = list.filter(r => matchesFilter(r, filter));
    return list;
  }, [rows, effectiveScope, selectedMarks, filter]);

  const filteredRef = useRef(filteredRows);
  filteredRef.current = filteredRows;
  const selectedMarksRef = useRef(selectedMarks);
  selectedMarksRef.current = selectedMarks;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const measureScroll = useCallback(() => {
    const v = root.current?.querySelector<HTMLElement>('.ag-body-horizontal-scroll-viewport, .ag-grid-viewport');
    setMore(!!v && v.scrollLeft + v.clientWidth < v.scrollWidth - 1);
    setScrolledLeft(!!v && v.scrollLeft > 1);
  }, []);

  const updateRange = useCallback(() => {
    const total = filteredRef.current.length;
    if (total <= pageRows) { setViewRange(null); return; }
    const vp = root.current?.querySelector<HTMLElement>('.ag-grid-viewport, .ag-body-viewport');
    const vscroll = root.current?.querySelector<HTMLElement>('.ag-body-vertical-scroll-viewport');
    const scroller = vp && vp.scrollHeight > vp.clientHeight ? vp : vscroll;
    const rh = rowHeights[densityRef.current];
    if (scroller && scroller.clientHeight > 0) {
      const headerH = scroller === vp ? (root.current?.querySelector<HTMLElement>('.ag-header')?.offsetHeight ?? 0) : 0;
      const bodyH = Math.max(rh, scroller.clientHeight - headerH);
      const from = Math.max(1, Math.min(total, Math.floor(scroller.scrollTop / rh) + 1));
      const to = Math.max(from, Math.min(total, Math.floor((scroller.scrollTop + bodyH - 1) / rh) + 1));
      setViewRange(prev => prev && prev.from === from && prev.to === to ? prev : { from, to });
    }
  }, []);

  const isWide = columns.length > wideThreshold;
  const defaultPinned = useMemo(() => {
    if (columns.length < autoPinThreshold) return new Set<string>();
    return new Set([keyColumn ?? columns[0]!.name]);
  }, [columns, keyColumn]);
  const activePinned = pinnedCols ?? defaultPinned;

  const fitColumns = useCallback(() => requestAnimationFrame(() => {
    if (!root.current?.offsetWidth || !api.current) return;
    if (!isWide) {
      api.current.autoSizeAllColumns();
      const viewport = root.current.querySelector<HTMLElement>('.ag-grid-viewport, .ag-body-viewport');
      const available = viewport?.clientWidth ?? root.current.clientWidth;
      const cols = api.current.getAllDisplayedColumns?.() ?? [];
      const totalWidth = cols.reduce((sum, col) => sum + col.getActualWidth(), 0);
      if (totalWidth > 0 && totalWidth < available - 2) api.current.sizeColumnsToFit();
    }
    requestAnimationFrame(() => { measureScroll(); updateRange(); });
  }), [isWide, measureScroll, updateRange]);

  const colSignature = useMemo(() => columns.map(c => c.name).join('\u0000'), [columns]);
  useEffect(() => { if (active) fitColumns(); }, [active, density, colSignature, fitColumns]);

  const syncGridSelection = useCallback(() => {
    const grid = api.current;
    if (!grid) return;
    syncing.current = true;
    try {
      grid.forEachNode(node => {
        const data = node.data as FigureTableRow | undefined;
        if (!data) return;
        const on = data.__marks.some(m => selectedMarksRef.current.has(m));
        if (node.isSelected() !== on) node.setSelected(on);
      });
    } finally {
      syncing.current = false;
    }
  }, []);

  const sortedCache = useRef<{ source: FigureTableRow[]; key: string; sorted: FigureTableRow[] }>({ source: [], key: '', sorted: [] });
  const syncRows = useGridFrame(() => { syncGridSelection(); updateRange(); });
  const datasource = useMemo<IDatasource>(() => ({
    getRows(params) {
      const sort = params.sortModel[0];
      const base = filteredRef.current;
      const sortKey = sort ? `${sort.colId}:${sort.sort}` : '';
      let list = base;
      if (sort) {
        if (sortedCache.current.source === base && sortedCache.current.key === sortKey) {
          list = sortedCache.current.sorted;
        } else {
          list = [...base].sort((a, b) => compareValues(a[sort.colId], b[sort.colId], sort.sort as 'asc' | 'desc'));
          sortedCache.current = { source: base, key: sortKey, sorted: list };
        }
      }
      params.successCallback(list.slice(params.startRow, params.endRow), list.length);
      syncRows();
    },
  }), [syncRows]);

  // Refresh grid rows when data, filter, or selected-scope subset changes.
  const refreshRows = useGridFrame(() => api.current?.purgeInfiniteCache());
  useEffect(refreshRows, [refreshRows, filteredRows, effectiveScope, filter, rows]);

  // In "All" mode, update row highlights in-place when selection changes from the figure,
  // and scroll the first matched row into view.
  useEffect(() => {
    const fromOwn = ownChange.current;
    ownChange.current = false;
    syncGridSelection();
    if (!fromOwn && effectiveScope === 'all' && selectedMarks.size > 0 && api.current) {
      const firstIdx = filteredRows.findIndex(r => r.__marks.some(m => selectedMarks.has(m)));
      if (firstIdx >= 0) api.current.ensureIndexVisible(firstIdx, 'middle');
    }
  }, [selectedMarks, effectiveScope, filteredRows, syncGridSelection]);

  useEffect(() => {
    if (!draft && !colsOpen && !jumpOpen) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (draft && filterWrap.current && !filterWrap.current.contains(target)) setDraft(null);
      if (colsOpen && colsWrap.current && !colsWrap.current.contains(target)) setColsOpen(false);
      if (jumpOpen && jumpWrap.current && !jumpWrap.current.contains(target)) setJumpOpen(false);
    };
    let imeComposing = false, imeEndedFrame = false, clearFrame: number | null = null;
    const cancelClear = () => {
      if (clearFrame === null) return;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(clearFrame);
      else clearTimeout(clearFrame);
      clearFrame = null;
    };
    const onCompStart = () => { cancelClear(); imeComposing = true; imeEndedFrame = false; };
    const onCompEnd = () => {
      imeComposing = false; imeEndedFrame = true; cancelClear();
      const clear = () => { imeEndedFrame = false; clearFrame = null; };
      clearFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(clear) : (setTimeout(clear, 0) as unknown as number);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.isComposing || event.keyCode === 229 || imeComposing || imeEndedFrame) return;
      event.stopPropagation();
      setDraft(null); setColsOpen(false); setJumpOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('compositionstart', onCompStart, true);
    document.addEventListener('compositionend', onCompEnd, true);
    document.addEventListener('keydown', onKey);
    return () => {
      cancelClear();
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('compositionstart', onCompStart, true);
      document.removeEventListener('compositionend', onCompEnd, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [!!draft, colsOpen, jumpOpen]);
  useEffect(() => () => clearTimeout(flashTimer.current), []);

  const sample = useMemo(() => rows.slice(0, 30), [rows]);
  const columnDefs = useMemo<ColDef[]>(() => columns.map(c => {
    const isKey = c.name === keyColumn;
    return {
      field: c.name, colId: c.name, valueGetter: p => p.data?.[c.name], headerName: c.name, sortable: true,
      hide: hiddenCols.has(c.name),
      pinned: activePinned.has(c.name) ? 'left' : null,
      headerClass: 'rho-th rho-th-' + c.type + (isKey ? ' rho-th-key' : '') + (flashCol === c.name ? ' rho-th-flash' : ''),
      type: c.type === 'number' ? 'rightAligned' : undefined,
      ...(isWide ? { initialWidth: estimateColWidth(c, sample, density, isKey) } : {}),
      ...(c.type === 'number' ? {} : { maxWidth: 280 }),
      cellRenderer: (p: { value: unknown; data?: unknown }) => {
        if (p.data === undefined) return <span className="rho-table-skel" aria-hidden="true" />;
        if (p.value === null || p.value === undefined) return <Empty />;
        if (typeof p.value === 'number') return <span className="rho-table-num" title={String(p.value)}>{formatCell(p.value)}</span>;
        if (typeof p.value === 'boolean') return <span className="rho-table-bool">{String(p.value)}</span>;
        const text = String(p.value ?? '');
        return <span className="rho-table-text" title={text.length > 24 ? text : undefined}>{text}</span>;
      },
    };
  }), [columns, keyColumn, hiddenCols, activePinned, flashCol, isWide, sample, density]);

  const onRowSelected = useCallback((event: RowSelectedEvent) => {
    if (syncing.current) return;
    if (!['checkboxSelected', 'rowClicked', 'spaceKey', 'uiSelectAll'].includes(event.source)) return;
    const data = event.node.data as FigureTableRow | undefined;
    if (!data?.__marks?.length) return;
    const next = new Set(selectedMarksRef.current);
    const checked = event.node.isSelected();
    for (const m of data.__marks) {
      if (checked) next.add(m); else next.delete(m);
    }
    ownChange.current = true;
    onSelectMarks([...next]);
  }, [onSelectMarks]);

  const chooseDensity = (next: Density) => { setDensity(next); writeDensity(next); };
  const toggleColumnVisible = (name: string) => {
    setHiddenCols(prev => {
      const next = new Set(prev);
      if (next.has(name)) { next.delete(name); api.current?.setColumnsVisible([name], true); }
      else {
        if (columns.length - next.size <= 1) return prev;
        next.add(name); api.current?.setColumnsVisible([name], false);
      }
      requestAnimationFrame(measureScroll);
      return next;
    });
  };
  const toggleColumnPin = (name: string) => {
    setPinnedCols(prev => {
      const next = new Set(prev ?? defaultPinned);
      const pin = !next.has(name);
      if (pin) next.add(name); else next.delete(name);
      api.current?.setColumnsPinned([name], pin ? 'left' : null);
      requestAnimationFrame(measureScroll);
      return next;
    });
  };
  const jumpToColumn = (name: string) => {
    if (hiddenCols.has(name)) {
      setHiddenCols(prev => { const next = new Set(prev); next.delete(name); return next; });
      api.current?.setColumnsVisible([name], true);
    }
    setColsOpen(false);
    requestAnimationFrame(() => { api.current?.ensureColumnVisible(name, 'middle'); measureScroll(); });
    setFlashCol(name);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashCol(null), 1200);
  };
  const resetColumns = () => {
    const all = columns.map(c => c.name);
    setHiddenCols(new Set());
    setPinnedCols(null);
    api.current?.setColumnsVisible(all, true);
    api.current?.setColumnsPinned(all, null);
    if (defaultPinned.size) api.current?.setColumnsPinned([...defaultPinned], 'left');
    requestAnimationFrame(() => { fitColumns(); });
  };
  const jumpToRow = (rowNum: number) => {
    const total = filteredRows.length;
    if (!total || !api.current) return;
    const idx = Math.max(0, Math.min(total - 1, Math.floor(rowNum) - 1));
    api.current.ensureIndexVisible(idx, 'top');
    setJumpOpen(false);
    requestAnimationFrame(updateRange);
  };
  const submitDraft = () => {
    if (!draft) return;
    const col = columns.find(c => c.name === draft.column);
    if (!col) return;
    if (draft.op === 'isNull') { setFilter({ column: col.name, op: 'isNull' }); setDraft(null); return; }
    const value = typedValue(col, draft.value);
    if (value === undefined) return;
    setFilter({ column: col.name, op: draft.op, value });
    setDraft(null);
  };

  const draftColumn = draft ? columns.find(c => c.name === draft.column) ?? columns[0] : undefined;
  const draftValid = !!draft && !!draftColumn && (draft.op === 'isNull' || typedValue(draftColumn, draft.value) !== undefined);
  const colsCount = columns.length;
  const visibleColsCount = colsCount - hiddenCols.size;
  const hasColCustomization = hiddenCols.size > 0 || pinnedCols !== null;
  const colWords = colQuery.trim().toLocaleLowerCase();
  const matchingCols = columns.filter(c => !colWords || c.name.toLocaleLowerCase().includes(colWords));
  const filterColWords = filterColQuery.trim().toLocaleLowerCase();
  const filterCols = (() => {
    const list = columns.filter(c => !filterColWords || c.name.toLocaleLowerCase().includes(filterColWords));
    if (draftColumn && !list.some(c => c.name === draftColumn.name)) return [draftColumn, ...list];
    return list;
  })();
  const isolateMatchingCols = () => {
    if (!matchingCols.length) return;
    const keep = new Set([...activePinned, ...matchingCols.map(c => c.name)]);
    const nextHidden = new Set(columns.map(c => c.name).filter(name => !keep.has(name)));
    setHiddenCols(nextHidden);
    api.current?.setColumnsVisible([...keep], true);
    if (nextHidden.size) api.current?.setColumnsVisible([...nextHidden], false);
    requestAnimationFrame(measureScroll);
  };
  const openFilter = () => {
    setColsOpen(false); setJumpOpen(false);
    if (draft) { setDraft(null); return; }
    if (!columns.length) return;
    setFilterColQuery('');
    setDraft(filter ? { column: filter.column, op: filter.op, value: filter.value === undefined || filter.value === null ? '' : String(filter.value) }
      : { column: columns[0]!.name, op: 'eq', value: '' });
    requestAnimationFrame(() => filterValueInput.current?.focus());
  };
  const openColumns = () => {
    setDraft(null); setJumpOpen(false);
    setColsOpen(prev => {
      const next = !prev;
      if (next) { setColQuery(''); requestAnimationFrame(() => colSearchInput.current?.focus()); }
      return next;
    });
  };
  const openJump = () => {
    setDraft(null); setColsOpen(false);
    setJumpOpen(prev => {
      const next = !prev;
      if (next) { setJumpDraft(String(viewRange?.from ?? 1)); requestAnimationFrame(() => { jumpInput.current?.focus(); jumpInput.current?.select(); }); }
      return next;
    });
  };

  const canJumpRows = filteredRows.length > pageRows;
  const colLabel = hiddenCols.size > 0 ? `${visibleColsCount}/${colsCount} cols` : `${colsCount} ${colsCount === 1 ? 'col' : 'cols'}`;
  const countBody = filter
    ? <><strong>{filteredRows.length.toLocaleString()}</strong> of {rows.length.toLocaleString()} rows · {colLabel}</>
    : viewRange && viewRange.from > 1
      ? <>Rows <strong>{viewRange.from.toLocaleString()}–{viewRange.to.toLocaleString()}</strong> of {filteredRows.length.toLocaleString()} · {colLabel}</>
      : <><strong>{rows.length.toLocaleString()}</strong> {rows.length === 1 ? 'row' : 'rows'} · {colLabel}</>;

  const isAgent = !!selection?.isAgent;
  const metaControls = <div className="rho-table-meta" data-toolbar-lead="">
    {hasSelection ? <div className={'rho-table-scope' + (isAgent ? ' agent' : '')} role="group" aria-label="Show rows">
      <button type="button" aria-pressed={effectiveScope === 'selected'} onClick={() => setScope('selected')}>
        {isAgent ? 'Marked' : 'Selected'} <strong>{selectedRowCount.toLocaleString()}</strong>
      </button>
      <button type="button" aria-pressed={effectiveScope === 'all'} onClick={() => setScope('all')}>
        All <strong>{rows.length.toLocaleString()}</strong>
      </button>
    </div>
      : canJumpRows ? <div ref={jumpWrap} className="rho-table-jump-wrap">
        <button type="button" className="rho-table-count-btn" aria-haspopup="dialog" aria-expanded={jumpOpen} title="Click to jump to a row" onClick={openJump}>
          {countBody}<span className="rho-table-count-caret" aria-hidden="true">▾</span>
        </button>
        {jumpOpen && <form className="rho-table-jump-pop" role="dialog" aria-label="Go to row" onSubmit={e => { e.preventDefault(); const n = Number(jumpDraft); if (Number.isFinite(n) && n >= 1) jumpToRow(n); }}>
          <div className="rho-table-filter-head"><span>Go to row</span><small>1 – {filteredRows.length.toLocaleString()}</small></div>
          <div className="rho-table-jump-row">
            <input ref={jumpInput} type="number" min={1} max={filteredRows.length} aria-label="Row number" value={jumpDraft} onChange={e => setJumpDraft(e.target.value)} />
            <button className="rho-table-btn primary" type="submit">Go</button>
          </div>
          <div className="rho-table-jump-quick">
            <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(1)}>First row</button>
            <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(filteredRows.length)}>Last row</button>
          </div>
        </form>}
      </div>
        : <span className="rho-table-count" title={origin}>{countBody}</span>}
    {hasSelection && onAsk && <button type="button" className="rho-table-btn primary rho-table-ask-btn" onClick={onAsk} title="Ask the Agent about these selected rows">Ask<span className="rho-table-ask-extra"> Agent</span></button>}
    {hasSelection && onClear && <button type="button" className="rho-table-btn quiet rho-table-clear-btn" onClick={onClear} aria-label="Clear selection" title="Clear selection on figure and table"><span className="rho-table-clear-text">Clear</span><span className="rho-table-clear-icon" aria-hidden="true">×</span></button>}
    {filter && <span className="rho-table-chip">
      <span className="rho-table-chip-text">{filter.column} {opLabel[filter.op]}{filter.op !== 'isNull' && ' ' + String(filter.value)}</span>
      <button type="button" className="rho-table-chip-clear" aria-label="Remove filter" title="Remove filter" onClick={() => setFilter(null)}>×</button>
    </span>}
  </div>;

  const actionControls = <div className="rho-table-actions">
    {colsCount > 1 && <div ref={colsWrap} className="rho-table-cols-wrap">
      <button type="button" className={'rho-table-btn' + (colsOpen || hiddenCols.size > 0 ? ' active' : '')} aria-haspopup="dialog" aria-expanded={colsOpen} title="Find, pin, show or hide columns" onClick={openColumns}>
        <ColumnsIcon /><span>{hiddenCols.size > 0 ? `Cols ${visibleColsCount}/${colsCount}` : 'Columns'}</span>
      </button>
      {colsOpen && <div className="rho-table-cols-pop" role="dialog" aria-label="Columns">
        <div className="rho-table-cols-head">
          <span>Columns ({visibleColsCount}/{colsCount})</span>
          <div className="rho-table-cols-head-actions">
            {colWords && matchingCols.length > 0 && matchingCols.length < colsCount && <button type="button" className="rho-table-cols-link" onClick={isolateMatchingCols}>Only these</button>}
            {hiddenCols.size > 0 && <button type="button" className="rho-table-cols-link" onClick={() => { setHiddenCols(new Set()); api.current?.setColumnsVisible(columns.map(c => c.name), true); requestAnimationFrame(measureScroll); }}>Show all</button>}
            {hasColCustomization && <button type="button" className="rho-table-cols-link" onClick={resetColumns}>Reset</button>}
          </div>
        </div>
        <input ref={colSearchInput} className="rho-table-cols-search" type="search" aria-label="Find column" placeholder="Find column to jump or pin…" value={colQuery} onChange={e => setColQuery(e.target.value)} />
        <div className="rho-table-cols-list">
          {matchingCols.length > 0 ? matchingCols.map(c => {
            const visible = !hiddenCols.has(c.name), pinned = activePinned.has(c.name);
            return <div key={c.name} className="rho-table-col-row">
              <input type="checkbox" aria-label={'Show ' + c.name} checked={visible} disabled={visible && visibleColsCount <= 1} onChange={() => toggleColumnVisible(c.name)} />
              <button type="button" className={'rho-table-col-jump' + (visible ? '' : ' hidden')} onClick={() => jumpToColumn(c.name)}>
                <span>{c.name}</span>
                {c.type !== 'string' && <span className="rho-table-col-badge">{c.type === 'number' ? '#' : 'T/F'}</span>}
              </button>
              <button type="button" className={'rho-table-col-pin' + (pinned ? ' on' : '')} aria-pressed={pinned} aria-label={(pinned ? 'Unpin ' : 'Pin ') + c.name} onClick={() => toggleColumnPin(c.name)}><PinIcon /></button>
            </div>;
          }) : <p className="rho-table-cols-empty">No columns match “{colQuery.trim()}”.</p>}
        </div>
      </div>}
    </div>}
    {colsCount > 0 && <div ref={filterWrap} className="rho-table-filter-wrap">
      <button type="button" className={'rho-table-btn' + (draft || filter ? ' active' : '')} aria-haspopup="dialog" aria-expanded={!!draft} onClick={openFilter}><FilterIcon /><span>Filter</span></button>
      {draft && draftColumn && <form className="rho-table-filter-pop" role="dialog" aria-label="Filter rows" onSubmit={e => { e.preventDefault(); submitDraft(); }}>
        <div className="rho-table-filter-head"><span>Filter rows</span></div>
        <label className="rho-table-filter-field">
          <span>Column</span>
          {colsCount > 16 && <input className="rho-table-cols-search" type="search" aria-label="Search filter columns" placeholder="Filter column list…" value={filterColQuery} onChange={e => setFilterColQuery(e.target.value)} />}
          <select aria-label="Column" value={draft.column} onChange={e => setDraft({ ...draft, column: e.target.value, op: 'eq', value: '' })}>
            {filterCols.map(c => <option key={c.name} value={c.name}>{c.type === 'string' ? c.name : `${c.name} (${c.type})`}</option>)}
          </select>
        </label>
        <label className="rho-table-filter-field">
          <span>Condition</span>
          <select aria-label="Condition" value={draft.op} onChange={e => setDraft({ ...draft, op: e.target.value as TableFilter['op'] })}>
            {(Object.keys(opLabel) as TableFilter['op'][]).filter(op => !(['lt', 'gt'].includes(op) && draftColumn.type === 'boolean')).map(op => <option key={op} value={op}>{opLabel[op]}</option>)}
          </select>
        </label>
        {draft.op !== 'isNull' && <label className="rho-table-filter-field">
          <span>Value</span>
          <input ref={filterValueInput} aria-label="Value" placeholder={draftColumn.type === 'number' ? 'e.g. 25' : draftColumn.type === 'boolean' ? 'true or false' : 'Enter value…'} value={draft.value} onChange={e => setDraft({ ...draft, value: e.target.value })} />
        </label>}
        <div className="rho-table-filter-foot">
          <button className="rho-table-btn quiet" type="button" onClick={() => setDraft(null)}>Cancel</button>
          <button className="rho-table-btn primary" type="submit" disabled={!draftValid}>Apply</button>
        </div>
      </form>}
    </div>}
    <button type="button" className="rho-table-btn rho-table-density-btn" aria-pressed={density === 'comfortable'} title={density === 'compact' ? 'Row spacing: Compact (click for Cozy)' : 'Row spacing: Cozy (click for Compact)'} onClick={() => chooseDensity(density === 'compact' ? 'comfortable' : 'compact')}>
      <DensityIcon /><span>{density === 'compact' ? 'Compact' : 'Cozy'}</span>
    </button>
  </div>;

  return <div ref={root} className={'rho-table' + (isAgent ? ' is-agent-sel' : '')} data-rho-view-state="ready" aria-label={`Table linked to ${figureLabel}`}>
    {headerTarget ? (active ? createPortal(<>{metaControls}{actionControls}</>, headerTarget, 'fig-table-bar-' + viewId) : null) : <div className="rho-table-bar" role="toolbar" aria-label="Figure table">
      {metaControls}
      {actionControls}
    </div>}
    {selection?.isAgent && selection.note && <div className="rho-table-agent-bar" role="note">
      <strong>{selection.who ?? 'Agent'}</strong>
      <span>{selection.note}</span>
    </div>}
    <div className={'rho-table-stage' + (more ? ' has-more' : '') + (scrolledLeft && activePinned.size > 0 ? ' has-left-scroll' : '')}>
      <TableGrid
        theme={themes[density]}
        rowModelType="infinite"
        datasource={datasource}
        cacheBlockSize={pageRows}
        maxBlocksInCache={8}
        blockLoadDebounceMillis={20}
        suppressMultiSort
        maxConcurrentDatasourceRequests={1}
        columnDefs={columnDefs}
        defaultColDef={defaultColDef}
        suppressColumnVirtualisation={!isWide}
        onFirstDataRendered={fitColumns}
        getRowId={p => p.data.__id}
        rowSelection={effectiveScope === 'all' ? clickSelection : checkboxSelection}
        getRowClass={p => p.data && rowSelected(p.data as FigureTableRow) ? (isAgent ? 'rho-row-fig-agent' : 'rho-row-fig-linked') : undefined}
        onModelUpdated={() => { syncGridSelection(); updateRange(); }}
        onViewportChanged={updateRange}
        onBodyScroll={e => { if (e.direction === 'horizontal') measureScroll(); else updateRange(); }}
        onColumnResized={measureScroll}
        onRowSelected={onRowSelected}
        onGridReady={e => { api.current = e.api; }}
      />
    </div>
  </div>;
}
