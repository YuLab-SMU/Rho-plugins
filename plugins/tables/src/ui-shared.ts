import { uiLocale, uiText } from '@rho-workspace/plugin-contracts/ui-language';
// Shared AG Grid theme, density preference, filter value conversion and column width estimation
// used by both resource-backed TableView and figure-linked FigureTableView.
import { themeQuartz } from 'ag-grid-community';
import { formatCell } from './ui-card-model.js';

import type { TableColumn, TableFilter } from './filter.js';
export type { TableColumn, TableFilter } from './filter.js';
export type Density = 'compact' | 'comfortable';

// AG Grid applies new object identities as option changes, even for equal values.
// Rebuilding unchanged columns schedules per-row work while a background tab cannot paint.
export const defaultColDef = { resizable: true, minWidth: 64 };
export const checkboxSelection = { mode: 'multiRow', checkboxes: true, headerCheckbox: false, enableClickSelection: false } as const;

export const pageRows = 200;
const densityKey = 'rho.table.density.v1';

export function readDensity(): Density {
  try { return localStorage.getItem(densityKey) === 'comfortable' ? 'comfortable' : 'compact'; }
  catch { return 'compact'; }
}

export function writeDensity(next: Density) {
  try { localStorage.setItem(densityKey, next); } catch { /* preference only */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<Density>('rho-table-density', { detail: next }));
  }
}

export function subscribeDensity(onChange: (next: Density) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = (e: Event) => {
    const next = (e as CustomEvent<Density>).detail;
    if (next === 'compact' || next === 'comfortable') onChange(next);
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === densityKey) onChange(readDensity());
  };
  window.addEventListener('rho-table-density', onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('rho-table-density', onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export const opLabel = { get contains() { return uiText("contains"); }, get eq() { return uiLocale() === 'zh-CN' ? uiText("equals") : 'is'; }, get lt() { return uiText("is below"); }, get gt() { return uiText("is above"); }, get isNull() { return uiText("is empty"); } } as const;

export function filterOps(type: TableColumn['type'], numeric: boolean): TableFilter['op'][] {
  return (Object.keys(opLabel) as TableFilter['op'][]).filter(op => {
    if (op === 'contains') return type === 'string' && !numeric;
    if (op === 'lt' || op === 'gt') return numeric;
    return true;
  });
}

// Listen only while a table popover is open. Escape may cancel an IME candidate.
export function listenForTableEscape(close: () => void) {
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
    close();
  };
  document.addEventListener('compositionstart', onCompStart, true);
  document.addEventListener('compositionend', onCompEnd, true);
  document.addEventListener('keydown', onKey);
  return () => {
    cancelClear();
    document.removeEventListener('compositionstart', onCompStart, true);
    document.removeEventListener('compositionend', onCompEnd, true);
    document.removeEventListener('keydown', onKey);
  };
}

const baseThemeParams = {
  fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
  headerFontSize: 12,
  headerFontWeight: 600,
  headerTextColor: 'var(--color-muted, #596560)',
  headerBackgroundColor: 'var(--color-well, #f3f5f5)',
  backgroundColor: 'var(--color-surface, #ffffff)',
  oddRowBackgroundColor: 'var(--color-table-odd, #f9fbfa)',
  foregroundColor: 'var(--color-ink, #202927)',
  borderColor: 'var(--color-hairline, #e1e6e3)',
  rowBorder: { style: 'solid' as const, width: 1, color: 'var(--color-divider, #edf0ee)' },
  columnBorder: { style: 'solid' as const, width: 1, color: 'var(--color-divider, #edf0ee)' },
  headerColumnBorder: { style: 'solid' as const, width: 1, color: 'var(--color-hairline, #e1e6e3)' },
  headerColumnBorderHeight: '55%',
  rowHoverColor: 'var(--color-hover, #eef2ef)',
  selectedRowBackgroundColor: 'var(--color-selected, #e2eee7)',
  accentColor: 'var(--color-accent, #1e6b52)',
  wrapperBorder: false,
  wrapperBorderRadius: 0,
};

export const rowHeights: Record<Density, number> = { compact: 32, comfortable: 38 };
export const themes: Record<Density, ReturnType<typeof themeQuartz.withParams>> = {
  compact: themeQuartz.withParams({ ...baseThemeParams, fontSize: 12.5, rowHeight: rowHeights.compact, headerHeight: 34, cellHorizontalPaddingScale: 0.65 }),
  comfortable: themeQuartz.withParams({ ...baseThemeParams, fontSize: 13, rowHeight: rowHeights.comfortable, headerHeight: 38, cellHorizontalPaddingScale: 0.85 }),
};

// Sniff whether an undeclared lexical string column holds purely finite numbers in sampled rows
// (used for right-alignment and enabling numeric filter options without altering underlying strings).
export function isNumericColumn(column: TableColumn, sample: Record<string, unknown>[]): boolean {
  if (column.type === 'number') return true;
  if (column.type !== 'string' || !sample.length) return false;
  let seen = 0;
  for (let i = 0; i < Math.min(sample.length, 30); i++) {
    const v = sample[i]?.[column.name];
    if (v === null || v === undefined || v === '') continue;
    const text = String(v).trim();
    if (!text || /^(na|nan|null)$/i.test(text)) continue;
    // Preserve leading-zero identifiers like "00123" as text.
    if (/^0\d+$/.test(text)) return false;
    if (!Number.isFinite(Number(text))) return false;
    seen++;
  }
  return seen > 0;
}

// Converts a typed filter value; numbers and booleans are compared as typed.
export function typedValue(column: TableColumn, raw: string, op?: TableFilter['op']): TableFilter['value'] {
  if (op === 'lt' || op === 'gt' || column.type === 'number') {
    const n = Number(raw);
    return raw.trim() === '' || !Number.isFinite(n) ? undefined : n;
  }
  if (column.type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : undefined;
  return raw;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
function textPx(text: string, font: string) {
  if (measureCtx === undefined) {
    measureCtx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
  }
  if (!measureCtx) return text.length * 8.4;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

export function estimateColWidth(col: TableColumn, sample: Record<string, unknown>[], density: Density, isKey: boolean) {
  const uiFont = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const monoFont = 'ui-monospace, Menlo, Consolas, monospace';
  const headFont = `600 12px ${uiFont}`;
  const cellFont = col.type === 'number' || col.type === 'boolean'
    ? `400 12px ${monoFont}`
    : `400 ${density === 'compact' ? 12.5 : 13}px ${uiFont}`;
  const pad = density === 'compact' ? 30 : 38;
  let width = textPx(col.name, headFont) + pad + 10 + (col.type !== 'string' ? 18 : 0) + (isKey ? 34 : 0);
  const limit = Math.min(sample.length, 30);
  for (let i = 0; i < limit; i++) {
    const v = sample[i]?.[col.name];
    const text = v === null || v === undefined ? 'empty' : typeof v === 'number' ? formatCell(v) : String(v);
    const w = textPx(text, cellFont) + pad;
    if (w > width) width = w;
  }
  const max = col.type === 'number' ? 200 : 260;
  return Math.max(76, Math.min(max, Math.ceil(width)));
}
