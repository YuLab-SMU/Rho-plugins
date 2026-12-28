import { useEffect, useRef, useState } from 'react';
import type { GridApi, IHeaderParams } from 'ag-grid-community';
import { uiText } from '@rho-workspace/plugin-contracts/ui-language';
import { cellSpan } from './ui-grid.js';
import { readDensity, subscribeDensity, writeDensity, type Density } from './ui-shared.js';

export const FilterIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M3 5h18l-7 8v5l-4 2v-7z" /></svg>;
export const ColumnsIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16M15 4v16" /></svg>;
export const PinIcon = () => <svg width={12} height={12} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1h.5V3h-9v2H8a1 1 0 0 1 1 1z" /></svg>;
export const DensityIcon = () => <svg width={13} height={13} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M4 12h16M4 18h16" /></svg>;
export const filterErrorOverlay = () => '<span class="rho-table-empty">' + uiText("Filter could not be applied. Edit or remove the filter above.") + '</span>';
export const wideThreshold = 24;
export const autoPinThreshold = 10;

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
