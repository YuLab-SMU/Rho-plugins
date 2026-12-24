// Optional browser entry for rho.table. Rows are read in bounded pages from
// the exact bound table version; the shell supplies the scoped client.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AgGridReact } from 'ag-grid-react';
import { CellStyleModule, ColumnApiModule, ColumnAutoSizeModule, InfiniteRowModelModule, ModuleRegistry, RenderApiModule, RowApiModule, RowSelectionModule, RowStyleModule, ScrollApiModule, type ColDef, type GridApi, type IDatasource, type RowClickedEvent, type RowSelectedEvent } from 'ag-grid-community';
import { observeTableDom, canonicalDom, type TableRenderObservation } from './dom-observation.js';
import { formatCell } from './ui-card-model.js';
import { ensureTableStyles } from './ui-styles.js';
import { estimateColWidth, isNumericColumn, opLabel, pageRows, readDensity, rowHeights, themes, typedValue, writeDensity, type Density, type TableColumn as Column, type TableFilter as Filter } from './ui-shared.js';

ModuleRegistry.registerModules([CellStyleModule, ColumnApiModule, ColumnAutoSizeModule, InfiniteRowModelModule, RenderApiModule, RowApiModule, RowSelectionModule, RowStyleModule, ScrollApiModule]);

export { pageRows, typedValue };

export interface LinkedFigureSelection {
  figureKey: string;
  label: string;
  isAgent: boolean;
  keyColumn: string | null;
  selectedRows: ReadonlyArray<Record<string, unknown>>;
  onSelectFromTable?: (rows: ReadonlyArray<Record<string, unknown>>) => void;
  onClear?: () => void;
}

export interface TableColumnOverlay {
  column: string;
  agentName?: string;
  locusLabel?: string;
  shortLocus?: string;
  noteCount?: number;
  hasAgentNote?: boolean;
  notePreview?: string;
}

export interface TablePlannedColumn {
  previewId: string;
  afterColumn?: string;
  columnName: string;
  headerLabel: string;
  description?: string;
  agentName?: string;
}

export interface TableRowDisposition {
  previewId: string;
  mode: 'exclude' | 'highlight';
  badgeLabel: string;
  filter?: { column: string; op: string; value?: unknown };
  entities?: string[];
  summary?: string;
  agentName?: string;
}

export interface TableRowNoteMark {
  annotationId: string;
  entities?: string[];
  rowIndices?: number[];
  isAgent: boolean;
  label: string;
  preview?: string;
  count?: number;
}

export interface UiClient { call(method: string, input: any): Promise<any> }
export interface TableViewProps {
  view: { id: string; props: Record<string, unknown>; bindings: Record<string, unknown> };
  projectId: string;
  client: UiClient;
  active: boolean;
  // False when this session may read rows but not share a selection.
  selectable?: boolean;
  renderObservation?: (value: TableRenderObservation) => Promise<void>;
  requestFeedback?: () => void;
  // The channel the host assigns; views of one table version share it (a chart, another table).
  selectionScope?: { kind: 'shared'; id: string };
  // That channel as the host last read it, so another view's selection shows here too.
  sharedSelection?: { version: number; resource: { id: string; version: string } | null; entities: string[] } | null;
  // Optional live selection broadcast from an open interactive figure in the same workspace.
  linkedFigure?: LinkedFigureSelection | null;
  // Shared single-row view toolbar provided by the host shell; without one the table renders its own bar.
  headerTarget?: HTMLElement | null;
  // Deep fusion collaboration overlays supplied by the application shell.
  columnOverlays?: readonly TableColumnOverlay[];
  plannedColumns?: readonly TablePlannedColumn[];
  rowDispositions?: readonly TableRowDisposition[];
  rowNoteMarks?: readonly TableRowNoteMark[];
  locusSummary?: string | null;
  focusTarget?: { column?: string; rowIndex?: number; rowIndices?: number[]; seq: number } | null;
  onTableData?: (info: { columns: string[]; entityKey: string | null; total: number; rows: Record<string, unknown>[] }) => void;
  onAddColumnNote?: (column: string, anchorRect?: DOMRect) => void;
  onAddRowNote?: (picked: { entities?: string[]; rowSnapshots: Array<{ index: number; values: Record<string, unknown> }> }, anchorRect?: DOMRect) => void;
  onOpenColumnNote?: (column: string, anchorRect?: DOMRect) => void;
  onOpenRowNote?: (annotationId: string, anchorRect?: DOMRect) => void;
  activeNoteIds?: ReadonlySet<string>;
  onClearPreview?: (previewId: string) => void;
}

const Empty = () => <span className="rho-table-empty">empty</span>;
const FilterIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>;
const ColumnsIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></svg>;
const PinIcon = () => <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z" /></svg>;
const DensityIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>;
const StickyMiniIcon = ({ plus = false }: { plus?: boolean }) => (
  <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 4h14a1 1 0 0 1 1 1v10l-5 5H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM15 15h5M15 15v5" />
    {plus && <path d="M11 8.5v5M8.5 11h5" />}
  </svg>
);
const wideThreshold = 24;
const autoPinThreshold = 10;

// Format numeric cells cleanly: long IEEE-754 decimal tails (7+ fractional digits) and scientific
// magnitudes use compact 4-significant-digit formatting by default, while preserving exact short
// decimals (<= 6 fractional digits), integers, raw tooltips, and an instant Raw precision toggle.
function formatNumericCell(value: unknown, rawPrecision: boolean): string {
  if (rawPrecision) return String(value ?? '');
  if (typeof value === 'number') return formatCell(value);
  const raw = String(value ?? '');
  const trimmed = raw.trim();
  if (!trimmed || /^0\d+$/.test(trimmed)) return raw;
  if (/^-?\d+\.\d{7,}$/.test(trimmed) || /^-?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return formatCell(parsed);
  }
  return raw;
}

const normCell = (v: unknown) => v === null || v === undefined ? '\u0000' : typeof v === 'number' ? String(Number(v.toPrecision(8))) : String(v);
function buildFigureMatcher(columns: Column[] | undefined, entityKey: string | null | undefined, linked: LinkedFigureSelection | null | undefined) {
  if (!columns?.length || !linked?.selectedRows.length) return null;
  const tableCols = new Set(columns.map(c => c.name));
  const sample = linked.selectedRows[0]!;
  const shared = Object.keys(sample).filter(k => tableCols.has(k));
  const useKey = entityKey && shared.includes(entityKey) ? entityKey
    : linked.keyColumn && shared.includes(linked.keyColumn) ? linked.keyColumn : null;
  if (!useKey && shared.length < 2) return null;
  const matchCols = useKey ? [useKey] : shared;
  const signatures = new Set<string>();
  for (const r of linked.selectedRows) signatures.add(matchCols.map(c => normCell(r[c])).join('\u0001'));
  return {
    matchCols,
    test: (row: Record<string, unknown>) => signatures.has(matchCols.map(c => normCell(row[c])).join('\u0001')),
  };
}

export function TableView(props: TableViewProps) {
  const resource = props.view.bindings.data as { id?: string; version?: string } | undefined;
  return <BoundTable key={props.projectId + ':' + resource?.id + ':' + resource?.version} {...props} />;
}

function matchDispositionFilter(row: Record<string, unknown>, f: { column: string; op: string; value?: unknown }): boolean {
  const val = row[f.column];
  if (f.op === 'isNull') return val === null || val === undefined || val === '';
  if (val === null || val === undefined) return false;
  if (f.op === 'eq') return String(val) === String(f.value ?? '');
  if (f.op === 'neq') return String(val) !== String(f.value ?? '');
  if (f.op === 'contains') return String(val).toLowerCase().includes(String(f.value ?? '').toLowerCase());
  const numVal = typeof val === 'number' ? val : Number(val);
  const numTarget = typeof f.value === 'number' ? f.value : Number(f.value);
  if (!Number.isFinite(numVal) || !Number.isFinite(numTarget)) return false;
  if (f.op === 'lt') return numVal < numTarget;
  if (f.op === 'lte') return numVal <= numTarget;
  if (f.op === 'gt') return numVal > numTarget;
  if (f.op === 'gte') return numVal >= numTarget;
  return false;
}

function rowMatchesDisposition(
  row: Record<string, unknown>,
  disp: TableRowDisposition,
  entityKey: string | null | undefined,
): boolean {
  if (disp.entities?.length && entityKey && disp.entities.includes(String(row[entityKey] ?? ''))) return true;
  if (disp.filter) return matchDispositionFilter(row, disp.filter);
  return false;
}

interface TableHeaderCellParams {
  column: {
    getSort: () => 'asc' | 'desc' | null | undefined;
    addEventListener: (event: string, listener: () => void) => void;
    removeEventListener: (event: string, listener: () => void) => void;
  };
  enableSorting?: boolean;
  progressSort: (multiSort?: boolean) => void;
  colName: string;
  overlay?: TableColumnOverlay;
  attachedPlans?: readonly TablePlannedColumn[];
  canAddNote?: boolean;
  onOpenColumnNote?: (column: string, rect?: DOMRect) => void;
  onAddColumnNote?: (column: string, rect?: DOMRect) => void;
  onTogglePlan?: (plan: TablePlannedColumn, rect: DOMRect) => void;
}

function TableHeaderCell(params: TableHeaderCellParams) {
  const {
    column, enableSorting, progressSort, colName, overlay, attachedPlans = [],
    canAddNote, onOpenColumnNote, onAddColumnNote, onTogglePlan,
  } = params;
  const [sort, setSort] = useState<'asc' | 'desc' | null>(() => column.getSort?.() ?? null);

  useEffect(() => {
    const sync = () => setSort(column.getSort?.() ?? null);
    sync();
    column.addEventListener('sortChanged', sync);
    return () => column.removeEventListener('sortChanged', sync);
  }, [column]);

  return (
    <div
      className="rho-th-inner"
      onClick={e => {
        if (!enableSorting) return;
        if ((e.target as HTMLElement).closest('button')) return;
        progressSort(e.shiftKey);
      }}
    >
      <span className="ag-header-cell-text">{colName}</span>
      {sort && <span className="rho-th-sort" aria-hidden="true">{sort === 'asc' ? '↑' : '↓'}</span>}
      {overlay?.locusLabel && (
        <span
          className="rho-th-locus-chip"
          title={`${overlay.agentName ? overlay.agentName + ' · ' : ''}${overlay.locusLabel}`}
        >
          ✦ {overlay.shortLocus || overlay.locusLabel}
        </span>
      )}
      {(overlay?.noteCount ?? 0) > 0 ? (
        <button
          type="button"
          data-sticky-pin="true"
          className={'rho-th-sticky-pin' + (overlay?.hasAgentNote ? ' agent' : ' human')}
          title={overlay?.notePreview || `Open sticky note on ${colName}`}
          aria-label={`Open sticky note on column ${colName}`}
          onMouseDown={e => e.stopPropagation()}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => {
            e.stopPropagation();
            onOpenColumnNote?.(colName, e.currentTarget.getBoundingClientRect());
          }}
        >
          <StickyMiniIcon />
          {(overlay?.noteCount ?? 0) > 1 && <span>{overlay?.noteCount}</span>}
        </button>
      ) : canAddNote ? (
        <button
          type="button"
          data-sticky-pin="true"
          className="rho-th-sticky-add"
          title={`Stick a note on column ${colName}`}
          aria-label={`Stick a note on column ${colName}`}
          onMouseDown={e => e.stopPropagation()}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => {
            e.stopPropagation();
            onAddColumnNote?.(colName, e.currentTarget.getBoundingClientRect());
          }}
        >
          <StickyMiniIcon plus />
        </button>
      ) : null}
      {attachedPlans.map(plan => (
        <button
          key={plan.previewId}
          type="button"
          className="rho-th-plan-chip"
          title={`${plan.agentName ? plan.agentName + ' planned column: ' : 'Planned column: '}${plan.headerLabel}`}
          onClick={e => {
            e.stopPropagation();
            onTogglePlan?.(plan, e.currentTarget.getBoundingClientRect());
          }}
        >
          <span>+ {plan.columnName}</span>
        </button>
      ))}
    </div>
  );
}

// A temporary filter belongs to this client and this exact table view. Never put a
// person's filter values in browser storage or silently apply them to a new snapshot.
const clientFilters = new WeakMap<UiClient, Map<string, Filter>>();
function BoundTable({
  view, projectId, client, selectable = true, active, renderObservation, requestFeedback,
  selectionScope, sharedSelection, linkedFigure, headerTarget,
  columnOverlays = [], plannedColumns = [], rowDispositions = [], rowNoteMarks = [],
  locusSummary, focusTarget, onTableData, onAddColumnNote, onAddRowNote, onOpenColumnNote, onOpenRowNote, activeNoteIds, onClearPreview,
}: TableViewProps) {
  ensureTableStyles();
  const resource = view.bindings.data as { id: string; version: string } | undefined;
  const [meta, setMeta] = useState<{ columns: Column[]; total: number; filtered: number; entityKey: string | null; namespace: string | null } | null>(null);
  const queryKey = JSON.stringify([projectId, view.id, resource?.id, resource?.version]);
  const [filter, setFilter] = useState<Filter | null>(() => clientFilters.get(client)?.get(queryKey) ?? null);
  const [draft, setDraft] = useState<{ column: string; op: Filter['op']; value: string } | null>(null);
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
  const [rawPrecision, setRawPrecision] = useState(false);
  const [failure, setFailure] = useState('');
  const [filterFailed, setFilterFailed] = useState(false);
  const [selected, setSelected] = useState(0);
  const [openPlan, setOpenPlan] = useState<{ plan: TablePlannedColumn; left: number; top: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    column?: string;
    rowIndex?: number;
    rowData?: Record<string, unknown>;
    rowLabel?: string;
  } | null>(null);
  // Keyless CSV / quick multi-row picking for sticky notes (works even without a declared entityKey).
  const [pickedIndices, setPickedIndices] = useState<Map<number, Record<string, unknown>>>(() => new Map());
  const loadedRowsMap = useRef<Map<number, Record<string, unknown>>>(new Map());
  const onTableDataRef = useRef(onTableData);
  onTableDataRef.current = onTableData;
  const rowDispositionsRef = useRef(rowDispositions);
  rowDispositionsRef.current = rowDispositions;
  const rowNoteMarksRef = useRef(rowNoteMarks);
  rowNoteMarksRef.current = rowNoteMarks;
  const pickedIndicesRef = useRef(pickedIndices);
  pickedIndicesRef.current = pickedIndices;
  const api = useRef<GridApi | null>(null);
  const filterWrap = useRef<HTMLDivElement | null>(null);
  const filterValueInput = useRef<HTMLInputElement | null>(null);
  const colsWrap = useRef<HTMLDivElement | null>(null);
  const colSearchInput = useRef<HTMLInputElement | null>(null);
  const jumpWrap = useRef<HTMLDivElement | null>(null);
  const jumpInput = useRef<HTMLInputElement | null>(null);
  const sampleRows = useRef<Record<string, unknown>[]>([]);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const selection = useRef<{ version: number } | null>(null);
  const entities = useRef(new Set<string>());
  const selectionQueue = useRef<Promise<unknown>>(Promise.resolve());
  const selectionConfirmed = useRef(false);
  const initial = useRef<any>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const report = useRef(renderObservation); report.current = renderObservation;
  const currentMeta = useRef(meta); currentMeta.current = meta;
  const currentQuery = useRef<any>({ offset: 0, limit: pageRows, sort: null, filter: null });
  const loadedPages = useRef(new Map<number, number>());
  const schedule = useRef<() => void>(() => {});
  const lastObservation = useRef('');
  const [observationFailure, setObservationFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!resource) return;
    let disposed = false;
    const shared = selectable ? client.call('interaction.selection.read', { projectId, scope: selectionScope ?? { kind: 'shared', id: view.id } }) : Promise.resolve(null);
    void Promise.all([client.call('data.page', { projectId, resource, offset: 0, limit: pageRows }), shared]).then(([page, picked]) => {
      if (disposed) return;
      if (picked) {
        selectionConfirmed.current = true;
        selection.current = { version: picked.version };
        if (picked.selection?.resource?.id === resource.id && picked.selection.resource.version === resource.version) entities.current = new Set(picked.selection.entities);
        setSelected(entities.current.size);
      }
      initial.current = page;
      sampleRows.current = Array.isArray(page.rows) ? page.rows.slice(0, 30) : [];
      loadedRowsMap.current.clear();
      if (Array.isArray(page.rows)) page.rows.forEach((r: Record<string, unknown>, idx: number) => loadedRowsMap.current.set(idx, r));
      onTableDataRef.current?.({ columns: (page.columns ?? []).map((c: Column) => c.name), entityKey: page.entityKey ?? null, total: page.total ?? 0, rows: Array.isArray(page.rows) ? page.rows : [] });
      setMeta(page); setFailure('');
    }, error => { if (!disposed) setFailure(error?.message ?? 'Rows could not be read.'); });
    return () => { disposed = true; };
  }, [client, projectId, resource?.id, resource?.version, attempt, selectable, view.id, selectionScope?.id]);
  // Another view of this version changed the shared selection: show it on the loaded rows
  // and keep it for rows loaded later. Grid changes made here are not published again.
  useEffect(() => {
    if (!sharedSelection || !meta?.entityKey || sharedSelection.version === selection.current?.version) return;
    const same = sharedSelection.resource?.id === resource?.id && sharedSelection.resource?.version === resource?.version;
    entities.current = new Set(same ? sharedSelection.entities : []);
    selection.current = { version: sharedSelection.version }; selectionConfirmed.current = true;
    setSelected(entities.current.size);
    api.current?.forEachNode(node => { if (node.data) node.setSelected(entities.current.has(String(node.data[meta.entityKey!]))); });
  }, [sharedSelection?.version, meta?.entityKey, resource?.id, resource?.version]);
  const filterRef = useRef(filter); filterRef.current = filter;

  const datasource = useMemo<IDatasource>(() => ({
    getRows(params) {
      const sort = params.sortModel[0];
      const first = !sort && !filterRef.current && params.startRow === 0 ? initial.current : null;
      initial.current = null;
      const request = first ? Promise.resolve(first) : client.call('data.page', { projectId, resource, offset: params.startRow, limit: pageRows, ...(sort ? { sort: { column: sort.colId, direction: sort.sort } } : {}), ...(filterRef.current ? { filter: filterRef.current } : {}) });
      request.then(page => {
          loadedPages.current.set(params.startRow, page.rows.length);
          if (loadedPages.current.size > 8) loadedPages.current.delete(loadedPages.current.keys().next().value!);
          if (Array.isArray(page.rows)) {
            page.rows.forEach((r: Record<string, unknown>, i: number) => loadedRowsMap.current.set(params.startRow + i, r));
            if (loadedRowsMap.current.size <= 500) {
              const ordered = [...loadedRowsMap.current.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => r);
              onTableDataRef.current?.({ columns: (currentMeta.current?.columns ?? page.columns ?? []).map((c: Column) => c.name), entityKey: currentMeta.current?.entityKey ?? page.entityKey ?? null, total: page.total ?? currentMeta.current?.total ?? 0, rows: ordered });
            }
          }
          currentQuery.current = { offset: params.startRow, limit: pageRows, sort: sort ? { column: sort.colId, direction: sort.sort } : null, filter: filterRef.current };
          setFailure(''); setFilterFailed(false); setMeta(previous => previous ? { ...previous, filtered: page.filtered, total: page.total } : page);
          // The backend knows the exact filtered count. Reset an earlier short
          // result when the filter is removed, rather than retaining its end.
          params.successCallback(page.rows, page.filtered);
          schedule.current();
        }, error => {
          setFailure(error?.error?.message ?? error?.message ?? 'Rows could not be read.');
          if (filterRef.current) {
            setFilterFailed(true);
            // Clear infinite skeleton rows instead of leaving the grid stuck in perpetual loading placeholders.
            params.successCallback([], 0);
          } else {
            params.failCallback();
          }
        });
    },
  }), [client, projectId, resource?.id, resource?.version]);

  useEffect(() => {
    if (!renderObservation) return;
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, frame = 0, generation = 0;
    const check = async () => {
      if (stopped || !root.current) return;
      const selectedGeneration = generation, ownerRoot = root.current;
      const value = await observeTableDom(ownerRoot, resource, currentMeta.current, api.current, currentQuery.current, loadedPages.current);
      if (stopped || selectedGeneration !== generation) return;
      const identity = canonicalDom([value.evidence, value.coverage]);
      if (lastObservation.current === identity) return;
      try { await report.current?.(value); lastObservation.current = identity; setObservationFailure(''); }
      catch { setObservationFailure('The view is kept. Its display receipt could not be confirmed.'); }
    };
    const enqueue = () => {
      generation++; clearTimeout(timer); cancelAnimationFrame(frame);
      // Background tabs suspend animation frames. Hidden evidence needs no data
      // paint and must be sent from the actual visibility event immediately.
      if (document.visibilityState !== 'visible') { void check(); return; }
      timer = setTimeout(() => { frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { void check(); }); }); }, 40);
    };
    schedule.current = enqueue;
    const size = new ResizeObserver(enqueue); if (root.current) size.observe(root.current);
    document.addEventListener('visibilitychange', enqueue); window.addEventListener('resize', enqueue); enqueue();
    return () => { stopped = true; clearTimeout(timer); cancelAnimationFrame(frame); size.disconnect(); document.removeEventListener('visibilitychange', enqueue); window.removeEventListener('resize', enqueue); };
    // Callback may change with a snapshot without resetting owner input/state.
  }, [!!renderObservation, resource?.id, resource?.version]);
  useEffect(() => { lastObservation.current = ''; schedule.current(); }, [active, renderObservation, meta]);
  // A grid drawn in a hidden tab measured nothing; it sizes its columns again once seen.
  // Wide tables (> 24 cols) virtualize horizontally and pre-size columns from a fast row sample
  // instead of forcing DOM autoSize reflows; scroll depth shows crisp left/right edge shadows.
  const [more, setMore] = useState(false);
  const [scrolledLeft, setScrolledLeft] = useState(false);
  const measureScroll = useCallback(() => {
    const v = root.current?.querySelector<HTMLElement>('.ag-body-horizontal-scroll-viewport, .ag-grid-viewport');
    setMore(!!v && v.scrollLeft + v.clientWidth < v.scrollWidth - 1);
    setScrolledLeft(!!v && v.scrollLeft > 1);
  }, []);
  const densityRef = useRef(density); densityRef.current = density;
  const updateRange = useCallback(() => {
    const total = currentMeta.current?.filtered ?? 0;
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
      return;
    }
    const grid = api.current;
    if (!grid) return;
    const first = grid.getFirstDisplayedRowIndex?.() ?? -1, last = grid.getLastDisplayedRowIndex?.() ?? -1;
    if (first >= 0 && last >= first) {
      const from = first + 1, to = Math.min(total, last + 1);
      setViewRange(prev => prev && prev.from === from && prev.to === to ? prev : { from, to });
    }
  }, []);
  const isWide = (meta?.columns.length ?? 0) > wideThreshold;
  const defaultPinned = useMemo(() => {
    if (!meta) return new Set<string>();
    const totalCols = meta.columns.length + plannedColumns.length;
    if (meta.entityKey && totalCols >= 6) return new Set([meta.entityKey]);
    if (totalCols >= autoPinThreshold) return new Set([meta.entityKey ?? meta.columns[0]!.name]);
    return new Set<string>();
  }, [meta?.columns.length, meta?.entityKey, meta?.columns[0]?.name, plannedColumns.length]);
  const activePinned = pinnedCols ?? defaultPinned;
  const userResized = useRef(false);
  const lastFitWidth = useRef(0);
  const fitColumns = useCallback(() => requestAnimationFrame(() => {
    if (!root.current?.offsetWidth || !api.current) return;
    lastFitWidth.current = root.current.offsetWidth;
    if (!isWide) {
      api.current.autoSizeAllColumns();
      const viewport = root.current.querySelector<HTMLElement>('.ag-grid-viewport, .ag-body-viewport');
      const available = viewport?.clientWidth ?? root.current.clientWidth;
      const cols = api.current.getAllDisplayedColumns?.() ?? [];
      if (available > 160 && cols.length) {
        const cap = Math.max(116, Math.min(rawPrecision ? 240 : 176, Math.floor(available * 0.45)));
        const adjusted: Array<{ key: string; newWidth: number }> = [];
        let cursor = 0;
        for (const col of cols) {
          const id = col.getColId();
          const def = col.getColDef();
          let w = col.getActualWidth();
          if (id !== '__rho_gutter' && id !== 'ag-Grid-SelectionColumn' && w > cap) {
            w = cap;
            adjusted.push({ key: id, newWidth: w });
          }
          // Prevent a right-aligned numeric column from straddling the right edge of a narrow pane,
          // which would push short decimals past the clip boundary and make valid numbers look blank.
          if (def.type === 'rightAligned' && cursor < available - 76 && cursor + w > available) {
            const safeW = Math.max(76, available - cursor - 2);
            if (safeW < w) {
              w = safeW;
              const prev = adjusted.find(a => a.key === id);
              if (prev) prev.newWidth = w;
              else adjusted.push({ key: id, newWidth: w });
            }
          }
          cursor += w;
        }
        if (adjusted.length && typeof api.current.setColumnWidths === 'function') {
          api.current.setColumnWidths(adjusted);
        }
      }
      const totalWidth = cols.reduce((sum, col) => sum + col.getActualWidth(), 0);
      if (totalWidth > 0 && totalWidth < available - 2) api.current.sizeColumnsToFit();
    }
    requestAnimationFrame(() => { measureScroll(); updateRange(); });
  }), [isWide, rawPrecision, measureScroll, updateRange]);
  useEffect(() => { if (active) fitColumns(); }, [active, density, rawPrecision, fitColumns]);
  // Re-fit auto-sized columns when a Studio split or panel dynamically resizes this pane.
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (!active || !el.offsetWidth) return;
      const w = el.offsetWidth;
      if (Math.abs(w - lastFitWidth.current) <= 12) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!userResized.current && !isWide) fitColumns();
        else { lastFitWidth.current = el.offsetWidth; measureScroll(); }
      }, 45);
    });
    ro.observe(el);
    return () => { clearTimeout(timer); ro.disconnect(); };
  }, [active, isWide, fitColumns, measureScroll]);
  const [popAnchor, setPopAnchor] = useState<{ kind: 'filter' | 'cols' | 'jump'; top: number; left: number; width: number } | null>(null);
  const computePopPos = useCallback((el: HTMLElement | null, width: number, align: 'left' | 'right') => {
    if (!el || typeof window === 'undefined') return null;
    const r = el.getBoundingClientRect();
    const w = Math.min(width, Math.max(200, window.innerWidth - 16));
    const rawLeft = align === 'right' ? r.right - w : r.left;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, rawLeft));
    const top = Math.min(window.innerHeight - 120, r.bottom + 6);
    return { top, left, width: w };
  }, []);
  useEffect(() => {
    if (!draft && !colsOpen && !jumpOpen && !openPlan && !ctxMenu) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (draft && filterWrap.current && !filterWrap.current.contains(target) && !target.closest('.rho-table-filter-pop')) setDraft(null);
      if (colsOpen && colsWrap.current && !colsWrap.current.contains(target) && !target.closest('.rho-table-cols-pop')) setColsOpen(false);
      if (jumpOpen && jumpWrap.current && !jumpWrap.current.contains(target) && !target.closest('.rho-table-jump-pop')) setJumpOpen(false);
      if (openPlan && !target.closest('.rho-plan-pop, .rho-th-plan-chip')) setOpenPlan(null);
      if (ctxMenu && !target.closest('.rho-table-ctx-menu')) setCtxMenu(null);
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
      setDraft(null); setColsOpen(false); setJumpOpen(false); setOpenPlan(null); setCtxMenu(null);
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
  }, [!!draft, colsOpen, jumpOpen, !!openPlan, !!ctxMenu]);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  const chooseDensity = (next: Density) => {
    setDensity(next);
    writeDensity(next);
  };
  const figureMatcher = useMemo(() => buildFigureMatcher(meta?.columns, meta?.entityKey, linkedFigure), [meta?.columns, meta?.entityKey, linkedFigure]);
  const [linkedMatchCount, setLinkedMatchCount] = useState(0);
  const figureMatcherRef = useRef(figureMatcher);
  figureMatcherRef.current = figureMatcher;
  const linkedFigureRef = useRef(linkedFigure);
  linkedFigureRef.current = linkedFigure;
  const refreshFigureMatch = useCallback((scrollToFirst: boolean) => {
    const grid = api.current, matcher = figureMatcherRef.current;
    if (!grid || !matcher) { setLinkedMatchCount(0); return; }
    let count = 0, firstIdx = -1;
    grid.forEachNode(node => {
      if (node.data && matcher.test(node.data as Record<string, unknown>)) {
        count++;
        if (firstIdx < 0 && typeof node.rowIndex === 'number') firstIdx = node.rowIndex;
      }
    });
    setLinkedMatchCount(count);
    grid.redrawRows();
    if (scrollToFirst && firstIdx >= 0) grid.ensureIndexVisible(firstIdx, 'middle');
  }, []);
  useEffect(() => { refreshFigureMatch(true); }, [figureMatcher, linkedFigure?.isAgent, refreshFigureMatch]);
  const [flashRowIndices, setFlashRowIndices] = useState<Set<number>>(() => new Set());
  const flashRowIndicesRef = useRef(flashRowIndices);
  flashRowIndicesRef.current = flashRowIndices;
  const rowFlashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(rowFlashTimer.current), []);
  const activeNoteIdsRef = useRef(activeNoteIds);
  activeNoteIdsRef.current = activeNoteIds;
  useEffect(() => { api.current?.redrawRows(); }, [rowDispositions, rowNoteMarks, pickedIndices, flashRowIndices, activeNoteIds]);
  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget.column) jumpToColumn(focusTarget.column);
    const indices = focusTarget.rowIndices?.length
      ? focusTarget.rowIndices
      : typeof focusTarget.rowIndex === 'number' && focusTarget.rowIndex >= 0
        ? [focusTarget.rowIndex]
        : [];
    if (indices.length > 0) {
      api.current?.ensureIndexVisible(indices[0]!, 'middle');
      setFlashRowIndices(new Set(indices));
      clearTimeout(rowFlashTimer.current);
      rowFlashTimer.current = setTimeout(() => setFlashRowIndices(new Set()), 1600);
    }
  }, [focusTarget?.seq]);
  const onRowClicked = useCallback((event: RowClickedEvent) => {
    if (event.data && typeof event.rowIndex === 'number' && onAddRowNote && !currentMeta.current?.entityKey) {
      const idx = event.rowIndex;
      const rowData = event.data as Record<string, unknown>;
      const multi = !!(event.event as MouseEvent | null)?.shiftKey || !!(event.event as MouseEvent | null)?.metaKey || !!(event.event as MouseEvent | null)?.ctrlKey;
      setPickedIndices(prev => {
        const next = multi ? new Map(prev) : new Map<number, Record<string, unknown>>();
        if (prev.has(idx) && (!multi || prev.size > 1)) {
          if (multi) next.delete(idx);
        } else {
          next.set(idx, rowData);
        }
        return next;
      });
    }
    const target = linkedFigureRef.current?.onSelectFromTable;
    if (!target || !event.data) return;
    target([event.data as Record<string, unknown>]);
  }, [onAddRowNote]);
  const toggleColumnVisible = (name: string) => {
    if (!meta) return;
    setHiddenCols(prev => {
      const next = new Set(prev);
      if (next.has(name)) {
        next.delete(name);
        api.current?.setColumnsVisible([name], true);
      } else {
        if (meta.columns.length - next.size <= 1) return prev;
        next.add(name);
        api.current?.setColumnsVisible([name], false);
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
    requestAnimationFrame(() => {
      api.current?.ensureColumnVisible(name, 'middle');
      measureScroll();
    });
    setFlashCol(name);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashCol(null), 1200);
  };
  const resetColumns = () => {
    if (!meta) return;
    const all = meta.columns.map(c => c.name);
    setHiddenCols(new Set());
    setPinnedCols(null);
    api.current?.setColumnsVisible(all, true);
    api.current?.setColumnsPinned(all, null);
    if (defaultPinned.size) api.current?.setColumnsPinned([...defaultPinned], 'left');
    requestAnimationFrame(() => { fitColumns(); });
  };
  const jumpToRow = (rowNum: number) => {
    const total = meta?.filtered ?? 0;
    if (!total || !api.current) return;
    const idx = Math.max(0, Math.min(total - 1, Math.floor(rowNum) - 1));
    api.current.ensureIndexVisible(idx, 'top');
    setJumpOpen(false);
    requestAnimationFrame(updateRange);
  };

  const overlayByCol = useMemo(() => {
    const map = new Map<string, TableColumnOverlay>();
    for (const o of columnOverlays) map.set(o.column, o);
    return map;
  }, [columnOverlays]);

  const plansByCol = useMemo(() => {
    const map = new Map<string, TablePlannedColumn[]>();
    const cols = (meta?.columns ?? []).map(c => c.name);
    const existing = new Set(cols);
    const fallback = cols[cols.length - 1];
    for (const plan of plannedColumns) {
      if (existing.has(plan.columnName)) continue;
      const target = (plan.afterColumn && existing.has(plan.afterColumn)) ? plan.afterColumn : fallback;
      if (!target) continue;
      const list = map.get(target) ?? [];
      list.push(plan);
      map.set(target, list);
    }
    return map;
  }, [meta?.columns, plannedColumns]);

  const togglePlanCard = useCallback((plan: TablePlannedColumn, rect: DOMRect) => {
    setOpenPlan(curr => curr?.plan.previewId === plan.previewId
      ? null
      : { plan, left: Math.max(12, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1200) - 272, rect.left)), top: rect.bottom + 6 });
  }, []);

  const columnDefs = useMemo<ColDef[]>(() => {
    const cols = meta?.columns ?? [];
    const showNoteGutter = cols.length > 0 && (!!onAddRowNote || rowNoteMarks.length > 0);
    const gutterCol: ColDef[] = showNoteGutter ? [{
      colId: '__rho_notes__',
      headerName: '',
      sortable: false,
      resizable: false,
      suppressMovable: true,
      suppressAutoSize: true,
      suppressSizeToFit: true,
      pinned: 'left',
      width: 28,
      minWidth: 28,
      maxWidth: 30,
      headerClass: 'rho-th rho-th-gutter',
      cellClass: 'rho-col-gutter',
      cellRenderer: (p: { data?: Record<string, unknown>; node?: { rowIndex?: number | null } }) => {
        if (!p.data) return null;
        const ek = currentMeta.current?.entityKey;
        const ent = ek ? String(p.data[ek] ?? '') : '';
        const rowIdx = typeof p.node?.rowIndex === 'number' ? p.node.rowIndex : -1;
        const matches = rowNoteMarksRef.current.filter(m =>
          (ent && m.entities?.includes(ent)) || (rowIdx >= 0 && m.rowIndices?.includes(rowIdx)),
        );
        if (matches.length > 0) {
          const lead = matches[0]!;
          const isOpen = !!activeNoteIdsRef.current?.has(lead.annotationId);
          return (
            <button
              type="button"
              data-sticky-pin="true"
              className={'rho-row-sticky-pin' + (lead.isAgent ? ' agent' : ' human') + (isOpen ? ' active' : '')}
              title={lead.preview || lead.label}
              aria-label={`Open sticky note on ${lead.label}`}
              onMouseDown={e => e.stopPropagation()}
              onPointerDown={e => e.stopPropagation()}
              onClick={e => {
                e.stopPropagation();
                onOpenRowNote?.(lead.annotationId, e.currentTarget.getBoundingClientRect());
              }}
            >
              <StickyMiniIcon />
            </button>
          );
        }
        if (!onAddRowNote) return null;
        return (
          <button
            type="button"
            data-sticky-pin="true"
            className="rho-row-sticky-add"
            title="Stick a note on this row"
            aria-label="Stick a note on this row"
            onMouseDown={e => e.stopPropagation()}
            onPointerDown={e => e.stopPropagation()}
            onClick={e => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              if (ek && ent) {
                onAddRowNote({ entities: [ent], rowSnapshots: [{ index: Math.max(0, rowIdx), values: p.data! }] }, rect);
              } else {
                onAddRowNote({ rowSnapshots: [{ index: Math.max(0, rowIdx), values: p.data! }] }, rect);
              }
            }}
          >
            <StickyMiniIcon plus />
          </button>
        );
      },
    }] : [];

    const realCols = cols.map((c): ColDef => {
      const isKey = c.name === meta?.entityKey;
      const numericLike = isNumericColumn(c, sampleRows.current);
      const ov = overlayByCol.get(c.name);
      const attachedPlans = plansByCol.get(c.name) ?? [];
      const dispForCol = rowDispositions.filter(d => d.filter?.column === c.name);
      return {
        field: c.name, colId: c.name, valueGetter: p => p.data?.[c.name], headerName: c.name, sortable: true,
        hide: hiddenCols.has(c.name),
        pinned: activePinned.has(c.name) ? 'left' : null,
        headerComponent: TableHeaderCell,
        headerComponentParams: {
          colName: c.name,
          overlay: ov,
          attachedPlans,
          canAddNote: !!onAddColumnNote,
          onOpenColumnNote,
          onAddColumnNote,
          onTogglePlan: togglePlanCard,
        },
        headerClass: 'rho-th rho-th-' + (numericLike ? 'number' : c.type)
          + (isKey ? ' rho-th-key' : '')
          + (flashCol === c.name ? ' rho-th-flash' : '')
          + (ov?.locusLabel ? ' rho-th-locus' : '')
          + (ov?.noteCount ? (ov.hasAgentNote ? ' rho-th-has-agent-note' : ' rho-th-has-note') : ''),
        type: numericLike ? 'rightAligned' : undefined,
        ...(isWide ? { initialWidth: estimateColWidth(c, sampleRows.current, density, isKey) } : {}),
        ...(numericLike ? { minWidth: 72, maxWidth: rawPrecision ? 240 : 176 } : { maxWidth: 280 }),
        cellRenderer: (p: { value: unknown; data?: Record<string, unknown> }) => {
          if (p.data === undefined) return <span className="rho-table-skel" aria-hidden="true" />;
          const matchedDisp = dispForCol.find(d => rowMatchesDisposition(p.data!, d, meta?.entityKey));
          const inner = p.value === null || p.value === ''
            ? <Empty />
            : typeof p.value === 'number'
              ? <span className="rho-table-num" title={String(p.value)}>{formatNumericCell(p.value, rawPrecision)}</span>
              : typeof p.value === 'boolean'
                ? <span className="rho-table-bool">{String(p.value)}</span>
                : numericLike
                  ? <span className="rho-table-num" title={String(p.value ?? '')}>{formatNumericCell(p.value, rawPrecision)}</span>
                  : <span className="rho-table-text" title={String(p.value ?? '').length > 24 ? String(p.value ?? '') : undefined}>{String(p.value ?? '')}</span>;
          if (!matchedDisp) return inner;
          return <>{inner}<span className="rho-disp-tag" title={matchedDisp.summary ?? `${matchedDisp.agentName ?? 'Agent'} preview`}>{matchedDisp.badgeLabel}</span></>;
        },
      };
    });

    return [...gutterCol, ...realCols];
  }, [meta?.columns, meta?.entityKey, hiddenCols, activePinned, flashCol, isWide, density, rawPrecision, overlayByCol, plansByCol, rowDispositions, rowNoteMarks.length, !!onAddRowNote, !!onAddColumnNote, onOpenColumnNote, onAddColumnNote, onOpenRowNote, togglePlanCard]);

  const applyFilter = (next: Filter | null) => {
    const saved = clientFilters.get(client) ?? new Map<string, Filter>();
    saved.delete(queryKey);
    if (next && String(next.value ?? '').length <= 1024) saved.set(queryKey, next);
    if (saved.size > 32) saved.delete(saved.keys().next().value!);
    clientFilters.set(client, saved);
    setFailure(''); setFilterFailed(false);
    loadedPages.current.clear(); setFilter(next); filterRef.current = next; api.current?.purgeInfiniteCache();
  };
  const defaultOpFor = (column: Column): Filter['op'] => {
    if (column.type === 'string' && !isNumericColumn(column, sampleRows.current)) return 'contains';
    return 'eq';
  };
  const allowedOpsFor = (column: Column): Filter['op'][] => {
    const numericLike = isNumericColumn(column, sampleRows.current);
    const ops = (Object.keys(opLabel) as Filter['op'][]).filter(op => {
      if (op === 'contains') return column.type === 'string' && !numericLike;
      if (op === 'lt' || op === 'gt') return numericLike;
      return true;
    });
    return ops;
  };
  const submitDraft = () => {
    if (!draft || !meta || !draft.column.toLocaleLowerCase().includes(filterColQuery.trim().toLocaleLowerCase())) return;
    const column = meta.columns.find(c => c.name === draft.column)!;
    if (draft.op === 'isNull') { applyFilter({ column: column.name, op: 'isNull' }); setDraft(null); return; }
    const value = typedValue(column, draft.value, draft.op);
    if (value === undefined) return;
    applyFilter({ column: column.name, op: draft.op, value }); setDraft(null);
  };

  // Track stable keys independently of loaded grid blocks. Cache eviction,
  // sorting and filtering must not publish a different entity selection.
  const onSelection = useCallback((event: RowSelectedEvent) => {
    const key = meta?.entityKey;
    if (!selectable || !key || !meta?.namespace || !resource || !event.node.data || !['checkboxSelected', 'rowClicked', 'spaceKey', 'uiSelectAll'].includes(event.source)) return;
    const id = String(event.node.data[key]);
    if (event.node.isSelected()) entities.current.add(id); else entities.current.delete(id);
    const chosen = [...entities.current]; setSelected(chosen.length);
    selectionConfirmed.current = false;
    const scope = selectionScope ?? { kind: 'shared', id: view.id };
    selectionQueue.current = selectionQueue.current.catch(() => undefined).then(async () => {
      const current = selection.current ?? await client.call('interaction.selection.read', { projectId, scope });
      const input = { projectId, scope, expectedVersion: current.version, changeId: 'tab-' + globalThis.crypto.randomUUID(), selection: chosen.length ? { resource, entities: chosen } : null };
      // Preserve the original transaction when transport loses its response.
      for (let retry = 0; ; retry++) {
        try { const result = await client.call('interaction.selection.set', input); selection.current = { version: result.version }; selectionConfirmed.current = true; setFailure(''); return; }
        catch (error: any) {
          if (error?.error?.kind || error?.kind || retry >= 2) throw error;
        }
      }
    }).catch(() => { selection.current = null; setFailure('The shared selection could not be confirmed. Your picked rows are kept here.'); });
  }, [client, projectId, resource?.id, resource?.version, meta?.entityKey, meta?.namespace, view.id, selectable, selectionScope?.id]);

  if (!resource) return <p className="rho-table-none" data-rho-view-state="empty">This view has no table.</p>;
  const draftColumn = draft && meta ? meta.columns.find(c => c.name === draft.column) ?? meta.columns[0] : undefined;
  const draftOps = draftColumn ? allowedOpsFor(draftColumn) : (['eq', 'isNull'] as Filter['op'][]);
  const draftValid = !!draft && !!draftColumn && draftOps.includes(draft.op) && draft.column.toLocaleLowerCase().includes(filterColQuery.trim().toLocaleLowerCase()) && (draft.op === 'isNull' || typedValue(draftColumn, draft.value, draft.op) !== undefined);
  const draftInvalidHint = draft && draftColumn && draft.op !== 'isNull' && draft.value.trim() !== '' && typedValue(draftColumn, draft.value, draft.op) === undefined
    ? (draft.op === 'lt' || draft.op === 'gt' || draftColumn.type === 'number'
      ? 'Enter a valid number for this condition.'
      : draftColumn.type === 'boolean'
        ? 'Enter true or false.'
        : 'Enter a valid value.')
    : '';
  const openFilter = () => {
    setColsOpen(false); setJumpOpen(false);
    if (draft) { setDraft(null); return; }
    if (!meta?.columns.length) return;
    const pos = computePopPos(filterWrap.current, 300, 'right');
    if (pos) setPopAnchor({ kind: 'filter', ...pos });
    setFilterColQuery('');
    const firstCol = meta.columns[0]!;
    setDraft(filter ? { column: filter.column, op: filter.op, value: filter.value === undefined || filter.value === null ? '' : String(filter.value) }
      : { column: firstCol.name, op: defaultOpFor(firstCol), value: '' });
    requestAnimationFrame(() => filterValueInput.current?.focus());
  };
  const openColumns = () => {
    setDraft(null); setJumpOpen(false);
    setColsOpen(prev => {
      const next = !prev;
      if (next) {
        const pos = computePopPos(colsWrap.current, 308, 'right');
        if (pos) setPopAnchor({ kind: 'cols', ...pos });
        setColQuery(''); requestAnimationFrame(() => colSearchInput.current?.focus());
      }
      return next;
    });
  };
  const openJump = () => {
    setDraft(null); setColsOpen(false);
    setJumpOpen(prev => {
      const next = !prev;
      if (next) {
        const pos = computePopPos(jumpWrap.current, 224, 'left');
        if (pos) setPopAnchor({ kind: 'jump', ...pos });
        setJumpDraft(String(viewRange?.from ?? 1)); requestAnimationFrame(() => { jumpInput.current?.focus(); jumpInput.current?.select(); });
      }
      return next;
    });
  };
  const colsCount = meta?.columns.length ?? 0;
  const visibleColsCount = colsCount - hiddenCols.size;
  const hasColCustomization = hiddenCols.size > 0 || pinnedCols !== null;
  const colWords = colQuery.trim().toLocaleLowerCase();
  const matchingCols = (meta?.columns ?? []).filter(c => !colWords || c.name.toLocaleLowerCase().includes(colWords));
  const filterColWords = filterColQuery.trim().toLocaleLowerCase();
  const filterCols = (() => {
    const list = (meta?.columns ?? []).filter(c => !filterColWords || c.name.toLocaleLowerCase().includes(filterColWords));

    return list;
  })();
  const isolateMatchingCols = () => {
    if (!meta || !matchingCols.length) return;
    const keep = new Set([...activePinned, ...matchingCols.map(c => c.name)]);
    const nextHidden = new Set(meta.columns.map(c => c.name).filter(name => !keep.has(name)));
    setHiddenCols(nextHidden);
    api.current?.setColumnsVisible([...keep], true);
    if (nextHidden.size) api.current?.setColumnsVisible([...nextHidden], false);
    requestAnimationFrame(measureScroll);
  };
  const canJumpRows = !!meta && meta.filtered > pageRows;
  const colLabel = hiddenCols.size > 0 ? `${visibleColsCount}/${colsCount} cols` : `${colsCount} ${colsCount === 1 ? 'col' : 'cols'}`;
  const countBody = meta ? (filterFailed && filter
    ? <>Filter failed · {colLabel}</>
    : filter
      ? <><strong>{meta.filtered.toLocaleString()}</strong> of {meta.total.toLocaleString()} rows · {colLabel}</>
      : viewRange && viewRange.from > 1
        ? <>Rows <strong>{viewRange.from.toLocaleString()}–{viewRange.to.toLocaleString()}</strong> of {meta.total.toLocaleString()} · {colLabel}</>
        : <><strong>{meta.total.toLocaleString()}</strong> {meta.total === 1 ? 'row' : 'rows'} · {colLabel}</>)
    : 'Reading rows…';
  const metaControls = <div className="rho-table-meta" data-toolbar-lead="">
    {/* A table without a row key says so where its rows are counted, not as a standing sentence. */}
    {canJumpRows ? <div ref={jumpWrap} className="rho-table-jump-wrap">
      <button type="button" className="rho-table-count-btn" aria-haspopup="dialog" aria-expanded={jumpOpen}
        title={(meta && !meta.entityKey && selectable ? 'This table has no row key, so its rows cannot be selected. ' : '') + 'Click to jump to a row'}
        onClick={openJump}>{countBody}<span className="rho-table-count-caret" aria-hidden="true">▾</span></button>
      {jumpOpen && meta && typeof document !== 'undefined' && createPortal(<form className="rho-table-jump-pop" role="dialog" aria-label="Go to row" style={popAnchor?.kind === 'jump' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined} onSubmit={e => { e.preventDefault(); const n = Number(jumpDraft); if (Number.isFinite(n) && n >= 1) jumpToRow(n); }}>
        <div className="rho-table-filter-head"><span>Go to row</span><small>1 – {meta.filtered.toLocaleString()}</small></div>
        <div className="rho-table-jump-row">
          <input ref={jumpInput} type="number" min={1} max={meta.filtered} aria-label="Row number" value={jumpDraft} onChange={e => setJumpDraft(e.target.value)} />
          <button className="rho-table-btn primary" type="submit">Go</button>
        </div>
        <div className="rho-table-jump-quick">
          <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(1)}>First row</button>
          <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(meta.filtered)}>Last row</button>
        </div>
      </form>, document.body)}
    </div>
      : <span className="rho-table-count" title={meta && !meta.entityKey && selectable ? 'This table has no row key, so its rows cannot be selected.' : undefined}>{countBody}</span>}
    {selected > 0 && <span className="rho-table-sel">{selected} selected</span>}
    {!meta?.entityKey && pickedIndices.size > 0 && <span className="rho-table-sel">{pickedIndices.size} {pickedIndices.size === 1 ? 'row' : 'rows'} picked</span>}
    {selected > 0 && requestFeedback && <button className="rho-table-btn" onClick={() => { void selectionQueue.current.then(() => { if (selectionConfirmed.current) requestFeedback(); else setFailure('Confirm the selected rows before asking the Agent.'); }); }}>Ask Agent</button>}
    {linkedFigure && linkedMatchCount > 0 && <span className={'rho-table-link-pill' + (linkedFigure.isAgent ? ' agent' : '')} title={`Matched from ${linkedFigure.label}`}>
      <span>{linkedMatchCount} from {linkedFigure.label}</span>
      {linkedFigure.onClear && <button type="button" className="rho-table-chip-clear" aria-label="Clear figure selection" onClick={linkedFigure.onClear}>×</button>}
    </span>}
    {filter && <span className="rho-table-chip">
      <span className="rho-table-chip-text">{filter.column} {opLabel[filter.op]}{filter.op !== 'isNull' && ' ' + String(filter.value)}</span>
      <button className="rho-table-chip-clear" aria-label="Remove filter" title="Remove filter" onClick={() => applyFilter(null)}>×</button>
    </span>}
  </div>;
  const actionControls = <div className="rho-table-actions">
    {meta && colsCount > 1 && <div ref={colsWrap} className="rho-table-cols-wrap">
      <button type="button" className={'rho-table-btn' + (colsOpen || hiddenCols.size > 0 ? ' active' : '')} aria-haspopup="dialog" aria-expanded={colsOpen} title="Find, pin, show or hide columns" onClick={openColumns}>
        <ColumnsIcon /><span>{hiddenCols.size > 0 ? `Cols ${visibleColsCount}/${colsCount}` : 'Columns'}</span>
      </button>
      {colsOpen && typeof document !== 'undefined' && createPortal(<div className="rho-table-cols-pop" role="dialog" aria-label="Columns" style={popAnchor?.kind === 'cols' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined}>
        <div className="rho-table-cols-head">
          <span>Columns ({visibleColsCount}/{colsCount})</span>
          <div className="rho-table-cols-head-actions">
            {colWords && matchingCols.length > 0 && matchingCols.length < colsCount && <button type="button" className="rho-table-cols-link" title="Hide all columns except these matches and pinned columns" onClick={isolateMatchingCols}>Only these</button>}
            {hiddenCols.size > 0 && <button type="button" className="rho-table-cols-link" onClick={() => { setHiddenCols(new Set()); api.current?.setColumnsVisible(meta.columns.map(c => c.name), true); requestAnimationFrame(measureScroll); }}>Show all</button>}
            {hasColCustomization && <button type="button" className="rho-table-cols-link" onClick={resetColumns}>Reset</button>}
          </div>
        </div>
        <input ref={colSearchInput} className="rho-table-cols-search" type="search" aria-label="Find column" placeholder="Find column to jump or pin…" value={colQuery} onChange={e => setColQuery(e.target.value)} />
        <div className="rho-table-cols-list">
          {matchingCols.length > 0 ? matchingCols.map(c => {
            const visible = !hiddenCols.has(c.name), pinned = activePinned.has(c.name);
            return <div key={c.name} className="rho-table-col-row">
              <input type="checkbox" aria-label={'Show ' + c.name} checked={visible} disabled={visible && visibleColsCount <= 1} onChange={() => toggleColumnVisible(c.name)} />
              <button type="button" className={'rho-table-col-jump' + (visible ? '' : ' hidden')} title={'Jump to ' + c.name} onClick={() => jumpToColumn(c.name)}>
                <span>{c.name}</span>
                {c.type !== 'string' && <span className="rho-table-col-badge">{c.type === 'number' ? '#' : 'T/F'}</span>}
              </button>
              <button type="button" className={'rho-table-col-pin' + (pinned ? ' on' : '')} aria-pressed={pinned} aria-label={(pinned ? 'Unpin ' : 'Pin ') + c.name} title={pinned ? 'Unpin from left' : 'Pin to left'} onClick={() => toggleColumnPin(c.name)}><PinIcon /></button>
              {onAddColumnNote && (() => {
                const ov = overlayByCol.get(c.name);
                return <button
                  type="button"
                  className={'rho-table-col-note-btn' + (ov?.noteCount ? (ov.hasAgentNote ? ' agent-note' : ' has-note') : '')}
                  title={ov?.noteCount ? `Open note on ${c.name}` : `Pin a sticky note on column ${c.name}`}
                  onClick={() => {
                    setColsOpen(false);
                    if (ov?.noteCount && onOpenColumnNote) onOpenColumnNote(c.name);
                    else onAddColumnNote(c.name);
                  }}
                >{ov?.noteCount ? `Note (${ov.noteCount})` : '+Note'}</button>;
              })()}
            </div>;
          }) : <p className="rho-table-cols-empty">No columns match “{colQuery.trim()}”.</p>}
        </div>
      </div>, document.body)}
    </div>}
    {meta && colsCount > 0 && <div ref={filterWrap} className="rho-table-filter-wrap">
      <button type="button" className={'rho-table-btn' + (draft || filter ? ' active' : '')} aria-haspopup="dialog" aria-expanded={!!draft} onClick={openFilter}><FilterIcon /><span>Filter</span></button>
      {draft && draftColumn && typeof document !== 'undefined' && createPortal(<form className="rho-table-filter-pop" role="dialog" aria-label="Filter rows" style={popAnchor?.kind === 'filter' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined} onSubmit={e => { e.preventDefault(); submitDraft(); }}>
        <div className="rho-table-filter-head"><span>Filter rows</span></div>
        <label className="rho-table-filter-field">
          <span>Column</span>
          {colsCount > 16 && <input className="rho-table-cols-search" type="search" aria-label="Search filter columns" placeholder="Filter column list…" value={filterColQuery} onChange={e => {
            const query = e.target.value.trim().toLocaleLowerCase();
            setFilterColQuery(e.target.value);
            const matches = query ? meta.columns.filter(c => c.name.toLocaleLowerCase().includes(query)) : [];
            const match = matches.find(c => c.name.toLocaleLowerCase() === query) ?? (matches.length === 1 ? matches[0] : undefined);
            if (match && draft.column !== match.name) setDraft({ column: match.name, op: defaultOpFor(match), value: '' });
          }} />}
          <select aria-label="Column" value={filterCols.some(c => c.name === draft.column) ? draft.column : ''} onChange={e => {
            const nextCol = meta.columns.find(c => c.name === e.target.value);
            setDraft({ ...draft, column: e.target.value, op: nextCol ? defaultOpFor(nextCol) : 'eq', value: '' });
          }}>
            {!filterCols.some(c => c.name === draft.column) && <option value="" disabled>{filterCols.length ? 'Choose a matching column' : 'No matching column'}</option>}
            {filterCols.map(c => <option key={c.name} value={c.name}>{c.type === 'string' ? c.name : `${c.name} (${c.type})`}</option>)}
          </select>
        </label>
        <label className="rho-table-filter-field">
          <span>Condition</span>
          <select aria-label="Condition" value={draft.op} onChange={e => setDraft({ ...draft, op: e.target.value as Filter['op'] })}>
            {draftOps.map(op => <option key={op} value={op}>{opLabel[op]}</option>)}
          </select>
        </label>
        {draft.op !== 'isNull' && <label className="rho-table-filter-field">
          <span>Value</span>
          <input ref={filterValueInput} aria-label="Value" aria-invalid={!!draftInvalidHint} placeholder={draft.op === 'lt' || draft.op === 'gt' || draftColumn.type === 'number' ? 'e.g. 25' : draftColumn.type === 'boolean' ? 'true or false' : 'Enter value…'} value={draft.value} onChange={e => setDraft({ ...draft, value: e.target.value })} />
        </label>}
        {draftInvalidHint && <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'var(--color-failed, #b13f38)' }}>{draftInvalidHint}</p>}
        <div className="rho-table-filter-foot">
          <button className="rho-table-btn quiet" type="button" onClick={() => setDraft(null)}>Cancel</button>
          <button className="rho-table-btn primary" type="submit" disabled={!draftValid}>Apply</button>
        </div>
      </form>, document.body)}
    </div>}
    {meta?.columns.some(c => isNumericColumn(c, sampleRows.current)) && (
      <button
        type="button"
        className={'rho-table-btn rho-table-precision-btn' + (rawPrecision ? ' active' : '')}
        aria-pressed={rawPrecision}
        title={rawPrecision ? 'Showing full raw numbers (click for compact precision)' : 'Showing compact numbers (click for full raw precision)'}
        onClick={() => setRawPrecision(v => !v)}
      >
        <code style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 11, fontWeight: 600 }}>{rawPrecision ? 'Raw' : '.00'}</code>
      </button>
    )}
    <button type="button" className="rho-table-btn rho-table-density-btn" aria-pressed={density === 'comfortable'} title={density === 'compact' ? 'Row spacing: Compact (click for Cozy)' : 'Row spacing: Cozy (click for Compact)'} onClick={() => chooseDensity(density === 'compact' ? 'comfortable' : 'compact')}>
      <DensityIcon /><span>{density === 'compact' ? 'Compact' : 'Cozy'}</span>
    </button>
  </div>;
  const triggerSelectionNote = (anchorRect?: DOMRect) => {
    if (!onAddRowNote) return;
    if (meta?.entityKey && entities.current.size > 0) {
      const pickedEnts = [...entities.current];
      const snaps: Array<{ index: number; values: Record<string, unknown> }> = [];
      for (const [idx, row] of loadedRowsMap.current.entries()) {
        if (pickedEnts.includes(String(row[meta.entityKey!] ?? ''))) snaps.push({ index: idx, values: row });
      }
      onAddRowNote({ entities: pickedEnts, rowSnapshots: snaps }, anchorRect);
    } else if (pickedIndices.size > 0) {
      const snaps = [...pickedIndices.entries()].sort((a, b) => a[0] - b[0]).map(([index, values]) => ({ index, values }));
      onAddRowNote({ rowSnapshots: snaps }, anchorRect);
    }
  };
  const clearPickedRows = () => {
    if (meta?.entityKey && entities.current.size > 0) {
      entities.current.clear();
      setSelected(0);
      api.current?.forEachNode(node => { if (node.isSelected()) node.setSelected(false); });
      if (selectable && meta.namespace && resource) {
        const scope = selectionScope ?? { kind: 'shared', id: view.id };
        selectionQueue.current = selectionQueue.current.catch(() => undefined).then(async () => {
          const current = selection.current ?? await client.call('interaction.selection.read', { projectId, scope });
          const result = await client.call('interaction.selection.set', {
            projectId, scope, expectedVersion: current.version, changeId: 'tab-' + globalThis.crypto.randomUUID(), selection: null,
          });
          selection.current = { version: result.version };
        }).catch(() => { selection.current = null; });
      }
    }
    if (pickedIndices.size > 0) setPickedIndices(new Map());
  };
  const handleStageContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onAddRowNote && !onAddColumnNote) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const cellEl = target.closest<HTMLElement>('.ag-cell[col-id], .ag-header-cell[col-id]');
    const rowEl = target.closest<HTMLElement>('.ag-row[row-index]');
    const rawCol = cellEl?.getAttribute('col-id') ?? undefined;
    const column = rawCol && meta?.columns.some(c => c.name === rawCol) ? rawCol : undefined;
    const rowIndex = rowEl ? Number(rowEl.getAttribute('row-index')) : undefined;
    const rowData = (typeof rowIndex === 'number' && Number.isFinite(rowIndex))
      ? (api.current?.getDisplayedRowAtIndex(rowIndex)?.data as Record<string, unknown> | undefined) ?? loadedRowsMap.current.get(rowIndex)
      : undefined;
    if (!column && !rowData) return;
    e.preventDefault();
    const firstCol = meta?.entityKey ?? meta?.columns[0]?.name;
    const rowLabel = rowData
      ? (firstCol && rowData[firstCol] !== undefined && rowData[firstCol] !== null ? String(rowData[firstCol]) : `Row ${(rowIndex ?? 0) + 1}`)
      : undefined;
    setCtxMenu({ x: e.clientX, y: e.clientY, column, rowIndex, rowData, rowLabel });
  };
  const minimapTicks = useMemo(() => {
    const total = meta?.filtered ?? 0;
    if (!total) return [];
    const ticks: Array<{ key: string; topPct: number; kind: 'note' | 'note-agent' | 'disp'; title: string; rowIndex: number; annotationId?: string }> = [];
    for (const mark of rowNoteMarks) {
      for (const idx of (mark.rowIndices ?? []).slice(0, 6)) {
        ticks.push({ key: `n:${mark.annotationId}:${idx}`, topPct: Math.min(98, Math.max(1, (idx / Math.max(1, total - 1)) * 100)), kind: mark.isAgent ? 'note-agent' : 'note', title: mark.label, rowIndex: idx, annotationId: mark.annotationId });
      }
    }
    if (rowDispositions.length) {
      let dispTicks = 0;
      for (const [idx, row] of loadedRowsMap.current.entries()) {
        if (dispTicks >= 32) break;
        const d = rowDispositions.find(x => rowMatchesDisposition(row, x, meta?.entityKey));
        if (d) {
          ticks.push({ key: `d:${d.previewId}:${idx}`, topPct: Math.min(98, Math.max(1, (idx / Math.max(1, total - 1)) * 100)), kind: 'disp', title: `${d.badgeLabel} (row ${idx + 1})`, rowIndex: idx });
          dispTicks++;
        }
      }
    }
    return ticks;
  }, [meta?.filtered, meta?.entityKey, rowNoteMarks, rowDispositions]);
  const dispSummary = useMemo(() => {
    if (!rowDispositions.length) return null;
    const explicit = rowDispositions.map(d => d.summary).filter(Boolean).join(' · ');
    if (explicit) return explicit;
    let matched = 0;
    for (const row of loadedRowsMap.current.values()) {
      if (rowDispositions.some(d => rowMatchesDisposition(row, d, meta?.entityKey))) matched++;
    }
    return `${rowDispositions[0]!.agentName ?? 'Agent'} marked ${matched} loaded ${matched === 1 ? 'row' : 'rows'} (${rowDispositions[0]!.badgeLabel}) · preview only`;
  }, [rowDispositions, meta?.entityKey, meta?.filtered]);
  const pickedCount = meta?.entityKey ? selected : pickedIndices.size;
  return <div ref={root} className={'rho-table' + (pickedCount > 0 ? ' has-selection' : '')} data-rho-view-state={!meta && !failure ? 'loading' : failure && !meta ? 'error' : 'ready'}>
    {headerTarget ? (active ? createPortal(<>{metaControls}{actionControls}</>, headerTarget, 'table-bar-' + view.id) : null) : <div className="rho-table-bar" role="toolbar" aria-label="Table">
      {metaControls}
      {actionControls}
    </div>}
    {failure && <div role="alert" className="rho-table-alert">
      <span>{failure}</span>
      {filter && <button type="button" className="rho-table-btn" onClick={() => openFilter()}>Edit filter</button>}
      {filter && <button type="button" className="rho-table-btn primary" onClick={() => applyFilter(null)}>Remove filter</button>}
      {!filter && <button type="button" className="rho-table-btn" onClick={() => { setAttempt(n => n + 1); api.current?.purgeInfiniteCache(); }}>Try again</button>}
    </div>}
    {observationFailure && <div role="status" className="rho-table-status">{observationFailure}</div>}
    <div className={'rho-table-stage' + (more ? ' has-more' : '') + (scrolledLeft && activePinned.size > 0 ? ' has-left-scroll' : '')} onContextMenu={handleStageContextMenu}>
      {meta && <AgGridReact theme={themes[density]} rowModelType="infinite" datasource={datasource} cacheBlockSize={pageRows} maxBlocksInCache={8} blockLoadDebounceMillis={60} suppressMultiSort maxConcurrentDatasourceRequests={1} columnDefs={columnDefs}
        overlayNoRowsTemplate={filterFailed ? '<span class="rho-table-empty">Filter could not be applied. Edit or remove the filter above.</span>' : filter ? '<span class="rho-table-empty">No matching rows.</span>' : '<span class="rho-table-empty">No rows.</span>'}
        // Columns take their contents' width, headers included, so a number is never cut to
        // an ellipsis that hides its exponent; wide tables virtualize horizontally and pre-size from a sample.
        defaultColDef={{ resizable: true, minWidth: 64 }} suppressColumnVirtualisation={!isWide}
        selectionColumnDef={{
          pinned: 'left',
          width: 28,
          minWidth: 28,
          maxWidth: 30,
          resizable: false,
          sortable: false,
          suppressMovable: true,
          suppressAutoSize: true,
          suppressSizeToFit: true,
          headerClass: 'rho-th rho-th-check',
          cellClass: 'rho-col-check',
        }}
        onFirstDataRendered={fitColumns}
        getRowId={meta?.entityKey && meta.namespace ? p => meta.namespace + ':' + String(p.data[meta.entityKey!]) : undefined}
        getRowClass={p => {
          const classes: string[] = [];
          const row = p.data as Record<string, unknown> | undefined;
          if (row) {
            if (figureMatcherRef.current?.test(row)) classes.push(linkedFigureRef.current?.isAgent ? 'rho-row-fig-agent' : 'rho-row-fig-linked');
            const disp = rowDispositionsRef.current.find(d => rowMatchesDisposition(row, d, currentMeta.current?.entityKey));
            if (disp) classes.push(disp.mode === 'exclude' ? 'rho-row-exclude' : 'rho-row-highlight');
            const ek = currentMeta.current?.entityKey;
            const ent = ek ? String(row[ek] ?? '') : '';
            const noteMark = rowNoteMarksRef.current.find(m => (ent && m.entities?.includes(ent)) || (typeof p.rowIndex === 'number' && m.rowIndices?.includes(p.rowIndex)));
            if (noteMark && activeNoteIdsRef.current?.has(noteMark.annotationId)) {
              classes.push(noteMark.isAgent ? 'rho-row-note-open-agent' : 'rho-row-note-open');
            }
            if (!ek && typeof p.rowIndex === 'number' && pickedIndicesRef.current.has(p.rowIndex)) classes.push('rho-row-picked');
            if (typeof p.rowIndex === 'number' && flashRowIndicesRef.current.has(p.rowIndex)) classes.push('rho-row-flash');
          }
          return classes.length ? classes.join(' ') : undefined;
        }}
        rowSelection={meta?.entityKey && meta.namespace && selectable ? { mode: 'multiRow', checkboxes: true, headerCheckbox: false, enableClickSelection: false } : undefined}
        onModelUpdated={e => { if (meta.entityKey) e.api.forEachNode(node => { if (node.data) { const on = entities.current.has(String(node.data[meta.entityKey!])); if (node.isSelected() !== on) node.setSelected(on); } }); refreshFigureMatch(false); updateRange(); schedule.current(); }}
        onViewportChanged={() => { updateRange(); schedule.current(); }}
        onBodyScroll={e => { schedule.current(); if (e.direction === 'horizontal') measureScroll(); else updateRange(); }}
        onSortChanged={() => { loadedPages.current.clear(); schedule.current(); }}
        onColumnResized={e => { if (e.source === 'uiColumnResized') userResized.current = true; measureScroll(); schedule.current(); }}
        onRowClicked={onRowClicked}
        onRowSelected={onSelection}
        onGridReady={e => { api.current = e.api; }} />}
      {onAddRowNote && pickedCount > 0 && (
        <div className="rho-table-sel-float" role="toolbar" aria-label="Selected rows actions">
          <span>{pickedCount} {pickedCount === 1 ? 'row' : 'rows'} selected</span>
          <button
            type="button"
            data-sticky-pin="true"
            className="rho-table-sel-stick-btn"
            onClick={e => triggerSelectionNote(e.currentTarget.getBoundingClientRect())}
          >
            <StickyMiniIcon plus />
            <span>Stick note</span>
          </button>
          <button type="button" className="rho-table-sel-clear" aria-label="Clear selection" title="Clear selection" onClick={clearPickedRows}>×</button>
        </div>
      )}
      {minimapTicks.length > 0 && (
        <div className="rho-table-minimap" aria-label="Row markers">
          {minimapTicks.map(t => (
            <button
              key={t.key}
              type="button"
              data-sticky-pin="true"
              className={'rho-table-minimap-tick ' + t.kind}
              style={{ top: t.topPct + '%' }}
              title={t.title}
              onClick={e => {
                api.current?.ensureIndexVisible(t.rowIndex, 'middle');
                if (t.annotationId && onOpenRowNote) onOpenRowNote(t.annotationId, e.currentTarget.getBoundingClientRect());
              }}
            />
          ))}
        </div>
      )}
    </div>
    {openPlan && typeof document !== 'undefined' && createPortal(
      <div className="rho-plan-pop" style={{ left: openPlan.left, top: openPlan.top }} role="dialog" aria-label="Planned column preview">
        <div className="rho-plan-pop-head">
          <span>✦ {openPlan.plan.agentName ?? 'Agent'} · Planned next</span>
          <button type="button" className="rho-table-chip-clear" aria-label="Close" onClick={() => setOpenPlan(null)}>×</button>
        </div>
        <strong className="rho-plan-pop-title">{openPlan.plan.headerLabel}</strong>
        <p className="rho-plan-pop-desc">{openPlan.plan.description ?? 'Declared preview column — not yet computed.'}</p>
        {onClearPreview && (
          <div className="rho-plan-pop-foot">
            <button type="button" className="rho-table-cols-link" onClick={() => { onClearPreview(openPlan.plan.previewId); setOpenPlan(null); }}>
              Dismiss preview
            </button>
          </div>
        )}
      </div>,
      document.body,
    )}
    {ctxMenu && typeof document !== 'undefined' && createPortal(
      <div className="rho-table-ctx-menu" style={{ left: Math.min(window.innerWidth - 220, ctxMenu.x), top: Math.min(window.innerHeight - 130, ctxMenu.y) }} role="menu">
        {onAddRowNote && ctxMenu.rowData && (
          <button
            type="button"
            role="menuitem"
            data-sticky-pin="true"
            className="rho-table-ctx-item"
            onClick={() => {
              const rect = new DOMRect(ctxMenu.x, ctxMenu.y, 4, 4);
              const ek = meta?.entityKey;
              const ent = ek && ctxMenu.rowData ? String(ctxMenu.rowData[ek] ?? '') : '';
              if (ek && ent) {
                onAddRowNote({ entities: [ent], rowSnapshots: [{ index: Math.max(0, ctxMenu.rowIndex ?? 0), values: ctxMenu.rowData! }] }, rect);
              } else {
                onAddRowNote({ rowSnapshots: [{ index: Math.max(0, ctxMenu.rowIndex ?? 0), values: ctxMenu.rowData! }] }, rect);
              }
              setCtxMenu(null);
            }}
          >
            <StickyMiniIcon plus />
            <span>Stick note on {ctxMenu.rowLabel}</span>
          </button>
        )}
        {onAddRowNote && pickedCount > 1 && (
          <button
            type="button"
            role="menuitem"
            data-sticky-pin="true"
            className="rho-table-ctx-item"
            onClick={() => {
              const rect = new DOMRect(ctxMenu.x, ctxMenu.y, 4, 4);
              triggerSelectionNote(rect);
              setCtxMenu(null);
            }}
          >
            <StickyMiniIcon plus />
            <span>Stick note on {pickedCount} selected rows</span>
          </button>
        )}
        {onAddColumnNote && ctxMenu.column && (
          <button
            type="button"
            role="menuitem"
            data-sticky-pin="true"
            className="rho-table-ctx-item"
            onClick={() => {
              const rect = new DOMRect(ctxMenu.x, ctxMenu.y, 4, 4);
              onAddColumnNote(ctxMenu.column!, rect);
              setCtxMenu(null);
            }}
          >
            <StickyMiniIcon plus />
            <span>Stick note on column {ctxMenu.column}</span>
          </button>
        )}
      </div>,
      document.body,
    )}
    {(locusSummary || dispSummary) && (
      <footer className="rho-table-foot" role="status">
        <span>{meta ? `${meta.total.toLocaleString()} ${meta.total === 1 ? 'row' : 'rows'}` : ''}</span>
        <span className="rho-table-foot-accent" title={[locusSummary, dispSummary].filter(Boolean).join(' · ')}>{[locusSummary, dispSummary].filter(Boolean).join(' · ')}</span>
      </footer>
    )}
  </div>;
}

export const tableEntry = {
  component: 'rho.table', componentVersion: '0.2.0', owner: 'rho-plugins.table', package: '@rho-workspace/plugin-tables',
  bindings: { data: 'resource' as const },
  requiredOperations: ['data.page'],
  selection: ['table-entities' as const],
  View: TableView,
};

export { TableCardBody, tableForms, type TableCardProps } from './ui-card.js';

export { TableComparison } from './ui-compare.js';

export { FigureTableView, type FigureTableViewProps, type FigureTableRow } from './ui-figure.js';
