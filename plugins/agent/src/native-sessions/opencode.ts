import fs, { constants } from 'node:fs';
import path from 'node:path';
import { externalSessionId, type ExternalTool, type ExternalTurn } from '../external-session.js';
import {
  nativeSessionLimits, resumeCommand, cut, realpath, sameFolder, parse, toolDetail, toolPaths, type Builder,
  newBuilder, startTurn, addText, addTool, finish, type Found, titleOf
} from './shared.js';
import { type SqliteQuery, query } from './sqlite.js';

// ——— OpenCode (v1/v2 SQLite & legacy JSON storage, strictly read-only) ———
const maxLegacyParts = 256;
const OPENCODE_SQLITE_PREFIX = 'opencode-sqlite:';
function encodeOpenCodeSqliteFile(dbFile: string, schema: 'v1' | 'v2', sessionId: string) {
  return `${OPENCODE_SQLITE_PREFIX}${dbFile}#${schema}:${sessionId}`;
}
export function decodeOpenCodeSqliteFile(descriptor: string): { dbFile: string; schema: 'v1' | 'v2'; sessionId: string } | null {
  if (!descriptor.startsWith(OPENCODE_SQLITE_PREFIX)) return null;
  const body = descriptor.slice(OPENCODE_SQLITE_PREFIX.length);
  const hashIdx = body.lastIndexOf('#');
  if (hashIdx <= 0) return null;
  const dbFile = body.slice(0, hashIdx);
  const tail = body.slice(hashIdx + 1);
  const colonIdx = tail.indexOf(':');
  if (colonIdx <= 0) return null;
  const schema = tail.slice(0, colonIdx);
  const sessionId = tail.slice(colonIdx + 1);
  if ((schema !== 'v1' && schema !== 'v2') || !sessionId) return null;
  return { dbFile, schema, sessionId };
}
function readJsonNoFollow(file: string, maxBytes: number): any {
  const fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= 0 || size > maxBytes) return null;
    const buf = Buffer.alloc(size);
    const n = fs.readSync(fd, buf, 0, size, 0);
    return parse(buf.subarray(0, n).toString('utf8'));
  } finally { fs.closeSync(fd); }
}
function opencodeTimeMs(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}
function sqliteTableColumns(query: SqliteQuery, dbFile: string, table: string): Set<string> | null {
  try {
    const exists = query(dbFile, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    if (!exists.length) return null;
    const cols = query(dbFile, `PRAGMA table_info("${table.replace(/"/g, '')}")`, []);
    return new Set(cols.map(r => String(r.name ?? '')));
  } catch { return null; }
}
function opencodeSqliteDbs(dataDir: string): string[] {
  let names: string[];
  try { names = fs.readdirSync(dataDir); } catch { return []; }
  const out: string[] = [];
  for (const name of names) {
    if (!/^opencode[^/\\]*\.(?:db|sqlite)$/i.test(name)) continue;
    const full = path.join(dataDir, name);
    try { if (fs.lstatSync(full).isFile()) out.push(full); } catch { /* skip unreadable or symlink */ }
  }
  return out.sort();
}
function opencodeNormalizeTool(toolName: unknown, stateObj: any, at: string, id: string): ExternalTool {
  const state = stateObj && typeof stateObj === 'object' ? stateObj : {};
  const input = state.input && typeof state.input === 'object' ? state.input : undefined;
  const status = String(state.status ?? '').toLowerCase();
  const outcome: ExternalTool['outcome'] = status === 'completed' || status === 'done' || status === 'success'
    ? 'returned'
    : status === 'error' || status === 'failed'
      ? 'failed'
      : status === 'pending' || status === 'running'
        ? 'requested'
        : state.error ? 'failed' : state.output !== undefined ? 'returned' : 'unknown';
  const rawOut = typeof state.error === 'string' && state.error
    ? state.error
    : typeof state.output === 'string'
      ? state.output
      : state.output !== undefined
        ? JSON.stringify(state.output)
        : '';
  return {
    id,
    at,
    name: String(toolName ?? 'tool').slice(0, 256),
    detail: toolDetail(input, nativeSessionLimits.maxDetailChars),
    output: cut(rawOut, nativeSessionLimits.maxDetailChars),
    outcome,
    paths: toolPaths(input),
  };
}
function appendOpenCodeParts(b: Builder, turn: ExternalTurn, parts: any[], at: string, idPrefix: string) {
  parts.forEach((p, idx) => {
    if (!p || typeof p !== 'object') return;
    if (p.type === 'text' && typeof p.text === 'string') {
      addText(b, turn, at, p.text);
    } else if (p.type === 'tool' || p.type === 'tool-invocation' || p.type === 'tool_use') {
      const toolId = typeof p.callID === 'string' ? p.callID : typeof p.id === 'string' ? p.id : `${idPrefix}-${idx}`;
      const state = p.state ?? (p.input || p.output || p.error ? { input: p.input, output: p.output, error: p.error, status: p.status } : {});
      addTool(turn, opencodeNormalizeTool(p.tool ?? p.toolName ?? p.name, state, at, toolId), b);
    }
  });
}
export function readOpenCodeTurns(descriptor: string, fallbackMtimeMs: number, nowMs: number): { turns: ExternalTurn[]; truncated: boolean } {
  const b = newBuilder();
  let current: ExternalTurn | null = null;
  let truncated = false;
  const sq = decodeOpenCodeSqliteFile(descriptor);
  if (sq) {
    const maxMsgs = nativeSessionLimits.maxTurns * 4;
    if (sq.schema === 'v1') {
      const mCols = sqliteTableColumns(query, sq.dbFile, 'message');
      if (!mCols || !mCols.has('session_id') || !mCols.has('data')) return { turns: [], truncated: false };
      const orderCol = mCols.has('time_created') ? 'time_created ASC, id ASC' : 'id ASC';
      const rows = query(sq.dbFile, `SELECT id, ${mCols.has('time_created') ? 'time_created' : '0 AS time_created'}, data FROM message WHERE session_id = ? ORDER BY ${orderCol} LIMIT ?`, [sq.sessionId, maxMsgs + 1]);
      if (rows.length > maxMsgs) { truncated = true; rows.length = maxMsgs; }
      const pCols = sqliteTableColumns(query, sq.dbFile, 'part');
      const partsByMsg = new Map<string, any[]>();
      if (pCols && pCols.has('message_id') && pCols.has('data') && rows.length) {
        const ids = rows.map(r => String(r.id ?? '')).filter(Boolean);
        for (let i = 0; i < ids.length; i += 200) {
          const chunk = ids.slice(i, i + 200);
          const ph = chunk.map(() => '?').join(',');
          const pOrder = pCols.has('time_created') ? 'time_created ASC' : 'rowid ASC';
          const pRows = query(sq.dbFile, `SELECT message_id, data FROM part WHERE message_id IN (${ph}) ORDER BY ${pOrder}`, chunk);
          for (const pr of pRows) {
            const mid = String(pr.message_id ?? '');
            const parsed = typeof pr.data === 'string' ? parse(pr.data) : null;
            if (!mid || !parsed) continue;
            const list = partsByMsg.get(mid) ?? [];
            list.push(parsed);
            partsByMsg.set(mid, list);
          }
        }
      }
      for (const row of rows) {
        const mid = String(row.id ?? '');
        const msg = typeof row.data === 'string' ? parse(row.data) : null;
        if (!msg) continue;
        const role = String(msg.role ?? '');
        const ms = opencodeTimeMs(row.time_created ?? msg.time?.created, fallbackMtimeMs);
        const at = new Date(ms || fallbackMtimeMs).toISOString();
        const parts = partsByMsg.get(mid) ?? (Array.isArray(msg.parts) ? msg.parts : []);
        if (role === 'user') {
          const prompt = parts.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n').trim()
            || (typeof msg.text === 'string' ? msg.text.trim() : typeof msg.content === 'string' ? msg.content.trim() : '');
          if (prompt) {
            current = startTurn(b, mid || `turn-${b.turns.length}`, at, prompt);
            current.where = 'OpenCode';
          }
        } else if (role === 'assistant' && current) {
          appendOpenCodeParts(b, current, parts, at, mid);
          if (typeof msg.text === 'string' && !parts.length) addText(b, current, at, msg.text);
          if (msg.time?.completed) b.ended.add(current);
        }
      }
    } else {
      // OpenCode v2 (`session_message`, optional `session_part`)
      const mCols = sqliteTableColumns(query, sq.dbFile, 'session_message');
      if (!mCols || !mCols.has('session_id') || !mCols.has('data')) return { turns: [], truncated: false };
      const typeSel = mCols.has('type') ? 'type' : 'NULL AS type';
      const timeSel = mCols.has('time_created') ? 'time_created' : '0 AS time_created';
      const orderCol = mCols.has('time_created') ? 'time_created ASC, id ASC' : 'id ASC';
      const rows = query(sq.dbFile, `SELECT id, ${typeSel}, ${timeSel}, data FROM session_message WHERE session_id = ? ORDER BY ${orderCol} LIMIT ?`, [sq.sessionId, maxMsgs + 1]);
      if (rows.length > maxMsgs) { truncated = true; rows.length = maxMsgs; }
      for (const row of rows) {
        const mid = String(row.id ?? '');
        const msg = typeof row.data === 'string' ? parse(row.data) : null;
        if (!msg) continue;
        const role = String(msg.role ?? row.type ?? '');
        const ms = opencodeTimeMs(row.time_created ?? msg.time?.created, fallbackMtimeMs);
        const at = new Date(ms || fallbackMtimeMs).toISOString();
        const parts = Array.isArray(msg.parts) ? msg.parts : Array.isArray(msg.content) ? msg.content : [];
        if (role === 'user' || role === 'human') {
          const prompt = typeof msg.text === 'string' ? msg.text.trim()
            : typeof msg.content === 'string' ? msg.content.trim()
              : parts.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n').trim();
          if (prompt) {
            current = startTurn(b, mid || `turn-${b.turns.length}`, at, prompt);
            current.where = 'OpenCode';
          }
        } else if ((role === 'assistant' || role === 'agent') && current) {
          if (parts.length) appendOpenCodeParts(b, current, parts, at, mid);
          else if (typeof msg.text === 'string') addText(b, current, at, msg.text);
          else if (typeof msg.content === 'string') addText(b, current, at, msg.content);
          if (msg.time?.completed || msg.completed) b.ended.add(current);
        }
      }
    }
    return { turns: finish(b, fallbackMtimeMs, nowMs), truncated: truncated || b.truncated };
  }
  // Legacy OpenCode JSON storage: `<storage>/session/<proj>/<sid>.json`, `<storage>/message/<sid>/*.json`, `<storage>/part/<mid>/*.json`
  const rec = readJsonNoFollow(descriptor, nativeSessionLimits.maxHeadBytes);
  const sessionId = typeof rec?.id === 'string' ? rec.id : path.basename(descriptor, '.json');
  // Walk up from `.../storage/session/...` to `.../storage`
  let storageRoot = path.dirname(descriptor);
  for (let i = 0; i < 4; i++) {
    if (path.basename(storageRoot) === 'storage') break;
    storageRoot = path.dirname(storageRoot);
  }
  const msgDir = path.join(storageRoot, 'message', sessionId);
  let msgNames: string[] = [];
  try { msgNames = fs.readdirSync(msgDir).filter(n => n.endsWith('.json')); } catch { msgNames = []; }
  const messages: Array<{ name: string; createdMs: number; data: any }> = [];
  for (const name of msgNames.slice(0, nativeSessionLimits.maxTurns * 4)) {
    try {
      const data = readJsonNoFollow(path.join(msgDir, name), nativeSessionLimits.maxHeadBytes);
      if (data) messages.push({ name, createdMs: opencodeTimeMs(data.time?.created, fallbackMtimeMs), data });
    } catch { /* skip unreadable or symlink */ }
  }
  if (msgNames.length > nativeSessionLimits.maxTurns * 4) truncated = true;
  messages.sort((a, z) => a.createdMs - z.createdMs || a.name.localeCompare(z.name));
  for (const entry of messages) {
    const msg = entry.data;
    const mid = typeof msg.id === 'string' ? msg.id : path.basename(entry.name, '.json');
    const at = new Date(entry.createdMs || fallbackMtimeMs).toISOString();
    const partDir = path.join(storageRoot, 'part', mid);
    const parts: any[] = [];
    try {
      const pNames = fs.readdirSync(partDir).filter(n => n.endsWith('.json')).sort();
      if (pNames.length > maxLegacyParts) truncated = true;
      for (const pn of pNames.slice(0, maxLegacyParts)) {
        const p = readJsonNoFollow(path.join(partDir, pn), nativeSessionLimits.maxHeadBytes);
        if (p) parts.push(p);
      }
    } catch { /* no parts directory */ }
    if (msg.role === 'user') {
      const prompt = parts.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n').trim()
        || (typeof msg.text === 'string' ? msg.text.trim() : '');
      if (prompt) {
        current = startTurn(b, mid, at, prompt);
        current.where = 'OpenCode';
      }
    } else if (msg.role === 'assistant' && current) {
      appendOpenCodeParts(b, current, parts, at, mid);
      if (msg.time?.completed) b.ended.add(current);
    }
  }
  return { turns: finish(b, fallbackMtimeMs, nowMs), truncated: truncated || b.truncated };
}
export function discoverOpenCode(dataDir: string, root: string, nowMs: number): { found: Found[]; omitted: number } {
  const found: Found[] = [];
  let omitted = 0;
  const seenIds = new Set<string>();
  function add(sid: string, descriptor: string, title: unknown, updatedMs: number, dbSize: number) {
    const { turns, truncated } = readOpenCodeTurns(descriptor, updatedMs, nowMs);
    if (!turns.length && !(typeof title === 'string' && title.trim())) return;
    const lastTurn = turns.at(-1);
    const active = lastTurn?.state === 'running' && nowMs - updatedMs < nativeSessionLimits.activeMs;
    found.push({
      producer: 'opencode',
      sessionId: sid,
      file: descriptor,
      summary: {
        id: externalSessionId('opencode', sid),
        producer: 'opencode',
        sessionId: sid,
        title: titleOf(typeof title === 'string' ? title : null, turns[0]?.prompt),
        lastAt: new Date(updatedMs).toISOString(),
        turns: Math.max(turns.length, 1),
        sourceCursor: updatedMs,
        omittedTurns: truncated ? 1 : 0,
        where: 'OpenCode',
        resume: resumeCommand('opencode', root, sid),
        bytes: dbSize,
        observedAt: new Date(nowMs).toISOString(),
        open: active ? { where: 'OpenCode' } : null,
        state: active ? 'running' : 'completed',
      },
    });
  }
  for (const dbFile of opencodeSqliteDbs(dataDir)) {
    let dbSize = 0;
    try { dbSize = fs.statSync(dbFile).size; } catch { continue; }
    const tryTable = (table: 'session_v2' | 'session', schema: 'v2' | 'v1') => {
      const cols = sqliteTableColumns(query, dbFile, table);
      if (!cols || !cols.has('id') || !cols.has('directory') || !cols.has('time_updated')) return;
      const whereParts = ['1=1'];
      if (cols.has('parent_id')) whereParts.push('parent_id IS NULL');
      if (cols.has('time_archived')) whereParts.push('time_archived IS NULL');
      const titleSel = cols.has('title') ? 'title' : 'NULL AS title';
      const createdSel = cols.has('time_created') ? 'time_created' : 'time_updated AS time_created';
      const rows = query(
        dbFile,
        `SELECT id, ${titleSel}, directory, ${createdSel}, time_updated FROM ${table} WHERE ${whereParts.join(' AND ')} ORDER BY time_updated DESC LIMIT ?`,
        [nativeSessionLimits.maxScanFiles],
      );
      for (const row of rows) {
        const sid = typeof row.id === 'string' ? row.id : '';
        const dir = typeof row.directory === 'string' ? row.directory : '';
        if (!sid || !dir || seenIds.has(sid)) continue;
        const folder = realpath(dir);
        if (!sameFolder(folder, root)) continue;
        seenIds.add(sid);
        const updatedMs = opencodeTimeMs(row.time_updated, opencodeTimeMs(row.time_created, nowMs));
        const descriptor = encodeOpenCodeSqliteFile(dbFile, schema, sid);
        add(sid, descriptor, row.title, updatedMs, dbSize);
      }
    };
    try { tryTable('session_v2', 'v2'); } catch { omitted++; }
    try { tryTable('session', 'v1'); } catch { omitted++; }
  }
  // Legacy JSON storage under `<dataDir>/storage/session/`
  const sessionRoot = path.join(dataDir, 'storage', 'session');
  let scanned = 0;
  const walkJson = (dir: string, depth: number) => {
    if (depth > 3 || scanned >= nativeSessionLimits.maxScanFiles) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (scanned >= nativeSessionLimits.maxScanFiles) { omitted++; return; }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walkJson(full, depth + 1); continue; }
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      scanned++;
      try {
        const rec = readJsonNoFollow(full, nativeSessionLimits.maxHeadBytes);
        if (!rec || typeof rec !== 'object') continue;
        const sid = typeof rec.id === 'string' ? rec.id : path.basename(full, '.json');
        const dirVal = typeof rec.directory === 'string' ? rec.directory : '';
        if (!sid || !dirVal || seenIds.has(sid)) continue;
        if (rec.parentID || rec.parentId) continue;
        const folder = realpath(dirVal);
        if (!sameFolder(folder, root)) continue;
        seenIds.add(sid);
        const st = fs.statSync(full);
        const updatedMs = opencodeTimeMs(rec.time?.updated, opencodeTimeMs(rec.time?.created, st.mtimeMs));
        add(sid, full, rec.title, updatedMs, st.size);
      } catch { omitted++; }
    }
  };
  walkJson(sessionRoot, 0);
  return { found, omitted };
}
