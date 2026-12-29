import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { digest } from '@rho-workspace/plugin-contracts';
import { Files } from '@rho-workspace/plugin-files';
import { Tables, declarationValidator, lexicalCsvDeclaration } from '@rho-workspace/plugin-tables';
import {
  focusColumnsEqual,
  focusColumnsLimits,
  focusColumnsSchema,
  focusViewCacheKey,
  normalizeFocusColumns,
  normalizeTableSort,
  resolveFocusColumns,
  resolveSortScope,
  tableSortEqual,
  tableSortSchema,
  tableViewPropsSchema,
} from '@rho-workspace/plugin-tables/contract';
import {
  extractTableViewFocusProps,
  projectColumnsByFocus,
  reorderFocusColumn,
  summarizeMissingColumns,
  toggleFocusColumn,
} from '../plugins/tables/dist/focus-columns.js';
import { TableColumnsPopover, TableFocusBar } from '../plugins/tables/dist/ui-controls.js';
import * as tableUi from '@rho-workspace/plugin-tables/ui';

const wide14Columns = Object.freeze([
  'col_01', 'col_02', 'col_03', 'col_04', 'col_05', 'col_06', 'col_07',
  'col_08', 'col_09', 'col_10', 'col_11', 'col_12', 'col_13', 'col_14',
]);

test('14-column wide table focuses on 5 columns in custom order, deduplicates, and restores all 14 columns', () => {
  const rawRequested = Object.freeze([
    '  col_14  ',
    'col_11',
    '',
    '   ',
    'col_09',
    'col_11',
    'col_12',
    'col_10',
    'col_14',
  ]);

  assert.deepEqual(
    normalizeFocusColumns(rawRequested),
    ['col_14', 'col_11', 'col_09', 'col_12', 'col_10'],
  );

  // Non-array, blank-only, or non-string inputs normalize to undefined; length bounds are enforced.
  assert.equal(normalizeFocusColumns(null), undefined);
  assert.equal(normalizeFocusColumns('col_01'), undefined);
  assert.equal(normalizeFocusColumns(['', '   ', 42, null]), undefined);
  const oversized = Array.from({ length: focusColumnsLimits.maxColumns + 20 }, (_, i) => `c_${i}`);
  assert.equal(normalizeFocusColumns(oversized)?.length, focusColumnsLimits.maxColumns);
  const tooLongName = 'x'.repeat(focusColumnsLimits.maxColumnNameChars + 1);
  assert.deepEqual(normalizeFocusColumns([tooLongName, 'col_09']), ['col_09']);

  const focused = resolveFocusColumns(wide14Columns, rawRequested);
  assert.deepEqual(focused, {
    active: true,
    visibleColumns: ['col_14', 'col_11', 'col_09', 'col_12', 'col_10'],
    focusedCount: 5,
    totalCount: 14,
    missingColumns: [],
    fallbackToAll: false,
  });

  // Projecting typed column descriptors preserves exact custom order without mutating source objects.
  const schemaColumns = Object.freeze(wide14Columns.map((name, i) => Object.freeze({ name, type: i < 8 ? 'string' : 'number' })));
  const projected = projectColumnsByFocus(schemaColumns, focused);
  assert.deepEqual(projected.map(c => c.name), ['col_14', 'col_11', 'col_09', 'col_12', 'col_10']);
  assert.deepEqual(schemaColumns.map(c => c.name), [...wide14Columns]);

  // One-click restore (clearing focusColumns) brings back all 14 columns in original schema order.
  for (const cleared of [undefined, []]) {
    const restored = resolveFocusColumns(wide14Columns, cleared);
    assert.deepEqual(restored, {
      active: false,
      visibleColumns: [...wide14Columns],
      focusedCount: 0,
      totalCount: 14,
      missingColumns: [],
      fallbackToAll: false,
    });
    assert.deepEqual(projectColumnsByFocus(schemaColumns, restored).map(c => c.name), [...wide14Columns]);
  }

  // Non-destructive column toggle & reorder helpers never leave 0 visible columns.
  assert.deepEqual(toggleFocusColumn(wide14Columns, ['col_14'], 'col_14'), ['col_14']);
  assert.deepEqual(toggleFocusColumn(wide14Columns, ['col_14', 'col_11'], 'col_11'), ['col_14']);
  assert.deepEqual(toggleFocusColumn(wide14Columns, ['col_14'], 'col_09'), ['col_14', 'col_09']);
  assert.deepEqual(reorderFocusColumn(['col_14', 'col_11', 'col_09'], 'col_09', -1), ['col_14', 'col_09', 'col_11']);
  assert.deepEqual(reorderFocusColumn(['col_14', 'col_11', 'col_09'], 'col_14', -1), ['col_14', 'col_11', 'col_09']);
});

test('schema-change version updates degrade gracefully on partial and total missing focusColumns', () => {
  const requested = Object.freeze(['col_14', 'col_11', 'col_09', 'col_12', 'col_10']);

  // Partial missing: v2 drops col_11 and renames col_14 -> keep surviving 3 in requested order + list missing.
  const v2Columns = Object.freeze([
    'col_01', 'col_02', 'col_03', 'col_04', 'col_05', 'col_06',
    'col_07', 'col_08', 'col_09', 'col_10', 'col_12', 'col_13', 'col_14_v2',
  ]);
  const partial = resolveFocusColumns(v2Columns, requested);
  assert.deepEqual(partial, {
    active: true,
    visibleColumns: ['col_09', 'col_12', 'col_10'],
    focusedCount: 3,
    totalCount: 13,
    missingColumns: ['col_14', 'col_11'],
    fallbackToAll: false,
  });

  // Total missing: v3 shares zero focused column names -> honestly fall back to all v3 columns.
  const v3Columns = Object.freeze(['v3_a', 'v3_b', 'v3_c', 'v3_d']);
  const allMissing = resolveFocusColumns(v3Columns, requested);
  assert.deepEqual(allMissing, {
    active: false,
    visibleColumns: ['v3_a', 'v3_b', 'v3_c', 'v3_d'],
    focusedCount: 0,
    totalCount: 4,
    missingColumns: ['col_14', 'col_11', 'col_09', 'col_12', 'col_10'],
    fallbackToAll: true,
  });
  assert.equal(summarizeMissingColumns(allMissing.missingColumns, 4), 'col_14, col_11, col_09, col_12 +1');

  // Missing sort column on schema update reports missingColumn without applying sort.
  assert.deepEqual(
    resolveSortScope({ column: 'col_14', direction: 'desc' }, v2Columns, false),
    { applied: null, missingColumn: true, sampleOnly: false },
  );
});

test('sample-page sort honesty guard flags sampleOnly and validates sort specs', () => {
  assert.deepEqual(normalizeTableSort({ column: ' col_12 ', direction: 'desc' }), { column: 'col_12', direction: 'desc' });
  assert.equal(normalizeTableSort({ column: 'col_12', direction: 'up' }), undefined);
  assert.equal(normalizeTableSort({ column: '   ', direction: 'asc' }), undefined);
  assert.equal(normalizeTableSort(null), undefined);
  assert.equal(normalizeTableSort(['col_12', 'asc']), undefined);

  // Full-table sort (backed by full-table data.page) has sampleOnly: false.
  assert.deepEqual(
    resolveSortScope({ column: 'col_12', direction: 'desc' }, wide14Columns, false),
    { applied: { column: 'col_12', direction: 'desc' }, missingColumn: false, sampleOnly: false },
  );

  // Truncated / partial sample page MUST set sampleOnly: true so UI never claims full-table sort.
  assert.deepEqual(
    resolveSortScope({ column: 'col_12', direction: 'desc' }, wide14Columns, true),
    { applied: { column: 'col_12', direction: 'desc' }, missingColumn: false, sampleOnly: true },
  );

  // No sort requested -> neutral resolution even on a sample page.
  assert.deepEqual(
    resolveSortScope(undefined, wide14Columns, true),
    { applied: null, missingColumn: false, sampleOnly: false },
  );
});

test('focus projection never mutates source CSV bytes or cached rows on disk', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-focus-cols-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const header = wide14Columns.join(',');
  const row1 = ['id_1', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', '1.25', '0.12', '0.004', '10.4', '95', 'pass'].join(',');
  const row2 = ['id_2', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', '2.80', '0.31', '0.001', '14.9', '99', 'pass'].join(',');
  const csvPath = path.join(root, 'wide14.csv');
  const originalContent = `${header}\n${row1}\n${row2}\n`;
  await fs.writeFile(csvPath, originalContent, 'utf8');
  const beforeBytes = await fs.readFile(csvPath);
  const beforeDigest = digest(beforeBytes);

  const files = new Files(root, 'test', {}, [declarationValidator]);
  const tables = new Tables(files, { maxPageRows: 50 });
  const decl = lexicalCsvDeclaration(beforeBytes, 'wide14.csv');
  const captured = await files.captureBytes(beforeBytes, decl, { kind: 'disk', path: 'wide14.csv' });

  const sortScope = resolveSortScope({ column: 'col_12', direction: 'desc' }, decl.format.columns.map(c => c.name), false);
  assert.equal(sortScope.sampleOnly, false);
  const page = await tables.page({ id: captured.id, version: captured.version }, 0, 10, sortScope.applied ?? undefined);
  const allCols = page.columns.map(c => c.name);
  const focus = resolveFocusColumns(allCols, ['col_01', 'col_14', 'col_12', 'col_11', 'col_09']);
  const projectedCols = projectColumnsByFocus(page.columns, focus);

  assert.deepEqual(projectedCols.map(c => c.name), ['col_01', 'col_14', 'col_12', 'col_11', 'col_09']);
  assert.equal(page.rows[0].col_01, 'id_2');
  assert.equal(page.rows[0].col_12, '14.9');
  // Underlying row payload still retains every column untouched.
  assert.equal(Object.keys(page.rows[0]).length, 14);
  assert.equal(page.rows[0].col_02, 'e1');

  const afterBytes = await fs.readFile(csvPath);
  assert.equal(digest(afterBytes), beforeDigest);
  assert.equal(afterBytes.toString('utf8'), originalContent);
});

test('contract schema, view prop extraction, cache keys, and ui re-exports stay aligned', () => {
  assert.deepEqual(tableViewPropsSchema.required, ['title']);
  assert.equal(tableViewPropsSchema.additionalProperties, false);
  assert.deepEqual(tableViewPropsSchema.properties.focusColumns, focusColumnsSchema);
  assert.deepEqual(tableViewPropsSchema.properties.sort.anyOf[0], tableSortSchema);

  // Cache keys separate column subset, column order, and sort direction, while canonicalizing duplicates.
  const k1 = focusViewCacheKey(['col_14', 'col_11', 'col_14'], { column: 'col_12', direction: 'desc' });
  const k2 = focusViewCacheKey([' col_14 ', 'col_11'], { column: 'col_12', direction: 'desc' });
  const kReordered = focusViewCacheKey(['col_11', 'col_14'], { column: 'col_12', direction: 'desc' });
  const kAsc = focusViewCacheKey(['col_14', 'col_11'], { column: 'col_12', direction: 'asc' });
  assert.equal(k1, k2);
  assert.notEqual(k1, kReordered);
  assert.notEqual(k1, kAsc);
  assert.equal(focusColumnsEqual(['col_14', 'col_11'], [' col_14 ', 'col_11', 'col_14']), true);
  assert.equal(focusColumnsEqual(['col_14', 'col_11'], ['col_11', 'col_14']), false);
  assert.equal(tableSortEqual({ column: 'col_12', direction: 'desc' }, { column: ' col_12 ', direction: 'desc' }), true);
  assert.equal(tableSortEqual({ column: 'col_12', direction: 'desc' }, { column: 'col_12', direction: 'asc' }), false);

  // Direct props override view.props; undefined inherits view.props; null/[] explicitly clears.
  const inherited = extractTableViewFocusProps({
    title: 'Wide table',
    focusColumns: ['col_14', 'col_11'],
    sort: { column: 'col_12', direction: 'desc' },
  });
  assert.deepEqual(inherited, {
    focusColumns: ['col_14', 'col_11'],
    sort: { column: 'col_12', direction: 'desc' },
  });
  const overridden = extractTableViewFocusProps(
    { title: 'Wide table', focusColumns: ['col_14'], sort: { column: 'col_12', direction: 'desc' } },
    null,
    null,
  );
  assert.deepEqual(overridden, { focusColumns: undefined, sort: undefined });

  // Verify browser UI entry re-exports the exact same pure helpers.
  assert.equal(tableUi.resolveFocusColumns, resolveFocusColumns);
  assert.equal(tableUi.normalizeFocusColumns, normalizeFocusColumns);
  assert.equal(tableUi.normalizeTableSort, normalizeTableSort);
  assert.equal(tableUi.resolveSortScope, resolveSortScope);
  assert.equal(tableUi.focusViewCacheKey, focusViewCacheKey);
});

test('TableFocusBar renders calm status indicators, sample-only sort warning, fallback notice, and one-click restore', () => {
  const noop = () => {};

  // 1. Default inactive table renders nothing.
  const idleHtml = renderToStaticMarkup(createElement(TableFocusBar, {
    focus: resolveFocusColumns(wide14Columns, undefined),
    sortScope: resolveSortScope(undefined, wide14Columns, false),
    onShowAllColumns: noop,
  }));
  assert.equal(idleHtml, '');

  // 2. Focused 5 / 14 columns + full-table sort + active filter.
  const focusedHtml = renderToStaticMarkup(createElement(TableFocusBar, {
    focus: resolveFocusColumns(wide14Columns, ['col_14', 'col_11', 'col_09', 'col_12', 'col_10']),
    sortScope: resolveSortScope({ column: 'col_12', direction: 'desc' }, wide14Columns, false),
    filterSummary: 'col_14 is pass',
    onShowAllColumns: noop,
    onOpenColumns: noop,
    onClearSort: noop,
  }));
  assert.match(focusedHtml, /Focused 5 \/ 14 columns/);
  assert.match(focusedHtml, /data-rho-sort-scope="full-table"/);
  assert.match(focusedHtml, /Sorted by col_12 ↓/);
  assert.doesNotMatch(focusedHtml, /loaded page only/);
  assert.match(focusedHtml, /col_14 is pass/);
  assert.match(focusedHtml, /data-rho-action="show-all-columns"/);
  assert.match(focusedHtml, /Show all columns/);

  // 3. Sample-page sort honesty notice.
  const sampleSortHtml = renderToStaticMarkup(createElement(TableFocusBar, {
    focus: resolveFocusColumns(wide14Columns, undefined),
    sortScope: resolveSortScope({ column: 'col_12', direction: 'asc' }, wide14Columns, true),
    onShowAllColumns: noop,
  }));
  assert.match(sampleSortHtml, /data-rho-sort-scope="sample-only"/);
  assert.match(sampleSortHtml, /Sorted by col_12 ↑ \(loaded page only\)/);

  // 4. All-missing fallback notice after schema change.
  const fallbackHtml = renderToStaticMarkup(createElement(TableFocusBar, {
    focus: resolveFocusColumns(['v3_a', 'v3_b', 'v3_c', 'v3_d'], ['col_14', 'col_11']),
    sortScope: resolveSortScope({ column: 'col_14', direction: 'desc' }, ['v3_a', 'v3_b', 'v3_c', 'v3_d'], false),
    requestedSort: { column: 'col_14', direction: 'desc' },
    onShowAllColumns: noop,
    onOpenColumns: noop,
  }));
  assert.match(fallbackHtml, /data-rho-focus-fallback="true"/);
  assert.match(fallbackHtml, /Showing all 4 columns/);
  assert.match(fallbackHtml, /data-rho-sort-scope="missing"/);
  assert.match(fallbackHtml, /Sort column unavailable in this version: col_14/);
  assert.match(fallbackHtml, /Show all columns/);
  assert.match(fallbackHtml, /Choose columns/);
});

test('TableColumnsPopover renders focused order, reorder controls, and missing-column notice', () => {
  const noop = () => {};
  const cols = wide14Columns.map((name, i) => ({ name, type: i < 8 ? 'string' : 'number', nullValues: [] }));
  const focus = resolveFocusColumns(wide14Columns, ['col_14', 'col_11', 'removed_col']);
  const html = renderToStaticMarkup(createElement(TableColumnsPopover, {
    columns: cols,
    focus,
    hiddenCols: new Set(),
    activePinned: new Set(['col_01']),
    hasColCustomization: true,
    colQuery: '',
    setColQuery: noop,
    colSearchInput: { current: null },
    overlayByCol: new Map(),
    onIsolateMatching: noop,
    onShowAllColumns: noop,
    onResetColumns: noop,
    onToggleColumn: noop,
    onReorderFocusColumn: noop,
    onJumpToColumn: noop,
    onToggleColumnPin: noop,
  }));
  assert.match(html, /Focused 2 \/ 14 columns/);
  assert.match(html, /Missing in this version: removed_col/);
  assert.match(html, /Focused order/);
  assert.match(html, /Other columns/);
  assert.match(html, /Move col_14 earlier/);
  assert.match(html, /Move col_11 later/);
  assert.match(html, /Show all columns/);
  // Focused columns appear in requested order before unfocused columns.
  assert.ok(html.indexOf('Jump to col_14') < html.indexOf('Jump to col_11'));
  assert.ok(html.indexOf('Jump to col_11') < html.indexOf('Jump to col_01'));
});
