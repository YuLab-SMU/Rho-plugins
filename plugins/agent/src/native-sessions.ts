import fs, { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { ExternalTurn } from './external-session.js';
import {
  nativeSessionLimits, type NativeProducer, type NativeSessionSources, type NativeSessionListOptions,
  type NativeSessionSummary, realpath, parse, type TurnReader, type Found
} from './native-sessions/shared.js';
import { type AllowedRoots, sanitizeExternalTurn } from './native-sessions/scope.js';
import { claudeReader, discoverClaude } from './native-sessions/claude.js';
import { codexReader, discoverCodex } from './native-sessions/codex.js';
import { antigravityReader, discoverAntigravity } from './native-sessions/antigravity.js';
import { workbuddyReader, discoverWorkbuddy } from './native-sessions/workbuddy.js';
import { decodeOpenCodeSqliteFile, readOpenCodeTurns, discoverOpenCode } from './native-sessions/opencode.js';

export { isNativeProducer, nativeSessionLimits, type NativeProducer, type NativeSessionListOptions,
  type NativeSessionSources, type NativeSessionSummary } from './native-sessions/shared.js';
export { confineProjectPath, redactSecrets, sanitizeExternalTurn, type AllowedRoots } from './native-sessions/scope.js';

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

// A file read as a stream into `reader`, so a long session neither holds the service nor its
// memory; only the last `max` bytes of a larger file.
async function streamInto(file: string, max: number, reader: TurnReader) {
  const size = fs.statSync(file).size, start = Math.max(0, size - max);
  const input = fs.createReadStream(file, { fd: fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW), start, autoClose: true });
  let skip = start > 0;
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (skip) { skip = false; continue; }
    if (line) reader.push(parse(line));
  }
  return { turns: reader.finish(), truncated: start > 0 || reader.truncated };
}

function readerFor(producer: NativeProducer, lastWrite: number, now: number, root: string, file: string): TurnReader {
  if (producer === 'workbuddy') return workbuddyReader(lastWrite, now, realpath(root), path.basename(file, '.jsonl'));
  if (producer === 'claude-code') return claudeReader(lastWrite, now);
  if (producer === 'codex') return codexReader(lastWrite, now);
  return antigravityReader(lastWrite, now);
}

function find(root: string, sources: Required<NativeSessionSources>, options: NativeSessionListOptions = {}) {
  const includeSubagents = Boolean(options.includeSubagents);
  root = realpath(root);
  const now = Date.now(), found: Found[] = []; let omitted = 0;
  for (const result of [
    discoverClaude(sources.claudeConfigDir, root, now),
    discoverCodex(sources.codexHome, root, now, includeSubagents),
    discoverAntigravity(sources.antigravityDir, root, now),
    discoverWorkbuddy(sources.workbuddyDir, root, now),
    discoverOpenCode(sources.opencodeDataDir, root, now),
  ]) {
    found.push(...result.found);
    omitted += result.omitted;
  }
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
      let cursor = startOffset;
      let chunkOffset = startOffset;
      let partialSkip = reset && startOffset > 0;
      let lastTurnBoundaryOffset = startOffset;
      let sawPrompt = false;
      let orphanActivity = false;
      // Scan only new bytes. A single image record can span hundreds of chunks.
      // Join it once at LF so split UTF-8 sequences and byte offsets stay intact.
      const fragments: Buffer[] = [];
      if (startOffset >= size) return { reader, cursor, lastTurnBoundaryOffset, orphanActivity };
      const stream = fs.createReadStream('', { fd, start: startOffset, end: size - 1, autoClose: false });
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        let start = 0;
        for (let lf = chunk.indexOf(10); lf !== -1; lf = chunk.indexOf(10, start)) {
          const tail = chunk.subarray(start, lf);
          const lineOffset = cursor;
          cursor = chunkOffset + lf + 1;
          start = lf + 1;
          if (partialSkip) { partialSkip = false; lastTurnBoundaryOffset = cursor; continue; }
          const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
          fragments.length = 0;
          const record = parse(line.toString('utf8', 0, line.at(-1) === 13 ? line.length - 1 : line.length));
          if (!record) continue;
          const boundary = reader.boundary(record);
          if (boundary === 'prompt') {
            sawPrompt = true;
            lastTurnBoundaryOffset = lineOffset;
          } else if (boundary === 'reset' || (!sawPrompt && boundary === 'activity')) {
            orphanActivity = true;
          }
          reader.push(record);
        }
        if (!partialSkip && start < chunk.length) fragments.push(chunk.subarray(start));
        chunkOffset += chunk.length;
      }
      return { reader, cursor, lastTurnBoundaryOffset, orphanActivity };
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
    const truncated = (reset && floorOffset > 0) || pass.reader.truncated;
    // cursor stops at the last LF. A partial next record must neither consume
    // that record nor replay the preceding completed turn on the next read.
    const rawTurns = pass.reader.finish().map(t => sanitizeExternalTurn(t, input.scope));
    const lastTurn = rawTurns.at(-1);
    const settled = !lastTurn || lastTurn.state === 'completed' || lastTurn.state === 'stopped' || lastTurn.state === 'failed';
    const safeByteOffset = settled ? pass.cursor : pass.lastTurnBoundaryOffset;
    return { unchanged: false, reset, inode, safeByteOffset, eofByteOffset: pass.cursor, turns: rawTurns, truncated };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}
