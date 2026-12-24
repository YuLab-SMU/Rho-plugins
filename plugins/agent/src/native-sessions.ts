import fs, { constants } from 'node:fs';
import { nodeSqlite } from './sqlite.js';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { externalSessionId, type ExternalSessionSummary, type ExternalTool, type ExternalTurn } from './external-session.js';

// The sessions an Agent keeps in its own files for one folder, wherever they were started: a
// terminal, an editor, its own app or Rho. The Agent's own files and session id are the record;
// nothing is copied, started or changed by reading them. Each read is bounded.
export const nativeSessionLimits = {
  maxSessions: 64, maxScanFiles: 4096, maxHeadBytes: 262144, maxTailBytes: 262144, maxReadBytes: 268435456,
  maxTurns: 200, maxTools: 256, maxTextChars: 32768, maxDetailChars: 8192,
  // A session written to this recently, with its last turn unfinished, is taken as still working.
  activeMs: 60000
};
export type NativeProducer = 'claude-code' | 'codex' | 'antigravity' | 'opencode' | 'workbuddy';
export function isNativeProducer(producer: string): producer is NativeProducer {
  return producer === 'claude-code' || producer === 'codex' || producer === 'antigravity' || producer === 'opencode' || producer === 'workbuddy';
}
export interface NativeSessionSources { claudeConfigDir?: string; codexHome?: string; antigravityDir?: string; opencodeDataDir?: string; workbuddyDir?: string }
export interface NativeSessionListOptions { includeSubagents?: boolean }
export interface NativeSessionSummary extends ExternalSessionSummary {
  producer: NativeProducer;
  // Where the session was started, in the Agent's own record (Terminal, VS Code, Codex app, Antigravity, OpenCode…).
  where: string;
  // A live process of the Agent holds this session open now.
  open: { where: string; since?: string; pid?: number } | null;
  // The command that continues this session in a terminal, in its folder (empty when not supported).
  resume: string;
  bytes: number;
}

const home = () => os.homedir();
export function nativeSources(env: NodeJS.ProcessEnv = process.env): Required<NativeSessionSources> {
  const xdgData = env.XDG_DATA_HOME || path.join(home(), '.local', 'share');
  return {
    claudeConfigDir: env.CLAUDE_CONFIG_DIR || path.join(home(), '.claude'),
    codexHome: env.CODEX_HOME || path.join(home(), '.codex'),
    antigravityDir: env.ANTIGRAVITY_DATA_DIR || path.join(home(), '.gemini', 'antigravity'),
    workbuddyDir: env.WORKBUDDY_HOME || path.join(home(), '.workbuddy'),
    opencodeDataDir: env.OPENCODE_DATA_DIR || path.join(xdgData, 'opencode')
  };
}
const quote = (value: string) => process.platform === 'win32' ? '"' + value.replace(/"/g, '""') + '"' : "'" + value.replace(/'/g, "'\\''") + "'";
const resumeCommand = (producer: NativeProducer, root: string, sessionId: string) =>
  producer === 'antigravity' || producer === 'workbuddy'
    ? ''
    : (process.platform === 'win32' ? 'cd /d ' : 'cd ') + quote(root) + ' && '
      + (producer === 'claude-code' ? 'claude --resume ' : producer === 'codex' ? 'codex resume ' : 'opencode -s ') + sessionId;
const cut = (text: string, max: number) => text.length <= max ? text : text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
const realpath = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const sameFolder = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

// Up to `max` bytes from the start or the end of a file, as whole lines.
function readLines(file: string, from: 'head' | 'tail', max: number) {
  const fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = fs.fstatSync(fd).size, length = Math.min(size, max), start = from === 'head' ? 0 : size - length;
    const buffer = Buffer.alloc(length), n = fs.readSync(fd, buffer, 0, length, start);
    let lines = buffer.subarray(0, n).toString('utf8').split('\n');
    // A cut line at either end is dropped rather than misread.
    if (from === 'tail' && start > 0) lines = lines.slice(1);
    if (from === 'head' && length < size) lines = lines.slice(0, -1);
    return { lines: lines.filter(Boolean), truncated: length < size, size };
  } finally { fs.closeSync(fd); }
}
function parse(line: string): any { try { return JSON.parse(line); } catch { return null; } }
// A file read as a stream into `reader`, so a long session neither holds the service nor its
// memory; only the last `max` bytes of a larger file.
async function streamInto(file: string, max: number, reader: TurnReader) {
  const size = fs.statSync(file).size, start = Math.max(0, size - max);
  const input = fs.createReadStream(file, { fd: fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW), start, autoClose: true });
  let skip = start > 0;
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (skip) { skip = false; continue; }
    if (line) reader.push(line);
  }
  return { turns: reader.finish(), truncated: start > 0 };
}

// ——— Claude Code ———
// Claude Code keeps a folder's sessions under projects/<the folder path with every character
// other than a letter or digit replaced by '-'>. Long paths are shortened, and different folders
// can share a name, so each session's own cwd decides.
function claudeFolders(configDir: string, root: string) {
  const projects = path.join(configDir, 'projects'), names = new Set<string>();
  for (const candidate of new Set([root, realpath(root)])) {
    const name = candidate.replace(/[^a-zA-Z0-9]/g, '-');
    if (name.length <= 200) names.add(name);
    else try { for (const entry of fs.readdirSync(projects)) if (entry.startsWith(name.slice(0, 200))) names.add(entry); } catch { /* No projects folder yet. */ }
  }
  return [...names].map(name => path.join(projects, name)).filter(dir => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } });
}
const claudeWhere: Record<string, string> = { cli: 'Terminal', 'sdk-ts': 'Agent app', 'sdk-py': 'Agent app', 'sdk-cli': 'Script', 'claude-vscode': 'VS Code', 'claude-desktop': 'Claude app', 'claude-jetbrains': 'JetBrains', remote: 'Claude on the web' };
// A human prompt, not a tool result, an injected reminder or a local command's output.
function claudePrompt(record: any): string | null {
  if (record.type !== 'user' || record.isMeta || record.isSidechain || record.isCompactSummary || record.isVisibleInTranscriptOnly) return null;
  const content = record.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) && !content.some((b: any) => b?.type === 'tool_result')
    ? content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n') : null;
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed || /^<(local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|task-notification)/.test(trimmed)) return null;
  const command = /^<command-name>([^<]*)<\/command-name>/.exec(trimmed) ?? /<command-name>([^<]*)<\/command-name>/.exec(trimmed);
  if (command) { const args = /<command-args>([^<]*)<\/command-args>/.exec(trimmed)?.[1]?.trim(); return (command[1] ?? '').trim() + (args ? ' ' + args : ''); }
  return trimmed;
}
const interrupted = (record: any) => record.type === 'user' && JSON.stringify(record.message?.content ?? '').includes('[Request interrupted by user');
function toolDetail(input: any, max: number) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['CommandLine', 'command', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'file_path', 'notebook_path', 'path', 'DirectoryPath', 'SearchPath', 'Query', 'query', 'pattern', 'Url', 'url', 'intention', 'operation', 'description', 'toolSummary', 'Role', 'Prompt', 'prompt', 'focus']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return cut(value.trim(), max);
  }
  return cut(JSON.stringify(input), max);
}
function toolPaths(input: any) {
  return ['file_path', 'notebook_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath'].map(key => input?.[key]).filter((v): v is string => typeof v === 'string' && v.length < 4096).slice(0, 32);
}
function resultText(content: unknown, max: number): string {
  if (typeof content === 'string') return cut(content, max);
  if (Array.isArray(content)) return cut(content.map(b => typeof b === 'string' ? b : b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '').filter(Boolean).join('\n'), max);
  return '';
}

interface Builder { turns: ExternalTurn[]; texts: Map<ExternalTurn, Array<{ at: string; text: string; afterTool: boolean }>>; omittedChars: number; ended: Set<ExternalTurn> }
function newBuilder(): Builder { return { turns: [], texts: new Map(), omittedChars: 0, ended: new Set() }; }
function startTurn(b: Builder, id: string, at: string, prompt: string) {
  const turn: ExternalTurn = { id, at, state: 'unknown', prompt: cut(prompt, nativeSessionLimits.maxTextChars), reply: '', messages: [], tools: [], results: [], omittedTools: 0, omittedChars: prompt.length > nativeSessionLimits.maxTextChars ? 1 : 0 };
  b.turns.push(turn); b.texts.set(turn, []);
  if (b.turns.length > nativeSessionLimits.maxTurns) { const dropped = b.turns.shift()!; b.texts.delete(dropped); b.ended.delete(dropped); }
  return turn;
}
function addText(b: Builder, turn: ExternalTurn, at: string, text: string) {
  if (!text.trim()) return;
  turn.endedAt = at;
  b.texts.get(turn)!.push({ at, text, afterTool: false });
}
function addTool(turn: ExternalTurn, tool: ExternalTool, b: Builder) {
  turn.endedAt = tool.at;
  b.ended.delete(turn);
  for (const t of b.texts.get(turn)!) t.afterTool = true;
  if (turn.tools.length >= nativeSessionLimits.maxTools) { turn.omittedTools++; return; }
  turn.tools.push(tool);
}
// The words after the last tool are the answer; earlier words are what the Agent said on the way.
function finish(b: Builder, lastWrite: number, now: number, inferState = true): ExternalTurn[] {
  const recent = now - lastWrite < nativeSessionLimits.activeMs;
  return b.turns.map((turn, index) => {
    const texts = b.texts.get(turn)!, answer = texts.filter(t => !t.afterTool), along = texts.filter(t => t.afterTool);
    const reply = answer.map(t => t.text).join('\n\n').trim();
    const replyCut = cut(reply, nativeSessionLimits.maxTextChars);
    const last = index === b.turns.length - 1, pending = turn.tools.some(t => t.outcome === 'requested');
    let state: ExternalTurn['state'] = turn.state;
    if (inferState && state === 'unknown') state = b.ended.has(turn) || (!last && reply) || (last && reply && !pending && !recent) ? 'completed' : last && recent ? 'running' : reply && !pending ? 'completed' : 'unknown';
    const tools = state === 'running' ? turn.tools : turn.tools.map(t => t.outcome === 'requested' ? { ...t, outcome: 'unknown' as const } : t);
    return { ...turn, state, tools, reply: replyCut, messages: along.slice(-200).map(t => ({ at: t.at, text: cut(t.text, nativeSessionLimits.maxTextChars) })),
      omittedChars: turn.omittedChars + (reply.length > replyCut.length ? 1 : 0) };
  });
}

interface TurnReader { push(line: string): void; finish(): ExternalTurn[] }
const readAll = (reader: TurnReader, lines: string[]) => { for (const line of lines) reader.push(line); return reader.finish(); };
function claudeTurns(lines: string[], lastWrite: number, now: number) { return readAll(claudeReader(lastWrite, now), lines); }
function claudeReader(lastWrite: number, now: number): TurnReader {
  const b = newBuilder(), tools = new Map<string, ExternalTool>();
  let current: ExternalTurn | null = null;
  return { finish: () => finish(b, lastWrite, now), push(line: string) {
    const r = parse(line);
    if (!r || (r.type !== 'user' && r.type !== 'assistant') || r.isSidechain) return;
    const at = typeof r.timestamp === 'string' ? r.timestamp : new Date(lastWrite).toISOString();
    const prompt = claudePrompt(r);
    if (prompt !== null) { current = startTurn(b, typeof r.uuid === 'string' ? r.uuid : 'turn-' + b.turns.length, at, prompt); if (typeof r.entrypoint === 'string') current.where = claudeWhere[r.entrypoint] ?? r.entrypoint; return; }
    if (!current) return;
    if (interrupted(r)) { current.state = 'stopped'; current.endedAt = at; return; }
    const content = Array.isArray(r.message?.content) ? r.message.content : [];
    for (const block of content) {
      if (r.type === 'assistant' && block?.type === 'text' && typeof block.text === 'string') addText(b, current, at, block.text);
      else if (r.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') {
        const tool: ExternalTool = { id: block.id, at, name: String(block.name ?? 'tool').slice(0, 256), detail: toolDetail(block.input, nativeSessionLimits.maxDetailChars), output: '', outcome: 'requested', paths: toolPaths(block.input) };
        tools.set(block.id, tool); addTool(current, tool, b);
      } else if (r.type === 'user' && block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const tool = tools.get(block.tool_use_id);
        if (tool) { tool.outcome = block.is_error ? 'failed' : 'returned'; tool.output = resultText(block.content, nativeSessionLimits.maxDetailChars); current.endedAt = at; }
      }
    }
    if (r.type === 'assistant' && r.message?.stop_reason === 'end_turn') b.ended.add(current);
  } };
}

interface Live { pid: number; sessionId: string; where: string; since?: string }
// Claude Code names each live process and the session it holds in sessions/<pid>.json.
function claudeLive(configDir: string): Map<string, Live> {
  const live = new Map<string, Live>(), dir = path.join(configDir, 'sessions');
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter(n => /^\d+\.json$/.test(n)).slice(0, 256); } catch { return live; }
  for (const name of names) {
    try {
      const file = path.join(dir, name), stat = fs.statSync(file);
      if (stat.size > 65536) continue;
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isSafeInteger(v.pid) || v.pid <= 0 || typeof v.sessionId !== 'string') continue;
      try { process.kill(v.pid, 0); } catch (e: any) { if (e.code !== 'EPERM') continue; }
      live.set(v.sessionId, { pid: v.pid, sessionId: v.sessionId, where: claudeWhere[v.entrypoint] ?? 'another window', ...(Number.isFinite(v.startedAt) ? { since: new Date(v.startedAt).toISOString() } : {}) });
    } catch { /* A file being written is read next time. */ }
  }
  return live;
}

// ——— Codex ———
const codexWhere = (originator: unknown) => {
  const o = String(originator ?? '');
  return /cli/i.test(o) ? 'Terminal' : /desktop/i.test(o) ? 'Codex app' : /vscode/i.test(o) ? 'VS Code' : /acp/i.test(o) ? 'Agent app' : o || 'Codex';
};
// The person's request inside a message that also lists attachments or context.
// Filters Codex internal Guardian approval-assessment prompts and system wrappers so internal
// classifier turns never appear as user questions in Overview or the Work Graph.
const codexInternalPrompt = /^(?:The following is the Codex agent history added since your last approval assessment\.|You are reviewing a Codex agent action for approval\b|The following is the Codex agent transcript to review for approval\b)/i;
function codexRequest(text: string) {
  const marker = text.lastIndexOf('## My request:');
  const value = (marker >= 0 ? text.slice(marker + '## My request:'.length) : text).trim();
  if (!value || /^<(environment_context|user_instructions|external_[a-z_]+|turn_aborted)/.test(value) || value.startsWith('# AGENTS.md instructions') || codexInternalPrompt.test(value)) return null;
  return value;
}
function codexTurns(lines: string[], lastWrite: number, now: number) { return readAll(codexReader(lastWrite, now), lines); }
function codexReader(lastWrite: number, now: number): TurnReader {
  const b = newBuilder(), calls = new Map<string, ExternalTool>();
  let current: ExternalTurn | null = null, modern = false;
  const text = (content: any) => Array.isArray(content) ? content.map((c: any) => typeof c?.text === 'string' ? c.text : '').join('\n') : typeof content === 'string' ? content : '';
  return { finish: () => finish(b, lastWrite, now), push(line: string) {
    const r = parse(line), p = r?.payload;
    if (!r || !p) return;
    const at = typeof r.timestamp === 'string' ? r.timestamp : new Date(lastWrite).toISOString();
    if (r.type === 'event_msg' && p.type === 'item_completed' && p.item) {
      modern = true;
      const item = p.item;
      if (item.type === 'UserMessage') { const request = codexRequest(text(item.content)); if (request) current = startTurn(b, String(p.turn_id ?? item.id), at, request); return; }
      if (!current) return;
      if (item.type === 'AgentMessage') addText(b, current, at, text(item.content));
      else if (item.type === 'CommandExecution') {
        const command = Array.isArray(item.command) ? String(item.command.at(-1) ?? '') : String(item.command ?? '');
        addTool(current, { id: String(item.id), at, name: 'Command', detail: cut(command, nativeSessionLimits.maxDetailChars), output: cut(String(item.aggregated_output ?? ''), nativeSessionLimits.maxDetailChars),
          outcome: item.status === 'completed' ? (Number.isInteger(item.exit_code) && item.exit_code !== 0 ? 'failed' : 'returned') : item.status === 'failed' ? 'failed' : 'requested', ...(Number.isInteger(item.exit_code) ? { exitCode: item.exit_code } : {}), paths: [] }, b);
      } else if (item.type === 'FileChange') {
        const paths = Object.keys(item.changes ?? {}).slice(0, 32);
        addTool(current, { id: String(item.id), at, name: 'Edit', detail: cut(paths.join('\n'), nativeSessionLimits.maxDetailChars), output: '', outcome: item.status === 'failed' ? 'failed' : 'returned', paths }, b);
      } else if (item.type === 'McpToolCall') {
        addTool(current, { id: String(item.id), at, name: [item.server, item.tool].filter(Boolean).join('.') || 'MCP tool', detail: toolDetail(item.arguments, nativeSessionLimits.maxDetailChars), output: '', outcome: item.status === 'failed' ? 'failed' : 'returned', paths: [] }, b);
      } else if (item.type === 'WebSearch' || item.type === 'ImageView') {
        addTool(current, { id: String(item.id), at, name: item.type === 'WebSearch' ? 'Web search' : 'View image', detail: cut(String(item.query ?? item.path ?? ''), nativeSessionLimits.maxDetailChars), output: '', outcome: 'returned', paths: [] }, b);
      }
      return;
    }
    if (r.type === 'event_msg' && (p.type === 'task_complete' || p.type === 'turn_aborted')) {
      if (current) { if (p.type === 'turn_aborted') current.state = 'stopped'; else b.ended.add(current); current.endedAt = at; }
      return;
    }
    if (modern) return;
    // The earlier rollout format: messages as events, tools as response items.
    if (r.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') { const request = codexRequest(p.message); if (request) current = startTurn(b, 'turn-' + b.turns.length + '-' + at, at, request); }
    else if (!current) return;
    else if (r.type === 'event_msg' && p.type === 'agent_message' && typeof p.message === 'string') addText(b, current, at, p.message);
    else if (r.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.call_id === 'string') {
      let input: any = p.input ?? p.arguments; try { if (typeof input === 'string' && input.startsWith('{')) input = JSON.parse(input); } catch { /* Kept as text. */ }
      const tool: ExternalTool = { id: p.call_id, at, name: String(p.name ?? 'tool'), detail: typeof input === 'string' ? cut(input, nativeSessionLimits.maxDetailChars) : toolDetail(input, nativeSessionLimits.maxDetailChars), output: '', outcome: 'requested', paths: [] };
      calls.set(p.call_id, tool); addTool(current, tool, b);
    } else if (r.type === 'response_item' && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && calls.has(p.call_id)) {
      const tool = calls.get(p.call_id)!; tool.outcome = 'returned'; tool.output = resultText(typeof p.output === 'string' ? p.output : p.output, nativeSessionLimits.maxDetailChars);
    }
  } };
}
// Codex holds thread-writer-locks/<id>.lock while a thread is open for writing.
function codexOpen(codexHome: string, sessionId: string) {
  try { return fs.statSync(path.join(codexHome, 'thread-writer-locks', sessionId.toLowerCase() + '.lock')).isFile(); } catch { return false; }
}
function* codexFiles(codexHome: string) {
  // Newest days first; each day's rollouts newest first.
  const sessions = path.join(codexHome, 'sessions'), sorted = (dir: string) => { try { return fs.readdirSync(dir).sort().reverse(); } catch { return []; } };
  for (const year of sorted(sessions)) for (const month of sorted(path.join(sessions, year))) for (const day of sorted(path.join(sessions, year, month)))
    for (const name of sorted(path.join(sessions, year, month, day))) if (/^rollout-.*\.jsonl$/.test(name)) yield path.join(sessions, year, month, day, name);
}

// ——— Antigravity ———
// Antigravity stores conversation summaries and workspace bindings in
// `<antigravityDir>/conversation_summaries.db` (SQLite) and per-conversation JSONL transcripts in
// `<antigravityDir>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`
// (falling back to `transcript.jsonl`). Reading opens the DB read-only and never starts a daemon.
type SqliteRow = Record<string, unknown>;
type SqliteQuery = (dbFile: string, sql: string, params: import('node:sqlite').SQLInputValue[]) => SqliteRow[];
const query: SqliteQuery = (dbFile, sql, params) => {
  const db = new (nodeSqlite().DatabaseSync)(dbFile, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500; PRAGMA trusted_schema = OFF');
    return db.prepare(sql).all(...params);
  } finally { db.close(); }
};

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
function antigravityReader(lastWrite: number, now: number): TurnReader {
  const b = newBuilder();
  let current: ExternalTurn | null = null;
  let pendingTools: Array<ExternalTool | null> = [];
  return { finish: () => finish(b, lastWrite, now), push(line: string) {
    const r = parse(line);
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
  } };
}
// WorkBuddy desktop stores user, context and tool records in the same JSONL.
// Only the client's explicit query blocks and public assistant text are messages.
function workbuddyPrompt(r: any): string | null {
  if (r?.type !== 'message' || r.role !== 'user' || !Array.isArray(r.content)) return null;
  const queries: string[] = [];
  for (const part of r.content) {
    if (part?.type !== 'input_text' || typeof part.text !== 'string') continue;
    const query = /^<user_query>([\s\S]*)<\/user_query>$/.exec(part.text.trim())?.[1];
    if (query?.trim()) queries.push(query);
  }
  return queries.length ? queries.join('\n') : null;
}

function workbuddyEnd(reason: unknown): ExternalTurn['state'] {
  if (reason === 'end_turn') return 'completed';
  if (reason === 'cancelled') return 'stopped';
  if (reason === 'error') return 'failed';
  return 'unknown';
}

// Bash is the only WorkBuddy tool with a command field consumed by Studio.
// Never offer a truncated or redacted shell line as an editable command.
function displayableShellField(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > nativeSessionLimits.maxDetailChars) return false;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\[REDACTED|-----BEGIN .*PRIVATE KEY/i.test(value)) return false;
  // Also exclude short values and credential-bearing flags the general redactor can miss.
  if (/(?:token|secret|passw(?:or)?d|(?:api|access|private)[_-]?key|authorization|cookie|credential|signature)["']?\s*(?:[:=]|\s)/i.test(value)) return false;
  if (/\bBearer\s+|(?:^|\s)(?:-u|--user|--auth|--key|--header|-H)(?:\s|=)|:\/\/[^\s/]+@|[?&](?:key|sig)=/i.test(value)) return false;
  return redactSecrets(value) === value;
}

function workbuddyShell(args: unknown): string {
  if (typeof args === 'string') args = parse(args);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const { command, description } = args as Record<string, unknown>;
  if (!displayableShellField(command)) return '';
  const purpose = displayableShellField(description) ? description : undefined;
  const detail = JSON.stringify({ command, purpose });
  return detail.length <= nativeSessionLimits.maxDetailChars ? detail : '';
}

// The local connector runs the Notebook through the CLI. Keep only the cell
// reference from this call's complete Rho reply. Never copy stdout, code or plots.
function workbuddyCell(tool: ExternalTool, output: unknown) {
  if (tool.name !== 'Bash' || tool.outcome !== 'returned' || !tool.detail) return;
  const input = parse(tool.detail), command = input?.command;
  if (typeof command !== 'string') return;
  const compact = /\btool\s+kernel_run\b/.test(command);
  if (!compact && !(/\btool\s+call\b/.test(command) && /"operation"\s*:\s*"kernel\.run"/.test(command))) return;
  const text = typeof output === 'string' ? output : (output as { text?: unknown } | null)?.text;
  if (typeof text !== 'string') return;
  // WorkBuddy can prefix stdout with a build warning on its own line.
  const replies = text.replace(/^Stdout:\s*/, '').split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{'));
  if (replies.length !== 1) return;
  const reply = parse(replies[0]!);
  if (reply?.apiVersion !== '2.0' || reply.ok !== true) return;
  const cell = compact ? reply.value : reply.value?.cell;
  if (typeof cell?.cellId !== 'string' || !/^k-[a-f0-9]{16}$/.test(cell.cellId) || !['python', 'r'].includes(cell.language)) return;
  const detail = JSON.stringify({ ...input, kernelCellId: cell.cellId });
  if (detail.length <= nativeSessionLimits.maxDetailChars) tool.detail = detail;
}

// Keep only the project-relative name of an explicitly addressed table or
// script. WorkBuddy also reads system prompts and writes private memory.
function workbuddyFile(root: string, name: string, args: unknown): string | undefined {
  if (name !== 'Read' && name !== 'Write' && name !== 'Edit') return;
  if (typeof args === 'string') args = parse(args);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  const file = (args as Record<string, unknown>).file_path;
  if (typeof file !== 'string' || file.length >= 4096 || !/\.(csv|tsv|tab|r|py|rmd|qmd|sql|sh|js|mjs|ts)$/i.test(file)
    || /[\x00-\x1f\x7f]/.test(file) || file.trim() !== file || file.split(/[\\/]/).includes('..')) return;
  const relative = confineProjectPath(file, { root });
  if (!relative || relative.startsWith('@') || relative.split('/').some(part => part.startsWith('.') || part === 'node_modules')) return;
  const absolute = path.resolve(root, relative);
  if (sameFolder(absolute, realpath(absolute))) return relative;
}

function workbuddyReader(lastWrite: number, now: number, root: string, sessionId: string): TurnReader {
  const b = newBuilder(), pending = new Map<string, { tool: ExternalTool; file?: string }>();
  let turn: ExternalTurn | undefined, invalid = false;
  return {
    push(line) {
      if (invalid) return;
      const r = parse(line);
      if (!r) return;
      // Project slugs can collide. Recheck the file's own identity on every read,
      // including deltas after discovery. An unscoped message cannot own a turn.
      if ((r.sessionId !== undefined && r.sessionId !== sessionId) ||
          (r.cwd !== undefined && (typeof r.cwd !== 'string' || !path.isAbsolute(r.cwd) ||
            (!sameFolder(r.cwd, root) && !sameFolder(realpath(r.cwd), root)))) ||
          (r.type === 'message' && (!r.cwd || !r.sessionId))) { invalid = true; return; }
      if (r.type === 'resend-fork-notice') {
        const index = b.turns.findIndex(t => t.id === r.editedUserItemId);
        if (index >= 0) for (const removed of b.turns.splice(index)) b.texts.delete(removed);
        turn = undefined; pending.clear();
        return;
      }
      if (typeof r.timestamp !== 'number' || !Number.isFinite(new Date(r.timestamp).getTime())) return;
      const at = new Date(r.timestamp).toISOString();
      if (r.type === 'message' && r.role === 'user') {
        const prompt = workbuddyPrompt(r);
        pending.clear();
        turn = prompt && typeof r.id === 'string' && r.id ? startTurn(b, r.id, at, redactSecrets(prompt)) : undefined;
        if (turn) turn.where = 'WorkBuddy';
        return;
      }
      if (!turn) return;
      if (r.type === 'message' && r.role === 'assistant' && Array.isArray(r.content)) {
        for (const part of r.content) if (part?.type === 'output_text' && typeof part.text === 'string')
          addText(b, turn, at, redactSecrets(part.text));
      } else if (r.type === 'function_call' && typeof r.name === 'string' && typeof r.callId === 'string') {
        // Raw argument objects and results can include private context or file contents.
        const detail = r.name === 'Bash' ? workbuddyShell(r.arguments) : '';
        const tool: ExternalTool = { id: cut(r.callId, 200), name: cut(redactSecrets(r.name), 120), at, detail, output: '', outcome: 'requested', paths: [] };
        addTool(turn, tool, b);
        if (turn.tools.at(-1) === tool) pending.set(r.callId, { tool, file: workbuddyFile(root, r.name, r.arguments) });
      } else if (r.type === 'function_call_result') {
        const call = pending.get(r.callId);
        if (call) {
          const { tool, file } = call;
          tool.outcome = r.status === 'completed' ? 'returned' : r.status === 'failed' ? 'failed' : 'unknown';
          if (file && tool.outcome === 'returned') tool.paths.push(file);
          workbuddyCell(tool, r.output);
          pending.delete(r.callId);
        }
      } else if (r.type === 'acp-terminal-state') {
        turn.state = workbuddyEnd(r.stopReason); turn.endedAt = at;
        turn = undefined; pending.clear();
      }
    },
    finish() {
      if (invalid) return [];
      // Without a terminal event a partial reply is not proof of completion.
      if (turn && now - lastWrite < nativeSessionLimits.activeMs) turn.state = 'running';
      return finish(b, lastWrite, now, false);
    }
  };
}

function readerFor(producer: NativeProducer, lastWrite: number, now: number, root: string, file: string): TurnReader {
  if (producer === 'workbuddy') return workbuddyReader(lastWrite, now, realpath(root), path.basename(file, '.jsonl'));
  if (producer === 'claude-code') return claudeReader(lastWrite, now);
  if (producer === 'codex') return codexReader(lastWrite, now);
  return antigravityReader(lastWrite, now);
}

// ——— Listing and reading ———
interface Found { producer: NativeProducer; sessionId: string; file: string; summary: NativeSessionSummary }
// Each file is read once per change and kept with the folder its session ran in. Whether it
// belongs to the project being listed is decided on every listing: Codex keeps every folder's
// sessions in one place, and a summary kept without its folder was shown in every project.
// A summary is made only once a project in that folder asks for it.
type Summary = Omit<NativeSessionSummary, 'open' | 'observedAt' | 'state'> & { unfinished: boolean };
const cache = new Map<string, { key: string; folder: string | null; folders?: string[]; value?: Summary | null }>();
const titleOf = (...candidates: Array<string | null | undefined>) => cut((candidates.find(c => c && c.trim()) ?? 'Untitled session').replace(/\s+/g, ' ').trim(), 200);

function claudeSummary(file: string, root: string) {
  const stat = fs.statSync(file), key = stat.size + ':' + stat.mtimeMs, kept = cache.get(file);
  if (kept?.key === key) return kept.folder === root ? kept.value ?? null : null;
  const head = readLines(file, 'head', nativeSessionLimits.maxHeadBytes), tail = head.truncated ? readLines(file, 'tail', nativeSessionLimits.maxTailBytes) : head;
  let cwd = '', entrypoint = '', created = '', first: string | null = null, sessionId = path.basename(file, '.jsonl');
  for (const line of head.lines) {
    const r = parse(line); if (!r) continue;
    if (!cwd && typeof r.cwd === 'string') cwd = r.cwd;
    if (!entrypoint && typeof r.entrypoint === 'string') entrypoint = r.entrypoint;
    if (!created && typeof r.timestamp === 'string') created = r.timestamp;
    if (first === null) first = claudePrompt(r);
    if (cwd && entrypoint && created && first !== null) break;
  }
  let custom = '', ai = '', summaryText = '', lastPrompt = '';
  for (const line of tail.lines) {
    const r = parse(line); if (!r) continue;
    if (r.type === 'custom-title' && typeof r.customTitle === 'string') custom = r.customTitle;
    else if (r.type === 'ai-title' && typeof r.aiTitle === 'string') ai = r.aiTitle;
    else if (r.type === 'summary' && typeof r.summary === 'string') summaryText = r.summary;
    else if (r.type === 'last-prompt' && typeof r.lastPrompt === 'string') lastPrompt = r.lastPrompt;
  }
  // A transcript with no human prompt (a probe, or settings only) is not a conversation.
  const turns = claudeTurns(tail.lines, stat.mtimeMs, Date.now());
  // Unfinished: the last message is a prompt, a tool call or a tool result, not a final answer.
  let unfinished = false;
  for (let i = tail.lines.length - 1; i >= 0; i--) {
    const r = parse(tail.lines[i]!);
    if (!r || (r.type !== 'user' && r.type !== 'assistant') || r.isSidechain || r.isMeta) continue;
    unfinished = r.type === 'user' ? !interrupted(r) : r.message?.stop_reason !== 'end_turn';
    break;
  }
  const folder = cwd ? realpath(cwd) : null;
  const value = (!folder || (first === null && !turns.length)) ? null : {
    id: externalSessionId('claude-code', sessionId), producer: 'claude-code' as const, sessionId, title: titleOf(custom, ai, summaryText, first, lastPrompt),
    lastAt: new Date(stat.mtimeMs).toISOString(), turns: turns.length, sourceCursor: stat.size, omittedTurns: tail.truncated ? 1 : 0,
    where: claudeWhere[entrypoint] ?? (entrypoint || 'Claude Code'), resume: resumeCommand('claude-code', folder, sessionId), bytes: stat.size,
    unfinished
  };
  cache.set(file, { key, folder, value });
  if (cache.size > 4096) cache.delete(cache.keys().next().value!);
  return folder === root ? value : null;
}
// Separate internal approval-classifier rollouts (Guardian / approval_review / internal — always
// excluded so classifier noise never enters conversations or the Work Graph) from spawned worker
// subagent rollouts (hidden from default top-level listings, yet opt-in discoverable with parent
// linkage for drill-down and provenance in the Work Graph).
function isCodexGuardianOrInternal(p: any): boolean {
  if (!p || typeof p !== 'object') return false;
  if (typeof p.thread_source === 'string' && /^(?:guardian|review|internal)$/i.test(p.thread_source)) return true;
  if (p.source && typeof p.source === 'object' && ('guardian' in p.source || 'approval_review' in p.source)) return true;
  if (typeof p.agent_role === 'string' && /^(?:guardian|approval|review)/i.test(p.agent_role)) return true;
  return false;
}
function codexSubagentInfo(p: any): { subagent: true; parentSessionId?: string; agentRole?: string } | null {
  if (!p || typeof p !== 'object') return null;
  const sub = p.source && typeof p.source === 'object' ? p.source.subagent : null;
  const isSub = (typeof p.thread_source === 'string' && /^subagent$/i.test(p.thread_source))
    || Boolean(sub)
    || (typeof p.agent_role === 'string' && /^subagent/i.test(p.agent_role));
  if (!isSub) return null;
  const spawn = sub && typeof sub === 'object' ? sub.thread_spawn ?? sub : null;
  const parent = typeof spawn?.parent_thread_id === 'string' ? spawn.parent_thread_id
    : typeof spawn?.parent_session_id === 'string' ? spawn.parent_session_id
    : typeof p.parent_session_id === 'string' ? p.parent_session_id
    : typeof p.parent_thread_id === 'string' ? p.parent_thread_id
    : undefined;
  const role = typeof p.agent_role === 'string' && p.agent_role.trim() ? p.agent_role.trim().slice(0, 64)
    : typeof spawn?.role === 'string' && spawn.role.trim() ? spawn.role.trim().slice(0, 64)
    : undefined;
  return { subagent: true, ...(parent ? { parentSessionId: parent } : {}), ...(role ? { agentRole: role } : {}) };
}
const codexMeta = (head: ReturnType<typeof readLines>) => {
  const meta = head.lines.length ? parse(head.lines[0]!) : null, p = meta?.type === 'session_meta' ? meta.payload : null;
  if (!p || typeof p.id !== 'string' || typeof p.cwd !== 'string' || isCodexGuardianOrInternal(p)) return null;
  return p;
};
function codexSummary(file: string, root: string, includeSubagents = false) {
  const stat = fs.statSync(file), key = stat.size + ':' + stat.mtimeMs;
  let kept = cache.get(file), head: ReturnType<typeof readLines> | undefined;
  if (kept?.key !== key) {
    head = readLines(file, 'head', nativeSessionLimits.maxHeadBytes);
    const p = codexMeta(head);
    kept = { key, folder: p ? realpath(p.cwd) : null };
    cache.set(file, kept);
  }
  if (kept.folder !== root) return null;
  if (kept.value !== undefined) return kept.value && kept.value.subagent && !includeSubagents ? null : kept.value;
  head ??= readLines(file, 'head', nativeSessionLimits.maxHeadBytes);
  const p = codexMeta(head);
  let value: Summary | null = null;
  if (p) {
    const subInfo = codexSubagentInfo(p);
    const tail = head.truncated ? readLines(file, 'tail', nativeSessionLimits.maxTailBytes) : head;
    const firstTurns = codexTurns(head.lines, stat.mtimeMs, Date.now()), turns = head.truncated ? codexTurns(tail.lines, stat.mtimeMs, Date.now()) : firstTurns;
    let unfinished = false;
    for (let i = tail.lines.length - 1; i >= 0; i--) {
      const q = parse(tail.lines[i]!)?.payload;
      if (q?.type === 'task_complete' || q?.type === 'turn_aborted') break;
      if (q?.type === 'task_started') { unfinished = true; break; }
    }
    if (firstTurns.length || turns.length) value = {
      id: externalSessionId('codex', p.id), producer: 'codex', sessionId: p.id, title: titleOf(firstTurns[0]?.prompt, turns[0]?.prompt),
      lastAt: new Date(stat.mtimeMs).toISOString(), turns: turns.length, sourceCursor: stat.size, omittedTurns: head.truncated ? 1 : 0,
      where: codexWhere(p.originator), resume: resumeCommand('codex', root, p.id), bytes: stat.size, unfinished,
      ...(subInfo ?? {}),
    };
  }
  kept.value = value;
  return value && value.subagent && !includeSubagents ? null : value;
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
  const turns = antigravityTurns(tail.lines, stat.mtimeMs, Date.now());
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
    sourceCursor: stat.size, omittedTurns: tail.truncated ? 1 : 0,
    where: antigravityWhere(meta.source), resume: resumeCommand('antigravity', root, meta.sessionId), bytes: stat.size,
    unfinished
  };
  cache.set(file, { key, folder: meta.folders[0] ?? null, folders: meta.folders, value });
  if (cache.size > 4096) cache.delete(cache.keys().next().value!);
  return meta.folders.some(f => sameFolder(f, root)) ? value : null;
}

// ——— OpenCode (v1/v2 SQLite & legacy JSON storage, strictly read-only) ———
const OPENCODE_SQLITE_PREFIX = 'opencode-sqlite:';
function encodeOpenCodeSqliteFile(dbFile: string, schema: 'v1' | 'v2', sessionId: string) {
  return `${OPENCODE_SQLITE_PREFIX}${dbFile}#${schema}:${sessionId}`;
}
function decodeOpenCodeSqliteFile(descriptor: string): { dbFile: string; schema: 'v1' | 'v2'; sessionId: string } | null {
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
function readOpenCodeTurns(descriptor: string, fallbackMtimeMs: number, nowMs: number): { turns: ExternalTurn[]; truncated: boolean } {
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
    return { turns: finish(b, fallbackMtimeMs, nowMs), truncated };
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
      for (const pn of pNames.slice(0, 256)) {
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
  return { turns: finish(b, fallbackMtimeMs, nowMs), truncated };
}
function discoverOpenCode(dataDir: string, root: string, nowMs: number): { found: Found[]; omitted: number } {
  const found: Found[] = [];
  let omitted = 0;
  const seenIds = new Set<string>();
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
        const { turns, truncated } = readOpenCodeTurns(descriptor, updatedMs, nowMs);
        if (!turns.length && !(typeof row.title === 'string' && row.title.trim())) continue;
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
            title: titleOf(typeof row.title === 'string' ? row.title : null, turns[0]?.prompt),
            lastAt: new Date(updatedMs).toISOString(),
            turns: Math.max(turns.length, 1),
            sourceCursor: updatedMs,
            omittedTurns: truncated ? 1 : 0,
            where: 'OpenCode',
            resume: resumeCommand('opencode', folder, sid),
            bytes: dbSize,
            observedAt: new Date(nowMs).toISOString(),
            open: active ? { where: 'OpenCode' } : null,
            state: active ? 'running' : 'completed',
          },
        });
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
        const { turns, truncated } = readOpenCodeTurns(full, updatedMs, nowMs);
        if (!turns.length && !(typeof rec.title === 'string' && rec.title.trim())) continue;
        const lastTurn = turns.at(-1);
        const active = lastTurn?.state === 'running' && nowMs - updatedMs < nativeSessionLimits.activeMs;
        found.push({
          producer: 'opencode',
          sessionId: sid,
          file: full,
          summary: {
            id: externalSessionId('opencode', sid),
            producer: 'opencode',
            sessionId: sid,
            title: titleOf(typeof rec.title === 'string' ? rec.title : null, turns[0]?.prompt),
            lastAt: new Date(updatedMs).toISOString(),
            turns: Math.max(turns.length, 1),
            sourceCursor: updatedMs,
            omittedTurns: truncated ? 1 : 0,
            where: 'OpenCode',
            resume: resumeCommand('opencode', folder, sid),
            bytes: st.size,
            observedAt: new Date(nowMs).toISOString(),
            open: active ? { where: 'OpenCode' } : null,
            state: active ? 'running' : 'completed',
          },
        });
      } catch { omitted++; }
    }
  };
  walkJson(sessionRoot, 0);
  return { found, omitted };
}

// Only inspect top-level session files in this folder's bucket. Never walk the
// user's other tasks, rollback logs, attachments or nested subagent directories.
const workbuddyCache = new Map<string, { key: string; summary: NativeSessionSummary }>();
function workbuddySession(file: string, root: string, now: number): Found | null {
  const st = fs.lstatSync(file);
  if (!st.isFile()) return null;
  const sessionId = path.basename(file, '.jsonl'), key = JSON.stringify([root, st.ino, st.size, st.mtimeMs, st.ctimeMs]);
  let kept = workbuddyCache.get(file);
  if (kept?.key !== key) {
    // A head and tail that would overlap are one window. Never count a turn twice.
    const { maxHeadBytes, maxTailBytes } = nativeSessionLimits;
    const head = readLines(file, 'head', st.size <= maxHeadBytes + maxTailBytes ? st.size : maxHeadBytes);
    const start = head.lines.map(parse).find(r => r?.type === 'message');
    if (!workbuddyPrompt(start) || start.sessionId !== sessionId || typeof start.cwd !== 'string' ||
        !path.isAbsolute(start.cwd) || !sameFolder(realpath(start.cwd), root)) return null;
    const lines = head.truncated ? [...head.lines, ...readLines(file, 'tail', maxTailBytes).lines] : head.lines;
    const turns = readAll(workbuddyReader(st.mtimeMs, now, root, sessionId), lines);
    if (!turns.length) return null;
    const last = turns.at(-1)!;
    const summary: NativeSessionSummary = {
      id: externalSessionId('workbuddy', sessionId), producer: 'workbuddy', sessionId,
      title: titleOf(turns[0]!.prompt), where: 'WorkBuddy', resume: '', inputOwner: 'external', open: null,
      lastAt: st.mtime.toISOString(), observedAt: new Date(now).toISOString(), state: last.state,
      turns: turns.length, sourceCursor: st.size, omittedTurns: head.truncated ? 1 : 0, bytes: st.size,
    };
    kept = { key, summary };
    workbuddyCache.set(file, kept);
    if (workbuddyCache.size > nativeSessionLimits.maxScanFiles) workbuddyCache.delete(workbuddyCache.keys().next().value!);
  }
  const state = kept.summary.state === 'running' && now - st.mtimeMs >= nativeSessionLimits.activeMs ? 'unknown' : kept.summary.state;
  return { producer: 'workbuddy', sessionId, file, summary: { ...kept.summary, state, observedAt: new Date(now).toISOString() } };
}

function discoverWorkbuddy(homeDir: string, root: string, now: number) {
  const projects = path.join(homeDir, 'projects'), found: Found[] = [];
  const slug = root.replace(/^[/\\]+/, '').replace(/[/\\]/g, '-');
  const names = new Set([slug, slug.replace(/[^\p{L}\p{N}_-]/gu, '-')]);
  let scanned = 0, omitted = 0;
  for (const name of names) {
    if (!name || name === '.' || name === '..' || name.includes(':')) continue;
    const dir = path.join(projects, name);
    let files: string[];
    try {
      if (!fs.lstatSync(projects).isDirectory() || !fs.lstatSync(dir).isDirectory()) continue;
      files = fs.readdirSync(dir);
    } catch { continue; }
    for (const entry of files) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/i.test(entry)) continue;
      if (++scanned > nativeSessionLimits.maxScanFiles) { omitted++; continue; }
      try {
        const value = workbuddySession(path.join(dir, entry), root, now);
        if (value) found.push(value);
      } catch { omitted++; }
    }
  }
  return { found, omitted };
}

function find(root: string, sources: Required<NativeSessionSources>, options: NativeSessionListOptions = {}) {
  const includeSubagents = Boolean(options.includeSubagents);
  root = realpath(root);
  const now = Date.now(), found: Found[] = []; let omitted = 0;
  const live = claudeLive(sources.claudeConfigDir);
  const add = (producer: NativeProducer, file: string, value: Summary | null, open: NativeSessionSummary['open'], forceActive = false) => {
    if (!value) return;
    const { unfinished, ...rest } = value;
    const active = forceActive || (unfinished && now - Date.parse(value.lastAt) < nativeSessionLimits.activeMs);
    found.push({ producer, sessionId: value.sessionId, file, summary: { ...rest, observedAt: new Date(now).toISOString(), open, state: active ? 'running' : 'completed' } });
  };
  for (const dir of claudeFolders(sources.claudeConfigDir, root)) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter(n => /^[0-9a-f-]{36}\.jsonl$/i.test(n)); } catch { continue; }
    if (names.length > nativeSessionLimits.maxScanFiles) { omitted += names.length - nativeSessionLimits.maxScanFiles; names = names.slice(0, nativeSessionLimits.maxScanFiles); }
    for (const name of names) {
      const file = path.join(dir, name);
      try { const value = claudeSummary(file, root); const holder = value && live.get(value.sessionId); add('claude-code', file, value, holder ? { where: holder.where, pid: holder.pid, ...(holder.since ? { since: holder.since } : {}) } : null); }
      catch { omitted++; }
    }
  }
  let scanned = 0;
  for (const file of codexFiles(sources.codexHome)) {
    if (++scanned > nativeSessionLimits.maxScanFiles) { omitted++; break; }
    try { const value = codexSummary(file, root, includeSubagents); add('codex', file, value, value && codexOpen(sources.codexHome, value.sessionId) ? { where: 'Codex' } : null); }
    catch { omitted++; }
  }
  for (const meta of antigravityIndex(sources.antigravityDir)) {
    if (!meta.folders.some(f => sameFolder(f, root))) continue;
    const file = antigravityTranscriptFile(sources.antigravityDir, meta.sessionId);
    if (!file) continue;
    try {
      const ann = antigravityAnnotation(sources.antigravityDir, meta.sessionId);
      if (ann.archived) continue;
      const value = antigravitySummary(file, root, meta, ann.title);
      if (!value) continue;
      const running = (meta.status === 'CASCADE_RUN_STATUS_RUNNING' && now - Date.parse(value.lastAt) < 15 * 60_000)
        || (value.unfinished && now - Date.parse(value.lastAt) < nativeSessionLimits.activeMs);
      add('antigravity', file, value, running ? { where: value.where } : null, running);
    } catch { omitted++; }
  }
  const wb = discoverWorkbuddy(sources.workbuddyDir, root, now);
  found.push(...wb.found);
  omitted += wb.omitted;
  const oc = discoverOpenCode(sources.opencodeDataDir, root, now);
  found.push(...oc.found);
  omitted += oc.omitted;
  found.sort((a, b) => b.summary.lastAt.localeCompare(a.summary.lastAt));
  if (found.length > nativeSessionLimits.maxSessions) { omitted += found.length - nativeSessionLimits.maxSessions; found.length = nativeSessionLimits.maxSessions; }
  return { found, omitted };
}

/** The Agents' own sessions whose working folder is `root`, newest first. Reads files only. */
export function listNativeSessions(root: string, sources: NativeSessionSources = {}, options: NativeSessionListOptions = {}) {
  const { found, omitted } = find(root, { ...nativeSources(), ...sources }, options);
  return { sessions: found.map(f => f.summary), omitted };
}
/** One session's turns, read through its file (its last maxReadBytes when larger). Also resolves explicit subagent session IDs for drill-down. */
export async function readNativeSession(root: string, input: { session: string; before?: number; limit?: number }, sources: NativeSessionSources = {}) {
  const { found } = find(root, { ...nativeSources(), ...sources }, { includeSubagents: true });
  const hit = found.find(f => f.summary.id === input.session || f.sessionId === input.session);
  if (!hit) return null;
  const now = Date.now();
  let turns: ExternalTurn[];
  let truncated = false;
  if (hit.producer === 'opencode') {
    const oc = readOpenCodeTurns(hit.file, Date.parse(hit.summary.lastAt) || now, now);
    turns = oc.turns;
    truncated = oc.truncated;
  } else {
    const stat = fs.statSync(hit.file);
    const body = await streamInto(hit.file, nativeSessionLimits.maxReadBytes, readerFor(hit.producer, stat.mtimeMs, now, root, hit.file));
    turns = body.turns;
    truncated = body.truncated;
  }
  const end = Math.min(turns.length, input.before ?? turns.length), first = Math.max(0, end - Math.min(50, Math.max(1, input.limit ?? 20)));
  return { session: { ...hit.summary, turns: turns.length, omittedTurns: truncated ? 1 : 0 }, first, turns: turns.slice(first, end) };
}
/** Whether `sessionId` names a session of this Agent in `root`, and its summary. */
export function nativeSession(root: string, producer: NativeProducer, sessionId: string, sources: NativeSessionSources = {}) {
  return find(root, { ...nativeSources(), ...sources }).found.find(f => f.producer === producer && f.sessionId === sessionId)?.summary ?? null;
}

// ——— Shift-left secret redaction, path confinement & byte-offset incremental tailing ———
const secretPatterns: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
  /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{16,})(["']?)/gi
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  out = out.replace(secretPatterns[0]!, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(secretPatterns[1]!, 'Bearer [REDACTED]');
  out = out.replace(secretPatterns[2]!, '[REDACTED_KEY]');
  out = out.replace(secretPatterns[3]!, '$1[REDACTED]$3');
  out = out.replace(secretPatterns[4]!, '$1[REDACTED]$3');
  return out;
}

export interface AllowedRoots { root: string; sources?: ReadonlyArray<{ id: string; root: string }> | null }
export function confineProjectPath(candidate: string, scope: AllowedRoots): string | null {
  const raw = candidate.trim();
  if (!raw || raw.length > 2048) return null;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const checkInside = (absOrRel: string, baseRoot: string, prefix = ''): string | null => {
    const base = norm(realpath(baseRoot));
    const resolved = path.isAbsolute(absOrRel) || /^[A-Za-z]:[\\/]/.test(absOrRel)
      ? norm(path.resolve(absOrRel))
      : norm(path.resolve(base, absOrRel));
    const sameCase = process.platform === 'win32'
      ? resolved.toLowerCase().startsWith((base + '/').toLowerCase())
      : resolved.startsWith(base + '/');
    if (!sameCase) return null;
    const rel = resolved.slice(base.length + 1);
    if (!rel || rel.split('/').some(part => part === '..' || part === '.rho' || part === '.git' || part === '')) return null;
    return prefix ? `${prefix}/${rel}` : rel;
  };
  if (raw.startsWith('@')) {
    const slash = raw.indexOf('/');
    if (slash <= 1) return null;
    const id = raw.slice(1, slash), sub = raw.slice(slash + 1);
    const src = (scope.sources ?? []).find(s => s.id === id);
    return src ? checkInside(sub, src.root, '@' + src.id) : null;
  }
  const inMain = checkInside(raw, scope.root);
  if (inMain !== null) return inMain;
  for (const src of scope.sources ?? []) {
    const inSrc = checkInside(raw, src.root, '@' + src.id);
    if (inSrc !== null) return inSrc;
  }
  return null;
}

export function sanitizeExternalTurn(turn: ExternalTurn, scope: AllowedRoots): ExternalTurn {
  return {
    ...turn,
    prompt: redactSecrets(turn.prompt),
    reply: redactSecrets(turn.reply),
    messages: turn.messages.map(m => ({ at: m.at, text: redactSecrets(m.text) })),
    tools: turn.tools.map(t => ({
      ...t,
      detail: redactSecrets(t.detail),
      output: redactSecrets(t.output),
      paths: t.paths.map(p => confineProjectPath(p, scope)).filter((p): p is string => p !== null)
    })),
    results: turn.results
      .map(r => { const p = confineProjectPath(r.path, scope); return p ? { ...r, path: p } : null; })
      .filter((r): r is NonNullable<typeof r> => r !== null)
  };
}

export interface NativeSessionFileEntry {
  producer: NativeProducer;
  sessionId: string;
  file: string;
  inode: number;
  size: number;
  mtimeMs: number;
  summary: NativeSessionSummary;
}

/** Lists discovered native session files for `root` together with their file path, inode and byte size for cursor tracking. */
export function listNativeSessionFiles(root: string, sources: NativeSessionSources = {}, options: NativeSessionListOptions = {}): { entries: NativeSessionFileEntry[]; omitted: number } {
  const { found, omitted } = find(root, { ...nativeSources(), ...sources }, options);
  const entries: NativeSessionFileEntry[] = [];
  for (const f of found) {
    try {
      const sq = f.producer === 'opencode' ? decodeOpenCodeSqliteFile(f.file) : null;
      const st = fs.statSync(sq ? sq.dbFile : f.file);
      const mtimeMs = f.producer === 'opencode' ? (Date.parse(f.summary.lastAt) || st.mtimeMs) : st.mtimeMs;
      entries.push({ producer: f.producer, sessionId: f.sessionId, file: f.file, inode: Number(st.ino || 0), size: st.size, mtimeMs, summary: f.summary });
    } catch { /* vanished between scan and stat */ }
  }
  return { entries, omitted };
}

export interface IncrementalNativeReadInput {
  file: string;
  producer: NativeProducer;
  scope: AllowedRoots;
  inode?: number | null;
  /** Safe byte offset marking the start of the last unfinished turn (or EOF when all prior turns finished). */
  byteOffset?: number;
  maxBytes?: number;
}

export interface IncrementalNativeReadResult {
  unchanged: boolean;
  reset: boolean;
  inode: number;
  /** New safe byte offset to persist: points to EOF if the last turn completed/stopped, else to the byte start of the last turn so later tool results join their prompt. */
  safeByteOffset: number;
  eofByteOffset: number;
  turns: ExternalTurn[];
  truncated: boolean;
}

/**
 * Byte-offset tail-seeking reader for external JSONL transcripts.
 * Never re-parses completed prefix bytes when `inode` matches and the file only grew.
 */
export async function readNativeSessionIncremental(input: IncrementalNativeReadInput): Promise<IncrementalNativeReadResult> {
  if (input.producer === 'opencode') {
    const sq = decodeOpenCodeSqliteFile(input.file);
    const backingFile = sq ? sq.dbFile : input.file;
    const st = fs.statSync(backingFile);
    const inode = Number(st.ino || 0);
    // Use monotonic mtime+size watermark so unchanged OpenCode sessions skip re-querying.
    const watermark = Math.max(1, Math.floor(st.mtimeMs) + st.size);
    if (input.inode === inode && input.byteOffset === watermark) {
      return { unchanged: true, reset: false, inode, safeByteOffset: watermark, eofByteOffset: watermark, turns: [], truncated: false };
    }
    const oc = readOpenCodeTurns(input.file, st.mtimeMs, Date.now());
    const turns = oc.turns.map(t => sanitizeExternalTurn(t, input.scope));
    return { unchanged: false, reset: true, inode, safeByteOffset: watermark, eofByteOffset: watermark, turns, truncated: oc.truncated };
  }
  const fd = fs.openSync(input.file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    const inode = Number(stat.ino || 0), size = stat.size, max = input.maxBytes ?? nativeSessionLimits.maxReadBytes;
    const sameFile = input.inode !== undefined && input.inode !== null && input.inode === inode && (input.byteOffset ?? 0) <= size;
    if (sameFile && (input.byteOffset ?? 0) === size) {
      return { unchanged: true, reset: false, inode, safeByteOffset: size, eofByteOffset: size, turns: [], truncated: false };
    }
    const floorOffset = Math.max(0, size - max);
    const runPass = async (startOffset: number, reset: boolean) => {
      const now = Date.now();
      const reader = readerFor(input.producer, stat.mtimeMs, now, input.scope.root, input.file);
      const stream = fs.createReadStream('', { fd, start: startOffset, autoClose: false });

      let cursor = startOffset;
      let partialSkip = reset && startOffset > 0;
      let lastTurnBoundaryOffset = startOffset;
      let sawPrompt = false;
      let orphanActivity = false;
      let leftover: Buffer = Buffer.alloc(0);

      const inspectLine = (line: string, lineStartOffset: number) => {
        const r = parse(line);
        if (!r) return;
        if (input.producer === 'workbuddy') {
          if (r.type === 'resend-fork-notice') orphanActivity = true;
          if (workbuddyPrompt(r) !== null) { sawPrompt = true; lastTurnBoundaryOffset = lineStartOffset; }
          else if (!sawPrompt && (r.type === 'message' || r.type === 'acp-terminal-state')) orphanActivity = true;
        } else if (input.producer === 'claude-code') {
          if (!r.isSidechain && claudePrompt(r) !== null) { sawPrompt = true; lastTurnBoundaryOffset = lineStartOffset; }
          else if (!sawPrompt && !r.isSidechain && r.type === 'assistant') orphanActivity = true;
        } else if (input.producer === 'antigravity') {
          if (antigravityPrompt(r) !== null) { sawPrompt = true; lastTurnBoundaryOffset = lineStartOffset; }
          else if (!sawPrompt && (r.type === 'PLANNER_RESPONSE' || r.type === 'GENERIC')) orphanActivity = true;
        } else {
          const p = r?.payload;
          if (r.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'UserMessage') {
            const content = Array.isArray(p.item.content) ? p.item.content.map((c: any) => typeof c?.text === 'string' ? c.text : '').join('\n') : typeof p.item.content === 'string' ? p.item.content : '';
            if (codexRequest(content)) { sawPrompt = true; lastTurnBoundaryOffset = lineStartOffset; }
          } else if (r.type === 'event_msg' && p?.type === 'user_message' && typeof p.message === 'string' && codexRequest(p.message)) {
            sawPrompt = true; lastTurnBoundaryOffset = lineStartOffset;
          } else if (!sawPrompt && r.type === 'event_msg' && ((p?.type === 'item_completed' && p.item?.type !== 'UserMessage') || p?.type === 'agent_message')) {
            orphanActivity = true;
          }
        }
      };

      for await (const chunk of stream as AsyncIterable<Buffer>) {
        const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
        let lineStart = 0;
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 0x0a) {
            const lineBytes = buf.subarray(lineStart, i);
            const lineOffset = cursor;
            cursor += (i - lineStart) + 1;
            lineStart = i + 1;
            if (partialSkip) { partialSkip = false; lastTurnBoundaryOffset = cursor; continue; }
            const text = (lineBytes.length && lineBytes[lineBytes.length - 1] === 0x0d ? lineBytes.subarray(0, lineBytes.length - 1) : lineBytes).toString('utf8');
            if (text) {
              inspectLine(text, lineOffset);
              reader.push(text);
            }
          }
        }
        leftover = buf.subarray(lineStart);
      }
      return { reader, cursor, lastTurnBoundaryOffset, leftover, orphanActivity };
    };

    let startOffset = sameFile ? Math.max(floorOffset, input.byteOffset ?? 0) : floorOffset;
    let reset = !sameFile;
    let pass = await runPass(startOffset, reset);
    // If a previously settled turn was resumed asynchronously (e.g. Antigravity subagent/background wakeup),
    // re-read from `floorOffset` so those appended steps rejoin their original turn instead of being dropped.
    if (!reset && startOffset > floorOffset && pass.orphanActivity) {
      startOffset = floorOffset;
      reset = true;
      pass = await runPass(startOffset, true);
    }
    const truncated = reset && floorOffset > 0;
    // Note: if leftover has an incomplete trailing line without '\n' (concurrent writer mid-flush),
    // we deliberately leave `cursor` before `leftover` so the complete line is read on the next tick!
    const rawTurns = pass.reader.finish().map(t => sanitizeExternalTurn(t, input.scope));
    const lastTurn = rawTurns.at(-1);
    const settled = !pass.leftover.length && (!lastTurn || lastTurn.state === 'completed' || lastTurn.state === 'stopped' || lastTurn.state === 'failed');
    const safeByteOffset = settled ? pass.cursor : pass.lastTurnBoundaryOffset;
    return { unchanged: false, reset, inode, safeByteOffset, eofByteOffset: pass.cursor, turns: rawTurns, truncated };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}
