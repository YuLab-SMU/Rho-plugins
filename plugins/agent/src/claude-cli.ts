import type { ChildProcess } from 'node:child_process';
import { JsonLines, type JsonFrame } from './json-lines.js';
import { diagnosticTail } from './acp-stream.js';
import type { AgentConversation, AgentTurn, AgentCompletion, AgentProcessLimits, AgentMcpServer, ConversationResult } from './conversation.js';
import { visibleError } from './conversation.js';
import { ownGroup, signalGroup, spawnProgram } from './process-group.js';

/** Compatibility entry for conversations originally created with Claude CLI. */
export class ClaudeCliConversation implements AgentConversation {
  private child: ChildProcess | null = null;
  private ended: Promise<void> = Promise.resolve();
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(private options: { cwd: string; binary: string; sessionId: string; confirmed: boolean; projectName: string; mcpServers: AgentMcpServer[]; limits: AgentProcessLimits; instructions?: string }) {}
  get connected() { return false; }
  get pid() { return this.child?.pid ?? null; }
  async run(turn: AgentTurn): Promise<AgentCompletion> {
    const o = this.options, now = () => new Date().toISOString();
    let result: ConversationResult | null = null, problem: string | null = null, stopped = false;
    const lines = new JsonLines(o.limits);
    if (turn.signal.aborted) return { state: 'stopped', exit: null, result: null, problem: null };
    const mcp = JSON.stringify({ mcpServers: Object.fromEntries(o.mcpServers.map(s => [s.name, { command: s.command, args: s.args, env: Object.fromEntries(s.env.map(x => [x.name, x.value])) }])) });
    const defaultRhoTools = [
      'rho_index', 'rho_resolve', 'rho_call', 'rho_read',
      ...(process.env.RHO_DISABLE_WORK_GRAPH === '1' ? [] : ['rho_graph_read']),
      ...(process.env.RHO_DISABLE_VISUAL_LENS === '1' ? [] : ['rho_visual_read']),
      ...(process.env.RHO_DISABLE_KERNEL_TOOL === '1' ? [] : ['rho_kernel_run']),
    ];
    const args = ['-p', '--output-format', 'stream-json', '--verbose', ...(o.confirmed ? ['--resume', o.sessionId] : ['--session-id', o.sessionId]),
      '--mcp-config', mcp, '--allowedTools', ...defaultRhoTools.map(name => 'mcp__rho__' + name),
      ...(o.limits.maxAgentTurns !== undefined ? ['--max-turns', String(o.limits.maxAgentTurns)] : []),
      '--append-system-prompt', `You were started from Rho by the person working in the Rho project "${o.projectName}". They read your replies in Rho's Agent panel, next to the project's files, documents, tables, figures and runs. Use your native tools normally, with their existing permissions. Choose Core managed execution only when a task needs its execution continuity or retained operation record. For shared workspace state, rho_index finds operations, rho_resolve gives their contracts, rho_call calls one and rho_read reads a large result. Preserve shared unsaved documents through their document operations. Keep results in this project and say what you changed or ran. External activity observations do not establish managed execution or scientific validity.` + (o.instructions ? '\n\n' + o.instructions : '')];
    const child = spawnProgram(o.binary, args, { cwd: o.cwd, ...ownGroup, stdio: ['pipe', 'pipe', 'pipe'], env: { ENABLE_TOOL_SEARCH: 'auto', ...process.env } });
    this.child = child;
    const ended = new Promise<{ code: number | null; signal: string | null; error?: Error }>(resolve => {
      child.once('error', error => resolve({ code: null, signal: null, error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    this.ended = ended.then(() => {});
    turn.event({ type: 'started', pid: child.pid ?? null });
    const stop = () => { stopped = true; this.stop(); };
    turn.signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {}); child.stdin.end(turn.text);
    let bytes = 0, lost = false, diagnostic: Buffer = Buffer.alloc(0);
    child.stderr.on('data', (chunk: Buffer) => { diagnostic = diagnosticTail(diagnostic, chunk, o.limits.maxStderrBytes); });
    const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null;
    const word = (v: unknown) => typeof v === 'string' && v && Buffer.byteLength(v) <= 1024 ? v : null;
    const recordLine = async ({ value: record, outline, bytes, envelopeOnly }: JsonFrame) => {
      if (result || lost) return;
      const sid = outline.string('session_id');
      if (outline.has('session_id') && sid !== o.sessionId) {
        lost = true;
        problem = 'Claude Code reported another session. The original conversation was kept.';
        turn.event({ type: 'limit', reason: 'identity' }); stop(); return;
      }
      if (!record) {
        const type = outline.string('type');
        if (sid && (type === 'assistant' || type === 'user')) {
          turn.event({ type: 'omission', kind: type === 'assistant' ? 'answer' : 'tool', bytes });
          if (!envelopeOnly) for (let i = 0; i < 4; i++) {
            const path = 'message.content.' + i + '.';
            const kind = outline.string(path + 'type');
            if (type === 'user' && kind === 'tool_result') {
              const id = outline.string(path + 'tool_use_id'), failed = outline.bool(path + 'is_error');
              if (id) turn.event({ type: 'step', updateOnly: true, step: { kind: 'tool', id, at: now(),
                outcome: failed === undefined ? 'unknown' : failed ? 'rejected' : 'returned' } });
            } else if (type === 'assistant' && kind === 'tool_use') {
              const id = outline.string(path + 'id'), tool = outline.string(path + 'name');
              if (id && tool) turn.event({ type: 'step', step: { kind: 'tool', id, tool, at: now(), outcome: 'requested' } });
            }
          }
          return;
        }
        throw new Error('Claude Code exceeded maxLineBytes in a control record.');
      }
      if (record?.type === 'system' && record.subtype === 'init') {
        await turn.session({ nativeSessionId: o.sessionId }).catch(() => { lost = true; problem = 'The native session confirmation could not be kept.'; stop(); });
        if (word(record.model)) turn.event({ type: 'model', model: record.model });
      }
      if (record?.type === 'system' && record.subtype === 'api_retry') turn.event({ type: 'retry', retry: { attempt: number(record.attempt), of: number(record.max_retries), status: number(record.error_status), at: now() } });
      const content: any[] = Array.isArray(record?.message?.content) ? record.message.content : [];
      if (record?.type === 'assistant') {
        if (record.is_api_error_message || record.message?.model === '<synthetic>') {
          for (const b of content) if (b?.type === 'text') turn.event({ type: 'step', step: { kind: 'error', at: now(), text: visibleError(new Error(String(b.text))) } });
          return;
        }
        turn.event({ type: 'retry', retry: null });
        for (const b of content) {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) turn.event({ type: 'step', step: { kind: 'text', at: now(), text: b.text } });
          if (b?.type === 'tool_use' && (!word(b.id) || !word(b.name))) { turn.event({ type: 'omission', kind: 'tool' }); continue; }
          if (b?.type === 'tool_use') turn.event({ type: 'step', step: { kind: 'tool', at: now(), id: String(b.id), tool: String(b.name), ...(b.name === 'mcp__rho__rho_call' && word(b.input?.operation) ? { operation: b.input.operation } : b.name === 'mcp__rho__rho_kernel_run' ? { operation: 'kernel.run' } : {}), outcome: 'requested' } });
        }
      }
      if (record?.type === 'user') for (const b of content) if (b?.type === 'tool_result' && !word(b.tool_use_id)) turn.event({ type: 'omission', kind: 'tool' }); else if (b?.type === 'tool_result') turn.event({ type: 'step', updateOnly: true, step: { kind: 'tool', at: now(), id: b.tool_use_id, outcome: b.is_error ? 'rejected' : 'returned' } });
      if (record?.type === 'result') result = { isError: record.is_error === true, kind: word(record.subtype), reason: word(record.terminal_reason), steps: number(record.num_turns), durationMs: number(record.duration_ms), costUsd: number(record.total_cost_usd), message: record.is_error ? visibleError(new Error(String(record.result ?? ''))) : null };
    };
    let partialTimer: NodeJS.Timeout | undefined;
    try {
      for await (const chunk of child.stdout) {
        clearTimeout(partialTimer);
        for (const frame of lines.push(chunk, n => {
          if (o.limits.maxOutputBytes == null || stopped || result) return;
          bytes += n;
          if (bytes > o.limits.maxOutputBytes) {
            lost = true; problem = 'Claude Code exceeded maxOutputBytes (' + o.limits.maxOutputBytes + ' bytes).';
            turn.event({ type: 'limit', reason: 'output-limit' }); stop();
          }
        })) await recordLine(frame);
        if (lines.partial) {
          partialTimer = setTimeout(() => child.stdout.destroy(new Error('Incomplete CLI record.')), lines.limits.partialFrameIdleMs);
          partialTimer.unref();
        }
      }
      for (const frame of lines.finish()) await recordLine(frame);
    } catch {
      if (!result && !lost) {
        lost = true; problem = 'Claude Code sent an invalid or oversized record. The outcome is unknown.';
        turn.event({ type: 'limit', reason: 'line-limit' }); stop();
      }
    } finally { clearTimeout(partialTimer); }
    const end = await ended;
    turn.signal.removeEventListener('abort', stop); if (this.stopTimer) clearTimeout(this.stopTimer);
    // Assignments occur in stream callbacks rather than this control-flow branch.
    const final = result as ConversationResult | null;
    return { state: final ? final.isError ? 'failed' : 'completed' : lost || !stopped && !end.error ? 'unknown' : stopped ? 'stopped' : 'failed', result: final,
      exit: { code: end.code, signal: end.signal }, problem: problem ?? (!final && !stopped ? end.error ? visibleError(end.error) : `Claude Code ended (${end.signal ?? 'exit ' + end.code}) without finishing this message.` : null) };
  }
  private stop() {
    const child = this.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    // Windows reuses a process id soon, so a client that has ended is not signalled there.
    const signal = (name: 'SIGTERM' | 'SIGKILL') => { if (!(process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null))) void signalGroup(child.pid!, name); };
    signal('SIGTERM'); if (!this.stopTimer) { this.stopTimer = setTimeout(() => signal('SIGKILL'), this.options.limits.stopGraceMs); this.stopTimer.unref(); }
  }
  async close() { this.stop(); await this.ended; if (this.stopTimer) clearTimeout(this.stopTimer); }
}
