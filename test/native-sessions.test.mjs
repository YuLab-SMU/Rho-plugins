import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { isNativeProducer, nativeSessionLimits, listNativeSessions, listNativeSessionFiles, nativeSession, readNativeSession, readNativeSessionIncremental, redactSecrets, confineProjectPath } from '../plugins/agent/dist/native-sessions.js';

function createAntigravityDb(dbFile, rows) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT "",
      source TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0
    )`);
    const ins = db.prepare(`INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of rows) {
      ins.run(r.id, r.title ?? '', r.preview ?? '', r.steps ?? 0, r.mtime ?? '2026-12-10 16:00:00+00:00', JSON.stringify(r.uris ?? []), r.status ?? 'CASCADE_RUN_STATUS_IDLE', r.source ?? '', r.parent ?? '', r.depth ?? 0);
    }
  } finally {
    db.close();
  }
}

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

test('large JSONL records cross chunks once and resume at the unfinished prompt', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-tails-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const file = path.join(root, 'session.jsonl');
  const read = prev => readNativeSessionIncremental({ file, producer: 'codex', scope: { root }, inode: prev?.inode, byteOffset: prev?.safeByteOffset });
  const line = payload => JSON.stringify({ type: 'event_msg', timestamp: '2026-12-01T10:00:01Z', payload }) + '\r\n';
  const prefix = line({ type: 'user_message', message: 'First' }) + line({ type: 'task_complete' });
  const prompt = line({ type: 'user_message', message: '继续' });
  const start = '{"padding":"';
  const large = start + 'a'.repeat(2 ** 22 - Buffer.byteLength(prefix + prompt + start) - 1)
    + '图","type":"event_msg","timestamp":"2026-12-01T10:00:02Z","payload":{"type":"agent_message","message":"已读取"}}\r\n';
  const done = line({ type: 'task_complete' });
  fs.writeFileSync(file, prefix + prompt + large + done.slice(0, -2));
  let copied = 0;
  const concat = Buffer.concat;
  const counter = t.mock.method(Buffer, 'concat', (...args) => {
    const result = concat(...args);
    copied += result.length;
    return result;
  });
  const first = await read();
  counter.mock.restore();
  assert.deepEqual(first.turns.map(t => t.prompt), ['First', '继续']);
  assert.equal(first.turns.at(-1).reply, '已读取');
  assert.equal(first.safeByteOffset, Buffer.byteLength(prefix));
  fs.appendFileSync(file, '\r\n');
  const second = await read(first);
  assert.deepEqual(second.turns.map(t => t.prompt), ['继续']);
  assert.equal(second.turns[0].state, 'completed');
  assert.equal(second.safeByteOffset, fs.statSync(file).size);
  assert.equal((await read(second)).unchanged, true);
  assert.ok(copied <= first.eofByteOffset * 2, 'copied ' + copied + ' bytes for a ' + first.eofByteOffset + ' byte transcript');
  const next = line({ type: 'user_message', message: 'Next' });
  fs.appendFileSync(file, next.slice(0, -1));
  const partial = await read();
  assert.equal(partial.safeByteOffset, second.safeByteOffset, 'a partial prompt cannot rewind a completed turn');
  fs.appendFileSync(file, '\n' + done);
  assert.deepEqual((await read(partial)).turns.map(t => t.prompt), ['Next']);
});

test('Antigravity sessions are scoped by workspace_uris, skip subagents and archived chats, and preserve tool alignment', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-agy-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const projA = path.join(dir, "what's project a"), projB = path.join(dir, 'project-b');
  const agyDir = path.join(dir, 'antigravity');
  for (const d of [projA, projB, path.join(agyDir, 'brain'), path.join(agyDir, 'annotations')]) fs.mkdirSync(d, { recursive: true });
  const sources = { claudeConfigDir: path.join(dir, 'no-claude'), codexHome: path.join(dir, 'no-codex'), antigravityDir: agyDir };

  const idMain = '11111111-1111-4111-8111-111111111111';
  const idCli = '22222222-2222-4222-8222-222222222222';
  const idSub = '33333333-3333-4333-8333-333333333333';
  const idArchived = '44444444-4444-4444-8444-444444444444';
  const idOther = '55555555-5555-4555-8555-555555555555';

  const uriA = pathToFileURL(projA).href;
  const uriB = pathToFileURL(projB).href;
  createAntigravityDb(path.join(agyDir, 'conversation_summaries.db'), [
    { id: idMain, title: 'Differential Expression Audit', uris: [uriA], status: 'CASCADE_RUN_STATUS_IDLE', mtime: '2026-12-10 16:10:00+00:00' },
    { id: idCli, title: '', uris: [uriA], status: 'CASCADE_RUN_STATUS_RUNNING', source: 'CORTEX_TRAJECTORY_SOURCE_CLI', mtime: '2026-12-10 16:12:00+00:00' },
    { id: idSub, title: '', uris: [uriA], parent: idMain, depth: 1, mtime: '2026-12-10 16:09:00+00:00' },
    { id: idArchived, title: 'Old Archived Chat', uris: [uriA], mtime: '2026-12-10 15:00:00+00:00' },
    { id: idOther, title: 'Project B Chat', uris: [uriB], mtime: '2026-12-10 16:11:00+00:00' },
  ]);
  fs.writeFileSync(path.join(agyDir, 'annotations', idCli + '.pbtxt'), 'title:"CLI Live Run" archived:false\n');
  fs.writeFileSync(path.join(agyDir, 'annotations', idArchived + '.pbtxt'), 'title:"Old Archived Chat" archived:true\n');

  const writeTranscript = (id, lines, filename = 'transcript_full.jsonl') => {
    const logs = path.join(agyDir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const file = path.join(logs, filename);
    fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    return file;
  };

  const mainFile = writeTranscript(idMain, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T16:00:00Z', content: '<USER_REQUEST>\nRun DE check on data/counts.csv\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-10.\n</ADDITIONAL_METADATA>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T16:00:01Z', tool_calls: [
      { name: 'update_focus', args: { focus: '"Inspecting counts"' } },
      { name: 'read_file', args: { Path: JSON.stringify(path.join(projA, 'data/counts.csv')) } },
      { name: 'run_command', args: { CommandLine: '"Rscript scripts/de.R"', WaitMsBeforeAsync: '5000' } },
      { name: 'edit_file', args: { Path: JSON.stringify(path.join(projA, 'scripts/de.R')) } }
    ] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T16:00:02Z', content: 'Created At: 2026-12-10\nCompleted At: 2026-12-10\nOK' },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T16:00:02Z', content: 'Created At: 2026-12-10\nCompleted At: 2026-12-10\ngene,count\nTP53,42' },
    { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T16:00:03Z', content: 'Created At: 2026-12-10\nCompleted At: 2026-12-10\nCommand exited with code 2.\n\nCommand output:\nError in de.R' },
    { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T16:00:04Z', content: 'Created At: 2026-12-10\nCompleted At: 2026-12-10\nEdited scripts/de.R' },
    { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T16:00:05Z', content: 'Checking the fixed script now.' },
    { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-10T16:00:06Z', content: 'Subagent finished.' },
    { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T16:00:07Z', tool_calls: [
      { name: 'run_command', args: { CommandLine: '"Rscript scripts/de.R"' } }
    ] },
    { step_index: 9, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T16:00:08Z', content: 'Created At: 2026-12-10\nCompleted At: 2026-12-10\nCommand exited with code 0.\n\nCommand output:\nsaved results/de.csv' },
    { step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T16:00:09Z', content: 'DE analysis succeeded and saved results/de.csv.' },
    { step_index: 11, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T16:05:00Z', content: 'Comments on artifact URI: file:///tmp/plan.md\n\nThe user has approved this document.\n\n<USER_REQUEST>\n\n</USER_REQUEST>' },
    { step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: '2026-12-10T16:05:05Z' }
  ]);
  // Backdate mainFile mtime so it is not within activeMs while idCli stays fresh.
  const oldTime = new Date(Date.now() - 3600_000);
  fs.utimesSync(mainFile, oldTime, oldTime);

  writeTranscript(idCli, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nCompact log check\n</USER_REQUEST>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), tool_calls: [
      { name: 'read_file', args: { Path: '"' + path.join(projA, 'README.md') } }
    ] }
  ], 'transcript.jsonl');
  writeTranscript(idSub, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T16:00:00Z', content: 'Subagent task' }]);
  writeTranscript(idArchived, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T15:00:00Z', content: 'Archived task' }]);
  writeTranscript(idOther, [{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T16:11:00Z', content: 'B task' }]);

  assert.equal(isNativeProducer('antigravity'), true);
  assert.equal(isNativeProducer('dsh'), false);

  const listA = listNativeSessions(projA, sources);
  assert.deepEqual(listA.sessions.map(s => [s.sessionId, s.producer, s.title, s.where, s.state, s.resume]), [
    [idCli, 'antigravity', 'CLI Live Run', 'Antigravity CLI', 'running', ''],
    [idMain, 'antigravity', 'Differential Expression Audit', 'Antigravity', 'completed', ''],
  ]);
  assert.deepEqual(listA.sessions[0].open, { where: 'Antigravity CLI' });
  assert.equal(listA.sessions[1].open, null);

  const listB = listNativeSessions(projB, sources);
  assert.deepEqual(listB.sessions.map(s => s.sessionId), [idOther]);
  assert.equal(nativeSession(projB, 'antigravity', idMain, sources), null);
  assert.equal(await readNativeSession(projB, { session: idMain }, sources), null);

  const readMain = await readNativeSession(projA, { session: idMain }, sources);
  assert.equal(readMain.turns.length, 2);
  const t1 = readMain.turns[0];
  assert.equal(t1.prompt, 'Run DE check on data/counts.csv');
  assert.equal(t1.state, 'completed');
  assert.equal(t1.reply, 'DE analysis succeeded and saved results/de.csv.');
  assert.deepEqual(t1.messages.map(m => m.text), ['Checking the fixed script now.']);
  assert.deepEqual(t1.tools.map(x => [x.name, x.outcome, x.exitCode ?? null]), [
    ['read_file', 'returned', null],
    ['run_command', 'failed', 2],
    ['edit_file', 'returned', null],
    ['run_command', 'returned', 0],
  ]);
  assert.match(t1.tools[0].output, /^gene,count/);
  assert.equal(t1.tools[1].detail, 'Rscript scripts/de.R');
  assert.equal(readMain.turns[1].state, 'stopped');
  assert.match(readMain.turns[1].prompt, /approved this document/);

  // Compact transcript fallback recovers truncated JSON string args without throwing.
  const readCli = await readNativeSession(projA, { session: idCli }, sources);
  assert.equal(readCli.turns[0].tools[0].detail, path.join(projA, 'README.md'));
});

test('Antigravity incremental tail reading redacts secrets, confines paths, and recovers async subagent wakeups', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-agy-inc-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');

  const writeLines = (lines, append = false) => {
    const payload = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
    if (append) fs.appendFileSync(file, payload);
    else fs.writeFileSync(file, payload);
  };

  writeLines([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T10:00:00Z', content: '<USER_REQUEST>\nInspect with token sk-ant-api03-1234567890abcdefghijklmnop\n</USER_REQUEST>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T10:00:01Z', tool_calls: [
      { name: 'read_file', args: { Path: JSON.stringify(path.join(proj, 'data/in.csv')) } },
      { name: 'read_file', args: { Path: '"/etc/passwd"' } }
    ] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T10:00:02Z', content: 'ok' },
    { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T10:00:02Z', content: 'denied' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T10:00:03Z', content: 'Waiting on background subagent with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' }
  ]);

  const first = await readNativeSessionIncremental({ file, producer: 'antigravity', scope: { root: proj } });
  assert.equal(first.unchanged, false);
  assert.equal(first.turns.length, 1);
  assert.ok(!first.turns[0].prompt.includes('sk-ant-'));
  assert.ok(first.turns[0].reply.includes('Bearer [REDACTED]'));
  assert.deepEqual(first.turns[0].tools.map(x => x.paths), [['data/in.csv'], []]);

  // Simulate an async subagent wakeup appending steps to Turn 1 after step 4 had settled!
  writeLines([
    { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-10T10:02:00Z', content: 'Subagent result arrived.' },
    { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T10:02:01Z', tool_calls: [
      { name: 'write_file', args: { Path: JSON.stringify(path.join(proj, 'results/out.csv')) } }
    ] },
    { step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-10T10:02:02Z', content: 'Wrote results/out.csv' },
    { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T10:02:03Z', content: 'All done.' }
  ], true);

  const resumed = await readNativeSessionIncremental({ file, producer: 'antigravity', scope: { root: proj }, inode: first.inode, byteOffset: first.safeByteOffset });
  assert.equal(resumed.reset, true, 'orphan post-wakeup activity triggers a lossless reread of the reopened turn');
  assert.equal(resumed.turns.length, 1);
  assert.equal(resumed.turns[0].tools.length, 3);
  assert.deepEqual(resumed.turns[0].tools[2].paths, ['results/out.csv']);
  assert.equal(resumed.turns[0].reply, 'All done.');

  // Now append a normal Turn 2: byte-offset resume skips Turn 1 completely (reset === false).
  writeLines([
    { step_index: 9, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-10T10:05:00Z', content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>' },
    { step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-10T10:05:02Z', content: 'Second reply.' }
  ], true);

  const delta = await readNativeSessionIncremental({ file, producer: 'antigravity', scope: { root: proj }, inode: resumed.inode, byteOffset: resumed.safeByteOffset });
  assert.equal(delta.reset, false);
  assert.equal(delta.turns.length, 1);
  assert.equal(delta.turns[0].id, 'step-9');
  assert.equal(delta.turns[0].reply, 'Second reply.');
});

test('Codex Guardian approval-assessment prompts and subagent rollouts are filtered from native sessions and incremental reads', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-codex-filter-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const proj = path.join(dir, 'proj');
  const day = path.join(dir, 'codex/sessions/2026/12/14');
  for (const d of [proj, day, path.join(dir, 'claude')]) fs.mkdirSync(d, { recursive: true });
  const sources = { codexHome: path.join(dir, 'codex'), claudeConfigDir: path.join(dir, 'claude') };

  // 1. Real user session containing an interleaved Guardian approval assessment prompt.
  const userFile = path.join(day, 'rollout-2026-12-14T10-00-00-019a0000-0000-7000-8000-000000000101.jsonl');
  fs.writeFileSync(userFile, [
    { timestamp: '2026-12-14T10:00:00Z', type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000000101', cwd: proj, originator: 'codex_cli_rs', thread_source: 'user' } },
    { timestamp: '2026-12-14T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'The following is the Codex agent history added since your last approval assessment. Continue the same review for action X.' } },
    { timestamp: '2026-12-14T10:00:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Approved.' } },
    { timestamp: '2026-12-14T10:00:03Z', type: 'event_msg', payload: { type: 'task_complete' } },
    { timestamp: '2026-12-14T10:01:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Plot the UMAP clusters' } },
    { timestamp: '2026-12-14T10:01:05Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Saved umap.png.' } },
    { timestamp: '2026-12-14T10:01:06Z', type: 'event_msg', payload: { type: 'task_complete' } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  // 2. Standalone Guardian-only rollout file.
  const guardianOnly = path.join(day, 'rollout-2026-12-14T10-02-00-019a0000-0000-7000-8000-000000000102.jsonl');
  fs.writeFileSync(guardianOnly, [
    { timestamp: '2026-12-14T10:02:00Z', type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000000102', cwd: proj, originator: 'codex_cli_rs' } },
    { timestamp: '2026-12-14T10:02:01Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'g1', item: { type: 'UserMessage', id: 'u-g1', content: [{ type: 'text', text: 'The following is the Codex agent history added since your last approval assessment. Continue the same review...' }] } } },
    { timestamp: '2026-12-14T10:02:02Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'g1', item: { type: 'AgentMessage', id: 'a-g1', content: [{ type: 'text', text: '{"decision":"approve"}' }] } } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  // 3. Spawned subagent rollout file (thread_source: 'subagent' & source.subagent).
  const subagentFile = path.join(day, 'rollout-2026-12-14T10-03-00-019a0000-0000-7000-8000-000000000103.jsonl');
  fs.writeFileSync(subagentFile, [
    { timestamp: '2026-12-14T10:03:00Z', type: 'session_meta', payload: { id: '019a0000-0000-7000-8000-000000000103', cwd: proj, originator: 'Codex Desktop', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: '019a0000-0000-7000-8000-000000000101', depth: 1 } } } } },
    { timestamp: '2026-12-14T10:03:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'Internal subagent prompt' } },
    { timestamp: '2026-12-14T10:03:02Z', type: 'event_msg', payload: { type: 'agent_message', message: 'Subagent result' } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const listed = listNativeSessions(proj, sources);
  assert.equal(listed.sessions.length, 1, 'only the real user Codex session should be listed');
  assert.equal(listed.sessions[0].title, 'Plot the UMAP clusters');

  const read = await readNativeSession(proj, { session: listed.sessions[0].id }, sources);
  assert.equal(read.turns.length, 1);
  assert.equal(read.turns[0].prompt, 'Plot the UMAP clusters');

  const inc = await readNativeSessionIncremental({ file: userFile, producer: 'codex', scope: { root: proj } });
  assert.equal(inc.turns.length, 1);
  assert.equal(inc.turns[0].prompt, 'Plot the UMAP clusters');

  // Opt-in includeSubagents exposes spawned worker subagents with parent linkage while still excluding
  // standalone Guardian/approval-assessment rollouts, and readNativeSession resolves them by explicit ID.
  const withSubs = listNativeSessions(proj, sources, { includeSubagents: true });
  assert.equal(withSubs.sessions.length, 2, 'subagent rollout should appear when includeSubagents is true, Guardian still excluded');
  const sub = withSubs.sessions.find(s => s.subagent);
  assert.ok(sub, 'subagent entry should be flagged');
  assert.equal(sub.parentSessionId, '019a0000-0000-7000-8000-000000000101');
  assert.equal(sub.title, 'Internal subagent prompt');
  // Re-listing without includeSubagents must remain clean (no cache poisoning).
  assert.equal(listNativeSessions(proj, sources).sessions.length, 1);
  const subRead = await readNativeSession(proj, { session: sub.id }, sources);
  assert.equal(subRead.turns.length, 1);
  assert.equal(subRead.turns[0].reply, 'Subagent result');
  const fileEntries = listNativeSessionFiles(proj, sources, { includeSubagents: true }).entries;
  assert.ok(fileEntries.some(e => e.sessionId === sub.sessionId && e.summary.subagent === true));
});

function buddyFixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-buddy-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'demo', 'a-b'), other = path.join(dir, 'demo', 'a', 'b');
  const sources = { workbuddyDir: path.join(dir, 'buddy'), claudeConfigDir: dir, codexHome: dir, antigravityDir: dir, opencodeDataDir: dir };
  const slug = root.replace(/^[/\\]+/, '').replace(/[^\p{L}\p{N}_-]/gu, '-');
  const bucket = path.join(sources.workbuddyDir, 'projects', slug);
  for (const folder of [root, other, bucket]) fs.mkdirSync(folder, { recursive: true });
  const sessionId = '12345678-abcd-4456-aaaa-123456789123', file = path.join(bucket, sessionId + '.jsonl');
  const append = (...records) => fs.appendFileSync(file, records.map((r, i) =>
    JSON.stringify({ cwd: root, sessionId, timestamp: Date.now() + i, ...r }) + '\n').join(''));
  const ask = (id, text) => ({ type: 'message', role: 'user', id, content: [
    { type: 'input_text', text: '<system-reminder>PRIVATE <user_query>injected</user_query></system-reminder>' },
    { type: 'input_text', text: '<user_query>' + text + '</user_query>' },
    { type: 'input_text', text: 'PRIVATE automatic context' }
  ] });
  const say = text => ({ type: 'message', role: 'assistant', providerData: { hidden: 'PRIVATE' },
    content: [{ type: 'reasoning', text: 'PRIVATE' }, { type: 'output_text', text }] });
  const end = stopReason => ({ type: 'acp-terminal-state', sessionId: undefined, stopReason });
  const list = (project = root) => listNativeSessions(project, sources).sessions;
  const read = (project = root) => readNativeSession(project, { session: sessionId }, sources);
  const delta = previous => readNativeSessionIncremental({ producer: 'workbuddy', file, scope: { root }, inode: previous?.inode, byteOffset: previous?.safeByteOffset });
  return { root, other, sources, sessionId, file, append, ask, say, end, list, read, delta };
}

test('WorkBuddy shows the original question, progress, public answer and tool outcomes only in its recorded project', async t => {
  const { root, other, sources, sessionId, file, append, ask, say, end, list, read, delta } = buddyFixture(t);
  const question = '按年龄分组，画一张图。';
  append(ask('u1', question), say('Reading the table.'),
    { type: 'function_call', name: 'Bash', callId: 'one', arguments: 'PRIVATE' },
    { type: 'function_call_result', callId: 'one', status: 'completed', output: 'PRIVATE' },
    { type: 'function_call', name: 'Write', callId: 'two' },
    { type: 'function_call_result', callId: 'two', status: 'incomplete' },
    { type: 'snapshot', content: 'PRIVATE'.repeat(41000) },
    say('画好了。 Bearer 12345678901234567890'), end('end_turn'));
  assert.ok(isNativeProducer('workbuddy'));
  assert.deepEqual(list(other), []);
  const [s] = list();
  assert.equal(s.title, question);
  assert.equal(s.sessionId, sessionId);
  assert.equal(s.inputOwner, 'external');
  assert.equal(s.resume, '');
  assert.equal(s.turns, 1, 'overlapping summary windows should not read the turn twice');
  assert.equal(s.state, 'completed');
  assert.deepEqual(listNativeSessionFiles(root, sources).entries.map(e => e.file), [file]);
  assert.deepEqual(list(other), [], 'slug collision after summary was cached');
  assert.equal(await read(other), null);
  const data = await read(), [turn] = data.turns;
  assert.equal(turn.prompt, question);
  assert.deepEqual(turn.messages.map(m => m.text), ['Reading the table.']);
  assert.equal(turn.reply, '画好了。 Bearer [REDACTED]');
  assert.deepEqual(turn.tools.map(a => [a.name, a.outcome]), [['Bash', 'returned'], ['Write', 'unknown']]);
  assert.doesNotMatch(JSON.stringify([data, await delta()]), /PRIVATE|system-reminder|injected/);
  append({ ...say('Wrong project'), cwd: other });
  assert.deepEqual(list(), []);
  assert.deepEqual((await delta()).turns, []);
});

test('WorkBuddy ignores unscoped, misnamed and linked records', async t => {
  const { file, append, ask, list } = buddyFixture(t);
  const question = ask('u1', 'Visible only when scoped');
  for (const row of [{ ...question, cwd: undefined }, { ...question, sessionId: 'different' },
    { ...question, content: [{ type: 'input_text', text: 'automated context' }] }]) {
    append(row);
    assert.deepEqual(list(), []);
    fs.unlinkSync(file);
  }
  if (process.platform !== 'win32') {
    append(question);
    fs.renameSync(file, file + '.backup');
    fs.symlinkSync(file + '.backup', file);
    assert.deepEqual(list(), []);
  }
});

test('WorkBuddy follows an edited resend, joins growing turns and waits for explicit completion', async t => {
  const { file, append, ask, say, end, list, read, delta } = buddyFixture(t);
  append(ask('u1', 'Old title'), end('cancelled'));
  const first = await delta();
  assert.equal(first.turns[0].state, 'stopped');
  append({ type: 'resend-fork-notice', editedUserItemId: 'u1' }, ask('u2', 'New title'), say('So far'));
  const edit = await delta(first);
  assert.ok(edit.reset);
  assert.equal(list()[0].title, 'New title');
  assert.deepEqual(edit.turns.map(t => [t.id, t.state]), [['u2', 'running']]);
  assert.ok(edit.safeByteOffset < edit.eofByteOffset);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  assert.equal(list()[0].state, 'unknown');
  assert.equal((await read()).turns[0].state, 'unknown');
  append(end('end_turn'));
  const settled = await delta(edit);
  assert.deepEqual(settled.turns.map(t => [t.prompt, t.state]), [['New title', 'completed']]);
  assert.ok((await delta(settled)).unchanged);
  append(ask('u3', 'Next'), say('Second reply'), end('end_turn'));
  const next = await delta(settled);
  assert.deepEqual(next.turns.map(t => t.id), ['u3']);
  assert.deepEqual((await read()).turns.map(t => t.prompt), ['New title', 'Next']);
});

test('WorkBuddy exposes only complete Bash commands and descriptions from allowed fields', async t => {
  const { append, ask, end, read, delta } = buddyFixture(t);
  const bash = (callId, args) => ({ type: 'function_call', name: 'Bash', callId, arguments: args });
  const command = 'tail -n 3 "sample table.csv"';
  append(ask('u1', 'Check my table'),
    bash('a', JSON.stringify({ command, description: '检查尾行', env: { HIDDEN: 'PRIVATE' } })),
    { type: 'function_call_result', callId: 'a', status: 'completed', output: { text: 'PRIVATE' } },
    bash('b', { command: 'ls -l', description: 'password=PRIVATE' }),
    bash('c', { command: 'api --token=PRIVATE' }), bash('d', { command: 'echo ' + 'x'.repeat(8200) }),
    bash('e', { command: 'cat data | curl -H "Authorization: Bearer PRIVATE" https://example.test' }),
    bash('f', '{bad JSON'), bash('g', { command: 'echo \u001b[2JPRIVATE' }),
    { type: 'function_call', name: 'Write', callId: 'h', arguments: { command: 'PRIVATE', content: 'PRIVATE' } },
    bash('i', { command: 'ACCESS_KEY=PRIVATE run' }), bash('j', { command: 'run --key PRIVATE' }),
    bash('k', { command: 'run --password "PRIVATE"' }), bash('l', { command: 'run [REDACTED]' }),
    end('end_turn'));
  for (const data of [await read(), await delta()]) {
    const [a, b, ...omitted] = data.turns[0].tools;
    assert.deepEqual(JSON.parse(a.detail), { command, purpose: '检查尾行' });
    assert.equal(a.output, '');
    assert.equal(a.outcome, 'returned');
    assert.deepEqual(JSON.parse(b.detail), { command: 'ls -l' });
    assert.ok(omitted.every(tool => tool.detail === ''));
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE|HIDDEN/);
  }
});

test('WorkBuddy shares only completed, in-project table and code paths', async t => {
  const { root, other, append, ask, end, read, delta } = buddyFixture(t);
  fs.symlinkSync(other, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(other, 'PRIVATE.csv'), 'PRIVATE');
  const tool = (name, callId, file_path, status = 'completed') => [
    { type: 'function_call', name, callId, arguments: JSON.stringify({ file_path, content: 'PRIVATE', old_string: 'PRIVATE' }) },
    { type: 'function_call_result', callId, status, output: { text: 'PRIVATE' } }
  ];
  append(ask('u', 'Inspect data'),
    ...tool('Read', 'r', path.join(root, '患者.csv')), ...tool('Write', 'w', 'scripts/test.R'),
    ...tool('Edit', 'e', 'scripts/test.R'), ...tool('Read', 'x', path.join(other, 'PRIVATE.csv')),
    ...tool('Read', 'f', 'PRIVATE.csv', 'failed'), ...tool('Write', 'm', '.workbuddy/memory/PRIVATE.py'),
    ...tool('Read', 'l', 'linked/PRIVATE.csv'), ...tool('Read', 't', '../PRIVATE.csv'),
    ...tool('Unknown', 'z', 'PRIVATE.csv'), ...tool('Write', 'i', '.rho/PRIVATE.csv'),
    { type: 'function_call', name: 'Read', callId: 'pending', arguments: { file_path: 'PRIVATE.tsv' } }, end('end_turn'));
  for (const result of [await read(), await delta()]) {
    assert.deepEqual(result.turns[0].tools.flatMap(t => t.paths), ['患者.csv', 'scripts/test.R', 'scripts/test.R']);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
});

test('WorkBuddy joins CLI Notebook receipts by call ID and keeps only the exact cell reference', async t => {
  const { append, ask, end, read, delta } = buddyFixture(t);
  const run = 'rho tool kernel_run - --as workbuddy';
  const call = (callId, command = run) => ({ type: 'function_call', callId, name: 'Bash', arguments: { command } });
  const result = (callId, text, status = 'completed') => ({ type: 'function_call_result', callId, status, output: { type: 'text', text } });
  const cell = { cellId: 'k-0123456789abcdef', language: 'python', state: 'done', code: 'PRIVATE' };
  const json = value => JSON.stringify({ apiVersion: '2.0', ok: true, value });
  append(ask('u1', 'Draw a figure'), call('a'), call('b', 'rho tool call - <<EOF\n{"operation":"kernel.run"}\nEOF'),
    result('b', 'Stdout: ' + json({ cell: { ...cell, cellId: 'k-1123456789abcdef' } })),
    result('a', 'Stdout: Warning: old service\r\n' + json(cell) + '\r\n'),
    call('c', 'cat receipt.json'), result('c', json(cell)),
    call('d'), result('d', json(cell).slice(0, -1)), call('e'), result('e', json(cell), 'failed'),
    call('f'), result('f', json(cell) + '\n' + json(cell)), call('g'), result('g', json({ ...cell, cellId: '../invalid' })),
    call('h'), result('h', json(cell).replace('"ok":true', '"ok":false')), end('end_turn'));
  for (const data of [await read(), await delta()]) {
    const tools = data.turns[0].tools;
    assert.deepEqual(tools.map(tool => JSON.parse(tool.detail).kernelCellId), [cell.cellId, 'k-1123456789abcdef', ...Array(6).fill(undefined)]);
    assert.ok(tools.every(tool => !tool.output));
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE|old service/);
  }
});

test('short JSONL records still report turns evicted before the byte limit', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rho-turn-limit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = { codexHome: dir, claudeConfigDir: dir, workbuddyDir: dir, antigravityDir: dir, opencodeDataDir: dir };
  const day = path.join(dir, 'sessions/2026/11/11');
  fs.mkdirSync(day, { recursive: true });
  const id = '019a0000-0000-7000-8000-00000000000a';
  const file = path.join(day, 'rollout-2026-11-11T01-00-00-' + id + '.jsonl');
  const records = [{ type: 'session_meta', payload: { id, cwd: dir, originator: 'codex_cli_rs' } }];
  for (let i = 0; i <= nativeSessionLimits.maxTurns; i++) {
    records.push({ type: 'event_msg', payload: { type: 'user_message', message: 'prompt ' + i } });
  }
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.ok(fs.statSync(file).size < nativeSessionLimits.maxHeadBytes);
  const { sessions } = listNativeSessions(dir, sources);
  const page = await readNativeSession(dir, { session: id }, sources);
  const observed = await readNativeSessionIncremental({ file, producer: 'codex', scope: { root: dir } });
  assert.equal(observed.turns[0].prompt, 'prompt 1');
  assert.equal(observed.truncated, true);
  assert.ok(page.session.omittedTurns > 0);
  assert.ok(sessions[0].omittedTurns > 0);
});
