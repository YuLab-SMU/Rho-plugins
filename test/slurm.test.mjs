import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { slurmTiming, slurmEndMs, timeLeft } from '../plugins/kernel/dist/slurm-time.js';
import { sampleResources } from '../plugins/kernel/dist/session-resources.js';

const posix = { skip: process.platform === 'win32' };
const slurm = { partition: 'short', cpus: 2, memoryMiB: 512, minutes: 5 };

async function cluster(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-slurm-')));
  const ssh = path.join(root, 'ssh');
  const program = (name, body) => fs.writeFile(path.join(root, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  const hosts = [];
  const connect = () => {
    const host = new KernelHost(root, { ssh, keepSessions: true });
    hosts.push(host);
    return host;
  };
  t.after(async () => {
    for (const host of hosts.reverse()) await host.close({ detach: false, save: false });
    await fs.rm(root, { recursive: true, force: true });
  });
  // Keep the login shell inside the fixture. srun forwards stdin and line-oriented
  // stdout/stderr. Successful jobs present this machine as a distinct worker.
  await program('ssh', `
while [ "$1" != "--" ]; do shift; done
shift 2
export HOME="${root}" PATH="${root}:$PATH"
exec sh -c "$(printf '%s' "$1" | sed '1s/^bash -lc /bash -c /')"
`);
  const enable = async (timing = '') => {
    await program('scontrol', `
echo "JobId=43 JobName=rho-$SESSION UserId=user($(id -u)) JobState=RUNNING NodeList=$(hostname -s) Partition=$PART ${timing}"
`);
    await program('srun', `
echo "$*" >> "$HOME/jobs"
while [ "$1" != "python3" ]; do
  case "$1" in --partition=*) export PART="\${1#*=}" ;; esac
  shift
done
[ "$PART" != "refused" ] || { echo "No nodes available" >&2; exit 1; }
export SLURM_JOB_ID=43 SLURM_STEP_ID=0 SESSION="$5"
if [ "$PART" = "same" ]; then exec "$@"; fi
[ "$PART" != "wrong" ] || export PART="other"
exec "$1" "$2" "$3" "$4" "$5" login "$7" "$8" "$9" "\${10}"
`);
  };
  const place = { placeId: 'lab', destination: 'cluster', via: 'ssh', folder: root };
  const run = (h, changeId, code = 'print(42)') => h.run({ language: 'python', place: 'lab', by: 'user', changeId, code, waitMs: 15000 });
  return { root, place, enable, connect, run };
}

test('Slurm refuses a missing allocation, wrong worker or mismatched job before setup or code', posix, async t => {
  const { root, connect, enable, run, place } = await cluster(t);
  const host = connect();
  await enable();
  const setup = 'touch "' + root + '/started"';
  const set = partition => host.setPlace({ place: { ...place, setup, slurm: { ...slurm, partition } } }, 'user');
  await assert.rejects(set('short; echo bad'), /valid Slurm/);
  await host.setPlace({ place: { ...place, setup } }, 'user');
  assert.equal((await run(host, 'unchecked')).cell.state, 'not-run');
  for (const partition of ['refused', 'same', 'wrong']) {
    await set(partition);
    const { cell, session } = await run(host, partition);
    assert.equal(cell.state, 'not-run', session.problem);
    assert.equal(session.pid, null);
    assert.match(cell.problem, /Slurm/);
    assert.deepEqual(cell.outputs, []);
  }
  await assert.rejects(fs.stat(path.join(root, 'started')), { code: 'ENOENT' });
});

test('Slurm holds a direct session, verifies the new job and preserves compute identity through reattach', posix, async t => {
  const { root, connect, enable, run, place } = await cluster(t);
  const h = connect();
  await h.setPlace({ place }, 'user');
  const direct = await run(h, 'before');
  assert.equal(direct.cell.state, 'done', direct.session.problem);
  await enable();
  await h.setPlace({ place: { ...place, slurm } }, 'user');
  await assert.rejects(run(h, 'blocked'), /login host/);
  await assert.rejects(h.start({ language: 'python' }, 'user'), /login host/);
  assert.equal((await h.read()).cells.length, 1);
  await h.stop(direct.session.sessionId, 'user', { save: false });
  await h.setPlace({ place: { ...place, label: 'Renamed' } }, 'user');
  const first = await run(h, 'new', 'v = 17');
  assert.equal(first.cell.state, 'done', first.session.problem);
  assert.equal(first.session.jobId, '43');
  assert.equal(first.session.loginHost, 'login');
  assert.deepEqual(first.session.place.slurm, slurm);
  await h.close({ detach: true });
  const next = connect();
  await next.reattach();
  const again = await run(next, 'next', 'print(v + 1)');
  assert.match(again.cell.outputs[0].text, /18/);
  for (const key of ['sessionId', 'jobId', 'host', 'pid']) assert.equal(again.session[key], first.session[key], key);
  const jobs = (await fs.readFile(path.join(root, 'jobs'), 'utf8')).trim().split('\n');
  assert.equal(jobs.length, 1);
  for (const arg of ['--nodes=1', '--ntasks=1', '--partition=short', '--cpus-per-task=2', '--mem=512M', '--time=5', '--exclude=']) assert.ok(jobs[0].includes(arg));
});

test('different-machine resource reads require the original job and omit login PID readings', async () => {
  const read = id => sampleResources({ run: async (_, args) => {
    assert.deepEqual(args.slice(-2), ['slurm', '42']);
    return { code: 0, out: Buffer.from('RHO_RESOURCES ' + JSON.stringify({ jobId: id, slurm: 'job', rssBytes: 12 })) };
  } }, { via: 'ssh' }, 's-1111111111111111', 23, 'node01', 'supervised', 1000, 4096, '42');
  assert.equal((await read('42')).rssBytes, undefined);
  await assert.rejects(read('41'), /valid process sample/);
});

test('the Slurm clock handles day limits, short jobs, unknown reports and a zero floor', () => {
  const at = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(timeLeft(slurmEndMs(at, '01:05:09', '1-03:07:10') - at), '26:02:01');
  assert.equal(slurmEndMs(at, '00:00:11', '00:00:10'), at);
  assert.equal(timeLeft(-10), '00:00:00');
  for (const invalid of ['UNLIMITED', 'unknown', '00:60:00', '', undefined]) assert.equal(slurmEndMs(at, '00:00:00', invalid), null);
  assert.deepEqual(slurmTiming(at, 1, 120000), { source: 'request', endAt: '2026-01-01T00:01:00.000Z', saveAt: '2026-01-01T00:00:30.000Z' });
  assert.deepEqual(slurmTiming(at, 60, 120000, '00:12:00', '00:30:00'), {
    source: 'scheduler', endAt: '2026-01-01T00:18:00.000Z', saveAt: '2026-01-01T00:16:00.000Z',
  });
});

async function observe(host, condition) {
  const end = Date.now() + 15000;
  for (;;) {
    const state = await host.read();
    if (condition(state)) return state;
    if (Date.now() >= end) assert.fail('Timed out: ' + JSON.stringify(state.sessions));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

for (const language of ['r', 'python']) test('Slurm checkpoints idle ' + language + ' without a UI and restores only on the next matching start', posix, async t => {
  const { root, connect, enable, place } = await cluster(t);
  const first = connect();
  await enable('RunTime=00:02:59 TimeLimit=00:05:00');
  await first.setPlace({ place: { ...place, slurm }, use: { [language]: 'lab' } }, 'user');
  const target = { language, notebook: 'nb-1001' };
  const run = (host, code, changeId) => host.run({ ...target, code, changeId, by: 'user', waitMs: 15000 });
  const py = language === 'python';
  const made = await run(first, py ? 'v = 42' : 'v <- 42L', 'first');
  assert.equal(made.cell.state, 'done', made.session.problem);
  assert.equal(made.session.slurmTime.source, 'scheduler');
  const saved = await observe(first, s => s.sessions[0].slurmTime.status === 'saved');
  const cp = saved.checkpoints[0];
  assert.equal(cp.sessionId, made.session.sessionId);
  assert.equal(cp.afterCellId, made.cell.cellId);
  assert.equal(cp.autoRestore, true);
  assert.equal(cp.by, 'system:slurm');
  assert.deepEqual(cp.variables.map(v => v.name), ['v']);
  assert.equal(saved.sessions[0].state, 'idle');
  assert.equal(saved.cells.length, 1);
  // The allocation disappears without calling stop() or asking for another save.
  await first.close({ detach: false, save: false });
  const next = connect();
  const state = await next.read();
  assert.equal(state.checkpoints[0].checkpointId, cp.checkpointId);
  assert.equal((await fs.readFile(path.join(root, 'jobs'), 'utf8')).trim().split('\n').length, 1);
  const resumed = await run(next, py ? 'print(v + 1)' : 'cat(v + 1L)', 'resume');
  assert.equal(resumed.session.restoredFrom?.checkpointId, cp.checkpointId, resumed.session.problem);
  assert.match(resumed.cell.outputs[0].text, /43/);
  assert.notEqual(resumed.session.sessionId, made.session.sessionId);
});

test('Slurm waits through busy cells, rearms on reattach and preserves the older snapshot on failure', posix, async t => {
  const { root, connect, enable, run, place } = await cluster(t);
  const first = connect();
  await enable('RunTime=00:03:30 TimeLimit=00:05:00');
  await first.setPlace({ place: { ...place, slurm } }, 'user');
  const made = await run(first, 'make', 'v = 1');
  assert.equal(made.cell.state, 'done', made.session.problem);
  await first.close({ detach: true });
  const second = connect();
  await second.reattach();
  const busy = second.run({ language: 'python', code: 'import time\ntime.sleep(2)\nv = 9', by: 'user', changeId: 'busy', waitMs: 15000 });
  await observe(second, s => s.sessions[0].state === 'busy');
  const finished = await busy;
  assert.equal(finished.cell.state, 'done', finished.session.problem);
  const saved = await observe(second, s => s.sessions[0].slurmTime.status === 'saved' && s.checkpoints[0]?.afterCellNumber === 2);
  assert.equal(saved.checkpoints[0].sessionId, made.session.sessionId);
  const dir = path.join(root, '.cache/rho/checkpoints');
  await fs.rename(dir, dir + '.prior');
  await fs.writeFile(dir, 'blocked');
  assert.equal((await run(second, 'change', 'v = 17')).cell.state, 'done');
  const failed = await observe(second, s => s.sessions[0].slurmTime.status === 'failed');
  assert.equal(failed.checkpoints[0].checkpointId, saved.checkpoints[0].checkpointId);
  assert.equal(failed.checkpoints[0].autoRestore, false);
  assert.equal(failed.sessions[0].state, 'idle');
  await fs.unlink(dir);
  await fs.rename(dir + '.prior', dir);
  await run(second, 'again', 'v = 18');
  const recovered = await observe(second, s => s.sessions[0].slurmTime.status === 'saved');
  assert.equal(recovered.checkpoints[0].autoRestore, true);
  assert.equal(recovered.checkpoints[0].afterCellNumber, 4);
  assert.equal(recovered.sessions[0].problem, null);
  await run(second, 'empty', 'del v, time');
  const empty = await observe(second, s => s.sessions[0].slurmTime.status === 'empty');
  assert.equal(empty.checkpoints[0].autoRestore, false);
});

test('a verified resource refresh updates the timer without replacing a current manual save', posix, async t => {
  const { root, connect, enable, run, place } = await cluster(t);
  const host = connect();
  await enable();
  await host.setPlace({ place: { ...place, slurm } }, 'user');
  const { session } = await run(host, 'create', 'n = 9');
  assert.equal(session.slurmTime.source, 'request');
  const { checkpoint } = await host.checkpoint({ language: 'python', changeId: 'manual' }, 'user');
  await fs.writeFile(path.join(root, 'scontrol'), `#!/bin/sh
echo "JobId=43 JobName=rho-${session.sessionId} UserId=user($(id -u)) JobState=RUNNING NodeList=$(hostname -s) Partition=short RunTime=00:04:05 TimeLimit=00:05:00"
`, { mode: 0o755 });
  const sample = await host.resources(session.sessionId);
  assert.equal(sample.jobState, 'RUNNING');
  const saved = await observe(host, s => s.sessions[0].slurmTime.status === 'saved');
  assert.equal(saved.sessions[0].slurmTime.source, 'scheduler');
  assert.equal(saved.checkpoints[0].checkpointId, checkpoint.checkpointId);
  assert.equal(saved.cells.length, 1);
  await host.stop(session.sessionId, 'user', { save: false });
  assert.equal((await host.read()).checkpoints[0].autoRestore, false);
});
