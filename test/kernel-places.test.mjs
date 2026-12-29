import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { Ssh, runProgram } from '../plugins/kernel/dist/places.js';
import { project, settled, text } from './fixtures/kernel-session.mjs';

const rscript = process.env.RHO_RSCRIPT ?? 'Rscript';

// A stand-in for ssh: it runs the command on this machine, as a server would, in its own process
// group, with HOME set to the test's own "server" home, relaying the two streams ssh carries.
// SIGUSR1 (a drop file on Windows) ends it with 255 as a lost connection would.
const fakeSsh = `#!/usr/bin/env node
const { spawn } = require('node:child_process'), fs = require('node:fs');
const args = process.argv.slice(2), at = args.indexOf('--'), [destination, command] = args.slice(at + 1);
fs.appendFileSync(process.env.RHO_TEST_HOME + '/ssh.log', process.pid + '\\t' + command.replace(/\\s+/g, ' ') + '\\n');
if (destination === 'unreachable') { process.stderr.write('ssh: Could not resolve hostname unreachable: nodename nor servname provided, or not known\\n'); process.exit(255); }
// The "server" login has no locale, as a server without the client's locale has none.
const env = { ...process.env, HOME: process.env.RHO_TEST_HOME, LANG: 'C' };
for (const name of Object.keys(env)) if (name.startsWith('LC_')) delete env[name];
const child = process.platform === 'win32' ? require(process.env.RHO_TEST_RELAY).launch('sh', ['-c', command], env)
  : spawn('sh', ['-c', command], { detached: true, stdio: 'pipe', env });
process.stdin.pipe(child.stdin); child.stdin.on('error', () => {});
child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
if (process.platform === 'win32') setInterval(() => {
  if (fs.existsSync(process.env.RHO_TEST_HOME + '/drop-' + process.pid)) process.exit(255);
}, 30);
else process.on('SIGUSR1', () => process.exit(255));
child.on('close', code => process.exit(code ?? 255));
`;
// A stand-in for serverctl: its registry is serverctl.json in the test's "server" home (none
// there: an empty one), and exec runs the words after -- on this machine as fakeSsh does.
const fakeServerctl = `#!/usr/bin/env node
const { spawn } = require('node:child_process'), fs = require('node:fs');
const args = process.argv.slice(2), home = process.env.RHO_TEST_HOME, say = value => { process.stdout.write(JSON.stringify(value)); };
fs.appendFileSync(home + '/serverctl.log', process.pid + '\\t' + args.join(' ').replace(/\\s+/g, ' ') + '\\n');
const registry = fs.existsSync(home + '/serverctl.json') ? JSON.parse(fs.readFileSync(home + '/serverctl.json', 'utf8')) : { hosts: [], skills: [] };
if (registry.broken) { say({ ok: false, error: 'DatabaseError', message: registry.broken }); process.exit(2); }
const host = alias => registry.hosts.find(h => h.alias.toLowerCase() === String(alias).toLowerCase());
const status = s => fs.existsSync(s.path) ? 'ready' : 'missing';
const skills = alias => registry.skills.filter(s => s.servers.some(x => x.alias === alias)).map(s => ({ ...s, status: status(s), ...(status(s) === 'ready' ? {} : { status_message: 'SKILL.md not found: ' + s.path }) }));
if (args[0] === 'server' && args[1] === 'list') say(registry.hosts);
else if (args[0] === 'skill' && args[1] === 'list') say(registry.skills.map(s => ({ ...s, status: status(s), ...(status(s) === 'ready' ? {} : { status_message: 'SKILL.md not found: ' + s.path }) })));
else if (args[0] === 'skill' && args[1] === 'resolve') {
  const h = host(args[2]);
  if (!h) { say({ ok: false, error: 'DatabaseError', message: 'server not found: ' + args[2] }); process.exit(2); }
  const mine = skills(h.alias), ok = mine.every(s => s.status === 'ready');
  say({ ok, hosts: [{ alias: h.alias, skills: mine }], skills: mine }); process.exit(ok ? 0 : 1);
} else if (args[0] === 'exec') {
  if (!host(args[1])) { process.stderr.write('error: server not found: ' + args[1] + '\\n'); process.exit(2); }
  const words = args.slice(args.indexOf('--') + 1);
  const env = { ...process.env, HOME: home, LANG: 'C' };
  for (const name of Object.keys(env)) if (name.startsWith('LC_')) delete env[name];
  const child = process.platform === 'win32' ? require(process.env.RHO_TEST_RELAY).launch(words[0], words.slice(1), env)
    : spawn(words[0], words.slice(1), { detached: true, stdio: 'pipe', env });
  process.stdin.pipe(child.stdin); child.stdin.on('error', () => {});
  child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
  child.on('close', code => process.exit(code ?? 255));
} else process.exit(2);
`;
const windows = process.platform === 'win32';
const shellPath = file => windows ? execFileSync(path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'cygpath.exe'),
  ['-u', file], { windowsHide: true, encoding: 'utf8' }).trim() : file;
async function server(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-server-')));
  await fs.writeFile(path.join(home, '.bash_profile'), windows ? '' : `export PATH=${JSON.stringify(process.env.PATH ?? '')}\n`);
  const ssh = path.join(home, 'ssh'), serverctl = path.join(home, 'serverctl');
  // Windows cannot execute shebang scripts. Only redirect the fixture
  // paths to Node, preserving multiline arguments, streams and exit codes.
  if (windows) {
    const spawn = childProcess.spawn;
    const relay = fileURLToPath(new URL('./fixtures/windows-place.cjs', import.meta.url));
    t.mock.method(childProcess, 'spawn', (program, args, options) => {
      if (program === 'hoploom' && process.env.PATH.startsWith(home + path.delimiter)) program = path.join(home, 'hoploom');
      else if (program !== ssh && program !== serverctl) return spawn(program, args, options);
      // Exercise the transport's own flags. Overriding them here used to hide
      // visible consoles created by the launcher's children on Windows.
      assert.equal(options.windowsHide, true);
      assert.ok(!options.detached);
      return spawn(process.execPath, [program + '.cjs', ...args], {
        ...options, env: { ...process.env, RHO_TEST_HOME: home, RHO_TEST_RELAY: relay },
      });
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  }
  await fs.writeFile(ssh + (windows ? '.cjs' : ''), fakeSsh, { mode: 0o755 });
  await fs.writeFile(serverctl + (windows ? '.cjs' : ''), fakeServerctl, { mode: 0o755 });
  await fs.mkdir(path.join(home, 'proj', 'out'), { recursive: true });
  await fs.writeFile(path.join(home, 'proj', 'counts.csv'), 'gene,n\na,1\nb,5\n');
  await fs.mkdir(path.join(home, 'outside'));
  await fs.symlink(path.join(home, 'outside'), path.join(home, 'proj', 'elsewhere'), windows ? 'junction' : 'dir');
  if (!windows) {
    const original = process.env.RHO_TEST_HOME;
    process.env.RHO_TEST_HOME = home;
    t.after(() => {
      if (original === undefined) delete process.env.RHO_TEST_HOME;
      else process.env.RHO_TEST_HOME = original;
    });
  }
  return { home, ssh, serverctl, log: async () => (await fs.readFile(path.join(home, 'ssh.log'), 'utf8')).trim().split('\n').map(line => line.split('\t')) };
}

test('Windows ends the background launcher and its child on timeout and keeps partial output', { skip: !windows }, async () => {
  const launcher = `
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 15000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(child.pid);
  `;
  const run = await runProgram(process.execPath, ['-e', launcher], { timeoutMs: 1500, maxBytes: 128 });
  assert.equal(run.timedOut, true);
  const pid = Number(run.out.toString().trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('SSH keeps batch mode and connection limits with platform-specific sharing', async () => {
  const args = await new Ssh().args({ destination: 'lab' }, ['echo', 'two words']);
  assert.deepEqual(args.slice(-3), ['--', 'lab', "echo 'two words'"]);
  for (const option of ['BatchMode=yes', 'ConnectTimeout=15', 'ServerAliveInterval=15', 'ServerAliveCountMax=4'])
    assert.ok(args.includes(option), option);
  const controls = args.filter(arg => arg.startsWith('Control'));
  if (windows) assert.deepEqual(controls, []);
  else assert.deepEqual(controls.map(arg => arg.split('=')[0]), ['ControlMaster', 'ControlPath', 'ControlPersist']);
});

test('a session on a place runs there over ssh, and its files are listed and copied', async t => {
  const root = await project(), { home, ssh, serverctl } = await server(t);
  const host = new KernelHost(root, { rscript, ssh, serverctl });
  t.after(() => host.close());
  assert.deepEqual(await host.places(), { places: [], use: { r: 'local', python: 'local' }, copies: [] });
  await host.setPlace({ place: { placeId: 'lab', label: 'Lab server', destination: 'lab', folder: '~/proj', setup: 'export ORIGIN=lab' }, use: { r: 'lab' } }, 'browser:local');
  const { check } = await host.check('lab', 'browser:local');
  assert.equal(check.ok, true);
  assert.equal(check.folder, shellPath(path.join(home, 'proj')), check.problem ?? 'checked folder');
  assert.match(check.r, /^R version/);
  assert.equal(check.jsonlite, true);
  assert.equal((await host.places()).places[0].check.at, check.at, 'what a check saw is kept with the place');

  // R runs where the project chose; the runner is sent on the session's own input.
  const first = await host.run({ language: 'r', code: 'd <- read.csv("counts.csv")\nmessage(Sys.getenv("ORIGIN"))\nplot(d$n)\nwrite.csv(d, "out/d.csv")', changeId: 'r1', by: 'agent:a', waitMs: 30000 });
  assert.equal(first.cell.state, 'done');
  assert.deepEqual(first.cell.outputs.map(o => o.kind), ['stderr', 'plot']);
  assert.equal(first.cell.outputs[0].text, 'lab\n', 'the place\'s setup lines ran before the session');
  assert.equal((await host.places()).places[0].via, 'ssh', 'a server serverctl does not manage is reached with ssh');
  assert.deepEqual(first.session.place, { placeId: 'lab', label: 'Lab server', destination: 'lab', folder: path.join(home, 'proj').replaceAll('\\', '/') });
  assert.ok(first.session.host);
  assert.deepEqual(first.cell.files, [{ path: 'counts.csv', how: 'read' }, { path: 'out/d.csv', how: 'wrote' }]);
  const png = await host.plot(first.cell.cellId, first.cell.outputs[1].plot);
  assert.equal(Buffer.from(png.data, 'base64').subarray(1, 4).toString(), 'PNG', 'the plot came with its answer');
  assert.deepEqual(await fs.readdir(path.join(home, '.cache', 'rho', 'kernel')), [(await fs.readdir(path.join(home, '.cache', 'rho', 'kernel')))[0]]);
  assert.equal((await host.inspect({ language: 'r', name: 'd' })).object.table.rows, 2);
  assert.equal(first.session.variables.find(v => v.name === 'd').size, '2 × 2', 'a login without a UTF-8 locale still sends UTF-8');
  await assert.rejects(host.run({ language: 'r', code: '1', changeId: 'r2', by: 'agent:a', place: 'local' }), { kind: 'conflict', message: /runs on Lab server/ });

  // Interrupting signals the session's process group there; the session and its values stay.
  const slow = await host.run({ language: 'r', code: 'for (i in 1:100) Sys.sleep(0.1)', changeId: 'slow', by: 'browser:local' });
  await new Promise(r => setTimeout(r, 800));
  await host.interrupt(slow.cell.cellId, 'browser:local');
  assert.equal((await settled(host, slow.cell.cellId, 8000)).state, 'interrupted');
  assert.match(text((await host.run({ language: 'r', code: 'nrow(d)', changeId: 'r3', by: 'agent:a', waitMs: 30000 })).cell), /\[1\] 2/);

  // Python goes where the cell names; this machine still runs it when asked.
  const py = await host.run({ language: 'python', code: 'import os\nos.getcwd()', changeId: 'p1', by: 'agent:a', waitMs: 30000, place: 'lab' });
  assert.equal(text(py.cell), `'${path.join(home, 'proj').replaceAll('\\', '\\\\')}'\n`);

  const listed = await host.list('lab', '');
  assert.equal(listed.folder, shellPath(path.join(home, 'proj')));
  assert.deepEqual(listed.entries.map(e => [e.name, e.kind]), [['out', 'folder'], ['counts.csv', 'file'], ['elsewhere', 'link']]);
  assert.deepEqual((await host.list('lab', 'out')).entries.map(e => [e.name, e.bytes]), [['d.csv', (await fs.stat(path.join(home, 'proj', 'out', 'd.csv'))).size]]);
  await assert.rejects(host.list('lab', 'elsewhere'), { kind: 'scope' }, 'a link does not widen what is read there');
  await assert.rejects(host.list('lab', '../'), { kind: 'scope' });
  const { copy } = await host.copy('lab', 'out/d.csv', 'browser:local');
  assert.equal(copy.to, 'remote/lab/out/d.csv');
  assert.equal(await fs.readFile(path.join(root, copy.to), 'utf8'), await fs.readFile(path.join(home, 'proj', 'out', 'd.csv'), 'utf8'));
  assert.equal(copy.modifiedAt, (await host.list('lab', 'out')).entries[0].modifiedAt, 'a copy and a listing name the same time');
  await host.copy('lab', 'out/d.csv', 'browser:local');
  await fs.appendFile(path.join(root, copy.to), 'mine\n');
  await assert.rejects(host.copy('lab', 'out/d.csv', 'browser:local'), { kind: 'conflict' }, 'a copy changed here is not replaced');
  await assert.rejects(host.copy('lab', 'out', 'browser:local'), { kind: 'not_found' });
  await assert.rejects(host.copy('lab', 'counts.csv', 'browser:local').then(() => host.setPlace({ remove: 'lab' }, 'browser:local')), { kind: 'conflict' }, 'a place a session runs in stays');

  const r = (await host.read()).sessions.find(s => s.language === 'r');
  await host.stop(r.sessionId, 'browser:local');
  for (let i = 0; i < 100 && (await host.read()).sessions.find(s => s.sessionId === r.sessionId).state !== 'ended'; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal((await host.read()).sessions.find(s => s.sessionId === r.sessionId).ending, 'stopped');
});

test('a pinned server run keeps its receipt and refuses a stale location or an old live folder', async t => {
  const root = await project(), { ssh, serverctl } = await server(t);
  const host = new KernelHost(root, { rscript, ssh, serverctl });
  t.after(() => host.close());
  const by = 'browser:local', place = { placeId: 'lab', destination: 'lab', folder: '~/proj' };
  await host.setPlace({ place }, by);
  const expectedPlaceAt = (await host.places()).places[0].at;
  const input = { language: 'python', code: 'x = 41', changeId: 'first', by, waitMs: 30000, place: 'lab', expectedPlaceAt };
  await assert.rejects(host.run({ ...input, place: 'local' }), { kind: 'invalid' });
  const { cell } = await host.run(input);
  assert.equal(cell.state, 'done');
  assert.equal(cell.placeId, 'lab');
  await host.setPlace({ place: { ...place, folder: '~/proj/out' } }, by);
  const changed = (await host.places()).places[0].at;
  assert.notEqual(changed, expectedPlaceAt);
  assert.equal((await host.run(input)).cell.cellId, cell.cellId);
  await assert.rejects(host.run({ ...input, expectedPlaceAt: changed }), { kind: 'conflict' });
  await assert.rejects(host.run({ ...input, notebook: 'fresh', changeId: 'old' }), { kind: 'conflict' });
  await assert.rejects(host.run({ ...input, changeId: 'changed', expectedPlaceAt: changed }), { kind: 'conflict' });
  const read = await host.read();
  assert.equal(read.sessions.length, 1);
  assert.equal(read.sessions[0].state, 'idle');
  assert.equal(read.cells.length, 1);
});

test('a lost connection leaves the running cell unknown and runs nothing again', async t => {
  const root = await project(), { home, ssh, serverctl, log } = await server(t);
  const host = new KernelHost(root, { rscript, ssh, serverctl });
  t.after(() => host.close());
  await host.setPlace({ place: { placeId: 'lab', destination: 'lab', folder: '~/proj' } }, 'browser:local');
  const first = await host.run({ language: 'r', code: 'x <- 1', changeId: 'r1', by: 'agent:a', waitMs: 30000, place: 'lab' });
  const long = await host.run({ language: 'r', code: 'Sys.sleep(5)', changeId: 'r2', by: 'agent:a' });
  await new Promise(r => setTimeout(r, 500));
  const [session] = (await log()).find(([, command]) => command.includes('exec Rscript'));
  if (windows) await fs.writeFile(path.join(home, 'drop-' + session), '');
  else process.kill(Number(session), 'SIGUSR1');
  const cell = await settled(host, long.cell.cellId, 8000);
  assert.equal(cell.state, 'unknown');
  assert.match(cell.problem, /connection to lab was lost/);
  const ended = (await host.read()).sessions.find(s => s.sessionId === first.session.sessionId);
  assert.equal(ended.ending, 'disconnected');
  assert.match(ended.problem, /was not seen to end/);
  const next = await host.run({ language: 'r', code: 'exists("x")', changeId: 'r3', by: 'agent:a', waitMs: 30000 });
  assert.notEqual(next.session.sessionId, first.session.sessionId, 'the next cell starts another session');
  assert.equal(next.session.place, null, 'where the project runs R is unchanged by a cell that named a place');
  assert.equal((await host.read()).cells.filter(c => c.code === 'Sys.sleep(5)').length, 1, 'the unknown cell is not run again');
});

// The pa14-qs case (Rho-cases, 2026-10-31): an Agent put the skill's `mkdir -p` in a place's
// setup; the check looked for the folder before it ran and reported none, and a session started
// without that check would not have found it.
test('a place whose setup lines make its folder is ready for a session and a check alike', async t => {
  const root = await project(), { home, ssh, serverctl } = await server(t);
  const host = new KernelHost(root, { rscript, ssh, serverctl });
  t.after(() => host.close());
  await host.setPlace({ place: { placeId: 'new', label: 'New results', destination: 'lab', folder: '~/results/a', setup: 'mkdir -p ~/results/a' }, use: { r: 'new' } }, 'agent:a');
  const run = await host.run({ language: 'r', code: 'cat(basename(getwd()))', changeId: 'w', by: 'agent:a', waitMs: 30000 });
  assert.equal(run.cell.state, 'done', run.cell.problem ?? run.session.problem ?? '');
  assert.equal(run.session.place.folder, path.join(home, 'results', 'a').replaceAll('\\', '/'));
  await host.setPlace({ place: { placeId: 'other', label: 'Other results', destination: 'lab', folder: '~/results/b', setup: 'mkdir -p ~/results/b' } }, 'agent:a');
  const { check } = await host.check('other', 'agent:a');
  assert.equal(check.ok, true, check.problem ?? '');
  assert.equal(check.folder, shellPath(path.join(home, 'results', 'b')));
  await host.setPlace({ place: { placeId: 'none', label: 'Nowhere', destination: 'lab', folder: '~/results/c' } }, 'agent:a');
  assert.equal((await host.check('none', 'agent:a')).check.problem, 'The folder is not on the server, or this account cannot open it.');
});

test('a place that cannot be reached says what ssh said', async t => {
  const root = await project(), { ssh, serverctl } = await server(t);
  const host = new KernelHost(root, { rscript, ssh, serverctl });
  t.after(() => host.close());
  await host.setPlace({ place: { placeId: 'gone', destination: 'unreachable', folder: '/data' }, use: { python: 'gone' } }, 'browser:local');
  const { check } = await host.check('gone', 'agent:a');
  assert.equal(check.ok, false);
  assert.match(check.problem, /Could not resolve hostname/);
  const run = await host.run({ language: 'python', code: '1', changeId: 'p1', by: 'agent:a', waitMs: 30000 });
  assert.equal(run.cell.state, 'not-run');
  assert.equal(run.session.ending, 'not-started');
  assert.match(run.session.problem, /Could not resolve hostname/);
  await assert.rejects(host.setPlace({ use: { r: 'nowhere' } }, 'agent:a'), { kind: 'not_found' });
});

test('a server managed with serverctl is reached through it, and the skills bound to it are read', async t => {
  const root = await project(), { home, serverctl } = await server(t);
  const skill = path.join(home, 'skills', 'lab-r', 'SKILL.md');
  await fs.mkdir(path.dirname(skill), { recursive: true });
  await fs.writeFile(skill, '---\nname: lab-r\ndescription: How R is used on Lab.\n---\n\n# Lab\n\nBefore R, run `export LAB_R=ready`.\n');
  const registry = { hosts: [{ alias: 'Lab', hostname: '10.1.2.3', username: 'me', tags: ['cluster'], facts: { os: 'Debian GNU/Linux 12' } }, { alias: 'Other', hostname: 'other.example.org', tags: [], facts: null }],
    skills: [{ name: 'lab-r', description: 'How R is used on Lab.', path: skill, servers: [{ id: 'x', alias: 'Lab' }] }] };
  await fs.writeFile(path.join(home, 'serverctl.json'), JSON.stringify(registry));
  // No ssh at all: a managed server is reached only through serverctl.
  const host = new KernelHost(root, { rscript, ssh: path.join(home, 'no-ssh'), serverctl });
  t.after(() => host.close());

  const servers = await host.servers();
  assert.deepEqual(servers.tool, { program: serverctl, ok: true, problem: null });
  assert.deepEqual(servers.servers, [
    { server: 'Lab', system: 'Debian GNU/Linux 12', tags: ['cluster'], skills: [{ kind: 'server', owner: 'Lab', mutable: true, source: skill, access: { list: ['kernel.servers'], read: ['kernel.server.skill'] }, name: 'lab-r', description: 'How R is used on Lab.', path: skill, status: 'ready', problem: null }] },
    { server: 'Other', system: null, tags: [], skills: [] }]);
  assert.doesNotMatch(JSON.stringify(servers), /10\.1\.2\.3|example\.org|"me"/, 'a server\'s address and account stay with serverctl');
  const read = await host.serverSkill('lab', 'LAB-R');
  assert.deepEqual({ kind: read.kind, owner: read.owner, mutable: read.mutable, source: read.source, access: read.access, path: read.path }, { kind: 'server', owner: 'Lab', mutable: true, source: skill, access: { list: ['kernel.servers'], read: ['kernel.server.skill'] }, path: skill });
  assert.equal(read.server, 'Lab');
  assert.match(read.text, /export LAB_R=ready/);
  await assert.rejects(host.serverSkill('Lab', 'gpu'), { kind: 'not_found' });
  await assert.rejects(host.serverSkill('Nowhere', 'lab-r'), { kind: 'unavailable', message: /server not found/ });

  // Named without via, a server serverctl manages is reached through it, under serverctl's name.
  await host.setPlace({ place: { placeId: 'lab', label: 'Lab', destination: 'lab', folder: '~/proj', setup: 'export LAB_R=ready' }, use: { r: 'lab' } }, 'agent:a');
  const [place] = (await host.places()).places;
  assert.deepEqual([place.via, place.destination], ['serverctl', 'Lab']);
  await assert.rejects(host.setPlace({ place: { placeId: 'x', via: 'serverctl', destination: 'nowhere', folder: '~' } }, 'agent:a'), { kind: 'not_found' });
  const { check } = await host.check('lab', 'agent:a');
  assert.equal(check.ok, true);
  assert.match(check.r, /^R version/);
  const cell = await host.run({ language: 'r', code: 'cat(Sys.getenv("LAB_R"), nrow(read.csv("counts.csv")))', changeId: 'r1', by: 'agent:a', waitMs: 30000 });
  assert.equal(text(cell.cell), 'ready 2', 'the setup lines the skill gave ran before the session');
  assert.equal(cell.session.place.destination, 'Lab');
  const slow = await host.run({ language: 'r', code: 'for (i in 1:100) Sys.sleep(0.1)', changeId: 'slow', by: 'agent:a' });
  await new Promise(r => setTimeout(r, 800));
  await host.interrupt(slow.cell.cellId, 'agent:a');
  assert.equal((await settled(host, slow.cell.cellId, 8000)).state, 'interrupted', 'interrupt goes through serverctl too');
  // A login-only initializer may be expensive or fail. Browsing must not run it.
  await fs.writeFile(path.join(home, '.bash_profile'), 'exit 37\n');
  assert.deepEqual((await host.list('lab', '')).entries.map(e => e.name).sort(), ['counts.csv', 'elsewhere', 'out']);
  const calls = (await fs.readFile(path.join(home, 'serverctl.log'), 'utf8')).trim().split('\n').map(line => line.split('\t')[1]);
  assert.ok(calls.filter(c => c.startsWith('exec ')).every(c => c.startsWith('exec Lab --timeout ') && c.includes(' --reuse 60 -- ')), 'each command goes through serverctl exec on a shared connection');
  assert.ok(calls.some(c => c.startsWith('exec Lab --timeout 604800 ')), 'a session lasts up to serverctl\'s limit for one command');

  // A skill that is not ready withholds the server's skills, as serverctl resolves them together.
  await fs.rm(skill);
  const [lab] = (await host.servers()).servers;
  assert.equal(lab.skills[0].status, 'missing');
  assert.match(lab.skills[0].problem, /SKILL.md not found/);
  await assert.rejects(host.serverSkill('Lab', 'lab-r'), { kind: 'unavailable', message: /lab-r is missing/ });

  // When serverctl cannot read its registry, what it said is the answer.
  await fs.writeFile(path.join(home, 'serverctl.json'), JSON.stringify({ broken: 'database schema 8 is newer than supported 5' }));
  assert.deepEqual((await host.servers()).tool, { program: serverctl, ok: false, problem: 'serverctl: database schema 8 is newer than supported 5' });
  await host.setPlace({ place: { placeId: 'lab', label: 'Lab', destination: 'lab', folder: '~/proj', setup: 'export LAB_R=ready\nexport MORE=1' } }, 'browser:local');
  assert.deepEqual([(await host.places()).places[0].via, (await host.places()).places[0].destination], ['serverctl', 'Lab'], 'a place changed on its server stays with serverctl while serverctl cannot be asked');
  const missing = new KernelHost(await project(), { rscript, serverctl: path.join(home, 'no-serverctl') });
  assert.match((await missing.servers()).tool.problem, /no-serverctl was not found/);
});

test('Hoploom wins over the legacy executable, reports its version and keeps copies tied to their source', async t => {
  const root = await project(), { home, serverctl } = await server(t);
  const previous = process.env.PATH;
  let host, override;
  t.after(async () => {
    process.env.PATH = previous;
    await host?.close();
    await override?.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(home, 'serverctl.json'), JSON.stringify({ hosts: [{ alias: 'Lab' }], skills: [] }));
  if (windows) await fs.writeFile(path.join(home, 'hoploom.exe'), '');
  await fs.writeFile(path.join(home, windows ? 'hoploom.cjs' : 'hoploom'), fakeServerctl.replace("if (registry.broken)", "if (args[0] === '--version') { console.log('hoploom 0.12.1'); process.exit(0); } if (registry.broken)"), { mode: 0o755 });
  process.env.PATH = home + path.delimiter + previous;
  host = new KernelHost(root, { ssh: path.join(home, 'missing') });
  assert.deepEqual((await host.servers()).tool, { program: 'hoploom', ok: true, problem: null, version: '0.12.1' });
  const place = { placeId: 'lab', destination: 'Lab', folder: '~/proj' };
  assert.equal((await host.setPlace({ place }, 'person')).places[0].via, 'hoploom');
  await assert.rejects(host.setPlace({ place: { ...place, via: 'hoploom', destination: 'Unknown' } }, 'person'), { kind: 'not_found' });
  const legacy = { ...place, placeId: 'old', via: 'serverctl' };
  await host.setPlace({ place: legacy }, 'person');
  const edited = await host.setPlace({ place: { ...legacy, via: 'hoploom', label: 'Old' } }, 'person');
  assert.equal(edited.places[1].via, 'serverctl');
  assert.ok((await host.list('old')).entries.some(e => e.name === 'counts.csv'));
  const { copy } = await host.copy('lab', 'counts.csv', 'person');
  assert.equal((await host.setPlace({ place: { ...place, label: 'New label' } }, 'person')).copies.length, 1);
  await fs.copyFile(path.join(home, 'proj/counts.csv'), path.join(home, 'proj/out/counts.csv'));
  assert.equal((await host.setPlace({ place: { ...place, folder: '~/proj/out' } }, 'person')).copies.length, 0);
  await assert.rejects(host.copy('lab', 'counts.csv', 'person'), { kind: 'conflict' });
  assert.match(await fs.readFile(path.join(root, copy.to), 'utf8'), /gene,n/);
  override = new KernelHost(root, { serverctl, hoploom: path.join(home, 'missing-hoploom') });
  assert.equal((await override.servers()).tool.ok, false, 'an explicit executable never silently switches transport');
});
