import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { readKernelHistory, KernelRecordIndex } from '@rho-workspace/plugin-kernel';

test('a Notebook index updates the changed cells and receipts without rewriting earlier results', async () => {
  const rows = new Map();
  let version = 0, submitted;
  const records = {
    list: () => structuredClone([...rows.values()]),
    async commit({ changes }) {
      submitted = changes.map(r => r.id);
      if (changes.some(r => (rows.get(r.id)?.version ?? null) !== r.expected)) return { state: 'stale' };
      ++version;
      for (const change of changes) {
        if (change.body === null) rows.delete(change.id);
        else rows.set(change.id, structuredClone({ ...change, version }));
      }
      return { state: 'committed', version, cursor: version };
    },
  };
  const index = new KernelRecordIndex(records);
  const data = { sessions: [], cells: [], receipts: [], retiredRuns: {} };
  for (let i = 0; i < 120; ++i) {
    const cellId = 'cell-' + i;
    data.cells.push({ cellId, outputs: [{ text: 'saved' }] });
    data.receipts.push({ cellId, changeId: 'run-' + i });
    await index.save(data);
    if (i) assert.deepEqual(submitted, ['cells/' + cellId, 'receipts/' + cellId]);
  }
  const stale = new KernelRecordIndex(records);
  const original = stale.read();
  assert.deepEqual(original, data);
  data.cells.shift();
  data.receipts.shift();
  data.retiredRuns['old'] = { cellId: 'cell-0' };
  await index.save(data);
  assert.deepEqual(new KernelRecordIndex(records).read(), data);
  original.cells[0].outputs = [];
  await assert.rejects(stale.save(original), { kind: 'stale' });
  assert.deepEqual(index.read(), data);
});

test('a missing Notebook index with retained pages or a missing folder with an index cannot look empty', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-index-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, '.rho/plugins/kernel/outputs');
  const records = { read: () => null, list: () => [] };
  assert.deepEqual((await readKernelHistory(root, records)).cells, []);
  await assert.rejects(readKernelHistory(root, { ...records, read: () => ({ version: 1 }) }), /files are missing/);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'kept.json'), 'kept');
  await assert.rejects(readKernelHistory(root, records), /without a saved index/);
  assert.equal(await fs.readFile(path.join(folder, 'kept.json'), 'utf8'), 'kept');
});
