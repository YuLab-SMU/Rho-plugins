import fs from 'node:fs';
import path from 'node:path';
import { externalSessionId, type ExternalTool, type ExternalTurn } from '../external-session.js';
import {
  nativeSessionLimits, type NativeSessionSummary, cut, realpath, sameFolder, readLines, parse, newBuilder,
  startTurn, addText, addTool, finish, type TurnReader, readAll, type Found, titleOf
} from './shared.js';
import { redactSecrets, confineProjectPath } from './scope.js';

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

export function workbuddyReader(lastWrite: number, now: number, root: string, sessionId: string): TurnReader {
  const b = newBuilder(), pending = new Map<string, { tool: ExternalTool; file?: string }>();
  let turn: ExternalTurn | undefined, invalid = false;
  return {
    get truncated() { return b.truncated; },
    boundary(r) {
      if (r.type === 'resend-fork-notice') return 'reset';
      if (workbuddyPrompt(r) !== null) return 'prompt';
      if (r.type === 'message' || r.type === 'acp-terminal-state') return 'activity';
    },
    push(r) {
      if (invalid) return;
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
    const { turns, truncated } = readAll(workbuddyReader(st.mtimeMs, now, root, sessionId), lines);
    if (!turns.length) return null;
    const last = turns.at(-1)!;
    const summary: NativeSessionSummary = {
      id: externalSessionId('workbuddy', sessionId), producer: 'workbuddy', sessionId,
      title: titleOf(turns[0]!.prompt), where: 'WorkBuddy', resume: '', inputOwner: 'external', open: null,
      lastAt: st.mtime.toISOString(), observedAt: new Date(now).toISOString(), state: last.state,
      turns: turns.length, sourceCursor: st.size, omittedTurns: head.truncated || truncated ? 1 : 0, bytes: st.size,
    };
    kept = { key, summary };
    workbuddyCache.set(file, kept);
    if (workbuddyCache.size > nativeSessionLimits.maxScanFiles) workbuddyCache.delete(workbuddyCache.keys().next().value!);
  }
  const state = kept.summary.state === 'running' && now - st.mtimeMs >= nativeSessionLimits.activeMs ? 'unknown' : kept.summary.state;
  return { producer: 'workbuddy', sessionId, file, summary: { ...kept.summary, state, observedAt: new Date(now).toISOString() } };
}

export function discoverWorkbuddy(homeDir: string, root: string, now: number) {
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
