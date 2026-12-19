import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelHost } from '@rho-workspace/plugin-kernel';

const posix = { skip: process.platform === 'win32' && 'The fixture uses a POSIX command shim.' };
async function fixture(t, limits = {}) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'rho-browse-'));
  const folder = path.join(home, 'root with space'), project = path.join(home, 'project');
  const hoploom = path.join(home, 'hoploom'), log = path.join(home, 'pids');
  const host = new KernelHost(project, { hoploom, ssh: '/missing', limits });
  t.after(async () => { await host.close(); await fs.rm(home, { recursive: true, force: true }); });
  await fs.mkdir(project);
  await fs.mkdir(folder);
  await fs.writeFile(hoploom, `#!/bin/sh
if test "$1" = server; then echo '[{"alias":"lab"}]'; exit; fi
test "$1" = exec && test "$2" = lab || exit 1
echo $$ >> "${log}"
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
if test -f "${home}/stall"; then exec sleep 30; fi
if test -f "${home}/invalid"; then printf '\\036RHO\\036{"seq":77,"size":0}\\n'; exit; fi
exec "$@"
`, { mode: 0o755 });
  const server = { placeId: 'remote', via: 'hoploom', destination: 'lab', folder };
  const { places: [place] } = await host.setPlace({ place: server }, 'browser:local');
  const pids = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').map(Number);
  const connect = (on = true) => host.connectFiles('remote', place.at, on);
  return { home, folder, host, place, pids, connect };
}
const exited = pid => { try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
async function ended(pid) {
  for (let i = 0; i < 150 && !exited(pid); i++) await delay(20);
  assert.ok(exited(pid), 'the owned connection process exited');
}

test('one read-only Hoploom command serves concurrent new folders and fresh binary-framed document reads', posix, async t => {
  const { folder, host, place, pids, connect } = await fixture(t);
  const name = "测量 '$(false)'.R", file = path.join(folder, name);
  const content = 'first\n\x1eRHO\x1e' + '目录\n'.repeat(30000);
  await fs.writeFile(file, content);
  await fs.mkdir(path.join(folder, 'sub'));
  await fs.writeFile(path.join(folder, 'sub', 'data.tsv'), 'a\tb');
  await fs.symlink('sub', path.join(folder, 'inside'));
  await fs.symlink('..', path.join(folder, 'outside'));
  await Promise.all([connect(), connect()]);
  const [root, child, doc, inner] = await Promise.all([host.list('remote'), host.list('remote', 'sub'),
    host.serverDocument(place, name, 300000), host.list('remote', 'inside')]);
  assert.deepEqual(root.entries.map(e => e.name).sort(), ['inside', 'outside', 'sub', name].sort());
  assert.equal(child.entries[0].name, 'data.tsv');
  assert.deepEqual(inner.entries, child.entries);
  assert.equal(doc.bytes.toString(), content);
  await fs.writeFile(file, 'new');
  assert.equal((await host.serverDocument(place, name, 5)).bytes.toString(), 'new');
  await assert.rejects(host.serverDocument(place, name, 2), { kind: 'limit' });
  await assert.rejects(host.list('remote', 'outside'), { kind: 'scope' });
  await assert.rejects(host.list('remote', 'missing'), { kind: 'not_found' });
  await assert.rejects(host.list('remote', '../'), { kind: 'scope' });
  await assert.rejects(host.serverDocument(place, 'inside/data.tsv', 10), { kind: 'scope' });
  assert.equal((await pids()).length, 1);
  assert.equal((await host.read()).sessions.length, 0);
  await fs.rename(folder, folder + '-old');
  await fs.mkdir(folder);
  await assert.rejects(host.list('remote'), { kind: 'scope' });
  process.kill((await pids())[0], 'SIGKILL');
  await ended((await pids())[0]);
  await assert.rejects(host.list('remote'), { kind: 'scope' }, 'a fresh process must still check the bound root');
  await connect(false);
  await ended((await pids())[1]);
  assert.equal((await host.list('remote')).entries.length, 0);
  assert.equal((await pids()).length, 3);
});

test('disconnect, edits, removal and host close retire the original channel and never redirect a read', posix, async t => {
  const { host, folder, home, place, connect, pids } = await fixture(t);
  await connect();
  process.kill((await pids())[0], 'SIGKILL');
  await ended((await pids())[0]);
  await host.list('remote');
  await host.list('remote');
  assert.equal((await pids()).length, 2, 'new reads reconnect once');
  const other = path.join(home, 'next');
  await fs.mkdir(other);
  const { places: [updated] } = await host.setPlace({ place: { ...place, folder: other } }, 'browser:local');
  await ended((await pids())[1]);
  await assert.rejects(connect(), { kind: 'scope' });
  await assert.rejects(host.serverDocument({ ...place, folder }, 'a', 16), { kind: 'scope' });
  await host.connectFiles('remote', updated.at, true);
  await host.setPlace({ remove: 'remote' }, 'browser:local');
  await ended((await pids())[2]);
  const { places: [again] } = await host.setPlace({ place }, 'browser:local');
  await host.connectFiles('remote', again.at, true);
  await host.close({ detach: true });
  await ended((await pids())[3]);
});

test('idle, queue, byte and time limits bound connection lifetime and reject invalid responses', posix, async t => {
  const { host, home, folder, connect, pids } = await fixture(t, { remoteBrowseIdleMs: 250, remoteBrowseQueue: 1, remoteListBytes: 200, remoteListTimeoutMs: 1500 });
  for (let n = 0; n < 18; n++) await fs.writeFile(path.join(folder, 'file' + n), 'x');
  await connect();
  const listing = await host.list('remote');
  assert.equal(listing.cut, true);
  assert.ok(listing.entries.length > 0 && listing.entries.length < 18);
  await ended((await pids())[0]);
  await fs.writeFile(path.join(home, 'invalid'), '');
  await assert.rejects(connect(), { kind: 'unavailable' });
  await fs.rm(path.join(home, 'invalid'));
  assert.equal((await host.list('remote')).cut, true, 'one-shot listings remain available after a failed opt-in');
  await fs.writeFile(path.join(home, 'stall'), '');
  const waiting = connect();
  await assert.rejects(host.list('remote'), { kind: 'limit' });
  await assert.rejects(waiting, /too long/);
  await ended((await pids()).at(-1));
  await fs.rm(path.join(home, 'stall'));
  await connect();
  assert.equal((await host.list('remote')).cut, true);
});
