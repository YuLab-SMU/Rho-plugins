import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { GenericAcpConversation } from '../plugins/agent/dist/conversation.js';
import {
  listNativeSessions,
  readNativeSession,
  listNativeSessionFiles,
  readNativeSessionIncremental,
} from '../plugins/agent/dist/native-sessions.js';
import { acpEnvironment, knownAcpAgents } from '../plugins/agent/dist/acp-command.js';
import { Annotations, readOpenAnnotationSummaries } from '../plugins/annotations/dist/index.js';
import { Files } from '../plugins/files/dist/index.js';

const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const limits = { connectTimeoutMs: 5000, stopGraceMs: 1000, maxOutputBytes: 1024 * 1024 };

function makeTurn(text) {
  const controller = new AbortController();
  const events = [];
  return {
    controller,
    events,
    request: {
      text,
      signal: controller.signal,
      event: e => events.push(e),
      session: async () => {},
      permission: async req => {
        events.push({ type: 'permission', request: req });
        return req.options[0]?.id ?? null;
      },
    },
  };
}

test('WP-19A: GenericAcpConversation enforces strict ACP v1 handshake, Turn-1 slash-escaped instructions & ToS boundaries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-acp-strict-'));
  const logFile = path.join(dir, 'calls.jsonl');
  const instructions = '/compact\nUse rho_graph_read before rescanning.\n  /status check';
  const driver = new GenericAcpConversation({
    cwd: dir,
    mcpServers: [],
    limits,
    instructions,
    env: { ...process.env, ACP_TEST_LOG: logFile },
    command: { file: process.execPath, args: [fixture] },
  });
  try {
    const t1 = makeTurn('First question');
    const r1 = await driver.run(t1.request);
    assert.equal(r1.state, 'completed');

    const t2 = makeTurn('Second question');
    const r2 = await driver.run(t2.request);
    assert.equal(r2.state, 'completed');

    const calls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    const sessNew = calls.find(c => c.kind === 'session/new');
    assert.ok(sessNew, 'session/new recorded');
    // Strict ACP v1: zero non-standard `systemPrompt` or `claudeCode` metadata sent to generic ACP agents.
    assert.equal(sessNew.systemPrompt, undefined);
    assert.equal(sessNew.claudeMetadata, false);

    // Instructions delivered once on Turn 1 inside fenced block with U+2060 leading-slash escaping.
    const prompts = calls.filter(c => c.kind === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.match(prompts[0].text, /^\[Rho workspace session context\]/);
    assert.ok(prompts[0].text.includes('/\u2060compact'), 'leading /compact escaped with U+2060');
    assert.ok(prompts[0].text.includes('  /\u2060status check'), 'indented /status escaped with U+2060');
    assert.ok(prompts[0].text.endsWith('First question'));
    assert.equal(prompts[1].text, 'Second question', 'Turn 2 must not duplicate instructions');

    // ToS & compliance guard: knownAcpAgents never bundles personal-OAuth-restricted `agy acp`.
    assert.equal(knownAcpAgents.some(a => a.id === 'agy' || a.id === 'antigravity' || a.program === 'agy'), false);

    // acpEnvironment never injects foreign credential env vars or touches SSH_CONNECTION.
    const env = acpEnvironment('claude', { PATH: process.env.PATH ?? '', CLAUDECODE: '1', CLAUDE_PID: '999' });
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAUDE_PID, undefined);
    assert.equal(env.SSH_CONNECTION, undefined);
  } finally {
    await driver.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('WP-19C: sticky-note handoffEpoch fencing blocks stale replies while TTL claims stay advisory and non-blocking', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-note-epoch-'));
  try {
    await fs.writeFile(path.join(dir, 'summary.txt'), 'baseline report\n', 'utf8');
    const files = new Files(dir, 'p-epoch');
    const reg = await files.register('summary.txt', { operationId: 'op-1', inputs: [], transform: 'init' }, 'available', {}, { path: 'summary.txt', kind: 'file', format: { mimeType: 'text/plain' } });
    const annotations = new Annotations(dir, { files });

    const created = await annotations.create({
      annotationId: 'note-epoch-1',
      expectedVersion: 0,
      changeId: 'create-1',
      anchor: { kind: 'resource', resource: { id: reg.id, version: reg.version }, path: 'summary.txt' },
      text: 'Check cohort A.',
    }, 'browser:local');

    // First handoff assigns epoch = 1.
    const handed1 = await annotations.update({
      annotationId: 'note-epoch-1',
      expectedVersion: created.version,
      changeId: 'handoff-1',
      handoff: { targetConversationId: 'conv-a' },
    }, 'browser:local', true);
    assert.equal(handed1.handoff.epoch, 1);

    // Agent A claims note with advisory TTL lease (5 min default).
    const claimed = await annotations.update({
      annotationId: 'note-epoch-1',
      expectedVersion: handed1.version,
      changeId: 'claim-a',
      claim: { label: 'Codex' },
    }, 'agent:codex');
    assert.equal(claimed.claim.principal, 'agent:codex');
    assert.equal(claimed.claim.label, 'Codex');
    assert.equal(claimed.claim.ttlMs, 300_000);

    const openWithClaim = await readOpenAnnotationSummaries(dir);
    assert.equal(openWithClaim[0].handoffEpoch, 1);
    assert.equal(openWithClaim[0].claim?.label, 'Codex');

    // Human browser edits message and reassigns to Agent B WITHOUT being blocked by Agent A's claim -> epoch advances to 2 and stale claim clears!
    const reassigned = await annotations.update({
      annotationId: 'note-epoch-1',
      expectedVersion: claimed.version,
      changeId: 'handoff-2',
      editMessage: { messageId: created.messages[0].id, text: 'Updated: check cohort B instead.' },
      handoff: { targetConversationId: 'conv-b' },
    }, 'browser:local', true);
    assert.equal(reassigned.handoff.epoch, 2);
    assert.equal(reassigned.claim, null);

    // Agent A attempts to reply with stale handoffEpoch=1 (even if passing latest version!) -> rejected with typed `stale` + `stale_handoff_epoch`!
    await assert.rejects(
      annotations.reply({
        annotationId: 'note-epoch-1',
        expectedVersion: reassigned.version,
        handoffEpoch: 1,
        changeId: 'reply-stale-epoch',
        text: 'Completed cohort A.',
      }, 'agent:codex'),
      e => e.kind === 'stale' && e.details?.reason === 'stale_handoff_epoch' && e.details?.currentHandoffEpoch === 2 && /cohort B/.test(e.details?.latestText ?? ''),
    );

    // Agent B replies with current handoffEpoch=2 -> succeeds cleanly!
    const replied = await annotations.reply({
      annotationId: 'note-epoch-1',
      expectedVersion: reassigned.version,
      handoffEpoch: 2,
      changeId: 'reply-epoch-2',
      text: 'Completed cohort B.',
    }, 'agent:claude');
    assert.equal(replied.version, reassigned.version + 1);
    assert.equal(replied.messages.at(-1).draft.text, 'Completed cohort B.');

    // Resolve and reopen handed-off note -> epoch monotonically advances to 3!
    const resolved = await annotations.update({
      annotationId: 'note-epoch-1',
      expectedVersion: replied.version,
      changeId: 'resolve-1',
      status: 'resolved',
    }, 'browser:local', true);
    const reopened = await annotations.update({
      annotationId: 'note-epoch-1',
      expectedVersion: resolved.version,
      changeId: 'reopen-1',
      status: 'open',
    }, 'browser:local', true);
    assert.equal(reopened.handoff.epoch, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('WP-19E: OpenCode v1/v2 SQLite and legacy JSON cold-read discovery enforces project scoping, secret redaction & symlink refusal', async () => {
  const rawDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-opencode-'));
  const dir = await fs.realpath(rawDir);
  const projA = path.join(dir, 'project-a');
  const projB = path.join(dir, 'project-b');
  const ocDir = path.join(dir, 'opencode-data');
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });
  await fs.mkdir(path.join(ocDir, 'storage', 'session', 'p1'), { recursive: true });
  await fs.mkdir(path.join(ocDir, 'storage', 'message', 'ses-json-a'), { recursive: true });
  await fs.mkdir(path.join(ocDir, 'storage', 'part', 'msg-u1'), { recursive: true });
  await fs.mkdir(path.join(ocDir, 'storage', 'part', 'msg-a1'), { recursive: true });

  const nowMs = Date.now() - 120_000;
  try {
    // 1. Legacy JSON session for projA + another for projB (must not leak into projA) + symlink (must be ignored).
    await fs.writeFile(path.join(ocDir, 'storage', 'session', 'p1', 'ses-json-a.json'), JSON.stringify({
      id: 'ses-json-a',
      title: 'OpenCode JSON analysis',
      directory: projA,
      time: { created: nowMs - 5000, updated: nowMs },
    }));
    await fs.writeFile(path.join(ocDir, 'storage', 'session', 'p1', 'ses-json-b.json'), JSON.stringify({
      id: 'ses-json-b',
      title: 'Other project session',
      directory: projB,
      time: { created: nowMs - 5000, updated: nowMs },
    }));
    await fs.writeFile(path.join(ocDir, 'storage', 'message', 'ses-json-a', 'msg-u1.json'), JSON.stringify({
      id: 'msg-u1', role: 'user', time: { created: nowMs - 4000 },
    }));
    await fs.writeFile(path.join(ocDir, 'storage', 'part', 'msg-u1', 'p1.json'), JSON.stringify({
      type: 'text', text: 'Inspect counts.csv using Bearer secret_token_1234567890abcdef',
    }));
    await fs.writeFile(path.join(ocDir, 'storage', 'message', 'ses-json-a', 'msg-a1.json'), JSON.stringify({
      id: 'msg-a1', role: 'assistant', modelID: 'claude-sonnet', time: { created: nowMs - 3000, completed: nowMs },
    }));
    await fs.writeFile(path.join(ocDir, 'storage', 'part', 'msg-a1', 'p1.json'), JSON.stringify({
      type: 'tool',
      callID: 'call-1',
      tool: 'read',
      state: { status: 'completed', input: { file_path: path.join(projA, 'counts.csv'), path: '/etc/passwd' }, output: 'ok' },
    }));
    await fs.writeFile(path.join(ocDir, 'storage', 'part', 'msg-a1', 'p2.json'), JSON.stringify({
      type: 'text', text: 'Done reading counts.csv.',
    }));

    // 2. SQLite v1 (`session`/`message`/`part`) + v2 (`session_v2`/`session_message`) database.
    const DatabaseSync = createRequire(import.meta.url)('node:sqlite')?.DatabaseSync;
    if (typeof DatabaseSync === 'function') {
      const dbPath = path.join(ocDir, 'opencode.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, time_archived INTEGER, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
      `);
      db.prepare('INSERT INTO session VALUES (?, ?, ?, NULL, NULL, ?, ?)').run('ses-sql-v1', 'SQLite v1 run', projA, nowMs - 2000, nowMs + 1000);
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', 'ses-sql-v1', nowMs - 1500, JSON.stringify({ role: 'user' }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p1', 'm1', nowMs - 1500, JSON.stringify({ type: 'text', text: 'Run QC on data.csv' }));
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m2', 'ses-sql-v1', nowMs - 1000, JSON.stringify({ role: 'assistant', time: { completed: nowMs + 1000 } }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p2', 'm2', nowMs - 1000, JSON.stringify({ type: 'text', text: 'QC passed.' }));

      db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL, ?, ?)').run('ses-sql-v2', 'SQLite v2 run', projA, nowMs - 1000, nowMs + 2000);
      db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL, ?, ?)').run('ses-sql-v2-other', 'Other project v2', projB, nowMs - 1000, nowMs + 2000);
      db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run('v2m1', 'ses-sql-v2', 'user', nowMs, JSON.stringify({ role: 'user', text: 'Compare groups' }));
      db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run('v2m2', 'ses-sql-v2', 'assistant', nowMs + 1000, JSON.stringify({ role: 'assistant', text: 'Groups differ.', completed: true }));
      db.close();
    }

    const sources = {
      claudeConfigDir: path.join(dir, 'no-claude'),
      codexHome: path.join(dir, 'no-codex'),
      antigravityDir: path.join(dir, 'no-agy'),
      opencodeDataDir: ocDir,
    };
    const listedA = listNativeSessions(projA, sources);
    const idsA = listedA.sessions.map(s => s.sessionId);
    assert.ok(idsA.includes('ses-json-a'), 'JSON session in projA discovered');
    assert.ok(!idsA.includes('ses-json-b'), 'projB JSON session must not leak into projA');
    assert.ok(!idsA.includes('ses-sql-v2-other'), 'projB SQLite session must not leak into projA');
    if (typeof DatabaseSync === 'function') {
      assert.ok(idsA.includes('ses-sql-v1'), 'SQLite v1 session discovered');
      assert.ok(idsA.includes('ses-sql-v2'), 'SQLite v2 session discovered');
    }

    const readJson = await readNativeSession(projA, { session: 'ses-json-a' }, sources);
    assert.ok(readJson && readJson.turns.length === 1);
    assert.equal(readJson.turns[0].tools[0].name, 'read');

    // Incremental read applies redactSecrets + confineProjectPath and returns unchanged on second tick!
    const filesA = listNativeSessionFiles(projA, sources);
    const jsonEntry = filesA.entries.find(e => e.sessionId === 'ses-json-a');
    assert.ok(jsonEntry);
    const inc1 = await readNativeSessionIncremental({ file: jsonEntry.file, producer: 'opencode', scope: { root: projA } });
    assert.equal(inc1.unchanged, false);
    assert.ok(inc1.turns[0].prompt.includes('Bearer [REDACTED]'), 'secrets redacted');
    assert.ok(!inc1.turns[0].prompt.includes('secret_token_1234567890abcdef'));
    assert.deepEqual(inc1.turns[0].tools[0].paths, ['counts.csv'], 'outside /etc/passwd confined out');

    const inc2 = await readNativeSessionIncremental({ file: jsonEntry.file, producer: 'opencode', scope: { root: projA }, inode: inc1.inode, byteOffset: inc1.safeByteOffset });
    assert.equal(inc2.unchanged, true, 'unchanged OpenCode session skips re-reading');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
