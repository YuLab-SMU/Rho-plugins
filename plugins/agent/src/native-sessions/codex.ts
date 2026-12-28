import fs from 'node:fs';
import path from 'node:path';
import { externalSessionId, type ExternalTool, type ExternalTurn } from '../external-session.js';
import {
  nativeSessionLimits, resumeCommand, cut, realpath, readLines, parse, toolDetail, resultText, newBuilder,
  startTurn, addText, addTool, finish, type TurnReader, readAll, type Found, type Summary, cache, titleOf,
  addSession
} from './shared.js';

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
export function codexReader(lastWrite: number, now: number): TurnReader {
  const b = newBuilder(), calls = new Map<string, ExternalTool>();
  let current: ExternalTurn | null = null, modern = false;
  const text = (content: any) => Array.isArray(content) ? content.map((c: any) => typeof c?.text === 'string' ? c.text : '').join('\n') : typeof content === 'string' ? content : '';
  return {
    get truncated() { return b.truncated; },
    boundary(r) {
      const p = r.payload;
      if (r.type !== 'event_msg') return;
      if (p?.type === 'item_completed') {
        if (p.item?.type !== 'UserMessage') return 'activity';
        if (codexRequest(text(p.item.content))) return 'prompt';
      }
      if (p?.type === 'user_message' && typeof p.message === 'string' && codexRequest(p.message)) return 'prompt';
      if (p?.type === 'agent_message') return 'activity';
    },
    finish: () => finish(b, lastWrite, now),
    push(r) {
      const p = r?.payload;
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
    },
  };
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
    const first = codexTurns(head.lines, stat.mtimeMs, Date.now());
    const { turns, truncated } = head.truncated ? codexTurns(tail.lines, stat.mtimeMs, Date.now()) : first;
    let unfinished = false;
    for (let i = tail.lines.length - 1; i >= 0; i--) {
      const q = parse(tail.lines[i]!)?.payload;
      if (q?.type === 'task_complete' || q?.type === 'turn_aborted') break;
      if (q?.type === 'task_started') { unfinished = true; break; }
    }
    if (first.turns.length || turns.length) value = {
      id: externalSessionId('codex', p.id), producer: 'codex', sessionId: p.id, title: titleOf(first.turns[0]?.prompt, turns[0]?.prompt),
      lastAt: new Date(stat.mtimeMs).toISOString(), turns: turns.length, sourceCursor: stat.size, omittedTurns: head.truncated || truncated ? 1 : 0,
      where: codexWhere(p.originator), resume: resumeCommand('codex', root, p.id), bytes: stat.size, unfinished,
      ...(subInfo ?? {}),
    };
  }
  kept.value = value;
  return value && value.subagent && !includeSubagents ? null : value;
}

export function discoverCodex(dir: string, root: string, now: number, includeSubagents: boolean) {
  const found: Found[] = [];
  let omitted = 0;
  let scanned = 0;
  for (const file of codexFiles(dir)) {
    if (++scanned > nativeSessionLimits.maxScanFiles) { omitted++; break; }
    try { const value = codexSummary(file, root, includeSubagents); addSession(found, now, file, value, value && codexOpen(dir, value.sessionId) ? { where: 'Codex' } : null); }
    catch { omitted++; }
  }
  return { found, omitted };
}
