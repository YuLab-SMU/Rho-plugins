import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { ConsoleRunner, TerminalHost } from '@rho-workspace/plugin-console';

// This test file has its own process. Intercept only a selected replace in the owned project.
async function interceptWrite(t, relative, matches) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-save-')));
  const target = path.join(root, '.rho/plugins', relative);
  let fail = true, hits = 0;
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (fail && to === target && await matches(JSON.parse(await fs.readFile(from, 'utf8')))) {
      hits++;
      throw Object.assign(new Error('injected full disk'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  t.after(async () => {
    fs.rename = rename;
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, recover() { fail = false; assert.ok(hits); } };
}

for (const state of ['queued', 'running', 'done']) test('failed ' + state + ' write preserves one Python request', async t => {
  const { root, recover } = await interceptWrite(t, 'kernel/state.json',
    s => s.receipts.some(r => r.changeId === 'once' && r.state === state));
  const host = new KernelHost(root);
  const request = { by: 'agent:a', language: 'python', code: "with open('hits', 'a') as f: f.write('x')\nprint('kept')", changeId: 'once', waitMs: 5000 };
  try {
    await host.run({ ...request, changeId: 'warm', code: 'v = 1' });
    if (state === 'running') assert.equal((await host.run(request)).cell.state, 'not-run');
    else await assert.rejects(host.run(request), /injected full disk/);
    recover();
    const retry = await host.run(request);
    assert.equal(retry.cell.state, state === 'done' ? 'done' : 'not-run');
    if (state === 'done') {
      assert.equal(retry.cell.outputs[0].text.trim(), 'kept');
      assert.equal(await fs.readFile(path.join(root, 'hits'), 'utf8'), 'x');
    } else await assert.rejects(fs.stat(path.join(root, 'hits')), { code: 'ENOENT' });
    const next = await host.run({ ...request, changeId: 'next', code: 'print(v)' });
    assert.equal(next.cell.outputs[0].text.trim(), '1');
  } finally { await host.close(); }
});

test('Console does not start a command if its request could not be committed', async t => {
  const { root, recover } = await interceptWrite(t, 'console/receipts.json', r => r.some(c => c.changeId === 'once'));
  const runner = new ConsoleRunner(root);
  const request = { by: 'browser:local', changeId: 'once', command: 'echo x > hits' };
  try {
    await assert.rejects(runner.run(request), /injected full disk/);
    recover();
    assert.equal((await runner.run(request)).state, 'not-started');
    await assert.rejects(fs.stat(path.join(root, 'hits')), { code: 'ENOENT' });
  } finally { await runner.close(); }
});

test('cancelling during the dispatch write leaves the idle interpreter alone', { timeout: 20000 }, async t => {
  const writing = Promise.withResolvers(), resume = Promise.withResolvers();
  const { root } = await interceptWrite(t, 'kernel/state.json', async s => {
    if (s.receipts.some(r => r.changeId === 'second' && r.state === 'running')) {
      writing.resolve();
      await resume.promise;
    }
    return false;
  });
  const host = new KernelHost(root), by = 'agent:a', language = 'python';
  const request = { by, language, code: 'v = 0', changeId: 'second' };
  try {
    const first = await host.run({ by, language, changeId: 'first',
      code: "import time, os\nv = 42\nwhile not os.path.exists('go'): time.sleep(0.01)" });
    const second = await host.run(request);
    assert.equal(second.cell.state, 'queued');
    await fs.writeFile(path.join(root, 'go'), '');
    await writing.promise;
    const signal = t.mock.method(host, 'signal');
    await host.interrupt(second.cell.cellId, by);
    resume.resolve();
    assert.equal(signal.mock.callCount(), 0, 'the runner has not received this cell');
    assert.equal((await host.run({ ...request, waitMs: 5000 })).cell.state, 'not-run');
    const next = await host.run({ by, language, changeId: 'third', code: 'print(v)', waitMs: 5000 });
    assert.equal(next.session.sessionId, first.session.sessionId);
    assert.equal(next.cell.outputs[0].text.trim(), '42');
  } finally { resume.resolve(); await host.close(); }
});

test('a first dispatch can be cancelled while it owns the request serializer', { timeout: 15000 }, async t => {
  const writing = Promise.withResolvers(), resume = Promise.withResolvers();
  const { root } = await interceptWrite(t, 'kernel/state.json', async s => {
    const current = s.receipts.find(r => r.changeId === 'held' && r.state === 'running');
    if (current) { writing.resolve(current.cellId); await resume.promise; }
    return false;
  });
  const host = new KernelHost(root), by = 'agent:a', language = 'python';
  try {
    await host.run({ language, by, code: 'v=42', changeId: 'init', waitMs: 5000 });
    const dispatch = host.run({ language, by, code: 'v=0', changeId: 'held', waitMs: 5000 });
    const id = await writing.promise;
    const observed = (await host.read(1, id)).cells[0];
    assert.deepEqual([observed.state, observed.startedAt], ['queued', null]);
    assert.equal((await host.retainedCells()).cells.at(-1).state, 'queued');
    const signal = t.mock.method(host, 'signal');
    await host.interrupt(id, by);
    resume.resolve();
    assert.equal((await dispatch).cell.state, 'not-run');
    assert.equal(signal.mock.callCount(), 0);
    const after = await host.run({ language, by, code: 'print(v)', changeId: 'after', waitMs: 5000 });
    assert.equal(after.cell.outputs[0].text, '42\n');
  } finally { resume.resolve(); await host.close(); }
});

test('ordinary namespace completion does not wait for a cold interactive line editor', async t => {
  const { root } = await interceptWrite(t, 'kernel/state.json', () => false);
  const host = new KernelHost(root, { keepSessions: true });
  try {
    const code = `shared = 41
import sys
class ColdCompleter:
    def find_spec(self, fullname, path, target=None):
        if fullname == 'rlcompleter':
            open('imported','w').close()
            raise ImportError('cold line editor')
sys.meta_path.insert(0,ColdCompleter())`;
    await host.run({ language: 'python', changeId: 'init', code, by: 'me', waitMs: 10000 });
    const got = await host.complete({ language: 'python', line: 'x = sha' });
    assert.deepEqual([got.state, got.from, got.items], ['shown', 4, [{ label: 'shared', type: 'variable' }]]);
    await assert.rejects(fs.stat(path.join(root, 'imported')), { code: 'ENOENT' });
  } finally { await host.close({ detach: false }); }
});

test('a prefixed import does not inspect unrelated package contents or lose archive modules', async t => {
  const { root } = await interceptWrite(t, 'kernel/state.json', () => false);
  const host = new KernelHost(root, { keepSessions: true });
  try {
    const code = `import os, sys, zipfile
os.mkdir("unrelated_package")
with zipfile.ZipFile("extra.zip", "w") as archive:
    archive.writestr("zip_probe.py", "raise RuntimeError('not an import')")
sys.path.insert(0, os.path.abspath("extra.zip"))
original_listdir = os.listdir
def observed_listdir(folder):
    if str(folder).endswith('unrelated_package'):
        raise RuntimeError('unrelated package scanned')
    return original_listdir(folder)
os.listdir = observed_listdir`;
    const result = await host.run({ language: 'python', changeId: 'init', code, by: 'me', waitMs: 10000 });
    assert.equal(result.cell.state, 'done');
    for (const [line, name] of [['import jso', 'json'], ['import zip_pro', 'zip_probe']]) {
      const got = await host.complete({ language: 'python', line });
      assert.equal(got.state, 'shown', got.problem);
      assert.ok(got.items.some(i => i.label === name));
    }
  } finally { await host.close({ detach: false }); }
});

test('terminal reads are bounded by the save they observe and recover after a failed write', async t => {
  const release = Promise.withResolvers();
  const { root, recover } = await interceptWrite(t, 'console/terminal-commands.json', async () => {
    await release.promise;
    return true;
  });
  const host = new TerminalHost(root, { limits: { commandCommitWaitMs: 50 } });
  try {
    await host.log.load();
    const saving = host.log.save();
    await assert.rejects(host.commandList(), { kind: 'unavailable' });
    release.resolve();
    assert.equal(await saving, false);
    await assert.rejects(host.retainedCommands(), { kind: 'unavailable' });
    await assert.rejects(host.shutdown(), { kind: 'unavailable' });
    recover();
    await host.shutdown();
    assert.deepEqual(await host.retainedCommands(), []);
  } finally { release.resolve(); }
});

test('a command burst shares only the pending snapshot, never an earlier disk acknowledgement', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let writes = 0;
  const { root } = await interceptWrite(t, 'console/terminal-commands.json', async () => {
    if (++writes === 1) { entered.resolve(); await release.promise; }
    return false;
  });
  const host = new TerminalHost(root);
  try {
    const rows = await host.log.load();
    const first = host.log.save();
    await entered.promise;
    const next = host.log.save();
    assert.notEqual(next, first);
    for (let i = 0; i < 10; i++) {
      rows.push({ command: 'echo ' + i, by: ['operator'], state: 'exited' });
      assert.equal(host.log.save(), next);
    }
    release.resolve();
    assert.equal(await first, true);
    assert.equal(await next, true);
    assert.equal(writes, 2);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, '.rho/plugins/console/terminal-commands.json'), 'utf8')), rows);
  } finally { release.resolve(); await host.shutdown(); }
});
