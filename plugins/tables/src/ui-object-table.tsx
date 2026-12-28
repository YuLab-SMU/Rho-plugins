import { uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
// Interactive AG Grid table view for live R / Python session objects (data.frame, matrix,
// tibble, DataFrame, etc.). Shares Rho TableView's exact grid theme, density, precision toggle,
// column chooser (with live column summaries), server-side filtering, infinite virtual scrolling,
// row-jump navigation, right-click copy/filter menu, and quick Notebook plot staging.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ColDef, GridApi, IDatasource, IHeaderParams } from 'ag-grid-community';
import { cellSpan, TableGrid, useGridSizing, useGridViewport } from './ui-grid.js';
import { formatCell } from './ui-card-model.js';
import { ensureTableStyles } from './ui-styles.js';
import { defaultColDef, estimateColWidth, opLabel, pageRows, readDensity, subscribeDensity, themes, typedValue, writeDensity, type Density, type TableColumn, type TableFilter } from './ui-shared.js';

export interface ObjectTableColumnMeta {
  name: string;
  type: string;
  numeric: boolean;
  missing: number;
  summary: string;
  values: string[];
}

export interface ObjectTableFilter {
  column: number;
  op: 'eq' | 'contains' | 'lt' | 'gt' | 'isNull';
  value?: string | number | boolean | null;
}

export interface ObjectTableSort {
  column: number;
  descending: boolean;
}

export interface ObjectTablePage {
  rows: number;
  filtered?: number;
  columnsTotal: number;
  offset: number;
  rowLabels: string[];
  columns: ObjectTableColumnMeta[];
  sort?: ObjectTableSort | null;
  sortRefused?: string | null;
  filter?: ObjectTableFilter | null;
  filterRefused?: string | null;
}

export interface ObjectTableViewProps {
  viewId?: string;
  active?: boolean;
  language: 'r' | 'python';
  name: string;
  expression: string;
  type: string;
  size: string;
  path: number[];
  trail: { index: number; name: string }[];
  afterCell: number;
  readAt: string;
  missingSummary?: string;
  initialTable: ObjectTablePage;
  revision: string;
  readPage: (req: {
    offset: number;
    limit: number;
    sort: ObjectTableSort | null;
    filter: ObjectTableFilter | null;
  }) => Promise<ObjectTablePage | null>;
  toolbar?: (controls: ReactNode) => ReactNode;
  onTrail?: (nextPath: number[]) => void;
  onUse?: (expression: string) => void;
  stale?: boolean;
}

const FilterIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>;
const ColumnsIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></svg>;
const PinIcon = () => <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z" /></svg>;
const DensityIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>;
const PlotIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M4 19V5M4 19h16" /><circle cx="9" cy="14" r="1.4" fill="currentColor" stroke="none" /><circle cx="13" cy="10" r="1.4" fill="currentColor" stroke="none" /><circle cx="17.5" cy="7.5" r="1.4" fill="currentColor" stroke="none" /></svg>;
const CodeIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="m8 9-4 3 4 3M16 9l4 3-4 3" /></svg>;

const ROW_COL_ID = '__rho_row__';
const wideThreshold = 24;
const autoPinThreshold = 10;

interface DisplayCol {
  colId: string;
  index: number;
  name: string;
  tableType: 'string' | 'number' | 'boolean';
  rawType: string;
  numeric: boolean;
  missing: number;
  summary: string;
  isRowLabel: boolean;
}

function isBoolType(rawType: string): boolean {
  return /^(logical|bool|boolean)$/i.test(rawType.trim());
}

function isMissingText(raw: string): boolean {
  const t = raw.trim();
  return t === '' || t === 'NA' || t === 'NaN' || t === 'None' || t === '<NA>';
}

function isPotentiallyRoundedFloat(raw: string): boolean {
  const t = raw.trim();
  const n = Number(t);
  if (!Number.isFinite(n) || Number.isInteger(n)) return false;
  return /\.\d{5,}/.test(t) || /[eE][+-]?\d+$/.test(t);
}

// Compact 4-significant-digit formatting for numeric cells from R/Python sessions (including
// R's fixed 6-decimal format like "1.000000" / "0.948890"), preserving full raw values in
// tooltips and in Raw precision mode.
function formatObjectNumeric(raw: string, rawPrecision: boolean): string {
  if (rawPrecision) return raw;
  const trimmed = raw.trim();
  if (!trimmed || /^(na|nan|null|inf|-inf|none|<na>)$/i.test(trimmed)) return raw;
  if (/^0\d+$/.test(trimmed)) return raw;
  if (/^-?\d+\.\d{5,}$/.test(trimmed) || /^-?\d+\.\d*0{3,}$/.test(trimmed) || /^-?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return formatCell(parsed);
  }
  return raw;
}

function hasNamedRowLabels(table: ObjectTablePage): boolean {
  if (!table.rowLabels.length) return false;
  return table.rowLabels.some((label, i) => label !== String(table.offset + i + 1) && label !== String(table.offset + i));
}

function pageToRows(table: ObjectTablePage): Record<string, string>[] {
  const count = table.rowLabels.length;
  const rows: Record<string, string>[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const row: Record<string, string> = { [ROW_COL_ID]: table.rowLabels[i] ?? String(table.offset + i + 1) };
    for (let j = 0; j < table.columns.length; j++) {
      row['col:' + j] = table.columns[j]?.values[i] ?? '';
    }
    rows[i] = row;
  }
  return rows;
}

function quoteR(text: string): string {
  return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function quotePy(text: string): string {
  return JSON.stringify(text);
}

function columnExpression(language: 'r' | 'python', expr: string, objectType: string, col: DisplayCol): string {
  if (col.isRowLabel) {
    return language === 'r' ? `rownames(${expr})` : `${expr}.index`;
  }
  if (language === 'r') {
    if (objectType === 'matrix') return `${expr}[, ${quoteR(col.name)}]`;
    return /^[A-Za-z.][A-Za-z0-9._]*$/.test(col.name) ? `${expr}$${col.name}` : `${expr}[[${quoteR(col.name)}]]`;
  }
  return `${expr}[${quotePy(col.name)}]`;
}

function plotSnippet(language: 'r' | 'python', expr: string, objectType: string, mode: 'scatter' | 'heatmap' | 'dist', xCol: string, yCol: string): string {
  const isMatrix = objectType === 'matrix';
  if (language === 'r') {
    if (mode === 'heatmap') {
      return `heatmap(as.matrix(${expr}), scale = "none", margins = c(7, 7))`;
    }
    const xExpr = isMatrix ? `${expr}[, ${quoteR(xCol)}]` : `${expr}[[${quoteR(xCol)}]]`;
    if (mode === 'dist') {
      return `hist(${xExpr}, main = ${quoteR(xCol)}, xlab = ${quoteR(xCol)}, col = "#1e6b52", border = "white")`;
    }
    const yExpr = isMatrix ? `${expr}[, ${quoteR(yCol)}]` : `${expr}[[${quoteR(yCol)}]]`;
    return `plot(${xExpr}, ${yExpr}, xlab = ${quoteR(xCol)}, ylab = ${quoteR(yCol)}, pch = 19, col = "#1e6b5299")`;
  }
  if (mode === 'heatmap') {
    return `import matplotlib.pyplot as plt\nplt.imshow(${expr}.select_dtypes("number"), aspect="auto")\nplt.colorbar()\nplt.tight_layout()\nplt.show()`;
  }
  if (mode === 'dist') {
    return `${expr}[${quotePy(xCol)}].plot.hist(bins=30, title=${quotePy(xCol)})`;
  }
  return `${expr}.plot.scatter(x=${quotePy(xCol)}, y=${quotePy(yCol)})`;
}

interface ObjectHeaderParams extends IHeaderParams {
  colName: string;
  colTitle: string;
}

class ObjectHeaderCell {
  private readonly gui = document.createElement('div');
  private removeSortListener?: () => void;
  getGui() { return this.gui; }

  init(params: ObjectHeaderParams) {
    const { column, enableSorting, progressSort, colName, colTitle } = params;
    const row = this.gui;
    row.className = 'rho-th-inner';
    row.title = colTitle;
    row.onclick = e => {
      if (enableSorting && !(e.target as HTMLElement).closest('button')) progressSort(false);
    };
    const name = cellSpan('ag-header-cell-text', colName);
    row.append(name);
    const arrow = cellSpan('rho-th-sort');
    arrow.setAttribute('aria-hidden', 'true');
    const sync = () => {
      const sort = column.getSort();
      if (!sort) { arrow.remove(); return; }
      arrow.textContent = sort === 'asc' ? '↑' : '↓';
      name.after(arrow);
    };
    sync();
    column.addEventListener('sortChanged', sync);
    this.removeSortListener = () => column.removeEventListener('sortChanged', sync);
  }

  refresh() { return false; }
  destroy() { this.removeSortListener?.(); }
}

const filterErrorOverlay = () => '<span class="rho-table-empty">' + uiText("Filter could not be applied. Edit or remove the filter above.") + '</span>';

export function ObjectTableView({
  active = true, language, name, expression, type, size, path, trail, afterCell, readAt,
  missingSummary, initialTable, revision, readPage, toolbar, onTrail, onUse, stale = false,
}: ObjectTableViewProps) {
  ensureTableStyles();
  const [tableMeta, setTableMeta] = useState<{
    rows: number;
    filtered: number;
    columnsTotal: number;
    columns: ObjectTableColumnMeta[];
    sortRefused?: string | null;
    filterRefused?: string | null;
  }>(() => ({
    rows: initialTable.rows,
    filtered: initialTable.filtered ?? initialTable.rows,
    columnsTotal: initialTable.columnsTotal,
    columns: initialTable.columns,
    sortRefused: initialTable.sortRefused,
    filterRefused: initialTable.filterRefused,
  }));
  const [namedRows, setNamedRows] = useState(() => hasNamedRowLabels(initialTable));
  const [filter, setFilter] = useState<ObjectTableFilter | null>(null);
  const [draft, setDraft] = useState<{ colId: string; op: TableFilter['op']; value: string } | null>(null);
  const [filterColQuery, setFilterColQuery] = useState('');
  const [filterFailed, setFilterFailed] = useState(false);
  const [failure, setFailure] = useState('');
  const [colsOpen, setColsOpen] = useState(false);
  const [colQuery, setColQuery] = useState('');
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());
  const [pinnedCols, setPinnedCols] = useState<Set<string> | null>(null);
  const [flashCol, setFlashCol] = useState<string | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpDraft, setJumpDraft] = useState('');
  const [plotOpen, setPlotOpen] = useState(false);
  const [plotMode, setPlotMode] = useState<'scatter' | 'heatmap' | 'dist'>(() => type === 'matrix' ? 'heatmap' : 'scatter');
  const [plotX, setPlotX] = useState('');
  const [plotY, setPlotY] = useState('');
  const [rawPrecision, setRawPrecision] = useState(false);
  const [density, setDensity] = useState<Density>(readDensity);
  const [copiedNote, setCopiedNote] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    col?: DisplayCol;
    cellValue?: string;
    rowData?: Record<string, string>;
  } | null>(null);
  const [popAnchor, setPopAnchor] = useState<{ kind: 'filter' | 'cols' | 'jump' | 'plot'; top: number; left: number; width: number } | null>(null);

  const api = useRef<GridApi | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const filterWrap = useRef<HTMLDivElement | null>(null);
  const filterValueInput = useRef<HTMLInputElement | null>(null);
  const colsWrap = useRef<HTMLDivElement | null>(null);
  const colSearchInput = useRef<HTMLInputElement | null>(null);
  const jumpWrap = useRef<HTMLDivElement | null>(null);
  const jumpInput = useRef<HTMLInputElement | null>(null);
  const plotWrap = useRef<HTMLDivElement | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sampleRows = useRef<Record<string, string>[]>(pageToRows(initialTable));
  const initialRef = useRef<ObjectTablePage | null>(initialTable);
  const initialUnusedRef = useRef(true);
  const filterRef = useRef<ObjectTableFilter | null>(filter);
  filterRef.current = filter;
  const readPageRef = useRef(readPage);
  readPageRef.current = readPage;
  const pathKey = JSON.stringify(path);
  const prevPathKey = useRef(pathKey);
  const prevRevision = useRef(revision);

  useEffect(() => subscribeDensity(setDensity), []);
  useEffect(() => () => { clearTimeout(flashTimer.current); clearTimeout(copyTimer.current); }, []);

  // Sync live updates from ObjectView when a cell re-runs or nested path changes.
  useEffect(() => {
    const pathChanged = prevPathKey.current !== pathKey;
    const revChanged = prevRevision.current !== revision;
    if (!pathChanged && !revChanged) return;
    prevPathKey.current = pathKey;
    prevRevision.current = revision;
    initialRef.current = initialTable;
    initialUnusedRef.current = true;
    sampleRows.current = pageToRows(initialTable);
    setNamedRows(hasNamedRowLabels(initialTable));
    setTableMeta({
      rows: initialTable.rows,
      filtered: initialTable.filtered ?? initialTable.rows,
      columnsTotal: initialTable.columnsTotal,
      columns: initialTable.columns,
      sortRefused: initialTable.sortRefused,
      filterRefused: initialTable.filterRefused,
    });
    if (pathChanged) {
      setFilter(null);
      filterRef.current = null;
      setHiddenCols(new Set());
      setPinnedCols(null);
      setFailure('');
      setFilterFailed(false);
    }
    api.current?.purgeInfiniteCache();
  }, [revision, pathKey, initialTable]);

  const displayCols = useMemo<DisplayCol[]>(() => {
    const list: DisplayCol[] = [];
    if (namedRows) {
      list.push({
        colId: ROW_COL_ID,
        index: -1,
        name: uiText("Row name"),
        tableType: 'string',
        rawType: 'rowname',
        numeric: false,
        missing: 0,
        summary: '',
        isRowLabel: true,
      });
    }
    for (let j = 0; j < tableMeta.columns.length; j++) {
      const c = tableMeta.columns[j]!;
      const colName = c.name || `V${j + 1}`;
      const tableType: TableColumn['type'] = c.numeric ? 'number' : isBoolType(c.type) ? 'boolean' : 'string';
      list.push({
        colId: 'col:' + j,
        index: j,
        name: colName,
        tableType,
        rawType: c.type,
        numeric: c.numeric,
        missing: c.missing,
        summary: c.summary,
        isRowLabel: false,
      });
    }
    return list;
  }, [namedRows, tableMeta.columns]);

  const colById = useMemo(() => new Map(displayCols.map(c => [c.colId, c])), [displayCols]);
  const colByIndex = useMemo(() => new Map(displayCols.map(c => [c.index, c])), [displayCols]);
  const colByIdRef = useRef(colById);
  colByIdRef.current = colById;

  const numericCols = useMemo(() => displayCols.filter(c => c.numeric && !c.isRowLabel), [displayCols]);
  const effectivePlotX = numericCols.some(c => c.name === plotX) ? plotX : (numericCols[0]?.name ?? '');
  const effectivePlotY = numericCols.some(c => c.name === plotY) ? plotY : (numericCols[1]?.name ?? numericCols[0]?.name ?? '');

  const defaultPinned = useMemo(() => {
    if (namedRows) return new Set<string>([ROW_COL_ID]);
    if (displayCols.length >= autoPinThreshold && displayCols[0]) return new Set<string>([displayCols[0].colId]);
    return new Set<string>();
  }, [namedRows, displayCols]);
  const activePinned = pinnedCols ?? defaultPinned;
  const isWide = displayCols.length > wideThreshold;

  const { more, scrolledLeft, viewRange, measureScroll, updateRange } = useGridViewport(root, api, tableMeta.filtered, density);
  const { fitColumns, layoutColumns, userResized } = useGridSizing({
    root, api, active, isWide, maxWidth: rawPrecision ? 240 : 176, measureScroll, updateRange,
  });
  const colSignature = useMemo(() => displayCols.map(c => c.colId + ':' + c.name).join('\u0000'), [displayCols]);
  useEffect(fitColumns, [density, colSignature, isWide, rawPrecision, fitColumns]);
  useEffect(() => { if (active) layoutColumns(); }, [active, layoutColumns]);

  const computePopPos = useCallback((wrap: HTMLElement | null, width: number, align: 'left' | 'right') => {
    if (!wrap || typeof window === 'undefined') return null;
    const rect = wrap.getBoundingClientRect();
    const w = Math.min(width, window.innerWidth - 24);
    const left = align === 'right'
      ? Math.max(12, Math.min(window.innerWidth - w - 12, rect.right - w))
      : Math.max(12, Math.min(window.innerWidth - w - 12, rect.left));
    return { top: Math.min(window.innerHeight - 60, rect.bottom + 6), left, width: w };
  }, []);

  // Close popovers on outside click / Escape.
  useEffect(() => {
    if (!draft && !colsOpen && !jumpOpen && !plotOpen && !ctxMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if ((target as HTMLElement).closest?.('.rho-table-filter-pop, .rho-table-cols-pop, .rho-table-jump-pop, .rho-obj-plot-pop, .rho-table-ctx-menu')) return;
      if (filterWrap.current?.contains(target) || colsWrap.current?.contains(target) || jumpWrap.current?.contains(target) || plotWrap.current?.contains(target)) return;
      setDraft(null); setColsOpen(false); setJumpOpen(false); setPlotOpen(false); setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setDraft(null); setColsOpen(false); setJumpOpen(false); setPlotOpen(false); setCtxMenu(null); }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onPointerDown, true); document.removeEventListener('keydown', onKey); };
  }, [draft, colsOpen, jumpOpen, plotOpen, ctxMenu]);

  const datasource = useMemo<IDatasource>(() => ({
    rowCount: undefined,
    getRows(params) {
      const sortItem = params.sortModel[0];
      const sortCol = sortItem ? colByIdRef.current.get(sortItem.colId) : undefined;
      const sort: ObjectTableSort | null = sortCol ? { column: sortCol.index, descending: sortItem!.sort === 'desc' } : null;
      const currentFilter = filterRef.current;

      const finish = (page: ObjectTablePage) => {
        const rows = pageToRows(page);
        if (params.startRow === 0) sampleRows.current = rows;
        const filteredTotal = page.filtered ?? page.rows;
        setTableMeta(prev => ({
          rows: page.rows,
          filtered: filteredTotal,
          columnsTotal: page.columnsTotal,
          columns: page.columns.length ? page.columns : prev.columns,
          sortRefused: page.sortRefused,
          filterRefused: page.filterRefused,
        }));
        if (page.filterRefused) {
          setFailure(page.filterRefused);
          setFilterFailed(true);
        } else if (page.sortRefused) {
          setFailure(page.sortRefused);
          setFilterFailed(false);
        } else {
          setFailure('');
          setFilterFailed(false);
        }
        // Guard against clamped offsets when a table shrinks mid-scroll.
        const slice = params.startRow >= filteredTotal ? [] : rows;
        params.successCallback(slice, filteredTotal);
      };

      if (params.startRow === 0 && !sort && !currentFilter && initialRef.current && initialUnusedRef.current) {
        initialUnusedRef.current = false;
        finish(initialRef.current);
        return;
      }

      const limit = Math.max(1, Math.min(pageRows, params.endRow - params.startRow));
      void readPageRef.current({ offset: params.startRow, limit, sort, filter: currentFilter }).then(
        page => {
          if (!page) { params.failCallback(); return; }
          finish(page);
        },
        err => {
          setFailure(err instanceof Error ? err.message : uiText("The value could not be read."));
          if (currentFilter) setFilterFailed(true);
          params.failCallback();
        },
      );
    },
  }), []);

  const chooseDensity = (next: Density) => { setDensity(next); writeDensity(next); };

  const toggleColumnVisible = (colId: string) => {
    setHiddenCols(prev => {
      const next = new Set(prev);
      if (next.has(colId)) {
        next.delete(colId);
        api.current?.setColumnsVisible([colId], true);
      } else {
        if (displayCols.length - next.size <= 1) return prev;
        next.add(colId);
        api.current?.setColumnsVisible([colId], false);
      }
      requestAnimationFrame(measureScroll);
      return next;
    });
  };

  const toggleColumnPin = (colId: string) => {
    setPinnedCols(prev => {
      const next = new Set(prev ?? defaultPinned);
      const pin = !next.has(colId);
      if (pin) next.add(colId); else next.delete(colId);
      api.current?.setColumnsPinned([colId], pin ? 'left' : null);
      requestAnimationFrame(measureScroll);
      return next;
    });
  };

  const jumpToColumn = (colId: string) => {
    if (hiddenCols.has(colId)) {
      setHiddenCols(prev => { const next = new Set(prev); next.delete(colId); return next; });
      api.current?.setColumnsVisible([colId], true);
    }
    setColsOpen(false);
    requestAnimationFrame(() => {
      api.current?.ensureColumnVisible(colId, 'middle');
      measureScroll();
    });
    setFlashCol(colId);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashCol(null), 1200);
  };

  const resetColumns = () => {
    const all = displayCols.map(c => c.colId);
    setHiddenCols(new Set());
    setPinnedCols(null);
    userResized.current = false;
    api.current?.setColumnsVisible(all, true);
    api.current?.setColumnsPinned(all, null);
    if (defaultPinned.size) api.current?.setColumnsPinned([...defaultPinned], 'left');
    fitColumns();
  };

  const jumpToRow = (rowNum: number) => {
    const total = tableMeta.filtered;
    if (!total || !api.current) return;
    const idx = Math.max(0, Math.min(total - 1, Math.floor(rowNum) - 1));
    api.current.ensureIndexVisible(idx, 'top');
    setJumpOpen(false);
    requestAnimationFrame(updateRange);
  };

  const applyFilter = (next: ObjectTableFilter | null) => {
    setFailure('');
    setFilterFailed(false);
    setFilter(next);
    filterRef.current = next;
    initialUnusedRef.current = false;
    api.current?.purgeInfiniteCache();
  };

  const defaultOpFor = (col: DisplayCol): TableFilter['op'] => col.numeric || col.tableType === 'boolean' ? 'eq' : 'contains';
  const allowedOpsFor = (col: DisplayCol): TableFilter['op'][] => (Object.keys(opLabel) as TableFilter['op'][]).filter(op => {
    if (op === 'contains') return !col.numeric && col.tableType !== 'boolean';
    if (op === 'lt' || op === 'gt') return col.numeric;
    return true;
  });

  const submitDraft = () => {
    if (!draft) return;
    const col = colById.get(draft.colId);
    if (!col || !col.name.toLocaleLowerCase().includes(filterColQuery.trim().toLocaleLowerCase())) return;
    if (draft.op === 'isNull') { applyFilter({ column: col.index, op: 'isNull' }); setDraft(null); return; }
    const value = typedValue({ name: col.name, type: col.tableType }, draft.value, draft.op);
    if (value === undefined) return;
    applyFilter({ column: col.index, op: draft.op, value });
    setDraft(null);
  };

  const copyText = (text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopiedNote(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopiedNote(false), 1400);
      }, () => {});
    }
  };

  const columnDefs = useMemo<ColDef[]>(() => displayCols.map(c => {
    const tooltipParts = c.isRowLabel
      ? [c.name]
      : [c.name, c.rawType, c.summary, c.missing > 0 ? `${c.missing} ${uiText("missing")}` : ''].filter(Boolean);
    return {
      field: c.colId,
      colId: c.colId,
      headerName: c.name,
      sortable: true,
      hide: hiddenCols.has(c.colId),
      pinned: activePinned.has(c.colId) ? 'left' : null,
      headerComponent: ObjectHeaderCell,
      headerComponentParams: {
        colName: c.name,
        colTitle: tooltipParts.join(' · '),
      },
      headerClass: 'rho-th rho-th-' + (c.isRowLabel ? 'string' : c.tableType)
        + (flashCol === c.colId ? ' rho-th-flash' : ''),
      cellClass: c.isRowLabel ? 'rho-col-rowlabel' : undefined,
      type: c.numeric ? 'rightAligned' : undefined,
      ...(isWide ? { initialWidth: estimateColWidth({ name: c.name, type: c.tableType }, sampleRows.current.map(r => ({ [c.name]: r[c.colId] })), density, c.isRowLabel) } : {}),
      ...(c.numeric ? { minWidth: 72, maxWidth: rawPrecision ? 240 : 176 } : c.isRowLabel ? { minWidth: 72, maxWidth: 220 } : { maxWidth: 280 }),
      cellRenderer: (p: { value?: string; data?: Record<string, string> }) => {
        if (p.data === undefined) return cellSpan('rho-table-skel');
        const raw = p.value ?? '';
        if (isMissingText(raw)) return cellSpan('rho-table-empty', raw || uiText("empty"));
        if (c.isRowLabel) return cellSpan('rho-table-text', raw, raw.length > 20 ? raw : undefined);
        if (c.tableType === 'boolean') return cellSpan('rho-table-bool', raw);
        if (c.numeric) return cellSpan('rho-table-num', formatObjectNumeric(raw, rawPrecision), raw);
        return cellSpan('rho-table-text', raw, raw.length > 24 ? raw : undefined);
      },
    };
  }), [displayCols, hiddenCols, activePinned, flashCol, isWide, density, rawPrecision]);

  const draftCol = draft ? colById.get(draft.colId) ?? displayCols[0] : undefined;
  const draftOps = draftCol ? allowedOpsFor(draftCol) : (['eq', 'isNull'] as TableFilter['op'][]);
  const draftValid = !!draft && !!draftCol && draftOps.includes(draft.op)
    && draftCol.name.toLocaleLowerCase().includes(filterColQuery.trim().toLocaleLowerCase())
    && (draft.op === 'isNull' || typedValue({ name: draftCol.name, type: draftCol.tableType }, draft.value, draft.op) !== undefined);
  const draftInvalidHint = draft && draftCol && draft.op !== 'isNull' && draft.value.trim() !== ''
    && typedValue({ name: draftCol.name, type: draftCol.tableType }, draft.value, draft.op) === undefined
    ? (draft.op === 'lt' || draft.op === 'gt' || draftCol.numeric
      ? uiText("Enter a valid number for this condition.")
      : draftCol.tableType === 'boolean'
        ? uiText("Enter true or false.")
        : uiText("Enter a valid value."))
    : '';

  const openFilter = () => {
    setColsOpen(false); setJumpOpen(false); setPlotOpen(false);
    if (draft) { setDraft(null); return; }
    if (!displayCols.length) return;
    const pos = computePopPos(filterWrap.current, 300, 'right');
    if (pos) setPopAnchor({ kind: 'filter', ...pos });
    setFilterColQuery('');
    const currentCol = filter ? colByIndex.get(filter.column) : undefined;
    const targetCol = currentCol ?? displayCols.find(c => !c.isRowLabel) ?? displayCols[0]!;
    setDraft(filter && currentCol
      ? { colId: currentCol.colId, op: filter.op, value: filter.value === undefined || filter.value === null ? '' : String(filter.value) }
      : { colId: targetCol.colId, op: defaultOpFor(targetCol), value: '' });
    requestAnimationFrame(() => filterValueInput.current?.focus());
  };

  const openColumns = () => {
    setDraft(null); setJumpOpen(false); setPlotOpen(false);
    setColsOpen(prev => {
      const next = !prev;
      if (next) {
        const pos = computePopPos(colsWrap.current, 324, 'right');
        if (pos) setPopAnchor({ kind: 'cols', ...pos });
        setColQuery('');
        requestAnimationFrame(() => colSearchInput.current?.focus());
      }
      return next;
    });
  };

  const openJump = () => {
    setDraft(null); setColsOpen(false); setPlotOpen(false);
    setJumpOpen(prev => {
      const next = !prev;
      if (next) {
        const pos = computePopPos(jumpWrap.current, 224, 'left');
        if (pos) setPopAnchor({ kind: 'jump', ...pos });
        setJumpDraft(String(viewRange?.from ?? 1));
        requestAnimationFrame(() => { jumpInput.current?.focus(); jumpInput.current?.select(); });
      }
      return next;
    });
  };

  const openPlot = () => {
    setDraft(null); setColsOpen(false); setJumpOpen(false);
    setPlotOpen(prev => {
      const next = !prev;
      if (next) {
        const pos = computePopPos(plotWrap.current, 272, 'right');
        if (pos) setPopAnchor({ kind: 'plot', ...pos });
      }
      return next;
    });
  };

  const handleStageContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const cellEl = target.closest<HTMLElement>('.ag-cell[col-id], .ag-header-cell[col-id]');
    const rowEl = target.closest<HTMLElement>('.ag-row[row-index]');
    const colId = cellEl?.getAttribute('col-id') ?? undefined;
    const col = colId ? colById.get(colId) : undefined;
    const rowIndex = rowEl ? Number(rowEl.getAttribute('row-index')) : undefined;
    const rowData = (typeof rowIndex === 'number' && Number.isFinite(rowIndex))
      ? (api.current?.getDisplayedRowAtIndex(rowIndex)?.data as Record<string, string> | undefined)
      : undefined;
    const cellValue = col && rowData ? rowData[col.colId] : undefined;
    if (!col && !rowData) return;
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY, col, cellValue, rowData });
  };

  const colsCount = displayCols.length;
  const dataColsCount = tableMeta.columns.length;
  const visibleDataColsCount = tableMeta.columns.filter((_, j) => !hiddenCols.has('col:' + j)).length;
  const visibleColsCount = colsCount - hiddenCols.size;
  const hasColCustomization = hiddenCols.size > 0 || pinnedCols !== null;
  const colWords = colQuery.trim().toLocaleLowerCase();
  const matchingCols = displayCols.filter(c => !colWords || c.name.toLocaleLowerCase().includes(colWords));
  const filterColWords = filterColQuery.trim().toLocaleLowerCase();
  const filterCols = displayCols.filter(c => !filterColWords || c.name.toLocaleLowerCase().includes(filterColWords));
  const isolateMatchingCols = () => {
    if (!matchingCols.length) return;
    const keep = new Set([...activePinned, ...matchingCols.map(c => c.colId)]);
    const nextHidden = new Set(displayCols.map(c => c.colId).filter(id => !keep.has(id)));
    setHiddenCols(nextHidden);
    api.current?.setColumnsVisible([...keep], true);
    if (nextHidden.size) api.current?.setColumnsVisible([...nextHidden], false);
    requestAnimationFrame(measureScroll);
  };

  const canJumpRows = tableMeta.filtered > pageRows;
  const colLabel = hiddenCols.size > 0
    ? `${visibleDataColsCount}/${tableMeta.columnsTotal} ${uiText("cols")}`
    : `${tableMeta.columnsTotal} ${tableMeta.columnsTotal === 1 ? uiText("col") : uiText("cols")}`;
  const countBody = filterFailed && filter
    ? <>{uiText("Filter failed ·")} {colLabel}</>
    : filter
      ? <><strong>{tableMeta.filtered.toLocaleString()}</strong> {uiText("of")} {tableMeta.rows.toLocaleString()} {uiText("rows ·")} {colLabel}</>
      : viewRange && viewRange.from > 1
        ? <>{uiText("Rows")} <strong>{viewRange.from.toLocaleString()}–{viewRange.to.toLocaleString()}</strong> {uiText("of")} {tableMeta.rows.toLocaleString()} · {colLabel}</>
        : <><strong>{tableMeta.rows.toLocaleString()}</strong> {tableMeta.rows === 1 ? uiText("row") : uiText("rows")} · {colLabel}</>;

  const sessionLabel = language === 'r' ? 'R' : 'Python';
  const activeFilterCol = filter ? colByIndex.get(filter.column) : undefined;
  const canPlot = !!onUse && numericCols.length > 0;
  const langLocale = uiLocale();

  const metaControls = <div className="rho-table-meta" data-toolbar-lead="">
    {path.length > 0 && onTrail && (
      <nav className="rho-obj-trail" aria-label={uiText("Where in the value")}>
        <button type="button" className="rho-obj-crumb" onClick={() => onTrail([])}>{name}</button>
        {trail.map((step, i) => (
          <span key={i}>
            <span className="rho-obj-sep" aria-hidden="true">›</span>
            <button type="button" className="rho-obj-crumb" disabled={i === trail.length - 1} onClick={() => onTrail(path.slice(0, i + 1))}>{step.name}</button>
          </span>
        ))}
      </nav>
    )}
    {canJumpRows ? (
      <div ref={jumpWrap} className="rho-table-jump-wrap">
        <button type="button" className="rho-table-count-btn" aria-haspopup="dialog" aria-expanded={jumpOpen}
          title={uiText("Click to jump to a row")} onClick={openJump}>
          {countBody}<span className="rho-table-count-caret" aria-hidden="true">▾</span>
        </button>
        {jumpOpen && typeof document !== 'undefined' && createPortal(
          <form className="rho-table-jump-pop" role="dialog" aria-label={uiText("Go to row")}
            style={popAnchor?.kind === 'jump' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined}
            onSubmit={e => { e.preventDefault(); const n = Number(jumpDraft); if (Number.isFinite(n) && n >= 1) jumpToRow(n); }}>
            <div className="rho-table-filter-head"><span>{uiText("Go to row")}</span><small>1 – {tableMeta.filtered.toLocaleString()}</small></div>
            <div className="rho-table-jump-row">
              <input ref={jumpInput} type="number" min={1} max={tableMeta.filtered} aria-label={uiText("Row number")} value={jumpDraft} onChange={e => setJumpDraft(e.target.value)} />
              <button className="rho-table-btn primary" type="submit">{uiText("Go")}</button>
            </div>
            <div className="rho-table-jump-quick">
              <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(1)}>{uiText("First row")}</button>
              <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(tableMeta.filtered)}>{uiText("Last row")}</button>
            </div>
          </form>,
          document.body,
        )}
      </div>
    ) : (
      <span className="rho-table-count" title={`${type}${size ? ' · ' + size : ''} · ${sessionLabel} ${uiText("cell")} ${afterCell} · ${new Date(readAt).toLocaleString()}`}>{countBody}</span>
    )}
    <span className="rho-obj-meta-extra" title={`${type}${missingSummary ? ` · ${missingSummary} ${uiText("missing")}` : ''} · ${sessionLabel} ${uiText("cell")} ${afterCell}`}>
      {type}{missingSummary && missingSummary !== '0' ? ` · ${missingSummary} ${uiText("missing")}` : ''} · {sessionLabel} {uiText("cell")} {afterCell}
    </span>
    {filter && activeFilterCol && (
      <span className="rho-table-chip">
        <span className="rho-table-chip-text">{activeFilterCol.name} {opLabel[filter.op]}{filter.op !== 'isNull' && ' ' + String(filter.value)}</span>
        <button type="button" className="rho-table-chip-clear" aria-label={uiText("Remove filter")} title={uiText("Remove filter")} onClick={() => applyFilter(null)}>×</button>
      </span>
    )}
    {copiedNote && <span className="rho-table-copied-pill" role="status">{uiText("Copied")}</span>}
  </div>;

  const actionControls = <>
    {canPlot && (
      <div ref={plotWrap} className="rho-table-cols-wrap">
        <button type="button" className={'rho-table-btn rho-obj-action-btn' + (plotOpen ? ' active' : '')} aria-label={uiText("Plot…")} aria-haspopup="dialog" aria-expanded={plotOpen}
          title={uiText("Plot columns from this variable in Notebook")} onClick={openPlot}>
          <PlotIcon /><span>{uiText("Plot…")}</span>
        </button>
        {plotOpen && typeof document !== 'undefined' && createPortal(
          <form className="rho-table-filter-pop rho-obj-plot-pop" role="dialog" aria-label={uiText("Plot from variable")}
            style={popAnchor?.kind === 'plot' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined}
            onSubmit={e => {
              e.preventDefault();
              if (!onUse) return;
              onUse(plotSnippet(language, expression, type, plotMode, effectivePlotX, effectivePlotY));
              setPlotOpen(false);
            }}>
            <div className="rho-table-filter-head"><span>{uiText("Plot from variable")}</span><small>{expression}</small></div>
            <label className="rho-table-filter-field">
              <span>{uiText("Chart type")}</span>
              <select aria-label={uiText("Chart type")} value={plotMode} onChange={e => setPlotMode(e.target.value as 'scatter' | 'heatmap' | 'dist')}>
                {numericCols.length >= 2 && <option value="scatter">{uiText("Scatter plot")}</option>}
                {numericCols.length >= 2 && <option value="heatmap">{uiText("Heatmap")}</option>}
                <option value="dist">{uiText("Distribution")}</option>
              </select>
            </label>
            {plotMode !== 'heatmap' && (
              <label className="rho-table-filter-field">
                <span>{plotMode === 'dist' ? uiText("Column") : uiText("X axis")}</span>
                <select aria-label={plotMode === 'dist' ? uiText("Column") : uiText("X axis")} value={effectivePlotX} onChange={e => setPlotX(e.target.value)}>
                  {numericCols.map(c => <option key={c.colId} value={c.name}>{c.name}</option>)}
                </select>
              </label>
            )}
            {plotMode === 'scatter' && numericCols.length >= 2 && (
              <label className="rho-table-filter-field">
                <span>{uiText("Y axis")}</span>
                <select aria-label={uiText("Y axis")} value={effectivePlotY} onChange={e => setPlotY(e.target.value)}>
                  {numericCols.map(c => <option key={c.colId} value={c.name}>{c.name}</option>)}
                </select>
              </label>
            )}
            <div className="rho-table-filter-foot">
              <button className="rho-table-btn quiet" type="button" onClick={() => setPlotOpen(false)}>{uiText("Cancel")}</button>
              <button className="rho-table-btn primary" type="submit">{uiText("Insert plot code")}</button>
            </div>
          </form>,
          document.body,
        )}
      </div>
    )}
    <div className="rho-table-actions">
    {colsCount > 1 && (
      <div ref={colsWrap} className="rho-table-cols-wrap">
        <button type="button" className={'rho-table-btn' + (colsOpen || hiddenCols.size > 0 ? ' active' : '')} aria-label={hiddenCols.size > 0 ? uiText("Cols {0}/{1}", visibleColsCount, colsCount) : uiText("Columns")} aria-haspopup="dialog" aria-expanded={colsOpen}
          title={uiText("Find, pin, show or hide columns")} onClick={openColumns}>
          <ColumnsIcon /><span>{hiddenCols.size > 0 ? uiText("Cols {0}/{1}", visibleColsCount, colsCount) : uiText("Columns")}</span>
        </button>
        {colsOpen && typeof document !== 'undefined' && createPortal(
          <div className="rho-table-cols-pop" role="dialog" aria-label={uiText("Columns")}
            style={popAnchor?.kind === 'cols' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined}>
            <div className="rho-table-cols-head">
              <span>{uiText("Columns (")}{visibleColsCount}/{colsCount})</span>
              <div className="rho-table-cols-head-actions">
                {colWords && matchingCols.length > 0 && matchingCols.length < colsCount && (
                  <button type="button" className="rho-table-cols-link" title={uiText("Hide all columns except these matches and pinned columns")} onClick={isolateMatchingCols}>{uiText("Only these")}</button>
                )}
                {hiddenCols.size > 0 && (
                  <button type="button" className="rho-table-cols-link" onClick={() => { setHiddenCols(new Set()); api.current?.setColumnsVisible(displayCols.map(c => c.colId), true); requestAnimationFrame(measureScroll); }}>{uiText("Show all")}</button>
                )}
                {hasColCustomization && (
                  <button type="button" className="rho-table-cols-link" onClick={resetColumns}>{uiText("Reset")}</button>
                )}
              </div>
            </div>
            <input ref={colSearchInput} className="rho-table-cols-search" type="search" aria-label={uiText("Find column")} placeholder={uiText("Find column to jump or pin…")} value={colQuery} onChange={e => setColQuery(e.target.value)} />
            <div className="rho-table-cols-list">
              {matchingCols.length > 0 ? matchingCols.map(c => {
                const visible = !hiddenCols.has(c.colId), pinned = activePinned.has(c.colId);
                const statText = c.isRowLabel ? '' : [c.rawType, c.summary, c.missing > 0 ? `${c.missing} ${uiText("missing")}` : ''].filter(Boolean).join(' · ');
                return (
                  <div key={c.colId} className="rho-table-col-row">
                    <input type="checkbox" aria-label={(uiText("Show") + " ") + c.name} checked={visible} disabled={visible && visibleColsCount <= 1} onChange={() => toggleColumnVisible(c.colId)} />
                    <button type="button" className={'rho-table-col-jump rho-obj-col-jump' + (visible ? '' : ' hidden')} title={(uiText("Jump to") + " ") + c.name} onClick={() => jumpToColumn(c.colId)}>
                      <span className="rho-obj-col-jump-main">
                        <span className="rho-obj-col-jump-name">{c.name}</span>
                        {c.tableType !== 'string' && <span className="rho-table-col-badge">{c.tableType === 'number' ? '#' : 'T/F'}</span>}
                      </span>
                      {statText && <span className="rho-table-col-meta">{statText}</span>}
                    </button>
                    <button type="button" className={'rho-table-col-pin' + (pinned ? ' on' : '')} aria-pressed={pinned}
                      aria-label={(pinned ? (uiText("Unpin") + " ") : (uiText("Pin") + " ")) + c.name}
                      title={pinned ? uiText("Unpin from left") : uiText("Pin to left")}
                      onClick={() => toggleColumnPin(c.colId)}><PinIcon /></button>
                  </div>
                );
              }) : <p className="rho-table-cols-empty">{uiText("No columns match “")}{colQuery.trim()}”.</p>}
            </div>
          </div>,
          document.body,
        )}
      </div>
    )}
    {colsCount > 0 && (
      <div ref={filterWrap} className="rho-table-filter-wrap">
        <button type="button" className={'rho-table-btn' + (draft || filter ? ' active' : '')} aria-label={uiText("Filter")} aria-haspopup="dialog" aria-expanded={!!draft} onClick={openFilter}>
          <FilterIcon /><span>{uiText("Filter")}</span>
        </button>
        {draft && draftCol && typeof document !== 'undefined' && createPortal(
          <form className="rho-table-filter-pop" role="dialog" aria-label={uiText("Filter rows")}
            style={popAnchor?.kind === 'filter' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined}
            onSubmit={e => { e.preventDefault(); submitDraft(); }}>
            <div className="rho-table-filter-head"><span>{uiText("Filter rows")}</span></div>
            <label className="rho-table-filter-field">
              <span>{uiText("Column")}</span>
              {colsCount > 16 && (
                <input className="rho-table-cols-search" type="search" aria-label={uiText("Search filter columns")} placeholder={uiText("Filter column list…")} value={filterColQuery} onChange={e => {
                  const q = e.target.value.trim().toLocaleLowerCase();
                  setFilterColQuery(e.target.value);
                  const matches = q ? displayCols.filter(c => c.name.toLocaleLowerCase().includes(q)) : [];
                  const match = matches.find(c => c.name.toLocaleLowerCase() === q) ?? (matches.length === 1 ? matches[0] : undefined);
                  if (match && draft.colId !== match.colId) setDraft({ colId: match.colId, op: defaultOpFor(match), value: '' });
                }} />
              )}
              <select aria-label={uiText("Column")} value={filterCols.some(c => c.colId === draft.colId) ? draft.colId : ''} onChange={e => {
                const nextCol = colById.get(e.target.value);
                setDraft({ ...draft, colId: e.target.value, op: nextCol ? defaultOpFor(nextCol) : 'eq', value: '' });
              }}>
                {!filterCols.some(c => c.colId === draft.colId) && <option value="" disabled>{filterCols.length ? uiText("Choose a matching column") : uiText("No matching column")}</option>}
                {filterCols.map(c => <option key={c.colId} value={c.colId}>{c.isRowLabel ? c.name : `${c.name} (${c.rawType})`}</option>)}
              </select>
            </label>
            <label className="rho-table-filter-field">
              <span>{uiText("Condition")}</span>
              <select aria-label={uiText("Condition")} value={draft.op} onChange={e => setDraft({ ...draft, op: e.target.value as TableFilter['op'] })}>
                {draftOps.map(op => <option key={op} value={op}>{opLabel[op]}</option>)}
              </select>
            </label>
            {draft.op !== 'isNull' && (
              <label className="rho-table-filter-field">
                <span>{uiText("Value")}</span>
                <input ref={filterValueInput} aria-label={uiText("Value")} aria-invalid={!!draftInvalidHint}
                  placeholder={draft.op === 'lt' || draft.op === 'gt' || draftCol.numeric ? uiText("e.g. 25") : draftCol.tableType === 'boolean' ? uiText("true or false") : uiText("Enter value…")}
                  value={draft.value} onChange={e => setDraft({ ...draft, value: e.target.value })} />
              </label>
            )}
            {draftInvalidHint && <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'var(--color-failed, #b13f38)' }}>{draftInvalidHint}</p>}
            <div className="rho-table-filter-foot">
              <button className="rho-table-btn quiet" type="button" onClick={() => setDraft(null)}>{uiText("Cancel")}</button>
              <button className="rho-table-btn primary" type="submit" disabled={!draftValid}>{uiText("Apply")}</button>
            </div>
          </form>,
          document.body,
        )}
      </div>
    )}
    {numericCols.length > 0 && (
      <button
        type="button"
        className={'rho-table-btn rho-table-precision-btn' + (rawPrecision ? ' active' : '')}
        aria-pressed={rawPrecision}
        title={rawPrecision ? uiText("Showing full raw numbers (click for compact precision)") : uiText("Showing compact numbers (click for full raw precision)")}
        onClick={() => setRawPrecision(v => !v)}
      >
        <code style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 11, fontWeight: 600 }}>{rawPrecision ? uiText("Raw") : '.00'}</code>
      </button>
    )}
    <button type="button" className="rho-table-btn rho-table-density-btn" aria-pressed={density === 'comfortable'}
      title={density === 'compact' ? uiText("Row spacing: Compact (click for Cozy)") : uiText("Row spacing: Cozy (click for Compact)")}
      onClick={() => chooseDensity(density === 'compact' ? 'comfortable' : 'compact')}>
      <DensityIcon /><span>{density === 'compact' ? uiText("Compact") : uiText("Cozy")}</span>
    </button>
    </div>
    {onUse && (
      <button type="button" className="rho-table-btn rho-obj-action-btn rho-obj-use-btn" aria-label={uiText("Use in Notebook")} title={expression} onClick={() => onUse(expression)}>
        <CodeIcon /><span>{uiText("Use in Notebook")}</span>
      </button>
    )}
  </>;

  const barControls = <>{metaControls}{actionControls}</>;
  const truncatedCols = tableMeta.columnsTotal - dataColsCount;
  const renderKey = `${name}:${pathKey}:${langLocale}`;

  return (
    <div ref={root} className={'rho-table rho-obj-table' + (stale ? ' stale' : '')} data-rho-view-state="ready" data-rho-object-table={renderKey}>
      {toolbar ? toolbar(barControls) : (
        <div className="rho-table-bar" role="toolbar" aria-label={uiText("Table")}>
          {metaControls}
          {actionControls}
        </div>
      )}
      {failure && (
        <div role="alert" className="rho-table-alert">
          <span>{failure}</span>
          {filter && <button type="button" className="rho-table-btn" onClick={() => openFilter()}>{uiText("Edit filter")}</button>}
          {filter && <button type="button" className="rho-table-btn primary" onClick={() => applyFilter(null)}>{uiText("Remove filter")}</button>}
        </div>
      )}
      <div className={'rho-table-stage' + (more ? ' has-more' : '') + (scrolledLeft && activePinned.size > 0 ? ' has-left-scroll' : '')} onContextMenu={handleStageContextMenu}>
        <TableGrid
          theme={themes[density]}
          rowModelType="infinite"
          datasource={datasource}
          cacheBlockSize={pageRows}
          maxBlocksInCache={8}
          blockLoadDebounceMillis={60}
          suppressMultiSort
          maxConcurrentDatasourceRequests={1}
          columnDefs={columnDefs}
          overlayNoRowsTemplate={filterFailed ? filterErrorOverlay() : '<span class="rho-table-empty">' + (filter ? uiText("No matching rows.") : uiText("No rows.")) + '</span>'}
          defaultColDef={defaultColDef}
          suppressColumnVirtualisation={!isWide}
          onFirstDataRendered={fitColumns}
          onModelUpdated={() => { updateRange(); }}
          onViewportChanged={() => { updateRange(); }}
          onBodyScroll={e => { if (e.direction === 'horizontal') measureScroll(); else updateRange(); }}
          onSortChanged={() => { initialUnusedRef.current = false; }}
          onColumnResized={e => { if (e.source === 'uiColumnResized') userResized.current = true; measureScroll(); }}
          gridRef={api}
        />
      </div>
      {truncatedCols > 0 && (
        <footer className="rho-table-foot" role="status">
          <span>{truncatedCols} {uiText("more columns are not shown.")}</span>
          <span className="rho-table-foot-accent">{expression}</span>
        </footer>
      )}
      {ctxMenu && typeof document !== 'undefined' && createPortal(
        <div className="rho-table-ctx-menu" style={{ left: Math.min(window.innerWidth - 224, ctxMenu.x), top: Math.min(window.innerHeight - 180, ctxMenu.y) }} role="menu">
          {ctxMenu.cellValue !== undefined && (
            <button type="button" role="menuitem" className="rho-table-ctx-item" onClick={() => { copyText(ctxMenu.cellValue ?? ''); setCtxMenu(null); }}>
              <span>{uiText("Copy cell")}</span>
            </button>
          )}
          {ctxMenu.rowData && (
            <button type="button" role="menuitem" className="rho-table-ctx-item" onClick={() => {
              const vals = displayCols.filter(c => !hiddenCols.has(c.colId)).map(c => ctxMenu.rowData?.[c.colId] ?? '');
              copyText(vals.join('\t'));
              setCtxMenu(null);
            }}>
              <span>{uiText("Copy row (TSV)")}</span>
            </button>
          )}
          {ctxMenu.col && ctxMenu.cellValue !== undefined && (
            ctxMenu.col.numeric && !isMissingText(ctxMenu.cellValue) && isPotentiallyRoundedFloat(ctxMenu.cellValue) ? (
              <button type="button" role="menuitem" className="rho-table-ctx-item" onClick={() => {
                const col = ctxMenu.col!;
                const formatted = formatObjectNumeric(ctxMenu.cellValue ?? '', false);
                setColsOpen(false); setJumpOpen(false); setPlotOpen(false);
                const pos = computePopPos(filterWrap.current, 300, 'right');
                if (pos) setPopAnchor({ kind: 'filter', ...pos });
                setFilterColQuery('');
                setDraft({ colId: col.colId, op: 'gt', value: formatted });
                setCtxMenu(null);
                requestAnimationFrame(() => filterValueInput.current?.focus());
              }}>
                <span>{uiText("Filter this column…")}</span>
              </button>
            ) : (
              <button type="button" role="menuitem" className="rho-table-ctx-item" onClick={() => {
                const col = ctxMenu.col!;
                const raw = ctxMenu.cellValue ?? '';
                if (isMissingText(raw)) applyFilter({ column: col.index, op: 'isNull' });
                else {
                  const v = typedValue({ name: col.name, type: col.tableType }, raw, 'eq');
                  if (v !== undefined) applyFilter({ column: col.index, op: 'eq', value: v });
                }
                setCtxMenu(null);
              }}>
                <span>{uiText("Filter by this value")}</span>
              </button>
            )
          )}
          {ctxMenu.col && (
            <button type="button" role="menuitem" className="rho-table-ctx-item" onClick={() => { toggleColumnPin(ctxMenu.col!.colId); setCtxMenu(null); }}>
              <span>{activePinned.has(ctxMenu.col.colId) ? uiText("Unpin from left") : uiText("Pin to left")}</span>
            </button>
          )}
          {ctxMenu.col && onUse && (
            <button type="button" role="menuitem" className="rho-table-ctx-item" onClick={() => { onUse(columnExpression(language, expression, type, ctxMenu.col!)); setCtxMenu(null); }}>
              <span>{uiText("Use column in Notebook")}</span>
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
