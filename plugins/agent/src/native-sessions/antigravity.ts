import fs, { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalSessionId, type ExternalTool, type ExternalTurn } from '../external-session.js';
import {
  nativeSessionLimits, resumeCommand, cut, realpath, sameFolder, readLines, parse, toolDetail, toolPaths,
  newBuilder, startTurn, addText, addTool, finish, type TurnReader, readAll, type Found, cache, titleOf,
  addSession
} from './shared.js';
import { query, type SqliteRow } from './sqlite.js';

// Antigravity stores conversation summaries and workspace bindings in
// `<antigravityDir>/conversation_summaries.db` (SQLite) and per-conversation JSONL transcripts in
// `<antigravityDir>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`
// (falling back to `transcript.jsonl`). Reading opens the DB read-only and never starts a daemon.
interface AntigravityMeta {
  sessionId: string;
  title: string;
  preview: string;
  folders: string[];
  status: string;
  source: string;
}
const antigravityWhere = (source: unknown) => /cli/i.test(String(source ?? '')) ? 'Antigravity CLI' : 'Antigravity';
const antigravityUiTools = new Set(['update_focus', 'update_steps']);
const antigravityIndexCache = new Map<string, { key: string; rows: AntigravityMeta[] }>();

function uriToFolder(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  try {
    if (/^file:\/\//i.test(trimmed)) {
      const normalized = trimmed.replace(/^file:\/\/\/([A-Za-z])%3[aA]\//, 'file:///$1:/');
      return realpath(fileURLToPath(normalized));
    }
    if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return realpath(trimmed);
  } catch { /* Non-local URI (e.g. vscode-remote://). */ }
  return null;
}
function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const list = parse(raw);
  const candidates = Array.isArray(list) ? list : [raw];
  const folders: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const folder = uriToFolder(item);
    if (folder && !folders.some(f => sameFolder(f, folder))) folders.push(folder);
  }
  return folders;
}
function antigravityIndex(antigravityDir: string): AntigravityMeta[] {
  const dbFile = path.join(antigravityDir, 'conversation_summaries.db');
  let dbStat: fs.Stats;
  try { dbStat = fs.statSync(dbFile); } catch { return []; }
  if (!dbStat.isFile()) return [];
  let walKey = '0:0';
  try { const walStat = fs.statSync(dbFile + '-wal'); walKey = walStat.size + ':' + walStat.mtimeMs; } catch { /* No WAL file. */ }
  const key = dbStat.size + ':' + dbStat.mtimeMs + ':' + walKey;
  const kept = antigravityIndexCache.get(dbFile);
  if (kept?.key === key) return kept.rows;
  let rawRows: SqliteRow[];
  try {
    rawRows = query(
      dbFile,
      `SELECT conversation_id, title, preview, workspace_uris, status, source
       FROM conversation_summaries
       WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
         AND (nesting_depth IS NULL OR nesting_depth = 0)
       ORDER BY last_modified_time DESC
       LIMIT ?`,
      [nativeSessionLimits.maxScanFiles]
    );
  } catch {
    return kept?.rows ?? [];
  }
  const rows: AntigravityMeta[] = [];
  for (const r of rawRows) {
    const sessionId = typeof r.conversation_id === 'string' ? r.conversation_id.trim() : '';
    if (!sessionId || !/^[0-9a-zA-Z_-]{1,128}$/.test(sessionId)) continue;
    const folders = parseWorkspaceUris(r.workspace_uris);
    if (!folders.length) continue;
    rows.push({
      sessionId,
      title: typeof r.title === 'string' ? r.title.trim() : '',
      preview: typeof r.preview === 'string' ? r.preview.trim() : '',
      folders,
      status: typeof r.status === 'string' ? r.status : '',
      source: typeof r.source === 'string' ? r.source : ''
    });
  }
  antigravityIndexCache.set(dbFile, { key, rows });
  if (antigravityIndexCache.size > 16) antigravityIndexCache.delete(antigravityIndexCache.keys().next().value!);
  return rows;
}
function antigravityAnnotation(antigravityDir: string, sessionId: string): { archived: boolean; title: string } {
  const file = path.join(antigravityDir, 'annotations', sessionId + '.pbtxt');
  let fd: number;
  try { fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return { archived: false, title: '' }; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) return { archived: false, title: '' };
    const buf = Buffer.alloc(stat.size), n = fs.readSync(fd, buf, 0, stat.size, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const archived = /\barchived\s*:\s*true\b/.test(text);
    const titleMatch = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    let title = '';
    if (titleMatch?.[1]) {
      try { title = JSON.parse('"' + titleMatch[1] + '"'); }
      catch { title = titleMatch[1].replace(/\\(["\\])/g, '$1'); }
    }
    return { archived, title: title.trim() };
  } catch { return { archived: false, title: '' }; }
  finally { fs.closeSync(fd); }
}
function antigravityTranscriptFile(antigravityDir: string, sessionId: string): string | null {
  const logsDir = path.join(antigravityDir, 'brain', sessionId, '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = path.join(logsDir, name);
    try {
      const st = fs.lstatSync(candidate);
      if (st.isFile() && !st.isSymbolicLink()) return candidate;
    } catch { /* Try next transcript variant. */ }
  }
  return null;
}
function antigravityPrompt(record: any): string | null {
  if (record?.type !== 'USER_INPUT' || typeof record.content !== 'string') return null;
  const text = record.content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/g, '')
    .trim();
  const open = text.indexOf('<USER_REQUEST>');
  if (open >= 0) {
    const start = open + '<USER_REQUEST>'.length;
    const close = text.indexOf('</USER_REQUEST>', start);
    const inside = (close >= 0 ? text.slice(start, close) : text.slice(start)).trim();
    if (inside) return inside;
    const before = text.slice(0, open).trim();
    return before || null;
  }
  return text || null;
}
function antigravityDecodeArg(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { /* Plain text or compact-truncated JSON string. */ }
  if (value.startsWith('"')) {
    const inner = value.endsWith('"') && value.length >= 2 ? value.slice(1, -1) : value.slice(1);
    return inner.replace(/\\(["\\/bfnrt])/g, (_, ch: string) =>
      ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch === 'b' ? '\b' : ch === 'f' ? '\f' : ch);
  }
  return value;
}
function antigravityArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = antigravityDecodeArg(v);
  return out;
}
function antigravityToolDetail(name: string, args: Record<string, unknown>, max: number): string {
  if (name === 'invoke_subagent') {
    const label = [args.Role, args.TypeName].filter((v): v is string => typeof v === 'string' && !!v.trim()).join(' · ');
    if (label) return cut(label, max);
  }
  return toolDetail(args, max);
}
function antigravityTurns(lines: string[], lastWrite: number, now: number) { return readAll(antigravityReader(lastWrite, now), lines); }
export function antigravityReader(lastWrite: number, now: number): TurnReader {
  const b = newBuilder();
  let current: ExternalTurn | null = null;
  let pendingTools: Array<ExternalTool | null> = [];
  return {
    get truncated() { return b.truncated; },
    boundary(r) {
      if (antigravityPrompt(r) !== null) return 'prompt';
      if (r.type === 'PLANNER_RESPONSE' || r.type === 'GENERIC') return 'activity';
    },
    finish: () => finish(b, lastWrite, now),
    push(r) {
      if (!r || typeof r.type !== 'string') return;
      const at = typeof r.created_at === 'string' && r.created_at ? r.created_at : new Date(lastWrite).toISOString();
      if (r.type === 'USER_INPUT') {
        pendingTools = [];
        const prompt = antigravityPrompt(r);
        if (prompt !== null) current = startTurn(b, typeof r.step_index === 'number' ? 'step-' + r.step_index : 'turn-' + b.turns.length, at, prompt);
        return;
      }
      if (!current) return;
      if (r.type === 'PLANNER_RESPONSE') {
        pendingTools = [];
        if (r.status === 'CANCELED') { current.state = 'stopped'; current.endedAt = at; return; }
        if (typeof r.content === 'string' && r.content.trim()) {
          if (current.state === 'stopped') current.state = 'unknown';
          addText(b, current, at, r.content);
        }
        const calls = Array.isArray(r.tool_calls) ? r.tool_calls : [];
        if (calls.length > 0) {
          if (current.state === 'stopped') current.state = 'unknown';
          calls.forEach((tc: any, idx: number) => {
            const name = String(tc?.name ?? 'tool').replace(/^default_api:/, '').slice(0, 256);
            if (antigravityUiTools.has(name)) { pendingTools.push(null); return; }
            const args = antigravityArgs(tc?.args);
            const tool: ExternalTool = {
              id: `step-${typeof r.step_index === 'number' ? r.step_index : b.turns.length}-${idx}`,
              at, name,
              detail: antigravityToolDetail(name, args, nativeSessionLimits.maxDetailChars),
              output: '', outcome: 'requested', paths: toolPaths(args)
            };
            addTool(current!, tool, b);
            pendingTools.push(tool);
          });
        } else if (r.status === 'DONE' && typeof r.content === 'string' && r.content.trim()) {
          b.ended.add(current);
        }
        return;
      }
      if (r.type === 'GENERIC') {
        const tool = pendingTools.shift();
        if (!tool) return;
        const rawContent = typeof r.content === 'string' ? r.content : '';
        const cleaned = rawContent.replace(/^Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?/, '');
        const exitMatch = /^Command exited with code (-?\d+)\.?(?:\r?\n|$)/m.exec(cleaned);
        const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
        if (r.status === 'ERROR' || r.status === 'INVALID' || (typeof r.error === 'string' && r.error)) {
          tool.outcome = 'failed';
        } else if (r.status === 'CANCELED') {
          tool.outcome = 'unknown';
        } else if (r.status === 'RUNNING') {
          tool.outcome = /^Tool is running as a background task\b/m.test(cleaned) ? 'returned' : 'requested';
        } else {
          tool.outcome = exitCode !== undefined && exitCode !== 0 ? 'failed' : 'returned';
        }
        if (exitCode !== undefined && Number.isSafeInteger(exitCode)) tool.exitCode = exitCode;
        const outText = cleaned || (typeof r.error === 'string' ? r.error : '');
        tool.output = cut(outText, nativeSessionLimits.maxDetailChars);
        current.endedAt = at;
        return;
      }
      if (r.type === 'ERROR_MESSAGE') {
        current.endedAt = at;
      }
    },
  };
}

function antigravitySummary(file: string, root: string, meta: AntigravityMeta, annotationTitle: string) {
  const stat = fs.statSync(file), key = stat.size + ':' + stat.mtimeMs + ':' + meta.title + ':' + annotationTitle + ':' + meta.source;
  const kept = cache.get(file);
  if (kept?.key === key) return kept.folders?.some(f => sameFolder(f, root)) ? kept.value ?? null : null;
  const head = readLines(file, 'head', nativeSessionLimits.maxHeadBytes);
  const tail = head.truncated ? readLines(file, 'tail', nativeSessionLimits.maxTailBytes) : head;
  let first: string | null = null;
  for (const line of head.lines) {
    const r = parse(line); if (!r) continue;
    first = antigravityPrompt(r);
    if (first !== null) break;
  }
  const { turns, truncated } = antigravityTurns(tail.lines, stat.mtimeMs, Date.now());
  let unfinished = false;
  for (let i = tail.lines.length - 1; i >= 0; i--) {
    const r = parse(tail.lines[i]!);
    if (!r || (r.type !== 'USER_INPUT' && r.type !== 'PLANNER_RESPONSE' && r.type !== 'GENERIC')) continue;
    if (r.type === 'USER_INPUT') unfinished = antigravityPrompt(r) !== null;
    else if (r.type === 'GENERIC') unfinished = true;
    else if (r.status === 'CANCELED') unfinished = false;
    else if (Array.isArray(r.tool_calls) && r.tool_calls.length > 0) unfinished = true;
    else unfinished = !(r.status === 'DONE' && typeof r.content === 'string' && r.content.trim());
    break;
  }
  const value = (first === null && !turns.length) ? null : {
    id: externalSessionId('antigravity', meta.sessionId), producer: 'antigravity' as const, sessionId: meta.sessionId,
    title: titleOf(meta.title, annotationTitle, first, meta.preview),
    lastAt: new Date(stat.mtimeMs).toISOString(), turns: Math.max(turns.length, first !== null ? 1 : 0),
    sourceCursor: stat.size, omittedTurns: tail.truncated || truncated ? 1 : 0,
    where: antigravityWhere(meta.source), resume: resumeCommand('antigravity', root, meta.sessionId), bytes: stat.size,
    unfinished
  };
  cache.set(file, { key, folder: meta.folders[0] ?? null, folders: meta.folders, value });
  if (cache.size > 4096) cache.delete(cache.keys().next().value!);
  return meta.folders.some(f => sameFolder(f, root)) ? value : null;
}

export function discoverAntigravity(dir: string, root: string, now: number) {
  const found: Found[] = [];
  let omitted = 0;
  for (const meta of antigravityIndex(dir)) {
    if (!meta.folders.some(f => sameFolder(f, root))) continue;
    const file = antigravityTranscriptFile(dir, meta.sessionId);
    if (!file) continue;
    try {
      const ann = antigravityAnnotation(dir, meta.sessionId);
      if (ann.archived) continue;
      const value = antigravitySummary(file, root, meta, ann.title);
      if (!value) continue;
      const running = (meta.status === 'CASCADE_RUN_STATUS_RUNNING' && now - Date.parse(value.lastAt) < 15 * 60_000)
        || (value.unfinished && now - Date.parse(value.lastAt) < nativeSessionLimits.activeMs);
      addSession(found, now, file, value, running ? { where: value.where } : null, running);
    } catch { omitted++; }
  }
  return { found, omitted };
}
