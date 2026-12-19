import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { KernelHost } from '@rho-workspace/plugin-kernel';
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
  const enable = async () => {
    await program('scontrol', `
echo "JobId=43 JobName=rho-$SESSION UserId=user($(id -u)) JobState=RUNNING NodeList=$(hostname -s) Partition=$PART"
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
