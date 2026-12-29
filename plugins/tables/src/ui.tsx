import { StickyMiniIcon, selectionColumnDef, formatNumericCell, buildFigureMatcher, rowMatchesDisposition, noteButton, TableHeaderCell } from './ui-cells.js';
import { useTablePages } from './ui-pages.js';
import { FilterIcon, ColumnsIcon, DensityIcon, TableFocusBar, TableColumnsPopover, wideThreshold, autoPinThreshold, filterErrorOverlay, useTableControls, useTableFocusAndSort } from './ui-controls.js';
import type { TableSortSpec } from './focus-columns.js';
import { presentationText, uiText } from '@rho-workspace/plugin-contracts/ui-language';
// Optional browser entry for rho.table. Rows are read in bounded pages from
// the exact bound table version; the shell supplies the scoped client.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cellSpan, TableGrid, useGridFrame, useGridSizing, useGridViewport } from './ui-grid.js';
import { CellStyleModule, ColumnApiModule, ColumnAutoSizeModule, InfiniteRowModelModule, ModuleRegistry, RenderApiModule, RowApiModule, RowSelectionModule, RowStyleModule, ScrollApiModule, type ColDef, type RowClickedEvent, type RowSelectedEvent } from 'ag-grid-community';
import { type TableRenderObservation } from './dom-observation.js';
import { ensureTableStyles } from './ui-styles.js';
import { checkboxSelection, defaultColDef, estimateColWidth, filterOps, listenForTableEscape, isNumericColumn, opLabel, pageRows, themes, typedValue, type TableColumn as Column, type TableFilter as Filter } from './ui-shared.js';

ModuleRegistry.registerModules([CellStyleModule, ColumnApiModule, ColumnAutoSizeModule, InfiniteRowModelModule, RenderApiModule, RowApiModule, RowSelectionModule, RowStyleModule, ScrollApiModule]);

export { pageRows, typedValue };

export interface LinkedFigureSelection {
  figureKey: string;
  label: string;
  isAgent: boolean;
  keyColumn: string | null;
  selectedKeys?: readonly string[];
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

export interface TableParseNoteInfo {
  kind: 'rowname-header' | 'tab-in-csv' | 'lenient';
  headerFields: number;
  rowFields: number;
  addedColumn?: string;
  trimmedLeadingTab?: boolean;
  rawFirstHeader?: string;
  delimiter: ',' | '\t';
  relaxedQuotes?: boolean;
  quoteIssueRows?: number;
  quoteIssueLines?: number[];
  raggedRows?: number;
  raggedLines?: number[];
  minRowFields?: number;
  maxRowFields?: number;
}

export interface TableLoadErrorInfo {
  kind?: string;
  code?: string;
  line?: number;
  row?: number;
  expectedFields?: number;
  actualFields?: number;
  path?: string;
  message: string;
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
  onTableData?: (info: { columns: string[]; entityKey: string | null; total: number; rows: Record<string, unknown>[]; parseNote?: TableParseNoteInfo | null }) => void;
  onAddColumnNote?: (column: string, anchorRect?: DOMRect) => void;
  onAddRowNote?: (picked: { entities?: string[]; rowSnapshots: Array<{ index: number; values: Record<string, unknown> }> }, anchorRect?: DOMRect) => void;
  onOpenColumnNote?: (column: string, anchorRect?: DOMRect) => void;
  onOpenRowNote?: (annotationId: string, anchorRect?: DOMRect) => void;
  activeNoteIds?: ReadonlySet<string>;
  onClearPreview?: (previewId: string) => void;
  onOpenText?: () => void;
  onLoadError?: (error: TableLoadErrorInfo | null) => void;
  // Optional non-destructive focused column subset and order (overrides view.props.focusColumns).
  focusColumns?: readonly string[] | null;
  // Optional sort specification (overrides view.props.sort).
  sort?: TableSortSpec | null;
  // True when only a partial/sample page is loaded without full-table sort support.
  samplePageOnly?: boolean;
  // Called when the user changes or clears focused columns in the view (non-destructive).
  onFocusColumnsChange?: (columns: string[] | undefined) => void;
  // Called when the user changes or clears the active sort in the view.
  onSortChange?: (sort: TableSortSpec | undefined) => void;
}

export function TableView(props: TableViewProps) {
  const resource = props.view.bindings.data as { id?: string; version?: string } | undefined;
  return <BoundTable key={props.projectId + ':' + resource?.id + ':' + resource?.version} {...props} />;
}


function BoundTable(props: TableViewProps) {
  const {
    view, projectId, client, selectable = true, active, requestFeedback,
    selectionScope, linkedFigure, headerTarget,
    columnOverlays = [], plannedColumns = [], rowDispositions = [], rowNoteMarks = [],
    locusSummary, focusTarget, onAddColumnNote, onAddRowNote, onOpenColumnNote, onOpenRowNote, activeNoteIds, onClearPreview, onOpenText,
    focusColumns, sort, samplePageOnly, onFocusColumnsChange, onSortChange,
  } = props;
  ensureTableStyles();
  const [draft, setDraft] = useState<{ column: string; op: Filter['op']; value: string } | null>(null);
  const {
    filterColQuery, setFilterColQuery, colsOpen, setColsOpen, colQuery, setColQuery, hiddenCols,
    setHiddenCols, pinnedCols, flashCol, jumpOpen, setJumpOpen, jumpDraft, setJumpDraft, density,
    chooseDensity, api, filterWrap, filterValueInput, colsWrap, colSearchInput, jumpWrap, jumpInput,
    columnActions,
  } = useTableControls();
  const {
    resource, meta, filter, setFailure, failure, setFailureInfo, failureInfo, filterFailed, selected,
    setSelected, loadedRowsMap, sampleRows, selection, entities, selectionQueue, selectionConfirmed, root,
    currentMeta, clearPages, schedule, observationFailure, setAttempt, datasource, applyFilter,
  } = useTablePages(props, api);
  const [rawPrecision, setRawPrecision] = useState(false);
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
  const rowDispositionsRef = useRef(rowDispositions);
  rowDispositionsRef.current = rowDispositions;
  const rowNoteMarksRef = useRef(rowNoteMarks);
  rowNoteMarksRef.current = rowNoteMarks;
  const pickedIndicesRef = useRef(pickedIndices);
  pickedIndicesRef.current = pickedIndices;
  const { more, scrolledLeft, viewRange, measureScroll, updateRange } = useGridViewport(root, api, meta?.filtered ?? 0, density);
  const fitColumnsRef = useRef<() => void>(() => {});
  const colActionsRef = useRef<{ toggleColumnVisible: (n: string) => void; jumpToColumn: (n: string) => void; resetColumns: () => void }>({
    toggleColumnVisible: () => {}, jumpToColumn: () => {}, resetColumns: () => {},
  });
  const {
    allColumnNames, activeSort, focusResolution, projectedColumns, sortResolution, sortAppliedRef, focusOrderKey, hiddenSortColumn,
    updateFocusColumns, showAllColumns, handleResetColumns, clearSort, handleGridSortChanged,
    handleToggleColumn, handleReorderFocusColumn, handleJumpToColumn,
  } = useTableFocusAndSort({
    viewProps: view.props as Record<string, unknown> | undefined,
    focusColumns, sort, samplePageOnly, onFocusColumnsChange, onSortChange,
    columns: meta?.columns ?? [],
    api, setHiddenCols, setColsOpen, measureScroll,
    fitColumns: useCallback(() => fitColumnsRef.current(), []),
    toggleColumnVisible: useCallback((n: string) => colActionsRef.current.toggleColumnVisible(n), []),
    jumpToColumn: useCallback((n: string) => colActionsRef.current.jumpToColumn(n), []),
    resetColumns: useCallback(() => colActionsRef.current.resetColumns(), []),
  });
  const isWide = projectedColumns.length > wideThreshold;
  const defaultPinned = useMemo(() => {
    if (!meta || !projectedColumns.length) return new Set<string>();
    const totalCols = projectedColumns.length + plannedColumns.length;
    const hasEntityKey = !!meta.entityKey && projectedColumns.some(c => c.name === meta.entityKey);
    if (hasEntityKey && totalCols >= 6) return new Set([meta.entityKey!]);
    if (totalCols >= autoPinThreshold) return new Set([hasEntityKey ? meta.entityKey! : projectedColumns[0]!.name]);
    return new Set<string>();
  }, [meta?.entityKey, projectedColumns, plannedColumns.length]);
  const activePinned = pinnedCols ?? defaultPinned;
  const { fitColumns, layoutColumns, userResized } = useGridSizing({
    root, api, active, isWide, measureScroll, updateRange, maxWidth: rawPrecision ? 240 : 176,
  });
  fitColumnsRef.current = fitColumns;
  useEffect(fitColumns, [density, rawPrecision, isWide, focusOrderKey, fitColumns]);
  useEffect(() => { if (active) layoutColumns(); }, [active, layoutColumns]);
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
    const stopEscape = listenForTableEscape(() => {
      setDraft(null); setColsOpen(false); setJumpOpen(false); setOpenPlan(null); setCtxMenu(null);
    });
    document.addEventListener('pointerdown', onPointer);
    return () => { document.removeEventListener('pointerdown', onPointer); stopEscape(); };
  }, [!!draft, colsOpen, jumpOpen, !!openPlan, !!ctxMenu]);
  const figureMatcher = useMemo(() => buildFigureMatcher(meta?.columns, meta?.entityKey, linkedFigure), [meta?.columns, meta?.entityKey, linkedFigure]);
  const [linkedMatchCount, setLinkedMatchCount] = useState(0);
  const figureMatcherRef = useRef(figureMatcher);
  figureMatcherRef.current = figureMatcher;
  const linkedFigureRef = useRef(linkedFigure);
  linkedFigureRef.current = linkedFigure;
  const redrawRows = useGridFrame(() => api.current?.redrawRows());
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
    redrawRows();
    if (scrollToFirst && firstIdx >= 0) grid.ensureIndexVisible(firstIdx, 'middle');
  }, [redrawRows]);
  useEffect(() => { refreshFigureMatch(true); }, [figureMatcher, linkedFigure?.isAgent, refreshFigureMatch]);
  const [flashRowIndices, setFlashRowIndices] = useState<Set<number>>(() => new Set());
  const flashRowIndicesRef = useRef(flashRowIndices);
  flashRowIndicesRef.current = flashRowIndices;
  const rowFlashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(rowFlashTimer.current), []);
  const activeNoteIdsRef = useRef(activeNoteIds);
  activeNoteIdsRef.current = activeNoteIds;
  useEffect(redrawRows, [redrawRows, rowDispositions, rowNoteMarks, pickedIndices, flashRowIndices, activeNoteIds]);
  const { toggleColumnVisible, toggleColumnPin, jumpToColumn, resetColumns, jumpToRow } = columnActions({
    ids: meta?.columns.map(c => c.name), total: meta?.filtered ?? 0,
    defaultPinned, measureScroll, updateRange, userResized, fitColumns,
  });
  colActionsRef.current = { toggleColumnVisible, jumpToColumn, resetColumns };
  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget.column) handleJumpToColumn(focusTarget.column);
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
    const cols = projectedColumns;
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
          return noteButton('rho-row-sticky-pin' + (lead.isAgent ? ' agent' : ' human') + (isOpen ? ' active' : ''),
            (uiText("Open sticky note on") + " ") + lead.label, lead.preview || lead.label, false, rect => onOpenRowNote?.(lead.annotationId, rect));
        }
        if (!onAddRowNote) return null;
        const label = uiText("Stick a note on this row");
        return noteButton('rho-row-sticky-add', label, label, true, rect => {
          const rowSnapshots = [{ index: Math.max(0, rowIdx), values: p.data! }];
          onAddRowNote(ek && ent ? { entities: [ent], rowSnapshots } : { rowSnapshots }, rect);
        });
      },
    }] : [];

    const appliedSort = sortAppliedRef.current;
    const realCols = cols.map((c): ColDef => {
      const isKey = c.name === meta?.entityKey;
      const numericLike = isNumericColumn(c, sampleRows.current);
      const ov = overlayByCol.get(c.name);
      const attachedPlans = plansByCol.get(c.name) ?? [];
      const dispForCol = rowDispositions.filter(d => d.filter?.column === c.name);
      return {
        field: c.name, colId: c.name, valueGetter: p => p.data?.[c.name], headerName: c.name, sortable: true,
        hide: focusResolution.active ? false : hiddenCols.has(c.name),
        pinned: activePinned.has(c.name) ? 'left' : null,
        ...(appliedSort?.column === c.name ? { initialSort: appliedSort.direction } : {}),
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
          if (p.data === undefined) return cellSpan('rho-table-skel');
          const matchedDisp = dispForCol.find(d => rowMatchesDisposition(p.data!, d, meta?.entityKey));
          const text = String(p.value ?? '');
          const inner = p.value === null || p.value === ''
            ? cellSpan('rho-table-empty', uiText("empty"))
            : typeof p.value === 'boolean'
              ? cellSpan('rho-table-bool', text)
              : typeof p.value === 'number' || numericLike
                ? cellSpan('rho-table-num', formatNumericCell(p.value, rawPrecision), text)
                : cellSpan('rho-table-text', text, text.length > 24 ? text : undefined);
          if (!matchedDisp) return inner;
          const group = document.createElement('span');
          group.style.display = 'contents';
          group.append(inner, cellSpan('rho-disp-tag', matchedDisp.badgeLabel, matchedDisp.summary ?? uiText("{0} preview", matchedDisp.agentName ?? 'Agent')));
          return group;
        },
      };
    });

    // When sorting by a valid column outside the focused subset, keep a hidden column
    // definition so AG Grid forwards sortModel to data.page without expanding visible columns.
    const hiddenSortDef: ColDef[] = hiddenSortColumn
      ? [{
          field: hiddenSortColumn,
          colId: hiddenSortColumn,
          headerName: hiddenSortColumn,
          sortable: true,
          hide: true,
          ...(appliedSort?.column === hiddenSortColumn ? { initialSort: appliedSort.direction } : {}),
        }]
      : [];

    return [...gutterCol, ...realCols, ...hiddenSortDef];
  }, [projectedColumns, focusResolution.active, hiddenSortColumn, meta?.entityKey, hiddenCols, activePinned, flashCol, isWide, density, rawPrecision, overlayByCol, plansByCol, rowDispositions, rowNoteMarks.length, !!onAddRowNote, !!onAddColumnNote, onOpenColumnNote, onAddColumnNote, onOpenRowNote, togglePlanCard]);

  const defaultOpFor = (column: Column): Filter['op'] => {
    if (column.type === 'string' && !isNumericColumn(column, sampleRows.current)) return 'contains';
    return 'eq';
  };
  const allowedOpsFor = (column: Column) => filterOps(column.type, isNumericColumn(column, sampleRows.current));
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
    }).catch(() => { selection.current = null; setFailure("The shared selection could not be confirmed. Your picked rows are kept here."); });
  }, [client, projectId, resource?.id, resource?.version, meta?.entityKey, meta?.namespace, view.id, selectable, selectionScope?.id]);

  if (!resource) return <p className="rho-table-none" data-rho-view-state="empty">{uiText("This view has no table.")}</p>;
  const draftColumn = draft && meta ? meta.columns.find(c => c.name === draft.column) ?? meta.columns[0] : undefined;
  const draftOps = draftColumn ? allowedOpsFor(draftColumn) : (['eq', 'isNull'] as Filter['op'][]);
  const draftValid = !!draft && !!draftColumn && draftOps.includes(draft.op) && draft.column.toLocaleLowerCase().includes(filterColQuery.trim().toLocaleLowerCase()) && (draft.op === 'isNull' || typedValue(draftColumn, draft.value, draft.op) !== undefined);
  const draftInvalidHint = draft && draftColumn && draft.op !== 'isNull' && draft.value.trim() !== '' && typedValue(draftColumn, draft.value, draft.op) === undefined
    ? (draft.op === 'lt' || draft.op === 'gt' || draftColumn.type === 'number'
      ? uiText("Enter a valid number for this condition.")
      : draftColumn.type === 'boolean'
        ? uiText("Enter true or false.")
        : uiText("Enter a valid value."))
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
  const visibleColsCount = focusResolution.active ? focusResolution.focusedCount : colsCount - hiddenCols.size;
  const isColSubset = focusResolution.active || hiddenCols.size > 0;
  const hasColCustomization = focusResolution.active || focusResolution.missingColumns.length > 0 || hiddenCols.size > 0 || pinnedCols !== null;
  const filterColWords = filterColQuery.trim().toLocaleLowerCase();
  const filterCols = (() => {
    const list = (meta?.columns ?? []).filter(c => !filterColWords || c.name.toLocaleLowerCase().includes(filterColWords));

    return list;
  })();
  const isolateMatchingCols = (matchingNames: string[]) => {
    if (!meta || !matchingNames.length) return;
    const pinnedExisting = [...activePinned].filter(name => allColumnNames.includes(name));
    const keep = [...new Set([...pinnedExisting, ...matchingNames])];
    updateFocusColumns(keep);
  };
  const canJumpRows = !!meta && meta.filtered > pageRows;
  const colLabel = isColSubset ? `${visibleColsCount}/${colsCount} ${uiText("cols")}` : `${colsCount} ${colsCount === 1 ? uiText("col") : uiText("cols")}`;
  const filterSummary = filter ? `${filter.column} ${opLabel[filter.op]}${filter.op !== 'isNull' ? ' ' + String(filter.value) : ''}` : null;
  const countBody = meta ? (filterFailed && filter
    ? <>{uiText("Filter failed ·")} {colLabel}</>
    : filter
      ? <><strong>{meta.filtered.toLocaleString()}</strong> {uiText("of")} {meta.total.toLocaleString()} {uiText("rows ·")} {colLabel}</>
      : viewRange && viewRange.from > 1
        ? <>{uiText("Rows")} <strong>{viewRange.from.toLocaleString()}–{viewRange.to.toLocaleString()}</strong> {uiText("of")} {meta.total.toLocaleString()} · {colLabel}</>
        : <><strong>{meta.total.toLocaleString()}</strong> {meta.total === 1 ? uiText("row") : uiText("rows")} · {colLabel}</>)
    : failure
      ? uiText("Table unreadable")
      : uiText("Reading rows…");
  const metaControls = <div className="rho-table-meta" data-toolbar-lead="">
    {/* A table without a row key says so where its rows are counted, not as a standing sentence. */}
    {canJumpRows ? <div ref={jumpWrap} className="rho-table-jump-wrap">
      <button type="button" className="rho-table-count-btn" aria-haspopup="dialog" aria-expanded={jumpOpen}
        title={(meta && !meta.entityKey && selectable ? (uiText("This table has no row key, so its rows cannot be selected.") + " ") : '') + uiText("Click to jump to a row")}
        onClick={openJump}>{countBody}<span className="rho-table-count-caret" aria-hidden="true">▾</span></button>
      {jumpOpen && meta && typeof document !== 'undefined' && createPortal(<form className="rho-table-jump-pop" role="dialog" aria-label={uiText("Go to row")} style={popAnchor?.kind === 'jump' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined} onSubmit={e => { e.preventDefault(); const n = Number(jumpDraft); if (Number.isFinite(n) && n >= 1) jumpToRow(n); }}>
        <div className="rho-table-filter-head"><span>{uiText("Go to row")}</span><small>1 – {meta.filtered.toLocaleString()}</small></div>
        <div className="rho-table-jump-row">
          <input ref={jumpInput} type="number" min={1} max={meta.filtered} aria-label={uiText("Row number")} value={jumpDraft} onChange={e => setJumpDraft(e.target.value)} />
          <button className="rho-table-btn primary" type="submit">{uiText("Go")}</button>
        </div>
        <div className="rho-table-jump-quick">
          <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(1)}>{uiText("First row")}</button>
          <button type="button" className="rho-table-cols-link" onClick={() => jumpToRow(meta.filtered)}>{uiText("Last row")}</button>
        </div>
      </form>, document.body)}
    </div>
      : <span className="rho-table-count" title={meta && !meta.entityKey && selectable ? uiText("This table has no row key, so its rows cannot be selected.") : undefined}>{countBody}</span>}
    {selected > 0 && <span className="rho-table-sel">{selected} {uiText("selected")}</span>}
    {!meta?.entityKey && pickedIndices.size > 0 && <span className="rho-table-sel">{pickedIndices.size} {pickedIndices.size === 1 ? uiText("row") : uiText("rows")} {uiText("picked")}</span>}
    {selected > 0 && requestFeedback && <button className="rho-table-btn" onClick={() => { void selectionQueue.current.then(() => { if (selectionConfirmed.current) requestFeedback(); else setFailure("Confirm the selected rows before asking the Agent."); }); }}>{uiText("Ask Agent")}</button>}
    {linkedFigure && linkedMatchCount > 0 && <span className={'rho-table-link-pill' + (linkedFigure.isAgent ? ' agent' : '')} title={uiText("Matched from {0}", linkedFigure.label)}>
      <span>{linkedMatchCount} {uiText("from")} {linkedFigure.label}</span>
      {linkedFigure.onClear && <button type="button" className="rho-table-chip-clear" aria-label={uiText("Clear figure selection")} onClick={linkedFigure.onClear}>×</button>}
    </span>}
    {filter && <span className="rho-table-chip">
      <span className="rho-table-chip-text">{filter.column} {opLabel[filter.op]}{filter.op !== 'isNull' && ' ' + String(filter.value)}</span>
      <button className="rho-table-chip-clear" aria-label={uiText("Remove filter")} title={uiText("Remove filter")} onClick={() => applyFilter(null)}>×</button>
    </span>}
  </div>;
  const actionControls = <div className="rho-table-actions">
    {meta && colsCount > 1 && <div ref={colsWrap} className="rho-table-cols-wrap">
      <button type="button" className={'rho-table-btn' + (colsOpen || isColSubset ? ' active' : '')} aria-haspopup="dialog" aria-expanded={colsOpen} title={uiText("Find, pin, show or hide columns")} onClick={openColumns}>
        <ColumnsIcon /><span>{isColSubset ? uiText("Cols {0}/{1}", visibleColsCount, colsCount) : uiText("Columns")}</span>
      </button>
      {colsOpen && typeof document !== 'undefined' && createPortal(
        <TableColumnsPopover
          columns={meta.columns}
          focus={focusResolution}
          hiddenCols={hiddenCols}
          activePinned={activePinned}
          hasColCustomization={hasColCustomization}
          colQuery={colQuery}
          setColQuery={setColQuery}
          colSearchInput={colSearchInput}
          popStyle={popAnchor?.kind === 'cols' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined}
          overlayByCol={overlayByCol}
          onIsolateMatching={isolateMatchingCols}
          onShowAllColumns={showAllColumns}
          onResetColumns={handleResetColumns}
          onToggleColumn={handleToggleColumn}
          onReorderFocusColumn={focusResolution.active ? handleReorderFocusColumn : undefined}
          onJumpToColumn={handleJumpToColumn}
          onToggleColumnPin={toggleColumnPin}
          onColumnNote={onAddColumnNote ? (name => {
            setColsOpen(false);
            const ov = overlayByCol.get(name);
            if (ov?.noteCount && onOpenColumnNote) onOpenColumnNote(name);
            else onAddColumnNote(name);
          }) : undefined}
        />,
        document.body,
      )}
    </div>}
    {meta && colsCount > 0 && <div ref={filterWrap} className="rho-table-filter-wrap">
      <button type="button" className={'rho-table-btn' + (draft || filter ? ' active' : '')} aria-haspopup="dialog" aria-expanded={!!draft} onClick={openFilter}><FilterIcon /><span>{uiText("Filter")}</span></button>
      {draft && draftColumn && typeof document !== 'undefined' && createPortal(<form className="rho-table-filter-pop" role="dialog" aria-label={uiText("Filter rows")} style={popAnchor?.kind === 'filter' ? { position: 'fixed', top: popAnchor.top, left: popAnchor.left, right: 'auto', width: popAnchor.width, zIndex: 90 } : undefined} onSubmit={e => { e.preventDefault(); submitDraft(); }}>
        <div className="rho-table-filter-head"><span>{uiText("Filter rows")}</span></div>
        <label className="rho-table-filter-field">
          <span>{uiText("Column")}</span>
          {colsCount > 16 && <input className="rho-table-cols-search" type="search" aria-label={uiText("Search filter columns")} placeholder={uiText("Filter column list…")} value={filterColQuery} onChange={e => {
            const query = e.target.value.trim().toLocaleLowerCase();
            setFilterColQuery(e.target.value);
            const matches = query ? meta.columns.filter(c => c.name.toLocaleLowerCase().includes(query)) : [];
            const match = matches.find(c => c.name.toLocaleLowerCase() === query) ?? (matches.length === 1 ? matches[0] : undefined);
            if (match && draft.column !== match.name) setDraft({ column: match.name, op: defaultOpFor(match), value: '' });
          }} />}
          <select aria-label={uiText("Column")} value={filterCols.some(c => c.name === draft.column) ? draft.column : ''} onChange={e => {
            const nextCol = meta.columns.find(c => c.name === e.target.value);
            setDraft({ ...draft, column: e.target.value, op: nextCol ? defaultOpFor(nextCol) : 'eq', value: '' });
          }}>
            {!filterCols.some(c => c.name === draft.column) && <option value="" disabled>{filterCols.length ? uiText("Choose a matching column") : uiText("No matching column")}</option>}
            {filterCols.map(c => <option key={c.name} value={c.name}>{c.type === 'string' ? c.name : `${c.name} (${c.type})`}</option>)}
          </select>
        </label>
        <label className="rho-table-filter-field">
          <span>{uiText("Condition")}</span>
          <select aria-label={uiText("Condition")} value={draft.op} onChange={e => setDraft({ ...draft, op: e.target.value as Filter['op'] })}>
            {draftOps.map(op => <option key={op} value={op}>{opLabel[op]}</option>)}
          </select>
        </label>
        {draft.op !== 'isNull' && <label className="rho-table-filter-field">
          <span>{uiText("Value")}</span>
          <input ref={filterValueInput} aria-label={uiText("Value")} aria-invalid={!!draftInvalidHint} placeholder={draft.op === 'lt' || draft.op === 'gt' || draftColumn.type === 'number' ? uiText("e.g. 25") : draftColumn.type === 'boolean' ? uiText("true or false") : uiText("Enter value…")} value={draft.value} onChange={e => setDraft({ ...draft, value: e.target.value })} />
        </label>}
        {draftInvalidHint && <p role="alert" style={{ margin: 0, fontSize: 11.5, color: 'var(--color-failed, #b13f38)' }}>{draftInvalidHint}</p>}
        <div className="rho-table-filter-foot">
          <button className="rho-table-btn quiet" type="button" onClick={() => setDraft(null)}>{uiText("Cancel")}</button>
          <button className="rho-table-btn primary" type="submit" disabled={!draftValid}>{uiText("Apply")}</button>
        </div>
      </form>, document.body)}
    </div>}
    {meta?.columns.some(c => isNumericColumn(c, sampleRows.current)) && (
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
    <button type="button" className="rho-table-btn rho-table-density-btn" aria-pressed={density === 'comfortable'} title={density === 'compact' ? uiText("Row spacing: Compact (click for Cozy)") : uiText("Row spacing: Cozy (click for Compact)")} onClick={() => chooseDensity(density === 'compact' ? 'comfortable' : 'compact')}>
      <DensityIcon /><span>{density === 'compact' ? uiText("Compact") : uiText("Cozy")}</span>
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
      ? (firstCol && rowData[firstCol] !== undefined && rowData[firstCol] !== null ? String(rowData[firstCol]) : uiText("Row {0}", (rowIndex ?? 0) + 1))
      : undefined;
    setCtxMenu({ x: e.clientX, y: e.clientY, column, rowIndex, rowData, rowLabel });
  };
  const minimapTicks = useMemo(
    () => buildMinimapTicks(meta?.filtered ?? 0, meta?.entityKey, rowNoteMarks, rowDispositions, loadedRowsMap.current),
    [meta?.filtered, meta?.entityKey, rowNoteMarks, rowDispositions],
  );
  const dispSummary = useMemo(
    () => buildDispositionSummary(rowDispositions, meta?.entityKey, loadedRowsMap.current),
    [rowDispositions, meta?.entityKey, meta?.filtered],
  );
  const pickedCount = meta?.entityKey ? selected : pickedIndices.size;
  return <div ref={root} className={'rho-table' + (pickedCount > 0 ? ' has-selection' : '')} data-rho-view-state={!meta && !failure ? 'loading' : failure && !meta ? 'error' : 'ready'}>
    {headerTarget ? (active ? createPortal(<>{metaControls}{actionControls}</>, headerTarget, 'table-bar-' + view.id) : null) : <div className="rho-table-bar" role="toolbar" aria-label={uiText("Table")}>
      {metaControls}
      {actionControls}
    </div>}
    {meta && (
      <TableFocusBar
        focus={focusResolution}
        sortScope={sortResolution}
        requestedSort={activeSort}
        filterSummary={filterSummary}
        onShowAllColumns={showAllColumns}
        onOpenColumns={colsCount > 1 ? openColumns : undefined}
        onClearSort={sortResolution.applied ? clearSort : undefined}
      />
    )}
    {failure && meta && <div role="alert" className="rho-table-alert">
      <span>{presentationText(failure)}</span>
      {filter && <button type="button" className="rho-table-btn" onClick={() => openFilter()}>{uiText("Edit filter")}</button>}
      {filter && <button type="button" className="rho-table-btn primary" onClick={() => applyFilter(null)}>{uiText("Remove filter")}</button>}
      {!filter && onOpenText && <button type="button" className="rho-table-btn" onClick={onOpenText}>{uiText("Open as text")}</button>}
      {!filter && <button type="button" className="rho-table-btn" onClick={() => { setFailure(''); setFailureInfo(null); setAttempt(n => n + 1); api.current?.purgeInfiniteCache(); }}>{uiText("Try again")}</button>}
    </div>}
    {observationFailure && <div role="status" className="rho-table-status">{observationFailure}</div>}
    <div className={'rho-table-stage' + (more ? ' has-more' : '') + (scrolledLeft && activePinned.size > 0 ? ' has-left-scroll' : '')} onContextMenu={handleStageContextMenu}>
      {!meta && failure && <div className="rho-table-unavailable" role="status">
        <p className="rho-table-unavailable-msg">{presentationText(failure)}</p>
        <div className="rho-table-unavailable-actions">
          {onOpenText && <button type="button" className="rho-table-btn" onClick={onOpenText}>{uiText("Open as text")}</button>}
          <button type="button" className="rho-table-btn" onClick={() => { setFailure(''); setFailureInfo(null); setAttempt(n => n + 1); api.current?.purgeInfiniteCache(); }}>{uiText("Try again")}</button>
        </div>
        <details className="rho-table-unavailable-details">
          <summary>{uiText("Details")}</summary>
          <dl>
            {failureInfo?.path && <><dt>{uiText("Path")}</dt><dd>{failureInfo.path}</dd></>}
            {failureInfo?.kind && <><dt>{uiText("Status")}</dt><dd>{failureInfo.kind}{failureInfo.code ? ' · ' + failureInfo.code : ''}</dd></>}
            {resource && <><dt>{uiText("Version")}</dt><dd>{resource.version.slice(0, 12)}</dd></>}
          </dl>
        </details>
      </div>}
      {meta && <TableGrid theme={themes[density]} rowModelType="infinite" datasource={datasource} cacheBlockSize={pageRows} maxBlocksInCache={8} blockLoadDebounceMillis={60} suppressMultiSort maintainColumnOrder maxConcurrentDatasourceRequests={1} columnDefs={columnDefs}
        overlayNoRowsTemplate={filterFailed ? filterErrorOverlay() : '<span class="rho-table-empty">' + (filter ? uiText("No matching rows.") : uiText("No rows.")) + '</span>'}
        // Columns take their contents' width, headers included, so a number is never cut to
        // an ellipsis that hides its exponent; wide tables virtualize horizontally and pre-size from a sample.
        defaultColDef={defaultColDef} suppressColumnVirtualisation={!isWide}
        selectionColumnDef={selectionColumnDef}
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
        rowSelection={meta?.entityKey && meta.namespace && selectable ? checkboxSelection : undefined}
        onModelUpdated={e => { if (meta.entityKey) e.api.forEachNode(node => { if (node.data) { const on = entities.current.has(String(node.data[meta.entityKey!])); if (node.isSelected() !== on) node.setSelected(on); } }); refreshFigureMatch(false); updateRange(); schedule.current(); }}
        onViewportChanged={() => { updateRange(); schedule.current(); }}
        onBodyScroll={e => { schedule.current(); if (e.direction === 'horizontal') measureScroll(); else updateRange(); }}
        onSortChanged={e => { handleGridSortChanged(e.api); clearPages(); schedule.current(); }}
        onColumnResized={e => { if (e.source === 'uiColumnResized') userResized.current = true; measureScroll(); schedule.current(); }}
        onRowClicked={onRowClicked}
        onRowSelected={onSelection}
        gridRef={api} />}
      {onAddRowNote && pickedCount > 0 && (
        <div className="rho-table-sel-float" role="toolbar" aria-label={uiText("Selected rows actions")}>
          <span>{pickedCount} {pickedCount === 1 ? uiText("row") : uiText("rows")} {uiText("selected")}</span>
          <button
            type="button"
            data-sticky-pin="true"
            className="rho-table-sel-stick-btn"
            onClick={e => triggerSelectionNote(e.currentTarget.getBoundingClientRect())}
          >
            <StickyMiniIcon plus />
            <span>{uiText("Stick note")}</span>
          </button>
          <button type="button" className="rho-table-sel-clear" aria-label={uiText("Clear selection")} title={uiText("Clear selection")} onClick={clearPickedRows}>×</button>
        </div>
      )}
      {minimapTicks.length > 0 && (
        <div className="rho-table-minimap" aria-label={uiText("Row markers")}>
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
      <div className="rho-plan-pop" style={{ left: openPlan.left, top: openPlan.top }} role="dialog" aria-label={uiText("Planned column preview")}>
        <div className="rho-plan-pop-head">
          <span>✦ {openPlan.plan.agentName ?? 'Agent'} {uiText("· Planned next")}</span>
          <button type="button" className="rho-table-chip-clear" aria-label={uiText("Close")} onClick={() => setOpenPlan(null)}>×</button>
        </div>
        <strong className="rho-plan-pop-title">{openPlan.plan.headerLabel}</strong>
        <p className="rho-plan-pop-desc">{openPlan.plan.description ?? uiText("Declared preview column — not yet computed.")}</p>
        {onClearPreview && (
          <div className="rho-plan-pop-foot">
            <button type="button" className="rho-table-cols-link" onClick={() => { onClearPreview(openPlan.plan.previewId); setOpenPlan(null); }}>
              {uiText("Dismiss preview")}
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
            <span>{uiText("Stick note on")} {ctxMenu.rowLabel}</span>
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
            <span>{uiText("Stick note on")} {pickedCount} {uiText("selected rows")}</span>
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
            <span>{uiText("Stick note on column")} {ctxMenu.column}</span>
          </button>
        )}
      </div>,
      document.body,
    )}
    {(locusSummary || dispSummary) && (
      <footer className="rho-table-foot" role="status">
        <span>{meta ? `${meta.total.toLocaleString()} ${meta.total === 1 ? uiText("row") : uiText("rows")}` : ''}</span>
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
export { ObjectTableView, type ObjectTableViewProps, type ObjectTablePage, type ObjectTableFilter, type ObjectTableSort, type ObjectTableColumnMeta } from './ui-object-table.js';
export * from './focus-columns.js';

function buildMinimapTicks(
  total: number,
  entityKey: string | null | undefined,
  rowNoteMarks: readonly TableRowNoteMark[],
  rowDispositions: readonly TableRowDisposition[],
  loadedRows: Map<number, Record<string, unknown>>,
) {
  if (!total) return [];
  const ticks: Array<{ key: string; topPct: number; kind: 'note' | 'note-agent' | 'disp'; title: string; rowIndex: number; annotationId?: string }> = [];
  for (const mark of rowNoteMarks) {
    for (const idx of (mark.rowIndices ?? []).slice(0, 6)) {
      ticks.push({ key: `n:${mark.annotationId}:${idx}`, topPct: Math.min(98, Math.max(1, (idx / Math.max(1, total - 1)) * 100)), kind: mark.isAgent ? 'note-agent' : 'note', title: mark.label, rowIndex: idx, annotationId: mark.annotationId });
    }
  }
  if (rowDispositions.length) {
    let dispTicks = 0;
    for (const [idx, row] of loadedRows.entries()) {
      if (dispTicks >= 32) break;
      const d = rowDispositions.find(x => rowMatchesDisposition(row, x, entityKey));
      if (d) {
        ticks.push({ key: `d:${d.previewId}:${idx}`, topPct: Math.min(98, Math.max(1, (idx / Math.max(1, total - 1)) * 100)), kind: 'disp', title: uiText("{0} (row {1})", d.badgeLabel, idx + 1), rowIndex: idx });
        dispTicks++;
      }
    }
  }
  return ticks;
}

function buildDispositionSummary(
  rowDispositions: readonly TableRowDisposition[],
  entityKey: string | null | undefined,
  loadedRows: Map<number, Record<string, unknown>>,
): string | null {
  if (!rowDispositions.length) return null;
  const explicit = rowDispositions.map(d => d.summary).filter(Boolean).join(' · ');
  if (explicit) return explicit;
  let matched = 0;
  for (const row of loadedRows.values()) {
    if (rowDispositions.some(d => rowMatchesDisposition(row, d, entityKey))) matched++;
  }
  return uiText("{0} marked {1} loaded {2} ({3}) · preview only", rowDispositions[0]!.agentName ?? 'Agent', matched, matched === 1 ? 'row' : 'rows', rowDispositions[0]!.badgeLabel);
}
