import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { KernelHost, exportInlineKernelState, readKernelHistory } from '@rho-workspace/plugin-kernel';
import { KernelStateFile } from '../plugins/kernel/dist/output-store.js';

const cell = id => ({ cellId: id, changeId: id, sessionId: 's', state: 'done', kept: 8192, bytes: 8192,
  outputs: [{ kind: 'stdout', text: id.padEnd(8192, 'x') }, { kind: 'plot', plot: 1, height: 10, width: 20 }] });
const state = (...ids) => ({ sessions: [], cells: ids.map(cell), supervisorSeqs: { s: ids.length },
  checkpoints: [{ checkpointId: 'saved' }], retiredRuns: {}, receipts: ids.map(id => ({ cellId: id, state: 'done' })) });
const fixture = async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-k-output-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.deepEqual((await readKernelHistory(root)).cells, []);
  assert.deepEqual(await fs.readdir(root), []);
  const folder = path.join(root, '.rho/plugins/kernel');
  const file = path.join(folder, 'state.json'), dir = path.join(folder, 'outputs');
  await fs.mkdir(folder, { recursive: true });
  return { root, folder, file, dir, read: () => exportInlineKernelState(root), store: new KernelStateFile() };
};
function replaceRename(t, inject) {
  const rename = fs.rename;
  fs.rename = (from, to) => inject(from, to, () => rename(from, to));
  syncBuiltinESMExports();
  t.after(() => { fs.rename = rename; syncBuiltinESMExports(); });
}

test('only callers covered by one captured snapshot share its commit and its failure', async t => {
  const { root, file } = await fixture(t);
  const host = new KernelHost(root);
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  let writes = 0;
  replaceRename(t, async (from, to, rename) => {
    if (to === file && ++writes === 1) {
      held.resolve(JSON.parse(await fs.readFile(from, 'utf8')));
      await release.promise;
      throw Error('first commit failed');
    }
    await rename();
  });
  const first = Array.from({ length: 8 }, () => host.save());
  assert.equal((await held.promise).cells.length, 0);
  host.cells = [cell('new')];
  const second = Array.from({ length: 8 }, () => host.save());
  release.resolve();
  const settled = await Promise.allSettled([...first, ...second]);
  assert.ok(settled.slice(0, 8).every(r => r.status === 'rejected'));
  assert.ok(settled.slice(8).every(r => r.status === 'fulfilled'));
  assert.equal(writes, 2);
  assert.deepEqual((await exportInlineKernelState(root)).cells, host.cells);
});

test('legacy history stays inline until sealed. Backup, eviction and orphan collection follow the published index', async t => {
  const { folder, file, dir, read, store } = await fixture(t);
  const old = state('A', 'B');
  await fs.writeFile(file, JSON.stringify(old));
  const loaded = await store.read(folder);
  assert.deepEqual(loaded, old);
  await store.save(folder, loaded, 2);
  const index = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(index.cells.format, 2);
  assert.equal(index.cells.records[0].outputs, undefined);
  assert.equal(index.cells.records[0].outputRef.sha256, index.cells.records[1].outputRef.sha256);
  assert.deepEqual(await read(), old);
  const backup = await read();
  loaded.cells.shift();
  await store.save(folder, loaded, 2);
  assert.deepEqual(await read(), loaded);
  assert.equal((await fs.readdir(dir)).length, 1);
  loaded.cells.splice(0);
  await store.save(folder, loaded, 2);
  assert.deepEqual(await fs.readdir(dir), []);
  assert.deepEqual(await read(), loaded);
  await fs.writeFile(file, JSON.stringify(backup));
  assert.deepEqual(await read(), old);
});

for (const fault of ['content', 'index', 'after-index']) test('interrupted ' + fault + ' commit exposes only a complete generation', async t => {
  const { folder, file, dir, read, store } = await fixture(t);
  const old = state('A'), next = state('A', 'B');
  await store.save(folder, old, 2);
  let hit = false;
  replaceRename(t, async (from, to, rename) => {
    if (!hit && (fault === 'content' ? path.dirname(to) === dir : to === file)) {
      hit = true;
      if (fault === 'after-index') await rename();
      throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    }
    await rename();
  });
  await assert.rejects(store.save(folder, next, 2), { code: 'ENOSPC' });
  assert.ok(hit);
  assert.deepEqual(await read(), fault === 'after-index' ? next : old);
  const restarted = new KernelStateFile();
  const latest = await restarted.read(folder);
  await restarted.save(folder, latest, 2);
  assert.deepEqual(await read(), latest);
  assert.equal((await fs.readdir(dir)).length, fault === 'after-index' ? 1 : 0);
});

test('lost, altered, misplaced or oversized pages block reopening and never become empty output', async t => {
  const { folder, file, dir, read, store } = await fixture(t);
  const current = state('A', 'B');
  await store.save(folder, current, 2);
  const index = await fs.readFile(file, 'utf8');
  const page = path.join(dir, (await fs.readdir(dir))[0]);
  const bytes = await fs.readFile(page);
  await fs.rm(page);
  await assert.rejects(read(), /missing or damaged/);
  await fs.writeFile(page, Buffer.alloc(bytes.length));
  await assert.rejects(read(), /missing or damaged/);
  await assert.rejects(store.save(folder, current, 2), /missing or damaged/);
  assert.equal(await fs.readFile(file, 'utf8'), index);
  await fs.writeFile(page, bytes);
  assert.deepEqual(await read(), current);
  for (const corrupt of [
    c => { c.cellId = 'other'; },
    c => { c.outputRef.length = 8 * 1024 * 1024; },
    c => { c.outputRef.sha256 = '../escape'; },
  ]) {
    const altered = JSON.parse(index);
    corrupt(altered.cells.records[0]);
    await fs.writeFile(file, JSON.stringify(altered));
    await assert.rejects(read(), /missing or damaged/);
  }
});

test('a cold read interrupted by eviction retries the new complete index', async t => {
  const { folder, dir, read, store } = await fixture(t);
  await store.save(folder, state('A', 'B'), 2);
  const lstat = fs.lstat;
  let fired = false;
  fs.lstat = async (file, ...rest) => {
    if (!fired && path.dirname(file) === dir) {
      fired = true;
      await store.save(folder, state('C'), 2);
    }
    return lstat(file, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await read(), state('C'));
    assert.ok(fired);
  } finally { fs.lstat = lstat; syncBuiltinESMExports(); }
});

test('a retained local session supplies its receipt until eviction, including after restart', async t => {
  let host;
  t.after(() => host?.close());
  const { root, read } = await fixture(t);
  const limits = { maxCells: 2, maxReceipts: 3, maxEndedSessions: 1, maxRetiredRequests: 1, outputBatchCells: 2 };
  const input = n => ({ by: 'me', language: 'python', changeId: 'step-' + n, code:
    "with open('count','a') as f: f.write('" + n + "')\nprint('x' * 5000)", waitMs: 10000 });
  host = new KernelHost(root, { limits });
  const first = await host.run(input(1));
  const second = await host.run(input(2));
  await host.run(input(3));
  await host.close();
  assert.equal((await read()).receipts.some(r => r.session), false);
  host = new KernelHost(root, { limits });
  const replay = await host.run(input(1));
  assert.equal(replay.cell.cellId, first.cell.cellId);
  assert.equal(replay.session.sessionId, first.session.sessionId);
  assert.equal(replay.session.state, 'ended');
  assert.ok(replay.cell.cut);
  assert.deepEqual((await host.run(input(2))).cell.outputs, second.cell.outputs);
  await host.run(input(4));
  await assert.rejects(host.run(input(5)), { kind: 'limit' });
  const retired = await host.run(input(1));
  assert.equal(retired.cell.cellId, first.cell.cellId);
  assert.ok(retired.cell.cut);
  assert.equal(await fs.readFile(path.join(root, 'count'), 'utf8'), '1234');
});

test('a cells-only legacy observation is readable but cannot replace full session state', async t => {
  const { root, file, read } = await fixture(t);
  const legacy = JSON.stringify({ cells: [cell('external')] });
  await fs.writeFile(file, legacy);
  const history = await readKernelHistory(root);
  assert.equal(history.cells[0].cellId, 'external');
  assert.deepEqual(history.sessions, []);
  await assert.rejects(read(), { kind: 'invalid' });
  assert.equal(await fs.readFile(file, 'utf8'), legacy);
  for (const broken of [{ cells: { format: 2, records: [cell('paged')] } }, { sessions: null, cells: [] }]) {
    await fs.writeFile(file, JSON.stringify(broken));
    await assert.rejects(readKernelHistory(root), { kind: 'invalid' });
  }
});
