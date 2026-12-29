import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { GridApi, IHeaderParams } from 'ag-grid-community';
import { formatLabel, presentationText, uiText } from '@rho-workspace/plugin-contracts/ui-language';
import {
  extractTableViewFocusProps,
  normalizeFocusColumns,
  projectColumnsByFocus,
  reorderFocusColumn,
  resolveFocusColumns,
  resolveSortScope,
  summarizeMissingColumns,
  tableSortEqual,
  toggleFocusColumn,
  type FocusColumnsResolution,
  type SortScopeResolution,
  type TableSortSpec,
} from './focus-columns.js';
import { cellSpan } from './ui-grid.js';
import { readDensity, subscribeDensity, writeDensity, type Density, type TableColumn } from './ui-shared.js';

export const FilterIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>;
export const ColumnsIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></svg>;
export const PinIcon = () => <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z" /></svg>;
export const DensityIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>;
export const filterErrorOverlay = () => '<span class="rho-table-empty">' + uiText("Filter could not be applied. Edit or remove the filter above.") + '</span>';
export const wideThreshold = 24;
export const autoPinThreshold = 10;

// Runtime-equivalent to uiText for new table-focus strings whose zh-CN catalog entries
// are merged at the Wave Gate; translates automatically once added to zh-CN.ts.
const focusUiText = (source: string, ...values: unknown[]) => formatLabel(presentationText(source), values);

export interface TableFocusBarProps {
  focus: FocusColumnsResolution;
  sortScope: SortScopeResolution;
  requestedSort?: TableSortSpec;
  filterSummary?: string | null;
  onShowAllColumns: () => void;
  onOpenColumns?: () => void;
  onClearSort?: () => void;
}

export function TableFocusBar({
  focus,
  sortScope,
  requestedSort,
  filterSummary,
  onShowAllColumns,
  onOpenColumns,
  onClearSort,
}: TableFocusBarProps) {
  const showBar = focus.active || focus.missingColumns.length > 0 || !!sortScope.applied || sortScope.missingColumn;
  if (!showBar) return null;

  const missingSummary = focus.missingColumns.length > 0 ? summarizeMissingColumns(focus.missingColumns) : '';
  const sortArrow = sortScope.applied?.direction === 'desc' ? '↓' : '↑';
  const barState = focus.active ? 'focused' : focus.fallbackToAll ? 'fallback' : 'status';

  return (
    <div
      role="status"
      aria-label={focusUiText("Table focus and sort status")}
      className="rho-table-status"
      data-rho-focus-bar={barState}
      style={{ flexWrap: 'wrap', justifyContent: 'space-between', gap: '4px 10px' }}
    >
      <div style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px 10px', minWidth: 0 }}>
        {focus.active && (
          <span
            data-rho-focus-summary=""
            style={{ fontWeight: 600, color: 'var(--color-accent-strong, #164e3c)' }}
          >
            {focusUiText("Focused {0} / {1} columns", focus.focusedCount, focus.totalCount)}
          </span>
        )}
        {focus.fallbackToAll && (
          <span
            data-rho-focus-fallback="true"
            style={{ color: 'var(--color-amber-text, #9c5b10)' }}
          >
            {focusUiText("Focused columns unavailable in this version ({0}). Showing all {1} columns.", missingSummary, focus.totalCount)}
          </span>
        )}
        {!focus.fallbackToAll && focus.missingColumns.length > 0 && (
          <span
            data-rho-focus-missing={focus.missingColumns.join(',')}
            style={{ color: 'var(--color-amber-text, #9c5b10)' }}
          >
            {focusUiText("Missing in this version: {0}", missingSummary)}
          </span>
        )}
        {filterSummary && (
          <span data-rho-focus-filter="" style={{ color: 'var(--color-ink, #202927)' }}>
            {uiText("Filter")}: {filterSummary}
          </span>
        )}
        {sortScope.applied && (
          <span
            data-rho-sort-scope={sortScope.sampleOnly ? 'sample-only' : 'full-table'}
            title={sortScope.sampleOnly ? focusUiText("Only a partial page is loaded; sorting does not cover the full table.") : undefined}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              color: sortScope.sampleOnly ? 'var(--color-amber-text, #9c5b10)' : 'var(--color-ink, #202927)',
            }}
          >
            <span>
              {sortScope.sampleOnly
                ? focusUiText("Sorted by {0} {1} (loaded page only)", sortScope.applied.column, sortArrow)
                : focusUiText("Sorted by {0} {1}", sortScope.applied.column, sortArrow)}
            </span>
            {onClearSort && (
              <button
                type="button"
                className="rho-table-chip-clear"
                aria-label={focusUiText("Clear sort")}
                title={focusUiText("Clear sort")}
                onClick={onClearSort}
              >
                ×
              </button>
            )}
          </span>
        )}
        {!sortScope.applied && sortScope.missingColumn && requestedSort && (
          <span
            data-rho-sort-scope="missing"
            style={{ color: 'var(--color-amber-text, #9c5b10)' }}
          >
            {focusUiText("Sort column unavailable in this version: {0}", requestedSort.column)}
          </span>
        )}
      </div>
      {(focus.active || focus.missingColumns.length > 0) && (
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none', marginLeft: 'auto' }}>
          {onOpenColumns && (
            <button
              type="button"
              className="rho-table-cols-link"
              data-rho-action="choose-columns"
              onClick={onOpenColumns}
            >
              {focusUiText("Choose columns")}
            </button>
          )}
          <button
            type="button"
            className="rho-table-btn"
            data-rho-action="show-all-columns"
            onClick={onShowAllColumns}
          >
            {focusUiText("Show all columns")}
          </button>
        </div>
      )}
    </div>
  );
}

export interface TableColumnsPopoverProps {
  columns: readonly TableColumn[];
  focus: FocusColumnsResolution;
  hiddenCols: ReadonlySet<string>;
  activePinned: ReadonlySet<string>;
  hasColCustomization: boolean;
  colQuery: string;
  setColQuery: (value: string) => void;
  colSearchInput: RefObject<HTMLInputElement | null>;
  popStyle?: CSSProperties;
  overlayByCol: ReadonlyMap<string, { noteCount?: number; hasAgentNote?: boolean }>;
  onIsolateMatching: (matchingNames: string[]) => void;
  onShowAllColumns: () => void;
  onResetColumns: () => void;
  onToggleColumn: (name: string) => void;
  onReorderFocusColumn?: (name: string, delta: -1 | 1) => void;
  onJumpToColumn: (name: string) => void;
  onToggleColumnPin: (name: string) => void;
  onColumnNote?: (name: string) => void;
}

export function TableColumnsPopover({
  columns,
  focus,
  hiddenCols,
  activePinned,
  hasColCustomization,
  colQuery,
  setColQuery,
  colSearchInput,
  popStyle,
  overlayByCol,
  onIsolateMatching,
  onShowAllColumns,
  onResetColumns,
  onToggleColumn,
  onReorderFocusColumn,
  onJumpToColumn,
  onToggleColumnPin,
  onColumnNote,
}: TableColumnsPopoverProps) {
  const colsCount = columns.length;
  const focusedSet = focus.active ? new Set(focus.visibleColumns) : null;
  const visibleColsCount = focus.active ? focus.focusedCount : colsCount - hiddenCols.size;
  const colWords = colQuery.trim().toLocaleLowerCase();
  const byName = new Map(columns.map(c => [c.name, c]));
  const matching = (col: TableColumn) => !colWords || col.name.toLocaleLowerCase().includes(colWords);
  const matchingCols = columns.filter(matching);
  const focusedCols = focus.active
    ? focus.visibleColumns.map(name => byName.get(name)).filter((c): c is TableColumn => !!c && matching(c))
    : [];
  const otherCols = focus.active
    ? columns.filter(c => !focusedSet!.has(c.name) && matching(c))
    : matchingCols;

  const renderRow = (c: TableColumn, focusIndex?: number) => {
    const visible = focus.active ? focusedSet!.has(c.name) : !hiddenCols.has(c.name);
    const pinned = activePinned.has(c.name);
    const ov = overlayByCol.get(c.name);
    return (
      <div key={c.name} className="rho-table-col-row">
        <input
          type="checkbox"
          aria-label={(uiText("Show") + " ") + c.name}
          checked={visible}
          disabled={visible && visibleColsCount <= 1}
          onChange={() => onToggleColumn(c.name)}
        />
        <button
          type="button"
          className={'rho-table-col-jump' + (visible ? '' : ' hidden')}
          title={(uiText("Jump to") + " ") + c.name}
          onClick={() => onJumpToColumn(c.name)}
        >
          <span>{c.name}</span>
          {c.type !== 'string' && <span className="rho-table-col-badge">{c.type === 'number' ? '#' : 'T/F'}</span>}
        </button>
        {focus.active && focusIndex !== undefined && onReorderFocusColumn && focus.visibleColumns.length > 1 && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 1, flex: 'none' }}>
            <button
              type="button"
              className="rho-table-cols-link"
              style={{ minHeight: 20, padding: '0 4px', opacity: focusIndex === 0 ? 0.35 : 0.85 }}
              disabled={focusIndex === 0}
              aria-label={focusUiText("Move {0} earlier", c.name)}
              title={focusUiText("Move {0} earlier", c.name)}
              onClick={() => onReorderFocusColumn(c.name, -1)}
            >
              ↑
            </button>
            <button
              type="button"
              className="rho-table-cols-link"
              style={{ minHeight: 20, padding: '0 4px', opacity: focusIndex === focus.visibleColumns.length - 1 ? 0.35 : 0.85 }}
              disabled={focusIndex === focus.visibleColumns.length - 1}
              aria-label={focusUiText("Move {0} later", c.name)}
              title={focusUiText("Move {0} later", c.name)}
              onClick={() => onReorderFocusColumn(c.name, 1)}
            >
              ↓
            </button>
          </span>
        )}
        <button
          type="button"
          className={'rho-table-col-pin' + (pinned ? ' on' : '')}
          aria-pressed={pinned}
          aria-label={(pinned ? (uiText("Unpin") + " ") : (uiText("Pin") + " ")) + c.name}
          title={pinned ? uiText("Unpin from left") : uiText("Pin to left")}
          onClick={() => onToggleColumnPin(c.name)}
        >
          <PinIcon />
        </button>
        {onColumnNote && (
          <button
            type="button"
            className={'rho-table-col-note-btn' + (ov?.noteCount ? (ov.hasAgentNote ? ' agent-note' : ' has-note') : '')}
            title={ov?.noteCount ? uiText("Open note on {0}", c.name) : uiText("Pin a sticky note on column {0}", c.name)}
            onClick={() => onColumnNote(c.name)}
          >
            {ov?.noteCount ? uiText("Note ({0})", ov.noteCount) : uiText("+Note")}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="rho-table-cols-pop" role="dialog" aria-label={uiText("Columns")} style={popStyle}>
      <div className="rho-table-cols-head">
        <span>
          {focus.active
            ? focusUiText("Focused {0} / {1} columns", focus.focusedCount, focus.totalCount)
            : <>{uiText("Columns (")}{visibleColsCount}/{colsCount})</>}
        </span>
        <div className="rho-table-cols-head-actions">
          {colWords && matchingCols.length > 0 && matchingCols.length < colsCount && (
            <button
              type="button"
              className="rho-table-cols-link"
              title={uiText("Hide all columns except these matches and pinned columns")}
              onClick={() => onIsolateMatching(matchingCols.map(c => c.name))}
            >
              {uiText("Only these")}
            </button>
          )}
          {(focus.active || focus.missingColumns.length > 0) ? (
            <button type="button" className="rho-table-cols-link" onClick={onShowAllColumns}>
              {focusUiText("Show all columns")}
            </button>
          ) : hiddenCols.size > 0 ? (
            <button type="button" className="rho-table-cols-link" onClick={onShowAllColumns}>
              {uiText("Show all")}
            </button>
          ) : null}
          {hasColCustomization && (
            <button type="button" className="rho-table-cols-link" onClick={onResetColumns}>
              {uiText("Reset")}
            </button>
          )}
        </div>
      </div>
      {focus.missingColumns.length > 0 && (
        <div style={{ fontSize: 11.5, color: 'var(--color-amber-text, #9c5b10)', lineHeight: 1.4 }}>
          {focusUiText("Missing in this version: {0}", summarizeMissingColumns(focus.missingColumns))}
        </div>
      )}
      <input
        ref={colSearchInput}
        className="rho-table-cols-search"
        type="search"
        aria-label={uiText("Find column")}
        placeholder={uiText("Find column to jump or pin…")}
        value={colQuery}
        onChange={e => setColQuery(e.target.value)}
      />
      <div className="rho-table-cols-list">
        {matchingCols.length > 0 ? (
          focus.active ? (
            <>
              {focusedCols.length > 0 && (
                <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--color-accent-strong, #164e3c)', padding: '2px 6px 1px' }}>
                  {focusUiText("Focused order")}
                </div>
              )}
              {focusedCols.map(c => renderRow(c, focus.visibleColumns.indexOf(c.name)))}
              {otherCols.length > 0 && (
                <div style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--color-meta, #68736f)', padding: '6px 6px 1px' }}>
                  {focusUiText("Other columns")}
                </div>
              )}
              {otherCols.map(c => renderRow(c))}
            </>
          ) : (
            matchingCols.map(c => renderRow(c))
          )
        ) : (
          <p className="rho-table-cols-empty">{uiText("No columns match “")}{colQuery.trim()}”.</p>
        )}
      </div>
    </div>
  );
}

export function sortableHeader(row: HTMLElement, { column, enableSorting, progressSort }: IHeaderParams, colName: string, multiSort: boolean) {
  row.className = 'rho-th-inner';
  row.onclick = e => {
    if (enableSorting && !(e.target as HTMLElement).closest('button')) progressSort(multiSort && e.shiftKey);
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
  return () => column.removeEventListener('sortChanged', sync);
}

// AG Grid keeps one outstanding request. Release its slot even when the query
// changed, without applying stale rows, counts, diagnostics or display receipts.
export function usePageGeneration() {
  const generation = useRef(0);
  const invalidate = () => { generation.current++; };
  useEffect(() => invalidate, []);
  const begin = () => {
    const started = generation.current;
    return () => started === generation.current;
  };
  return { begin, invalidate };
}

type ColumnActions = {
  ids: string[] | undefined;
  total: number;
  defaultPinned: Set<string>;
  measureScroll: () => void;
  updateRange: () => void;
  userResized: React.RefObject<boolean>;
  fitColumns: () => void;
};

export function useTableControls(syncDensity = true) {
  const [filterColQuery, setFilterColQuery] = useState('');
  const [colsOpen, setColsOpen] = useState(false);
  const [colQuery, setColQuery] = useState('');
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());
  const [pinnedCols, setPinnedCols] = useState<Set<string> | null>(null);
  const [flashCol, setFlashCol] = useState<string | null>(null);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpDraft, setJumpDraft] = useState('');
  const [density, setDensity] = useState<Density>(readDensity);
  const api = useRef<GridApi | null>(null);
  const filterWrap = useRef<HTMLDivElement | null>(null);
  const filterValueInput = useRef<HTMLInputElement | null>(null);
  const colsWrap = useRef<HTMLDivElement | null>(null);
  const colSearchInput = useRef<HTMLInputElement | null>(null);
  const jumpWrap = useRef<HTMLDivElement | null>(null);
  const jumpInput = useRef<HTMLInputElement | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => syncDensity ? subscribeDensity(setDensity) : undefined, [syncDensity]);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  const chooseDensity = (next: Density) => { setDensity(next); writeDensity(next); };

  function columnActions({ ids, total, defaultPinned, measureScroll, updateRange, userResized, fitColumns }: ColumnActions) {
    const toggleColumnVisible = (name: string) => {
      if (!ids) return;
      setHiddenCols(prev => {
        const next = new Set(prev);
        if (next.has(name)) {
          next.delete(name);
          api.current?.setColumnsVisible([name], true);
        } else {
          if (ids.length - next.size <= 1) return prev;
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
      if (!ids) return;
      const all = ids;
      setHiddenCols(new Set());
      setPinnedCols(null);
      userResized.current = false;
      api.current?.setColumnsVisible(all, true);
      api.current?.setColumnsPinned(all, null);
      if (defaultPinned.size) api.current?.setColumnsPinned([...defaultPinned], 'left');
      fitColumns();
    };
    const jumpToRow = (rowNum: number) => {
      if (!total || !api.current) return;
      const idx = Math.max(0, Math.min(total - 1, Math.floor(rowNum) - 1));
      api.current.ensureIndexVisible(idx, 'top');
      setJumpOpen(false);
      requestAnimationFrame(updateRange);
    };
    return { toggleColumnVisible, toggleColumnPin, jumpToColumn, resetColumns, jumpToRow };
  }
  return {
    filterColQuery, setFilterColQuery, colsOpen, setColsOpen, colQuery, setColQuery, hiddenCols,
    setHiddenCols, pinnedCols, flashCol, jumpOpen, setJumpOpen, jumpDraft, setJumpDraft, density,
    chooseDensity, api, filterWrap, filterValueInput, colsWrap, colSearchInput, jumpWrap, jumpInput,
    columnActions, setPinnedCols,
  };
}

export interface TableFocusAndSortInput {
  viewProps: Record<string, unknown> | undefined;
  focusColumns?: readonly string[] | null;
  sort?: TableSortSpec | null;
  samplePageOnly?: boolean;
  onFocusColumnsChange?: (columns: string[] | undefined) => void;
  onSortChange?: (sort: TableSortSpec | undefined) => void;
  columns: readonly TableColumn[];
  api: RefObject<GridApi | null>;
  setHiddenCols: (next: Set<string>) => void;
  setColsOpen: (open: boolean) => void;
  fitColumns: () => void;
  measureScroll: () => void;
  toggleColumnVisible: (name: string) => void;
  jumpToColumn: (name: string) => void;
  resetColumns: () => void;
}

export function useTableFocusAndSort(input: TableFocusAndSortInput) {
  const {
    viewProps, focusColumns, sort, samplePageOnly, onFocusColumnsChange, onSortChange,
    columns, api, setHiddenCols, setColsOpen, fitColumns, measureScroll,
    toggleColumnVisible, jumpToColumn, resetColumns,
  } = input;
  const incoming = useMemo(
    () => extractTableViewFocusProps(viewProps, focusColumns, sort),
    [viewProps, focusColumns, sort],
  );
  const incomingFocusKey = useMemo(() => JSON.stringify(incoming.focusColumns ?? null), [incoming.focusColumns]);
  const incomingSortKey = useMemo(() => JSON.stringify(incoming.sort ?? null), [incoming.sort]);
  const [activeFocus, setActiveFocus] = useState<string[] | undefined>(() => incoming.focusColumns);
  const [activeSort, setActiveSort] = useState<TableSortSpec | undefined>(() => incoming.sort);
  const lastIncomingFocusKey = useRef(incomingFocusKey);
  useEffect(() => {
    if (lastIncomingFocusKey.current === incomingFocusKey) return;
    lastIncomingFocusKey.current = incomingFocusKey;
    setActiveFocus(incoming.focusColumns);
  }, [incomingFocusKey, incoming.focusColumns]);
  const lastIncomingSortKey = useRef(incomingSortKey);
  useEffect(() => {
    if (lastIncomingSortKey.current === incomingSortKey) return;
    lastIncomingSortKey.current = incomingSortKey;
    setActiveSort(incoming.sort);
  }, [incomingSortKey, incoming.sort]);
  const activeSortRef = useRef(activeSort);
  activeSortRef.current = activeSort;
  const onFocusChangeRef = useRef(onFocusColumnsChange);
  onFocusChangeRef.current = onFocusColumnsChange;
  const onSortChangeRef = useRef(onSortChange);
  onSortChangeRef.current = onSortChange;

  const allColumnNames = useMemo(() => columns.map(c => c.name), [columns]);
  const focusResolution = useMemo(
    () => resolveFocusColumns(allColumnNames, activeFocus),
    [allColumnNames, activeFocus],
  );
  const projectedColumns = useMemo(
    () => projectColumnsByFocus(columns, focusResolution),
    [columns, focusResolution],
  );
  const isSamplePageOnly = Boolean(samplePageOnly ?? (viewProps as { samplePageOnly?: unknown } | undefined)?.samplePageOnly);
  const sortResolution = useMemo(
    () => resolveSortScope(activeSort, allColumnNames, isSamplePageOnly),
    [activeSort, allColumnNames, isSamplePageOnly],
  );
  const sortAppliedRef = useRef(sortResolution.applied);
  sortAppliedRef.current = sortResolution.applied;
  const focusOrderKey = focusResolution.visibleColumns.join('\0');
  const hiddenSortColumn = focusResolution.active && sortResolution.applied && !focusResolution.visibleColumns.includes(sortResolution.applied.column)
    ? sortResolution.applied.column
    : null;

  useEffect(() => {
    const grid = api.current;
    if (!grid || grid.isDestroyed() || !columns.length) return;
    const applied = sortResolution.applied;
    const currentSorted = grid.getColumnState().find(s => s.sort === 'asc' || s.sort === 'desc');
    const wantCol = applied ? applied.column : null;
    const wantDir = applied ? applied.direction : null;
    if ((currentSorted?.colId ?? null) === wantCol && (currentSorted?.sort ?? null) === wantDir) return;
    grid.applyColumnState({
      state: wantCol && wantDir ? [{ colId: wantCol, sort: wantDir }] : [],
      defaultState: { sort: null },
    });
  }, [columns.length, sortResolution.applied?.column, sortResolution.applied?.direction, focusOrderKey, hiddenSortColumn, api]);

  const updateFocusColumns = useCallback((next: readonly string[] | undefined) => {
    const normalized = normalizeFocusColumns(next);
    setActiveFocus(normalized);
    setHiddenCols(new Set());
    onFocusChangeRef.current?.(normalized);
    requestAnimationFrame(measureScroll);
  }, [setHiddenCols, measureScroll]);

  const showAllColumns = useCallback(() => {
    setActiveFocus(undefined);
    setHiddenCols(new Set());
    if (columns.length) api.current?.setColumnsVisible(columns.map(c => c.name), true);
    onFocusChangeRef.current?.(undefined);
    requestAnimationFrame(() => { fitColumns(); measureScroll(); });
  }, [columns, api, setHiddenCols, fitColumns, measureScroll]);

  const handleResetColumns = useCallback(() => {
    setActiveFocus(undefined);
    onFocusChangeRef.current?.(undefined);
    resetColumns();
  }, [resetColumns]);

  const clearSort = useCallback(() => {
    activeSortRef.current = undefined;
    setActiveSort(undefined);
    onSortChangeRef.current?.(undefined);
    const grid = api.current;
    if (grid && !grid.isDestroyed()) grid.applyColumnState({ state: [], defaultState: { sort: null } });
  }, [api]);

  const handleGridSortChanged = useCallback((gridApi: GridApi) => {
    const sorted = gridApi.getColumnState().find(s => s.sort === 'asc' || s.sort === 'desc');
    const nextSort: TableSortSpec | undefined = sorted && (sorted.sort === 'asc' || sorted.sort === 'desc')
      ? { column: sorted.colId, direction: sorted.sort }
      : undefined;
    if (!tableSortEqual(activeSortRef.current, nextSort)) {
      activeSortRef.current = nextSort;
      setActiveSort(nextSort);
      onSortChangeRef.current?.(nextSort);
    }
  }, []);

  const handleToggleColumn = useCallback((name: string) => {
    if (focusResolution.active) {
      updateFocusColumns(toggleFocusColumn(allColumnNames, focusResolution.visibleColumns, name));
      return;
    }
    toggleColumnVisible(name);
  }, [focusResolution.active, focusResolution.visibleColumns, allColumnNames, updateFocusColumns, toggleColumnVisible]);

  const handleReorderFocusColumn = useCallback((name: string, delta: -1 | 1) => {
    if (!focusResolution.active) return;
    updateFocusColumns(reorderFocusColumn(focusResolution.visibleColumns, name, delta));
  }, [focusResolution.active, focusResolution.visibleColumns, updateFocusColumns]);

  const handleJumpToColumn = useCallback((name: string) => {
    if (focusResolution.active && !focusResolution.visibleColumns.includes(name)) {
      updateFocusColumns([...focusResolution.visibleColumns, name]);
      setColsOpen(false);
      requestAnimationFrame(() => requestAnimationFrame(() => jumpToColumn(name)));
      return;
    }
    jumpToColumn(name);
  }, [focusResolution.active, focusResolution.visibleColumns, updateFocusColumns, setColsOpen, jumpToColumn]);

  return {
    allColumnNames,
    activeSort,
    focusResolution,
    projectedColumns,
    sortResolution,
    sortAppliedRef,
    focusOrderKey,
    hiddenSortColumn,
    updateFocusColumns,
    showAllColumns,
    handleResetColumns,
    clearSort,
    handleGridSortChanged,
    handleToggleColumn,
    handleReorderFocusColumn,
    handleJumpToColumn,
  };
}
