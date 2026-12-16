import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { KernelHost, readKernelSnapshotCold } from '@rho-workspace/plugin-kernel';
import { rExtension, pythonExtension, parseRecord, markRow } from '@rho-workspace/plugin-figures';

const python = process.env.RHO_PYTHON ?? 'python3';
const rscript = process.env.RHO_RSCRIPT ?? 'Rscript';
const plotSkip = {
  python: spawnSync(python, ['-c', 'import matplotlib, numpy']).status === 0 ? false : 'matplotlib or numpy unavailable',
  r: spawnSync(rscript, ['-e', 'stopifnot(all(vapply(c("ggplot2","svglite","xml2"),requireNamespace,TRUE,quietly=TRUE)))']).status === 0
    ? false : 'ggplot2, svglite or xml2 unavailable',
};
const by = 'browser:local';
const posix = { skip: process.platform === 'win32' && 'POSIX transport fixture' };
const output = result => result.cell.outputs.map(o => o.text ?? '').join('').trim();
async function project(t, via, options = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-state-')));
  const home = path.join(dir, 'home'), root = path.join(dir, 'project');
  await fs.mkdir(root);
  await fs.mkdir(path.join(home, 'work'), { recursive: true });
  // The fixture login shell should use the same interpreters as the test process.
  await fs.writeFile(path.join(home, '.bash_profile'), 'export PATH="$RHO_FIXTURE_PATH"\nexport MPLBACKEND=Agg\n');
  const transport = path.join(home, 'transport');
  await fs.writeFile(transport, [
    '#!/bin/sh', 'export RHO_FIXTURE_PATH="$PATH"', 'export HOME="$(dirname "$0")"',
    'case "$1" in',
    '  server) echo \'[{"alias":"Lab"}]\'; exit;;',
    '  skill) echo "[]"; exit;;',
    '  exec) shift 7; exec "$@";;',
    'esac',
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
    'shift 2', 'exec /bin/sh -c "$*"',
  ].join('\n') + '\n', { mode: 0o755 });
  const open = () => new KernelHost(root, { python, rscript, ...options, ...(via ? { [via]: transport } : {}) });
  let host = open(), n = 0;
  t.after(async () => {
    await host.close({ detach: false, save: false });
    await fs.rm(dir, { recursive: true, force: true });
  });
  if (via) await host.setPlace({ place: { placeId: 'lab', via, destination: 'Lab', folder: '~/work' },
    use: { python: 'lab', r: 'lab' } }, by);
  const run = (language, code, rest = {}) => host.run({ language, code, by, changeId: 'run-' + ++n, waitMs: 20000, ...rest });
  return { home, root, run, get host() { return host; },
    restart: async () => { await host.close({ detach: false, save: false }); host = open(); } };
}

for (const [via, language] of [['ssh', 'python'], ['serverctl', 'r']]) {
  test(via + ' restores an idle ' + language + ' checkpoint after the original process exits', posix, async t => {
    const p = await project(t, via, { keepSessions: true });
    const py = language === 'python';
    const first = await p.run(language, py ? 'x=[42]; alias=x' : 'x <- c(42L, 43L)');
    assert.equal(first.cell.state, 'done', JSON.stringify(first.cell.outputs));
    const request = { language, changeId: 'keep' };
    const { checkpoint: cp } = await p.host.checkpoint(request, by);
    assert.equal(cp.place.placeId, 'lab');
    assert.equal((await p.host.checkpoint(request, by)).checkpoint.checkpointId, cp.checkpointId);
    await p.restart();
    const state = await readKernelSnapshotCold(p.root);
    assert.ok(state.sessions.every(s => s.state === 'ended'));
    assert.equal(state.checkpoints[0].checkpointId, cp.checkpointId);
    const again = await p.run(language, py ? 'assert alias is x; print(x[0]+1)' : 'cat(x[1]+1)');
    assert.equal(output(again), '43', JSON.stringify(again));
    assert.notEqual(again.session.pid, first.session.pid);
    assert.equal(again.session.restoredFrom.checkpointId, cp.checkpointId);
    await p.host.stop(again.session.sessionId, by);
    await p.restart();
    const saved = (await p.host.read()).checkpoints[0];
    assert.notEqual(saved.checkpointId, cp.checkpointId);
    const clean = await p.run(language, py ? 'print("x" in globals())' : 'cat(exists("x"))', { place: 'local' });
    assert.equal(output(clean).toLowerCase(), 'false');
    await p.restart();
    const base = path.join(p.home, '.cache/rho/checkpoints');
    const files = await fs.readdir(base, { recursive: true });
    assert.ok(!files.some(file => file.includes(cp.checkpointId)));
    const item = files.find(file => file.includes(saved.checkpointId) && file.endsWith(py ? 'meta.json' : 'env.RData'));
    assert.ok(item);
    await fs.unlink(path.join(base, item));
    const failed = await p.run(language, py ? 'print(123)' : 'cat(123)');
    assert.equal(failed.cell.state, 'not-run', JSON.stringify(failed));
    assert.equal(output(failed), '');
    await p.host.checkpoint({ language, place: 'lab', discard: true }, by);
    assert.equal((await p.host.read()).checkpoints.length, 0);
    assert.ok(!(await fs.readdir(base, { recursive: true })).some(file => file.includes(saved.checkpointId)));
  });
}

for (const via of [null, 'ssh']) test('fork live and saved Python state without sharing mutations ' + (via ?? 'locally'), via ? posix : {}, async t => {
  const p = await project(t, via);
  const parent = await p.run('python', 'x=[2]; y=x');
  const saved = (await p.host.checkpoint({ language: 'python', changeId: 'original' }, by)).checkpoint;
  await p.run('python', 'x.append(3)');
  const input = { language: 'python', changeId: 'branch', forkTo: 'derived' };
  const fork = (await p.host.checkpoint(input, by)).checkpoint;
  assert.equal(fork.notebook, 'derived');
  assert.equal(fork.sessionId, parent.session.sessionId);
  assert.deepEqual((await p.host.checkpoint(input, by)).checkpoint, fork);
  await assert.rejects(p.host.checkpoint({ ...input, forkTo: 'different' }, by), e => e.kind === 'conflict');
  await assert.rejects(p.host.checkpoint({ ...input, changeId: 'overwrite' }, by), e => e.kind === 'conflict');
  const branch = await p.run('python', 'assert x is y; y.append(4); print(x)', { notebook: 'derived' });
  assert.equal(output(branch), '[2, 3, 4]');
  assert.notEqual(branch.session.pid, parent.session.pid);
  assert.equal(output(await p.run('python', 'print(x)')), '[2, 3]');
  await p.restart();
  const fromSaved = { language: 'python', fromCheckpointId: saved.checkpointId, forkTo: 'original', changeId: 'from-original' };
  const copy = (await p.host.checkpoint(fromSaved, by)).checkpoint;
  assert.equal(copy.forkedFrom.checkpointId, saved.checkpointId);
  await p.host.checkpoint({ language: 'python', discard: true }, by);
  await p.restart();
  assert.equal(output(await p.run('python', 'print(x)', { notebook: 'original' })), '[2]');
});

test('an R fork reports skipped values and a busy source refuses a fork', async t => {
  const p = await project(t);
  const source = { language: 'r', notebook: 'first' };
  const fork = { ...source, forkTo: 'second', changeId: 'r-fork' };
  await p.run('r', 'v <- 9; handle <- file("log","w")', source);
  const { checkpoint } = await p.host.checkpoint(fork, by);
  assert.ok(checkpoint.skipped.some(s => s.name === 'handle'));
  assert.equal(output(await p.run('r', 'cat(v + 1)', { notebook: 'second' })), '10');
  await p.run('r', 'Sys.sleep(1)', { ...source, waitMs: 0 });
  await assert.rejects(p.host.checkpoint({ ...fork, forkTo: 'third', changeId: 'busy' }, by), e => e.kind === 'conflict');
});

for (const language of ['python', 'r']) {
  test(language + ' without fork can inspect the previous completed cell while busy', { skip: plotSkip[language] }, async t => {
    const p = await project(t, null, { limits: { inspectForkShare: 0 }, extensions: { r: [rExtension] } });
    const py = language === 'python';
    const plot = py ? 'import matplotlib.pyplot as plt\nfig=plt.figure();plt.plot([1,2])' :
      'library(ggplot2); fig <- ggplot(data.frame(x=1:2), aes(x,x)) + geom_point(); print(fig)';
    const a = await p.run(language, (py ? 'x=[37]; y=[3]\n' : 'x <- c(37); y <- c(3)\n') + plot);
    assert.equal(a.cell.state, 'done', JSON.stringify(a.cell.outputs));
    const query = { language, name: 'x' };
    const idle = await p.host.inspect(query);
    assert.equal(idle.state, 'shown');
    const slow = await p.run(language, py ? 'import time; x=[88];time.sleep(1.7)' : 'x <- 88; Sys.sleep(1.7)', { waitMs: 0 });
    await new Promise(r => setTimeout(r, 150));
    assert.equal((await p.host.inspect(query)).state, 'busy');
    const snap = await p.host.inspect({ ...query, snapshot: true });
    assert.equal(snap.state, 'shown');
    assert.equal(snap.runningCell, slow.cell.number);
    assert.equal(snap.afterCell, a.cell.number);
    assert.deepEqual(snap.object, idle.object);
    const summary = await p.host.inspect({ ...query, name: 'y', snapshot: true });
    assert.match(summary.object.facts[0].value, /3/);
    const picture = await p.host.inspect({ ...query, name: 'fig', picture: true, snapshot: true });
    assert.match(picture.object?.picture?.data ?? '', /^iVBOR/);
    assert.equal((await p.host.inspect({ ...query, path: [7], snapshot: true })).state, 'busy');
    await p.run(language, 'print(x)');
    assert.match(JSON.stringify((await p.host.inspect(query)).object), /88/);
  });
}

for (const [via, language] of [['ssh', 'python'], ['serverctl', 'r']]) {
  test(via + ' returns bounded interactive figures from the remote runner', { skip: posix.skip || plotSkip[language] }, async t => {
    const p = await project(t, via, { keepSessions: true, remoteExtensions: { python: [pythonExtension], r: [rExtension] } });
    // The R runner emits its next stdout marker while the larger answer is
    // still in flight. No marker can split a plot frame, even across reads.
    const code = language === 'python'
      ? 'import matplotlib.pyplot as plt\nplt.imshow([[3,4],[5,6]])'
      : 'library(ggplot2); d <- data.frame(a=1:3,b=3:1); print(ggplot(d, aes(a,b))+geom_point())';
    for (let i = 0; i < (language === 'r' ? 5 : 1); i++) {
      const { cell } = await p.run(language, code);
      const drawing = cell.outputs.find(o => o.kind === 'plot');
      assert.ok(drawing?.figure?.bound, JSON.stringify([i, cell.state, cell.problem, drawing?.figureProblem]));
      const record = parseRecord((await p.host.figureRecord(cell.cellId, 1)).bytes);
      const row = markRow(record, { layer: 0, mark: 1 });
      assert.equal(language === 'python' ? row.built.value : row.values.b, language === 'python' ? 4 : 2);
    }
    const label = '样本图';
    const text = await p.run(language, language === 'python'
      ? 'print("样本图" * 6000)' : 'cat(strrep("样本图", 6000))');
    const actual = output(text);
    assert.equal(actual.length, label.length * 6000);
    assert.ok(actual === label.repeat(6000), 'UTF-8 labels must survive chunk boundaries');
  });
}

test('a failed remote save warns on stop and never reactivates an older value', posix, async t => {
  const p = await project(t, 'ssh', { keepSessions: true });
  const initial = await p.run('python','n=1');
  const { checkpoint } = await p.host.checkpoint({language:'python',changeId:'original'},by);
  await p.run('python','n=2');
  const folder = path.join(p.home,'.cache/rho/checkpoints');
  await fs.rename(folder,folder+'.prior');
  await fs.writeFile(folder,'temporary obstacle');
  const answer = await p.host.stop(initial.session.sessionId,by);
  await p.restart();
  await fs.unlink(folder);
  await fs.rename(folder+'.prior',folder);
  assert.match(answer.session.problem ?? '',/checkpoint/i);
  const kept = (await p.host.read()).checkpoints.find(c=>c.checkpointId===checkpoint.checkpointId);
  assert.equal(kept.autoRestore,false);
  assert.equal(output(await p.run('python','print("n" in globals())')),'False');
});
