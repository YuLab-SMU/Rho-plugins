import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  listNativeSessions, listNativeSessionFiles, nativeSessionLimits, readNativeSession, readNativeSessionIncremental,
} from '../plugins/agent/dist/native-sessions.js';

const time = Date.UTC(2026, 6, 1);
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-opencode-')));
  const root = path.join(dir, 'study');
  fs.mkdirSync(root);
  const sources = { opencodeDataDir: dir, claudeConfigDir: dir, codexHome: dir, antigravityDir: dir, workbuddyDir: dir };
  const db = new DatabaseSync(path.join(dir, 'opencode#local.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec('CREATE TABLE session_v2(id TEXT, directory TEXT, time_updated INTEGER, parent_id TEXT, time_archived INTEGER);' +
    'CREATE TABLE session_message(id TEXT, session_id TEXT, time_created INTEGER, type TEXT, data TEXT)');
  const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
  function message(id, role, data, sequence) {
    insert.run(id, 'ses_v2', time + sequence, role, JSON.stringify(data));
  }
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL)').run('ses_v2', root, time);
  const entries = () => listNativeSessionFiles(root, sources).entries;
  const read = (session, options) => readNativeSession(root, { session, ...options }, sources);
  const tail = (entry, prev) => readNativeSessionIncremental({
    file: entry.file, producer: entry.producer, scope: { root }, inode: prev?.inode, byteOffset: prev?.safeByteOffset,
  });
  return { dir, root, db, message, entries, read, tail, sources };
}

test('OpenCode SQLite and JSON history retain native IDs, ordering and scoped tool results across reads', async t => {
  const { dir, root, db, message, entries, read, tail, sources } = fixture(t);
  db.exec('CREATE TABLE session(id TEXT, directory TEXT, time_updated INTEGER);' +
    'CREATE TABLE message(id TEXT, session_id TEXT, data TEXT); CREATE TABLE part(message_id TEXT, data TEXT)');
  db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('ses_v1', root, time + 10);
  for (const [id, role, text] of [['m1', 'user', 'first'], ['m2', 'assistant', 'v1 answer']]) {
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run(id, 'ses_v1', JSON.stringify({ role }));
    db.prepare('INSERT INTO part VALUES (?, ?)').run(id, JSON.stringify({ type: 'text', text }));
  }
  const insert = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)');
  insert.run('child', root, time, 'ses_v2', null);
  insert.run('archived', root, time, null, time);
  insert.run('elsewhere', dir, time, null, null);
  for (const sid of ['child', 'archived', 'elsewhere']) {
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(sid, sid, time, 'user', '{"text":"other"}');
  }
  const tool = file => ({ type: 'tool', tool: 'Read', state: { input: { file_path: file }, status: 'completed', output: 'Bearer ' + 'a'.repeat(24) } });
  message('u1', 'human', { content: '分析' }, 1);
  message('a1', 'agent', { content: [tool(path.join(root, 'data.csv')), tool(path.join(dir, 'other')), { type: 'text', text: 'done' }], completed: true }, 2);
  message('u2', 'user', { text: 'second' }, 3);
  message('a2', 'assistant', { text: 'answer', completed: true }, 4);
  function json(file, value) {
    const full = path.join(dir, 'storage', file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(value));
  }
  json('session/project/legacy.json', { id: 'legacy', directory: root, time: { updated: time + 20 } });
  json('message/legacy/01.json', { id: 'question', role: 'user', text: 'legacy prompt' });
  json('message/legacy/02.json', { id: 'reply', role: 'assistant', time: { completed: time } });
  json('part/reply/01.json', { type: 'text', text: 'legacy answer' });
  const all = entries();
  assert.deepEqual(all.map(e => e.sessionId), ['legacy', 'ses_v1', 'ses_v2']);
  assert.deepEqual(listNativeSessions(path.join(dir, 'unrelated'), sources).sessions, []);
  for (const [i, entry] of all.entries()) {
    const page = await read(entry.summary.id);
    assert.equal(page.session.sessionId, entry.sessionId);
    assert.equal(page.turns.at(-1).reply, ['legacy answer', 'v1 answer', 'answer'][i]);
    const observed = await tail(entry);
    assert.deepEqual(observed.turns.map(t => t.id), page.turns.map(t => t.id));
    assert.equal((await tail(entry, observed)).unchanged, true);
  }
  const last = await read('ses_v2', { limit: 1 });
  assert.equal(last.turns[0].id, 'u2');
  const earlier = await read(last.session.id, { before: last.first });
  assert.equal(earlier.turns[0].prompt, '分析');
  const { tools } = (await tail(all[2])).turns[0];
  assert.deepEqual(tools.map(tool => tool.paths), [['data.csv'], []]);
  assert.deepEqual(tools.map(tool => tool.output), ['Bearer [REDACTED]', 'Bearer [REDACTED]']);
});

test('OpenCode reports dropped turns even when message rows fit the SQL read limit', async t => {
  const { message, entries, read, tail } = fixture(t);
  for (let i = 0; i <= nativeSessionLimits.maxTurns; i++) message('u' + i, 'user', { text: 'Turn ' + i }, i);
  const [entry] = entries();
  const observed = await tail(entry);
  assert.equal(observed.turns.length, nativeSessionLimits.maxTurns);
  assert.equal(observed.turns[0].id, 'u1');
  assert.equal(observed.truncated, true);
  assert.ok(entry.summary.omittedTurns > 0);
  assert.ok((await read(entry.summary.id)).session.omittedTurns > 0);
});
