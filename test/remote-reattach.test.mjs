import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KernelHost } from '../plugins/kernel/dist/index.js';

const stand = { skip: process.platform === 'win32' && 'remote places run on macOS and Linux only' };

// Fake ssh wrapper that executes the remote command locally in a sandboxed HOME,
// records its own PID + command into ssh.log, and simulates an abrupt SSH drop on SIGUSR1
// (closing the SSH transport cleanly without signaling detached remote sessions!).
const fakeSsh = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const sep = args.indexOf('--');
const dest = sep >= 0 ? args[sep + 1] : '';
const cmd = sep >= 0 ? args.slice(sep + 2).join(' ') : '';
const home = process.env.RHO_TEST_HOME;
fs.appendFileSync(path.join(home, 'ssh.log'), [process.pid, dest, cmd.replace(/\\n/g, '\\\\n')].join('\\t') + '\\n');
const child = spawn('/bin/sh', ['-c', cmd], {
  env: { ...process.env, HOME: home },
  stdio: ['pipe', 'pipe', 'pipe'],
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
process.on('SIGUSR1', () => {
  // Simulate sudden TCP/SSH connection drop: end attach pipe and exit 255 without killing detached shim!
  try { child.stdin.end(); } catch {}
  try { child.kill('SIGHUP'); } catch {}
  process.exit(255);
});
child.on('close', code => process.exit(code ?? 255));
`;

async function settled(host, cellId, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const cell = (await host.read()).cells.find(c => c.cellId === cellId);
    if (cell && !['queued', 'running'].includes(cell.state)) return cell;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Cell ${cellId} did not settle within ${ms}ms`);
}

test('Episode 5A: zero-Node POSIX remote shim survives abrupt SSH disconnect mid-cell, replays missed completion, preserves in-memory state, and survives local KernelHost restart', stand, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-rem-proj-')));
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-rem-srv-')));
  const prevHome = process.env.RHO_TEST_HOME;
  process.env.RHO_TEST_HOME = home;

  let host1 = null;
  let host2 = null;
  t.after(async () => {
    await host2?.close({ detach: false }).catch(() => {});
    await host1?.close({ detach: false }).catch(() => {});
    if (prevHome === undefined) delete process.env.RHO_TEST_HOME;
    else process.env.RHO_TEST_HOME = prevHome;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(home, 'proj'), { recursive: true });
  const ssh = path.join(home, 'ssh');
  await fs.writeFile(ssh, fakeSsh, { mode: 0o755 });

  // 1. Start persistent remote Python session under keepSessions: true.
  host1 = new KernelHost(root, { ssh, keepSessions: true });
  await host1.setPlace({
    place: { placeId: 'hpc', label: 'HPC node', destination: 'hpc', folder: '~/proj', setup: 'export HPC_TAG=alive' },
    use: { python: 'hpc' },
  }, 'browser:local');

  const c1 = await host1.run({
    language: 'python',
    code: 'import os\nstate_val = 42\nprint(os.environ.get("HPC_TAG"), state_val)',
    changeId: 'rem-1',
    by: 'browser:local',
    waitMs: 30000,
  });
  assert.equal(c1.cell.state, 'done');
  assert.match(c1.cell.outputs.map(o => o.text).join(''), /alive 42/);
  const origSessionId = c1.session.sessionId;
  const origPid = c1.session.pid;
  assert.ok(origPid && origPid > 1, `expected remote runner pid, got ${origPid}`);

  // Verify zero Node processes are required on remote side and shim lives under .cache/rho/remote-sessions/
  const shimEntries = await fs.readdir(path.join(home, '.cache', 'rho', 'remote-sessions'));
  assert.ok(shimEntries.some(e => e.startsWith('shim-') && e.endsWith('.py')), `expected python stdlib shim, got ${JSON.stringify(shimEntries)}`);

  // 2. Start a cell that computes & finishes WHILE SSH is forcibly dropped (laptop sleep / Wi-Fi drop).
  const c2 = await host1.run({
    language: 'python',
    code: 'import time\ntime.sleep(0.9)\nstate_val += 100\nprint("FINISHED_OFFLINE", state_val)',
    changeId: 'rem-2',
    by: 'browser:local',
  });
  await new Promise(r => setTimeout(r, 250));

  // Kill the active SSH transport process with SIGUSR1 (exit 255) while cell 2 is sleeping!
  const logLines = (await fs.readFile(path.join(home, 'ssh.log'), 'utf8')).trim().split('\n').map(l => l.split('\t'));
  const startSshPid = Number(logLines[0][0]);
  process.kill(startSshPid, 'SIGUSR1');

  // Wait long enough for cell 2 to finish on the remote server while we are offline!
  await new Promise(r => setTimeout(r, 1200));

  // Session MUST NOT be ended; it stays detached and ready to reconnect!
  const midSnap = await host1.read();
  const midSess = midSnap.sessions.find(s => s.sessionId === origSessionId);
  assert.notEqual(midSess.state, 'ended', 'remote session must survive SSH drop under keepSessions');

  // 3. Reattach explicitly and verify missed offline output + cell completion are replayed!
  const re = await host1.reattachRemote(origSessionId);
  assert.deepEqual(re.reattached, [origSessionId]);
  const c2Done = await settled(host1, c2.cell.cellId, 10000);
  assert.equal(c2Done.state, 'done', `cell that finished offline must replay as done, got ${c2Done.state}`);
  assert.match(c2Done.outputs.map(o => o.text).join(''), /FINISHED_OFFLINE 142/);

  // 4. Run a 3rd cell and verify SAME sessionId, SAME remote PID, and preserved in-memory variable (142)!
  const c3 = await host1.run({
    language: 'python',
    code: 'print("AFTER_REATTACH", state_val)',
    changeId: 'rem-3',
    by: 'browser:local',
    waitMs: 30000,
  });
  assert.equal(c3.cell.state, 'done');
  assert.equal(c3.session.sessionId, origSessionId, 'must stay on exact same remote sessionId');
  assert.equal(c3.session.pid, origPid, 'must stay on exact same remote Python PID');
  assert.match(c3.cell.outputs.map(o => o.text).join(''), /AFTER_REATTACH 142/);

  // 5. Simulate local Rho restart: close host1 with detach: true, boot host2, and verify continuity!
  await host1.close({ detach: true });
  host1 = null;

  host2 = new KernelHost(root, { ssh, keepSessions: true });
  await host2.reattach();
  const c4 = await host2.run({
    language: 'python',
    code: 'state_val += 8\nprint("AFTER_RESTART", state_val)',
    changeId: 'rem-4',
    by: 'browser:local',
    waitMs: 30000,
  });
  assert.equal(c4.cell.state, 'done');
  assert.equal(c4.session.sessionId, origSessionId, 'must survive local KernelHost restart');
  assert.equal(c4.session.pid, origPid, 'remote PID must remain identical across local restart');
  assert.match(c4.cell.outputs.map(o => o.text).join(''), /AFTER_RESTART 150/);

  // 6. Clean stop terminates remote shim + runner cleanly!
  await host2.stop(origSessionId, 'browser:local');
  const endDeadline = Date.now() + 8000;
  while (Date.now() < endDeadline) {
    const s = (await host2.read()).sessions.find(x => x.sessionId === origSessionId);
    if (s?.state === 'ended') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const finalSess = (await host2.read()).sessions.find(x => x.sessionId === origSessionId);
  assert.equal(finalSess?.state, 'ended');
  assert.equal(finalSess?.ending, 'stopped');
});
