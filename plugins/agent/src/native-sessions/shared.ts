import fs, { constants } from 'node:fs';
import path from 'node:path';
import type { ExternalSessionSummary, ExternalTool, ExternalTurn } from '../external-session.js';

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

const quote = (value: string) => process.platform === 'win32' ? '"' + value.replace(/"/g, '""') + '"' : "'" + value.replace(/'/g, "'\\''") + "'";
export const resumeCommand = (producer: NativeProducer, root: string, sessionId: string) =>
  producer === 'antigravity' || producer === 'workbuddy'
    ? ''
    : (process.platform === 'win32' ? 'cd /d ' : 'cd ') + quote(root) + ' && '
      + (producer === 'claude-code' ? 'claude --resume ' : producer === 'codex' ? 'codex resume ' : 'opencode -s ') + sessionId;
export const cut = (text: string, max: number) => text.length <= max ? text : text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
export const realpath = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const sameFolder = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

// Up to `max` bytes from the start or the end of a file, as whole lines.
export function readLines(file: string, from: 'head' | 'tail', max: number) {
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
export function parse(line: string): any { try { return JSON.parse(line); } catch { return null; } }

export function toolDetail(input: any, max: number) {
  if (!input || typeof input !== 'object') return '';
  for (const key of ['CommandLine', 'command', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'file_path', 'notebook_path', 'path', 'DirectoryPath', 'SearchPath', 'Query', 'query', 'pattern', 'Url', 'url', 'intention', 'operation', 'description', 'toolSummary', 'Role', 'Prompt', 'prompt', 'focus']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return cut(value.trim(), max);
  }
  return cut(JSON.stringify(input), max);
}
export function toolPaths(input: any) {
  return ['file_path', 'notebook_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath'].map(key => input?.[key]).filter((v): v is string => typeof v === 'string' && v.length < 4096).slice(0, 32);
}
export function resultText(content: unknown, max: number): string {
  if (typeof content === 'string') return cut(content, max);
  if (Array.isArray(content)) return cut(content.map(b => typeof b === 'string' ? b : b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '').filter(Boolean).join('\n'), max);
  return '';
}

export interface Builder { truncated: boolean; turns: ExternalTurn[]; texts: Map<ExternalTurn, Array<{ at: string; text: string; afterTool: boolean }>>; omittedChars: number; ended: Set<ExternalTurn> }
export function newBuilder(): Builder { return { truncated: false, turns: [], texts: new Map(), omittedChars: 0, ended: new Set() }; }
export function startTurn(b: Builder, id: string, at: string, prompt: string) {
  const turn: ExternalTurn = { id, at, state: 'unknown', prompt: cut(prompt, nativeSessionLimits.maxTextChars), reply: '', messages: [], tools: [], results: [], omittedTools: 0, omittedChars: prompt.length > nativeSessionLimits.maxTextChars ? 1 : 0 };
  b.turns.push(turn); b.texts.set(turn, []);
  if (b.turns.length > nativeSessionLimits.maxTurns) {
    b.truncated = true;
    const dropped = b.turns.shift()!;
    b.texts.delete(dropped);
    b.ended.delete(dropped);
  }
  return turn;
}
export function addText(b: Builder, turn: ExternalTurn, at: string, text: string) {
  if (!text.trim()) return;
  turn.endedAt = at;
  b.texts.get(turn)!.push({ at, text, afterTool: false });
}
export function addTool(turn: ExternalTurn, tool: ExternalTool, b: Builder) {
  turn.endedAt = tool.at;
  b.ended.delete(turn);
  for (const t of b.texts.get(turn)!) t.afterTool = true;
  if (turn.tools.length >= nativeSessionLimits.maxTools) { turn.omittedTools++; return; }
  turn.tools.push(tool);
}
// The words after the last tool are the answer; earlier words are what the Agent said on the way.
export function finish(b: Builder, lastWrite: number, now: number, inferState = true): ExternalTurn[] {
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

// The parser and the incremental cursor inspect the same decoded record.
export interface TurnReader {
  readonly truncated: boolean;
  boundary(record: any): 'prompt' | 'activity' | 'reset' | undefined;
  push(record: any): void;
  finish(): ExternalTurn[];
}

export function readAll(reader: TurnReader, lines: string[]) {
  for (const line of lines) reader.push(parse(line));
  return { turns: reader.finish(), truncated: reader.truncated };
}

export interface Found { producer: NativeProducer; sessionId: string; file: string; summary: NativeSessionSummary }
// Each file is read once per change and kept with the folder its session ran in. Whether it
// belongs to the project being listed is decided on every listing: Codex keeps every folder's
// sessions in one place, and a summary kept without its folder was shown in every project.
// A summary is made only once a project in that folder asks for it.
export type Summary = Omit<NativeSessionSummary, 'open' | 'observedAt' | 'state'> & { unfinished: boolean };
export const cache = new Map<string, { key: string; folder: string | null; folders?: string[]; value?: Summary | null }>();
export const titleOf = (...candidates: Array<string | null | undefined>) => cut((candidates.find(c => c && c.trim()) ?? 'Untitled session').replace(/\s+/g, ' ').trim(), 200);

export function addSession(found: Found[], now: number, file: string, value: Summary | null, open: NativeSessionSummary['open'], forceActive = false) {
  if (!value) return;
  const { unfinished, ...rest } = value;
  const active = forceActive || (unfinished && now - Date.parse(value.lastAt) < nativeSessionLimits.activeMs);
  found.push({ producer: value.producer, sessionId: value.sessionId, file, summary: { ...rest, observedAt: new Date(now).toISOString(), open, state: active ? 'running' : 'completed' } });
}
