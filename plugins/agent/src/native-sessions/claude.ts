import fs from 'node:fs';
import path from 'node:path';
import { externalSessionId, type ExternalTool, type ExternalTurn } from '../external-session.js';
import {
  nativeSessionLimits, resumeCommand, realpath, readLines, parse, toolDetail, toolPaths, resultText,
  newBuilder, startTurn, addText, addTool, finish, type TurnReader, readAll, type Found, cache, titleOf,
  addSession
} from './shared.js';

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

function claudeTurns(lines: string[], lastWrite: number, now: number) { return readAll(claudeReader(lastWrite, now), lines); }
export function claudeReader(lastWrite: number, now: number): TurnReader {
  const b = newBuilder(), tools = new Map<string, ExternalTool>();
  let current: ExternalTurn | null = null;
  return {
    get truncated() { return b.truncated; },
    boundary(r) {
      if (r.isSidechain) return;
      if (claudePrompt(r) !== null) return 'prompt';
      if (r.type === 'assistant') return 'activity';
    },
    finish: () => finish(b, lastWrite, now),
    push(r) {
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
    },
  };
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
  const { turns, truncated } = claudeTurns(tail.lines, stat.mtimeMs, Date.now());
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
    lastAt: new Date(stat.mtimeMs).toISOString(), turns: turns.length, sourceCursor: stat.size, omittedTurns: tail.truncated || truncated ? 1 : 0,
    where: claudeWhere[entrypoint] ?? (entrypoint || 'Claude Code'), resume: resumeCommand('claude-code', folder, sessionId), bytes: stat.size,
    unfinished
  };
  cache.set(file, { key, folder, value });
  if (cache.size > 4096) cache.delete(cache.keys().next().value!);
  return folder === root ? value : null;
}

export function discoverClaude(configDir: string, root: string, now: number) {
  const found: Found[] = [];
  let omitted = 0;
  const live = claudeLive(configDir);
  for (const dir of claudeFolders(configDir, root)) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter(n => /^[0-9a-f-]{36}\.jsonl$/i.test(n)); } catch { continue; }
    if (names.length > nativeSessionLimits.maxScanFiles) { omitted += names.length - nativeSessionLimits.maxScanFiles; names = names.slice(0, nativeSessionLimits.maxScanFiles); }
    for (const name of names) {
      const file = path.join(dir, name);
      try { const value = claudeSummary(file, root); const holder = value && live.get(value.sessionId); addSession(found, now, file, value, holder ? { where: holder.where, pid: holder.pid, ...(holder.since ? { since: holder.since } : {}) } : null); }
      catch { omitted++; }
    }
  }
  return { found, omitted };
}
