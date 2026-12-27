import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KernelHost, readKernelPlacesCold } from '../plugins/kernel/dist/index.js';

const stand = { skip: process.platform === 'win32' && 'remote places run on macOS and Linux only' };

// Fake ssh wrapper that executes commands locally in a sandboxed HOME unless
// a marker file `offline` exists inside HOME, in which case it fails with exit 255
// like an unreachable host.
const toggleSsh = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const sep = args.indexOf('--');
const cmd = sep >= 0 ? args.slice(sep + 2).join(' ') : '';
const home = process.env.RHO_TEST_ENV_HOME;
if (fs.existsSync(path.join(home, 'offline'))) {
  process.stderr.write('ssh: connect to host unreachable.invalid port 22: Operation timed out\\n');
  process.exit(255);
}
const child = spawn('/bin/sh', ['-c', cmd], {
  env: { ...process.env, HOME: home },
  stdio: ['pipe', 'pipe', 'pipe'],
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('close', code => process.exit(code ?? 255));
`;

test('lastHeartbeatAt records online checks, stays preserved across failed checks, and is returned by cold reads', stand, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-env-proj-')));
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-env-home-')));
  const prevHome = process.env.RHO_TEST_ENV_HOME;
  process.env.RHO_TEST_ENV_HOME = home;
  let host = null;

  t.after(async () => {
    await host?.close({ detach: false }).catch(() => {});
    if (prevHome === undefined) delete process.env.RHO_TEST_ENV_HOME;
    else process.env.RHO_TEST_ENV_HOME = prevHome;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(home, 'work'), { recursive: true });
  await fs.writeFile(path.join(home, 'work', 'data.csv'), 'x,y\n1,2\n');
  const ssh = path.join(home, 'ssh');
  await fs.writeFile(ssh, toggleSsh, { mode: 0o755 });

  host = new KernelHost(root, { ssh });
  const added = await host.setPlace({
    place: { placeId: 'gpu-a', label: 'GPU Node A', destination: 'gpu-a', folder: '~/work' },
  }, 'browser:local');
  assert.equal(added.places.length, 1);
  assert.equal(added.places[0].lastHeartbeatAt, null);

  // 1. Online check populates check.ok === true and lastHeartbeatAt.
  const firstCheck = await host.check('gpu-a', 'browser:local');
  assert.equal(firstCheck.check.ok, true);
  const afterOnline = await host.places();
  const onlineHeartbeat = afterOnline.places[0].lastHeartbeatAt;
  assert.ok(onlineHeartbeat, 'expected lastHeartbeatAt after successful check');
  assert.equal(onlineHeartbeat, firstCheck.check.at);

  // 2. Host goes offline -> check fails, check.ok === false, but lastHeartbeatAt is PRESERVED.
  await fs.writeFile(path.join(home, 'offline'), '1');
  await new Promise(r => setTimeout(r, 25));
  const failedCheck = await host.check('gpu-a', 'browser:local');
  assert.equal(failedCheck.check.ok, false);
  assert.notEqual(failedCheck.check.at, onlineHeartbeat);
  const afterOffline = await host.places();
  assert.equal(afterOffline.places[0].check.ok, false);
  assert.equal(afterOffline.places[0].lastHeartbeatAt, onlineHeartbeat, 'failed check must preserve prior lastHeartbeatAt');

  // 3. Cold read returns the exact preserved heartbeat without starting any KernelHost.
  const cold = await readKernelPlacesCold(root);
  assert.equal(cold.places.length, 1);
  assert.equal(cold.places[0].placeId, 'gpu-a');
  assert.equal(cold.places[0].check.ok, false);
  assert.equal(cold.places[0].lastHeartbeatAt, onlineHeartbeat);

  // 4. Host comes back online -> list() refreshes heartbeat once interval/explicit check runs.
  await fs.unlink(path.join(home, 'offline'));
  const secondCheck = await host.check('gpu-a', 'browser:local');
  assert.equal(secondCheck.check.ok, true);
  const afterRecovery = await host.places();
  assert.equal(afterRecovery.places[0].lastHeartbeatAt, secondCheck.check.at);
  assert.ok(Date.parse(afterRecovery.places[0].lastHeartbeatAt) >= Date.parse(onlineHeartbeat));
});

test('setPlace({ remove }) enforces conflict guards by default, while force: true removes stale environments with live sessions and checkpoints and resets defaults to local', stand, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-env-force-proj-')));
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-env-force-home-')));
  const prevHome = process.env.RHO_TEST_ENV_HOME;
  process.env.RHO_TEST_ENV_HOME = home;
  let host = null;

  t.after(async () => {
    await host?.close({ detach: false }).catch(() => {});
    if (prevHome === undefined) delete process.env.RHO_TEST_ENV_HOME;
    else process.env.RHO_TEST_ENV_HOME = prevHome;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(home, 'work'), { recursive: true });
  const ssh = path.join(home, 'ssh');
  await fs.writeFile(ssh, toggleSsh, { mode: 0o755 });

  host = new KernelHost(root, { ssh });
  await host.setPlace({
    place: { placeId: 'dead-gpu', label: 'Dead GPU', destination: 'dead-gpu', folder: '~/work' },
    use: { r: 'dead-gpu', python: 'dead-gpu' },
  }, 'browser:local');
  await host.setPlace({
    place: { placeId: 'backup-cpu', label: 'Backup CPU', destination: 'backup-cpu', folder: '~/work' },
  }, 'browser:local');

  // Start a remote Python session, compute a value, and save a bound checkpoint.
  const run1 = await host.run({
    language: 'python',
    code: 'val = 123\nprint("ok", val)',
    changeId: 'force-1',
    by: 'browser:local',
    waitMs: 30000,
  });
  assert.equal(run1.cell.state, 'done');
  assert.ok(run1.session.lastHeartbeatAt, 'live remote session should record lastHeartbeatAt');

  const ckpt = await host.checkpoint({ language: 'python', changeId: 'force-ckpt-1' }, 'browser:local');
  assert.ok(ckpt.checkpoint?.checkpointId);

  // Now simulate host going permanently unreachable.
  await fs.writeFile(path.join(home, 'offline'), '1');

  // Without force, removal refuses with conflict.
  await assert.rejects(
    () => host.setPlace({ remove: 'dead-gpu' }, 'browser:local'),
    err => err?.kind === 'conflict',
  );

  // With force: true, dead-gpu is cleanly removed, live session is ended, bound checkpoint is discarded,
  // and default targets reset to local (while backup-cpu remains untouched).
  const afterRemove = await host.setPlace({ remove: 'dead-gpu', force: true }, 'browser:local');
  assert.deepEqual(afterRemove.places.map(p => p.placeId), ['backup-cpu']);
  assert.equal(afterRemove.use.r, 'local');
  assert.equal(afterRemove.use.python, 'local');

  const snap = await host.read();
  assert.equal(snap.sessions.some(s => s.place?.placeId === 'dead-gpu' && s.state !== 'ended'), false);
  assert.equal(snap.checkpoints.some(c => c.place?.placeId === 'dead-gpu'), false);

  // Also verify explicit fallback target via `use` alongside `remove`.
  await host.setPlace({
    place: { placeId: 'temp-node', label: 'Temp Node', destination: 'temp-node', folder: '~/work' },
    use: { python: 'temp-node' },
  }, 'browser:local');
  const switched = await host.setPlace({
    remove: 'temp-node',
    force: true,
    use: { python: 'backup-cpu' },
  }, 'browser:local');
  assert.equal(switched.use.python, 'backup-cpu');
});
