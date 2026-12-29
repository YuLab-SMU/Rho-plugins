// Browser-safe, pure helpers for non-destructive table focusColumns projection and sort scope guards.
// Never mutates underlying CSV/TSV files, schema arrays, or caller-supplied props.
export {
  focusColumnsLimits,
  focusColumnsSchema,
  tableSortSchema,
  tableViewPropsSchema,
  normalizeFocusColumns,
  normalizeTableSort,
  resolveFocusColumns,
  resolveSortScope,
  focusColumnsEqual,
  tableSortEqual,
  focusViewCacheKey,
  type TableSortSpec,
  type FocusColumnsResolution,
  type SortScopeResolution,
  type TableViewPropsDescriptor,
} from './contract.js';

import {
  normalizeFocusColumns,
  normalizeTableSort,
  resolveFocusColumns,
  type FocusColumnsResolution,
  type TableSortSpec,
} from './contract.js';

// Resolves effective view focusColumns & sort props: explicit direct props override view.props
// (passing null or [] explicitly clears an inherited view.props value; undefined inherits).
export function extractTableViewFocusProps(
  viewProps: Record<string, unknown> | undefined,
  directFocus?: readonly string[] | null,
  directSort?: TableSortSpec | null,
): { focusColumns: string[] | undefined; sort: TableSortSpec | undefined } {
  const focusSource = directFocus !== undefined ? directFocus : viewProps?.focusColumns;
  const sortSource = directSort !== undefined ? directSort : viewProps?.sort;
  return {
    focusColumns: normalizeFocusColumns(focusSource),
    sort: normalizeTableSort(sortSource),
  };
}

// Projects typed column descriptors in exact focusResolution.visibleColumns order
// without mutating the source columns array.
export function projectColumnsByFocus<T extends { name: string }>(
  columns: readonly T[],
  resolution: FocusColumnsResolution,
): T[] {
  if (!resolution.active) return [...columns];
  const byName = new Map<string, T>();
  for (const col of columns) byName.set(col.name, col);
  const projected: T[] = [];
  for (const name of resolution.visibleColumns) {
    const col = byName.get(name);
    if (col) projected.push(col);
  }
  return projected;
}

// Non-destructively toggles one column inside a focused column list while keeping at least
// one column visible. Returns undefined when all columns in original order are restored.
export function toggleFocusColumn(
  allColumns: readonly string[],
  currentFocus: readonly string[] | undefined,
  column: string,
): string[] | undefined {
  if (!allColumns.includes(column)) return normalizeFocusColumns(currentFocus);
  const res = resolveFocusColumns(allColumns, currentFocus);
  if (!res.active) {
    if (allColumns.length <= 1) return undefined;
    const remaining = allColumns.filter(name => name !== column);
    return remaining.length ? remaining : undefined;
  }
  const exists = res.visibleColumns.includes(column);
  if (exists) {
    if (res.visibleColumns.length <= 1) return [...res.visibleColumns];
    return res.visibleColumns.filter(name => name !== column);
  }
  const next = [...res.visibleColumns, column];
  if (next.length === allColumns.length && next.every((name, idx) => name === allColumns[idx])) {
    return undefined;
  }
  return next;
}

// Non-destructively reorders a focused column earlier (-1) or later (+1).
export function reorderFocusColumn(
  currentFocus: readonly string[],
  column: string,
  delta: -1 | 1,
): string[] {
  const list = [...currentFocus];
  const index = list.indexOf(column);
  if (index < 0) return list;
  const target = index + delta;
  if (target < 0 || target >= list.length) return list;
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item!);
  return list;
}

// Compact bounded display text for missing column names after a table version change.
export function summarizeMissingColumns(missingColumns: readonly string[], maxShown = 4): string {
  const limit = Math.max(1, maxShown);
  if (missingColumns.length <= limit) return missingColumns.join(', ');
  return `${missingColumns.slice(0, limit).join(', ')} +${missingColumns.length - limit}`;
}
