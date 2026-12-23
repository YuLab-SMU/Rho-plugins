import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import childProcess from 'node:child_process';
import { signalGroup } from '../plugins/kernel/dist/process-group.js';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { KernelHost, kernelLimits, exportInlineKernelState, readKernelHistory } from '@rho-workspace/plugin-kernel';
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
  const paired = await fs.readFile(path.join(folder, 'history.json'));
  const backedIndex = await fs.readFile(file);
  const firstPage = path.join(dir, index.cells.records[0].outputRef.sha256 + '.json');
  const backedPage = await fs.readFile(firstPage);
  loaded.cells.shift();
  await store.save(folder, loaded, 2);
  assert.deepEqual(await read(), loaded);
  assert.equal((await fs.readdir(dir)).length, 1);
  loaded.cells.splice(0);
  await store.save(folder, loaded, 2);
  assert.deepEqual(await fs.readdir(dir), []);
  assert.deepEqual(await read(), loaded);
  assert.deepEqual(backup, old);
  await fs.writeFile(file, backedIndex);
  await fs.writeFile(firstPage, backedPage);
  await assert.rejects(read(), /commit record/);
  await fs.writeFile(path.join(folder, 'history.json'), paired);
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
    await assert.rejects(read(), /commit record/);
  }
});

test('a missing output page refuses execution without breaking shutdown or replacing the index', async t => {
  const { root, file, dir, read, store, folder } = await fixture(t);
  const original = state('A');
  await store.save(folder, original, 1);
  const index = await fs.readFile(file, 'utf8');
  const page = path.join(dir, (await fs.readdir(dir))[0]);
  const bytes = await fs.readFile(page);
  await fs.unlink(page);
  const host = new KernelHost(root);
  await assert.rejects(host.run({ language: 'python', by: 'me', changeId: 'refused', code: '1' }), /missing or damaged/);
  assert.equal(host.live.size, 0);
  await host.close();
  assert.equal(await fs.readFile(file, 'utf8'), index);
  await fs.writeFile(page, bytes);
  assert.deepEqual(await read(), original);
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

test('an unfinished older writer cannot silently lose an unknown request during upgrade', async t => {
  const { root, folder, file } = await fixture(t);
  const host = new KernelHost(root);
  const before = state('prior');
  before.sessions = [{ sessionId: 's', language: 'python', state: 'idle', pid: null }];
  const input = { language: 'python', changeId: 'missing', by: 'operator', code: 'pass' };
  const text = JSON.stringify(before);
  await fs.writeFile(file, text);
  const unsafe = e => e.kind === 'unavailable' && /older Notebook/.test(e.message);
  await assert.rejects(host.reattach(), unsafe);
  assert.equal(host.live.size, 0);
  assert.match((await host.read()).sessions[0].problem, /older Notebook/);
  await Promise.all(Array.from({ length: 8 }, () => assert.rejects(host.run(input), unsafe)));
  assert.equal(await fs.readFile(file, 'utf8'), text);
  before.sessions[0].state = 'ended';
  before.cells[0].state = 'queued';
  await fs.writeFile(file, JSON.stringify(before));
  assert.equal((await cold()).cells[0].state, 'unknown');
  await assert.rejects(host.reattach(), unsafe);
  before.cells[0].state = 'done';
  await fs.writeFile(file, JSON.stringify(before));
  const pending = path.join(folder, 'state.json.11111111-2222-3333-4444-555555555555.tmp');
  await fs.writeFile(pending, 'incomplete');
  await assert.rejects(host.reattach(), unsafe);
  assert.equal(await fs.readFile(pending, 'utf8'), 'incomplete');
  await host.close();
  assert.equal((await cold()).cells[0].cellId, 'prior');
  await fs.unlink(pending);
  const clean = new KernelHost(root);
  await clean.reattach();
  assert.equal((await clean.read()).cells[0].cellId, 'prior');
  await clean.close();
  function cold() { return readKernelHistory(root); }
});

test('a missing Notebook index with a residual lease cannot be treated as a new project', async t => {
  const { root, folder, file } = await fixture(t);
  for (const name of ['leases', 'remote-leases']) {
    const dir = path.join(folder, name);
    await fs.mkdir(dir);
    const lease = path.join(dir, 's-a.json');
    await fs.writeFile(lease, '{}');
    const host = new KernelHost(root);
    await assert.rejects(host.reattach(), { kind: 'unavailable' });
    assert.equal(host.live.size, 0);
    await host.close();
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    await fs.unlink(lease);
  }
});

test('a missing index is not an empty Notebook, even after a clean shutdown with no lease', async t => {
  for (const batch of [1, 32]) {
    const { root, folder, file, dir } = await fixture(t);
    const host = new KernelHost(root, { limits: { outputBatchCells: batch } });
    const input = { language: 'python', by: 'owner', changeId: 'once', waitMs: 10000,
      code: "with open('count','a') as f: f.write('x')\nprint('x'*8192)" };
    const first = await host.run(input);
    await host.close();
    const saved = await fs.readFile(file);
    const before = await fs.readdir(dir).catch(() => []);
    assert.equal(before.length, batch === 1 ? 1 : 0);
    await fs.unlink(file);
    const retry = new KernelHost(root);
    try {
      await assert.rejects(readKernelHistory(root), { kind: 'unavailable' });
      await assert.rejects(retry.run(input), { kind: 'unavailable' });
      assert.deepEqual(await fs.readdir(dir).catch(() => []), before);
      assert.equal(retry.live.size, 0);
      await fs.writeFile(file, saved);
      assert.equal((await retry.run(input)).cell.cellId, first.cell.cellId);
      assert.equal(await fs.readFile(path.join(root, 'count'), 'utf8'), 'x');
    } finally { await retry.close(); }
  }
  for (const name of ['outputs', 'checkpoints']) {
    const { root, folder } = await fixture(t);
    await fs.mkdir(path.join(folder, name));
    await fs.writeFile(path.join(folder, name, 'a'.repeat(64)+'.json'), 'legacy');
    await assert.rejects(readKernelHistory(root), { kind: 'unavailable' });
    await assert.rejects(new KernelHost(root).reattach(), { kind: 'unavailable' });
  }
});

test('a restored page is readable in the same host and a rejected preflight does not poison shutdown', async t => {
  const { root, folder, dir, store } = await fixture(t);
  await store.save(folder, state('A'), 1);
  const page = path.join(dir, (await fs.readdir(dir))[0]), data = await fs.readFile(page);
  await fs.unlink(page);
  const bad = new KernelHost(root), retry = new KernelHost(root);
  for (const h of [bad, retry]) await assert.rejects(h.reattach(), /missing or damaged/);
  await bad.close();
  await fs.writeFile(page, data);
  await retry.reattach();
  assert.equal((await retry.read()).cells[0].cellId, 'A');
  await retry.close();
});

test('a surviving A supervisor can prove its last completed cell after B evicts the receipt', async t => {
  let host;
  t.after(() => host?.close({ detach: false }));
  const { root } = await fixture(t);
  const options = { keepSessions: true, limits: { maxCells: 1, maxReceipts: 1, idleDetachMs: 60000 } };
  host = new KernelHost(root, options);
  const run = (notebook, code) => host.run({ language: 'python', by: 'owner', notebook, changeId: code, code, waitMs: 10000 });
  const a = await run('A','42');
  await run('B','43');
  assert.equal([...host.retiredRuns.values()][0].cellId, a.cell.cellId);
  await host.close({ detach: true });
  host = new KernelHost(root, options);
  assert.equal((await run('A','42')).cell.cellId, a.cell.cellId);
  const continued = await run('A','44');
  assert.equal(continued.session.pid, a.session.pid);
  assert.equal(continued.cell.state, 'done');
  assert.equal((await run('B','45')).cell.state, 'done');
});

test('a new Python cell negotiates interruptibility on an attached pre-phase interpreter', async t => {
  let host;
  t.after(() => host?.close({ detach: false }));
  const { root, file, folder } = await fixture(t);
  const options = { keepSessions: true };
  const run = (changeId, code, waitMs = 8000) => host.run({ language: 'python', by: 'owner', changeId, code, waitMs });
  host = new KernelHost(root, options);
  const warm = await run('warm', 'x=41');
  await host.close({ detach: true });
  const legacy = JSON.parse(await fs.readFile(file));
  delete legacy.dispatchPhases;
  delete legacy.notebookGeneration;
  await fs.unlink(path.join(folder, 'history.json'));
  await fs.writeFile(file, JSON.stringify(legacy));
  host = new KernelHost(root, options);
  const slow = 'import time\ntime.sleep(4)';
  const active = await run('slow', slow, 350);
  assert.equal(active.session.pid, warm.session.pid);
  assert.equal(active.cell.state, 'running');
  await host.interrupt(active.cell.cellId, 'owner');
  assert.equal((await run('slow', slow)).cell.state, 'interrupted');
  assert.equal((await run('after', 'x+1')).cell.outputs[0].text.trim(), '42');
});

test('commit history bounds, torn finalization, missing journal and mixed backups', async t => {
  const { folder, file, store, read } = await fixture(t);
  const journal = path.join(folder, 'history.json');
  for (const id of ['a','b','c']) await store.save(folder, state(id), 1, 2);
  const oldIndex = await fs.readFile(file);
  const old = await fs.readFile(journal);
  assert.equal(JSON.parse(old).body.committed.length, 2);
  let fail = true;
  replaceRename(t, async (from, to, rename) => {
    if (fail && to === journal && path.basename(from) === 'history.pending.json') {
      fail = false;
      throw Error('lost finalization');
    }
    await rename();
  });
  await assert.rejects(store.save(folder, state('d'), 1, 2), /lost finalization/);
  assert.deepEqual(await read(), state('d'));
  const next = new KernelStateFile();
  await next.read(folder);
  await next.save(folder, state('e'), 1, 2);
  const index = await fs.readFile(file), current = await fs.readFile(journal);
  assert.equal(JSON.parse(current).body.committed.at(-1).generation, 5);
  await fs.writeFile(file, oldIndex);
  await assert.rejects(read(), /commit record/);
  await fs.writeFile(file, index);
  await fs.unlink(journal);
  await assert.rejects(read(), /commit record/);
  await fs.writeFile(journal, old);
  await assert.rejects(read(), /commit record/);
  await fs.writeFile(journal, current);
  assert.deepEqual(await read(), state('e'));
});

function observeCommit(t, folder, { fail, noSyncOpen = false, staged } = {}) {
  const trace = [];
  const open = fs.open;
  fs.open = async (name, flags, ...args) => {
    const part = name === folder ? 'folder' : path.dirname(name) !== folder ? null :
      path.basename(name).startsWith('history.json.') ? 'history' :
      path.basename(name).startsWith('state.json.') ? 'index' : null;
    if (!part) return open(name, flags, ...args);
    const synchronized = typeof flags === 'number' && (flags & fs.constants.O_SYNC) !== 0;
    if (synchronized) {
      trace.push(part + '.openSync');
      if (noSyncOpen) throw Object.assign(Error('synchronized open unsupported'), { code: 'ENOTSUP' });
    }
    const handle = await open(name, flags, ...args);
    for (const op of ['writeFile', 'sync', 'close']) {
      const method = handle[op].bind(handle);
      handle[op] = async (...values) => {
        const entry = part + '.' + op;
        if (entry === fail) { fail = null; throw Object.assign(Error('commit failure'), { code: 'EIO' }); }
        const result = await method(...values);
        trace.push(entry);
        if (staged && trace.includes('index.close') && trace.includes('history.close')) staged.resolve();
        return result;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = open; syncBuiltinESMExports(); });
  replaceRename(t, async (_from, to, rename) => {
    await rename();
    if (path.dirname(to) === folder) trace.push('publish.' + path.basename(to));
  });
  return trace;
}

for (const noSyncOpen of (process.platform === 'darwin' ? [false, true] : [false])) test('commit ordering with ' +
    (noSyncOpen ? 'a rejected synchronized open' : 'native file flags'), async t => {
  const { folder, store, read } = await fixture(t);
  const trace = observeCommit(t, folder, { noSyncOpen });
  await store.save(folder, state('one'), 32);
  const ordered = (...steps) => {
    let last = -1;
    for (const step of steps) {
      const at = trace.indexOf(step);
      assert.ok(at > last, step + ' missing or out of order in ' + trace.join(', '));
      last = at;
    }
  };
  const publish = ['publish.history.pending.json', 'publish.state.json', 'publish.history.json'];
  if (process.platform === 'darwin' && !noSyncOpen) {
    ordered('history.openSync', 'history.writeFile', 'history.close', 'index.sync', ...publish);
    assert.ok(!trace.includes('history.sync'));
  } else ordered('history.writeFile', 'history.sync', 'history.close', ...publish);
  ordered('index.writeFile', 'index.sync', 'index.close', ...publish);
  if (process.platform !== 'win32') ordered(...publish, 'folder.sync', 'folder.close');
  assert.deepEqual(await read(), state('one'));
});

for (const fail of ['history.writeFile', 'history.sync', 'index.sync', ...(process.platform === 'win32' ? [] : ['folder.sync'])]) {
  test('unconfirmed commit at ' + fail + ' preserves a complete generation and permits retry', async t => {
    const { folder, store, read } = await fixture(t);
    await store.save(folder, state('first'), 32);
    const trace = observeCommit(t, folder, { fail, noSyncOpen: fail === 'history.sync' });
    await assert.rejects(store.save(folder, state('second'), 32), { code: 'EIO' });
    assert.equal(trace.includes('publish.state.json'), fail === 'folder.sync');
    assert.deepEqual(await read(), state(fail === 'folder.sync' ? 'second' : 'first'));
    assert.ok(!(await fs.readdir(folder)).some(n => n.endsWith('.tmp')));
    await store.save(folder, state('third'), 32);
    assert.deepEqual(await read(), state('third'));
    const { body } = JSON.parse(await fs.readFile(path.join(folder, 'history.json')));
    assert.equal(body.committed.at(-1).generation, fail === 'folder.sync' ? 3 : 2);
  });
}

test('only a missing PowerShell allows one isolated Python interrupt attempt', {
  skip: process.platform !== 'win32',
}, async t => {
  const original = childProcess.execFile;
  const attempts = [];
  let failure = 'ENOENT';
  childProcess.execFile = (file, args, options, callback) => {
    attempts.push({ file, args, options });
    if (file === 'host-python') callback(null, '201 202');
    else callback(Object.assign(new Error('helper failed'), { code: failure }), '');
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
  const interrupt = () => signalGroup(201, 'SIGINT', { python: 'host-python' });
  assert.deepEqual(await interrupt(), [201, 202]);
  assert.equal(attempts.length, 2);
  assert.equal(path.basename(attempts[0].file), 'powershell.exe');
  assert.deepEqual(attempts[1].args.slice(0, 3), ['-I', '-S', '-c']);
  assert.equal(attempts[1].args.at(-1), '201');
  for (failure of ['ETIMEDOUT', 'EACCES', 1]) {
    attempts.length = 0;
    await assert.rejects(interrupt(), /unconfirmed/);
    assert.equal(attempts.length, 1);
  }
  attempts.length = 0;
  failure = 'ENOENT';
  await assert.rejects(signalGroup(201, 'SIGINT'), /unconfirmed/);
  assert.equal(attempts.length, 1);
});

test('a 32-cell page, two current batches and an inline tail survive a restart and a repair', async t => {
  const { folder, store, file, dir, read } = await fixture(t);
  const batch = kernelLimits.outputBatchCells;
  const original = state(...Array.from({ length: 32 }, (_, i) => 'old-' + i));
  await store.save(folder, original, 32);
  const [first] = await fs.readdir(dir);
  const next = new KernelStateFile();
  const mixed = await next.read(folder);
  for (let i = 0; i < 2 * batch; i++) mixed.cells.push(cell('new-' + i));
  await next.save(folder, mixed, batch);
  mixed.cells.push(cell('tail'));
  await next.save(folder, mixed, batch);
  const names = await fs.readdir(dir);
  assert.equal(names.length, 3);
  assert.ok(names.includes(first));
  const rows = JSON.parse(await fs.readFile(file)).cells.records;
  assert.equal(rows[0].outputRef.sha256 + '.json', first);
  assert.equal(rows[31].outputRef.sha256, rows[0].outputRef.sha256);
  assert.notEqual(rows[32].outputRef.sha256, rows[32 + batch].outputRef.sha256);
  assert.deepEqual(rows.at(-1).outputs, mixed.cells.at(-1).outputs);
  assert.deepEqual(await read(), mixed);
  const page = path.join(dir, rows[32].outputRef.sha256 + '.json');
  const bytes = await fs.readFile(page);
  await fs.unlink(page);
  await assert.rejects(read(), /missing or damaged/);
  await assert.rejects(next.save(folder, mixed, batch), { code: 'ENOENT' });
  await fs.writeFile(page, bytes);
  assert.deepEqual(await read(), mixed);
});

test('a late page failure holds publication even after both private files close', { timeout: 15000 }, async t => {
  const { folder, file, dir, store, read } = await fixture(t);
  const original = state('A', 'B');
  await store.save(folder, original, 2);
  const index = await fs.readFile(file);
  const journal = await fs.readFile(path.join(folder, 'history.json'));
  const staged = Promise.withResolvers();
  const trace = observeCommit(t, folder, { staged });
  const lstat = fs.lstat;
  let checked = false;
  fs.lstat = async (page, ...args) => {
    if (!checked && path.dirname(page) === dir) {
      checked = true;
      await staged.promise;
      assert.equal((await fs.readdir(folder)).filter(f => f.endsWith('.tmp')).length, 2);
      throw Object.assign(new Error('late page check failed'), { code: 'EIO' });
    }
    return lstat(page, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.lstat = lstat; syncBuiltinESMExports(); });
  const newer = { ...original, cells: [...original.cells, cell('C')] };
  await assert.rejects(store.save(folder, newer, 2), { code: 'EIO' });
  assert.ok(checked);
  assert.ok(!trace.some(s => s.startsWith('publish.')));
  assert.ok(!(await fs.readdir(folder)).some(f => f.endsWith('.tmp')));
  assert.deepEqual(await fs.readFile(file), index);
  assert.deepEqual(await fs.readFile(path.join(folder, 'history.json')), journal);
  assert.deepEqual(await read(), original);
  await store.save(folder, newer, 2);
  assert.deepEqual(await read(), newer);
});

test('missing pages prevent promotion after an interrupted history rename', async t => {
  const { folder, dir, store, read } = await fixture(t);
  const original = state('a');
  await store.save(folder, original, 1);
  const pending = path.join(folder, 'history.pending.json');
  let once = true;
  replaceRename(t, async (from, _to, rename) => {
    if (once && from === pending) {
      once = false;
      throw new Error('history promotion interrupted');
    }
    return rename();
  });
  const newer = { ...original, cells: [...original.cells, cell('b')] };
  await assert.rejects(store.save(folder, newer, 1), /promotion interrupted/);
  const saved = await fs.readFile(pending);
  const restarted = new KernelStateFile();
  const hydrated = await restarted.read(folder);
  const page = path.join(dir, (await fs.readdir(dir))[0]);
  const bytes = await fs.readFile(page);
  await fs.unlink(page);
  await assert.rejects(restarted.save(folder, hydrated, 1), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(pending), saved);
  await fs.writeFile(page, bytes);
  await restarted.save(folder, hydrated, 1);
  assert.deepEqual(await read(), newer);
  await assert.rejects(fs.stat(pending), { code: 'ENOENT' });
});

test('a project record index never opens legacy files or falls back to them after a failed commit', async t => {
  const { root, folder } = await fixture(t);
  const marker = path.join(root, '.rho/rho');
  await fs.writeFile(marker, JSON.stringify({ storage: 'rho-sqlite', format: 4 }));
  // A directory at the old index path would make a file read fail.
  const index = path.join(folder, 'state.json');
  await fs.mkdir(index);
  const records = {
    list: () => [],
    commit: async () => { throw Error('writer disconnected'); },
  };
  const saved = new KernelStateFile(records);
  assert.equal(await saved.read(folder), null);
  await assert.rejects(saved.save(folder, state(), 1), /writer disconnected/);
  assert.deepEqual(await fs.readdir(folder), ['state.json']);
  assert.deepEqual(await fs.readdir(index), []);
  await fs.rmdir(index);
  await assert.rejects(readKernelHistory(root), /project record store/);
  await assert.rejects(new KernelStateFile().save(folder, state('no'), 1), /project record store/);
  assert.deepEqual(await fs.readdir(folder), []);
  await fs.unlink(marker);
  await fs.mkdir(path.join(root, '.rho/db'));
  await assert.rejects(new KernelStateFile().save(folder, state('no'), 1), /project record store/);
  assert.deepEqual(await fs.readdir(folder), []);
});
