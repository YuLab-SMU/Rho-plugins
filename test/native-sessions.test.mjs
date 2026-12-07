import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listNativeSessions, nativeSession, readNativeSession, readNativeSessionIncremental, redactSecrets, confineProjectPath } from '../plugins/agent/dist/native-sessions.js';

// Codex keeps every folder's sessions in one place. A session belongs to the project whose
// folder is its cwd, whichever project was listed before it in the same process.
test('a Codex session is listed only in its own project, in either order', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-native-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b'), day = path.join(dir, 'codex/sessions/2026/11/11');
  for (const d of [a, b, day, path.join(dir, 'claude')]) fs.mkdirSync(d, { recursive: true });
  const sources = { codexHome: path.join(dir, 'codex'), claudeConfigDir: path.join(dir, 'claude') };
  const write = (id, cwd, prompt) => fs.writeFileSync(path.join(day, `rollout-2026-11-11T01-00-00-${id}.jsonl`), [
    { timestamp: '2026-11-11T01:00:00Z', type: 'session_meta', payload: { id, cwd, originator: 'codex_cli_rs' } },
    { timestamp: '2026-11-11T01:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: prompt } },
    { timestamp: '2026-11-11T01:00:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Done.' } },
    { timestamp: '2026-11-11T01:00:03Z', type: 'event_msg', payload: { type: 'task_complete' } }
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  const inA = '019a0000-0000-7000-8000-00000000000a', inB = '019a0000-0000-7000-8000-00000000000b';
  write(inA, a, 'Explain a figure in A');
  write(inB, b, 'Fit a model in B');
  const titles = root => listNativeSessions(root, sources).sessions.map(s => s.title);

  assert.deepEqual(titles(b), ['Fit a model in B']);
  assert.deepEqual(titles(a), ['Explain a figure in A'], 'a session passed over for B is still listed for A');
  // cmd's own form on Windows: cd /d "...\a" && codex resume.
  assert.match(listNativeSessions(a, sources).sessions[0].resume, process.platform === 'win32' ? /\\a" && codex resume / : /\/a' && codex resume /);
  assert.deepEqual(titles(b), ['Fit a model in B'], 'a session listed for A is not listed for B');
  assert.equal(nativeSession(b, 'codex', inA, sources), null);
  assert.equal(await readNativeSession(b, { session: inA }, sources), null, 'B cannot read A\'s session');
  assert.equal((await readNativeSession(a, { session: inA }, sources))?.session.title, 'Explain a figure in A');
});

test('incremental byte-offset tail reading skips parsed prefixes, confines paths and redacts secrets', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-inc-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  const line1 = JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-01T10:00:00Z', message: { content: 'Run check with sk-ant-api03-1234567890abcdefghijklmnop' } }) + '\n';
  const line2 = JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:00:02Z', message: { stop_reason: 'end_turn', content: [
    { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(proj, 'data/in.csv') } },
    { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/etc/passwd' } },
    { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: path.join(proj, '.rho/secret.json') } },
    { type: 'text', text: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 done' }
  ] } }) + '\n';
  fs.writeFileSync(file, line1 + line2);

  const first = await readNativeSessionIncremental({ file, producer: 'claude-code', scope: { root: proj } });
  assert.equal(first.unchanged, false);
  assert.equal(first.turns.length, 1);
  assert.ok(!first.turns[0].prompt.includes('sk-ant-'));
  assert.ok(first.turns[0].prompt.includes('[REDACTED_KEY]'));
  assert.ok(first.turns[0].reply.includes('Bearer [REDACTED]'));
  assert.deepEqual(first.turns[0].tools.map(x => x.paths), [['data/in.csv'], [], []]);

  const same = await readNativeSessionIncremental({ file, producer: 'claude-code', scope: { root: proj }, inode: first.inode, byteOffset: first.safeByteOffset });
  assert.equal(same.unchanged, true);
  assert.equal(same.turns.length, 0);

  const line3 = JSON.stringify({ type: 'user', uuid: 'u2', timestamp: '2026-12-01T10:05:00Z', message: { content: 'Second turn' } }) + '\n';
  const line4 = JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:05:03Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Second reply' }] } }) + '\n';
  fs.appendFileSync(file, line3 + line4);

  const delta = await readNativeSessionIncremental({ file, producer: 'claude-code', scope: { root: proj }, inode: first.inode, byteOffset: first.safeByteOffset });
  assert.equal(delta.unchanged, false);
  assert.equal(delta.reset, false);
  assert.equal(delta.turns.length, 1);
  assert.equal(delta.turns[0].id, 'u2');
  assert.equal(confineProjectPath('../outside.csv', { root: proj }), null);
  assert.equal(redactSecrets('postgres://admin:superSecretPass@localhost:5432/db'), 'postgres://admin:[REDACTED]@localhost:5432/db');
});
