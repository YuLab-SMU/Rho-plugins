import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KernelHost } from '../plugins/kernel/dist/index.js';

async function withHost(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-obj-table-')));
  const host = new KernelHost(dir, 'p-obj', {
    events: { emit() {} },
    checkpoint: { save: async () => {} },
  });
  t.after(async () => {
    await host.close({ stopSessions: true }).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, host };
}

test('kernel.inspect filters and sorts R matrices and data frames including row names and empty matches', async t => {
  const { host } = await withHost(t);
  const setup = await host.run({
    language: 'r',
    code: [
      'cor_mat <- matrix(c(1, 0.94889, 0.744176, 0.72451, 0.94889, 1, 0.75179, 0.731155, 0.744176, 0.75179, 1, 0.609074, 0.72451, 0.731155, 0.609074, 1), nrow = 4, dimnames = list(c("KO1","KO2","WT1","WT2"), c("KO1","KO2","WT1","WT2")))',
      'df <- data.frame(gene = c("TP53", "BRCA1", "MYC", NA), score = c(10.5, 4.2, NA, 8.1), flag = c(TRUE, FALSE, TRUE, FALSE), row.names = c("g1", "g2", "g3", "g4"), stringsAsFactors = FALSE)',
    ].join('\n'),
    changeId: 'r-setup',
    by: 'person',
    waitMs: 30000,
  });
  if (setup.cell.state === 'failed' && /Rscript|not found/i.test(setup.cell.problem ?? '')) {
    return t.skip('Rscript unavailable');
  }
  assert.equal(setup.cell.state, 'done');

  const full = await host.inspect({ language: 'r', name: 'cor_mat', limit: 200 });
  assert.equal(full.state, 'shown');
  assert.equal(full.object.table.rows, 4);
  assert.equal(full.object.table.filtered, 4);
  assert.deepEqual(full.object.table.rowLabels, ['KO1', 'KO2', 'WT1', 'WT2']);

  // Numeric filter on column 0 (KO1 > 0.85) + descending sort.
  const high = await host.inspect({
    language: 'r', name: 'cor_mat', limit: 200,
    filter: { column: 0, op: 'gt', value: 0.85 },
    sort: { column: 0, descending: true },
  });
  assert.equal(high.state, 'shown');
  assert.equal(high.object.table.rows, 4);
  assert.equal(high.object.table.filtered, 2);
  assert.deepEqual(high.object.table.rowLabels, ['KO1', 'KO2']);

  // Row-name filter (column: -1) and row-name descending sort.
  const wtOnly = await host.inspect({
    language: 'r', name: 'cor_mat', limit: 200,
    filter: { column: -1, op: 'contains', value: 'wt' },
    sort: { column: -1, descending: true },
  });
  assert.equal(wtOnly.state, 'shown');
  assert.equal(wtOnly.object.table.filtered, 2);
  assert.deepEqual(wtOnly.object.table.rowLabels, ['WT2', 'WT1']);

  // Zero-match filter returns empty arrays cleanly.
  const none = await host.inspect({
    language: 'r', name: 'cor_mat', limit: 200,
    filter: { column: 0, op: 'gt', value: 99 },
  });
  assert.equal(none.state, 'shown');
  assert.equal(none.object.table.rows, 4);
  assert.equal(none.object.table.filtered, 0);
  assert.deepEqual(none.object.table.rowLabels, []);
  assert.deepEqual(none.object.table.columns[0].values, []);

  // Missing-value and boolean filters on data.frame.
  const naScore = await host.inspect({
    language: 'r', name: 'df', limit: 200,
    filter: { column: 1, op: 'isNull' },
  });
  assert.equal(naScore.object.table.filtered, 1);
  assert.deepEqual(naScore.object.table.rowLabels, ['g3']);

  const boolEq = await host.inspect({
    language: 'r', name: 'df', limit: 200,
    filter: { column: 2, op: 'eq', value: true },
  });
  assert.equal(boolEq.object.table.filtered, 2);
  assert.deepEqual(boolEq.object.table.rowLabels, ['g1', 'g3']);
});

test('kernel.inspect filters and sorts Python DataFrames including index labels and pagination', async t => {
  const { host } = await withHost(t);
  const setup = await host.run({
    language: 'python',
    code: [
      'import pandas as pd',
      'df = pd.DataFrame({"gene": [f"G{i}" for i in range(250)], "val": [float(i) / 10.0 for i in range(250)]}, index=[f"row_{i:03d}" for i in range(250)])',
      'df.loc["row_005", "val"] = float("nan")',
    ].join('\n'),
    changeId: 'py-setup',
    by: 'person',
    waitMs: 30000,
  });
  if (setup.cell.state === 'failed' && /pandas|python|not found/i.test(setup.cell.problem ?? '')) {
    return t.skip('Python/pandas unavailable');
  }
  assert.equal(setup.cell.state, 'done');

  // Filter val > 20.0 -> rows 201..249 (49 rows), sorted descending by row index.
  const high = await host.inspect({
    language: 'python', name: 'df', limit: 20, offset: 0,
    filter: { column: 1, op: 'gt', value: 20 },
    sort: { column: -1, descending: true },
  });
  assert.equal(high.state, 'shown');
  assert.equal(high.object.table.rows, 250);
  assert.equal(high.object.table.filtered, 49);
  assert.equal(high.object.table.rowLabels.length, 20);
  assert.equal(high.object.table.rowLabels[0], 'row_249');

  // Row index contains filter.
  const idx = await host.inspect({
    language: 'python', name: 'df', limit: 200,
    filter: { column: -1, op: 'contains', value: 'row_00' },
  });
  assert.equal(idx.object.table.filtered, 10);

  // isNull filter catches NaN.
  const nulls = await host.inspect({
    language: 'python', name: 'df', limit: 200,
    filter: { column: 1, op: 'isNull' },
  });
  assert.equal(nulls.object.table.filtered, 1);
  assert.deepEqual(nulls.object.table.rowLabels, ['row_005']);
});
