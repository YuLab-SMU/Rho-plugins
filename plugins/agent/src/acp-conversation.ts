import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { acpStream, diagnosticTail, localResponseLoss, frameLimit, type Transport } from './acp-stream.js';
import { JsonLines, type JsonFrame } from './json-lines.js';
import { randomUUID } from 'node:crypto';
import * as acp from '@agentclientprotocol/sdk';
import type { AgentConversation, AgentTurn, AgentCompletion, AgentProcessLimits, AgentMcpServer, AgentSessionIdentity, AgentToolKind } from './conversation.js';
import { visibleError, commandOutput } from './conversation.js';
import { SessionObserver, configOptions, type SessionObservation, type ObservationOrigin, type sessionObservationLimits } from './session-observation.js';
import { stopAcpProcess } from './acp-process.js';
import { missingClient, type AcpAgent } from './acp-command.js';
import { ownGroup, spawnProgram } from './process-group.js';

const bounded = (s: string, limit: number) => s.length <= limit ? s
  : Buffer.from(s.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')).toString() + '…';
const toolKinds: AgentToolKind[] = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'];
// A step keeps the meaning of what the Agent is doing, not a transcript of it.
// One bounded line is enough to identify a command, path, pattern or query.
function stepText(value: unknown, max = 512) {
  if (typeof value !== 'string') return undefined;
  const line = value.trimStart().split(/\r?\n/, 1)[0]?.trimEnd();
  if (!line) return undefined;
  return bounded(line, max);
}
// A command is kept whole, up to this many characters, so a person can read and run exactly what
// ran; a path, pattern or address keeps its first line.
export const commandDetailLimit = 8192;
function toolDetail(input: Record<string, unknown> | undefined) {
  const command = input?.command;
  if (typeof command === 'string' && command.trim()) {
    const whole = command.replace(/\r\n/g, '\n').trim();
    return bounded(whole, commandDetailLimit);
  }
  for (const key of ['file_path', 'notebook_path', 'path', 'pattern', 'query', 'url', 'description']) {
    const value = stepText(input?.[key]);
    if (value) return value;
  }
  return undefined;
}

export interface AcpConversationOptions {
  cwd: string; mcpServers: AgentMcpServer[]; limits: AgentProcessLimits;
  sessionId?: string;
  // Start as a copy of this existing session of the Agent (ACP session/fork) instead of an empty
  // one. The original session is only read; the copy gets its own identity.
  forkFrom?: string;
  // Trusted embedding configuration, never supplied by a model or a prompt.
  command: { file: string; args: string[] }; env?: NodeJS.ProcessEnv;
  model?: string; sessionMeta?: acp.NewSessionRequest['_meta'];
  // What the embedding application tells the Agent about this session. Sent via the
  // non-standard ACP `systemPrompt` append extension ONLY when `supportsSessionSystemPrompt`
  // is true (first-party Claude/Codex adapters) or the Agent advertises `systemPrompt` in its
  // `initialize` capabilities; strict ACP v1 agents receive the instructions once as a
  // fenced context block prepended to the first prompt turn. Trusted embedding configuration.
  instructions?: string;
  // Explicit opt-in for the non-standard `NewSessionRequest.systemPrompt` extension.
  // First-party Claude/Codex adapters set this true; generic ACP v1 agents default to false.
  supportsSessionSystemPrompt?: boolean;
  // The person's choices among the settings the Agent offers (model, effort, mode…), by
  // ACP setting id. Applied once the session exists and before any message is sent; a
  // setting or value the Agent does not offer fails the message instead of being dropped.
  config?: Record<string, string | boolean>;
  // Settings the embedding application prefers for a new session, by ACP setting id. Each
  // applies only when the person chose nothing for it in `config`, the Agent offers its value
  // and the session opened with a value it replaces, so a choice made in the Agent's own
  // settings stays. A loaded session keeps what it had.
  preferred?: Record<string, { value: string | boolean; replaces: Array<string | boolean>; fallback?: string | boolean }>;
  observation?: SessionObservation; observe?: (observation: SessionObservation) => void;
  observationLimits?: Partial<typeof sessionObservationLimits>;
  // The person's installed client the selected adapter starts; a missing one fails the
  // message before the adapter starts, with a reason that names the client.
  client?: AcpAgent;
}

// Whether a setting the Agent offers accepts this value.
const offers = (option: acp.SessionConfigOption, value: string | boolean) => option.type === 'boolean' ? typeof value === 'boolean'
  : typeof value === 'string' && option.options.some(entry => 'group' in entry ? entry.options.some(v => v.value === value) : entry.value === value);
/** One selected ACP connection, independent of views and prompt turns. */
export class AcpConversation implements AgentConversation {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: acp.ClientConnection | null = null;
  private transport?: Transport;
  private childEnded: Promise<void> = Promise.resolve();
  private exit: AgentCompletion['exit'] = null;
  private active: AgentTurn | null = null;
  private toolTitles = new Map<string,string>();
  private sessionId: string | undefined;
  private identity: AgentSessionIdentity | null = null;
  private canCloseSession = false;
  private canDeleteSession = false;
  private pendingPromptInstructions: string | undefined;
  private settings: acp.SessionConfigOption[] = [];
  private phase: 'setup' | 'prompt' | 'idle' = 'idle';
  private fault: string | null = null;
  private outputBytes = 0;
  private unavailable = false;
  private async restore<T>(request: Promise<T>) {
    try { return await request; }
    catch (error) {
      const e = error as { code?: number; message?: string; data?: { details?: string } };
      const detail = [e.message, e.data?.details].filter(v => typeof v === 'string').join(' ');
      this.unavailable = !localResponseLoss(error) && !this.fault && Number.isInteger(e.code) &&
        /\b(?:resource not found|session (?:[\w-]+ )?(?:not found|does not exist)|no such session|unknown session|session cwd (?:does not match|mismatch)|working directory does not match)\b/i.test(detail);
      throw error;
    }
  }
  private cancel?: () => void;
  private omitted({ outline, bytes, envelopeOnly }: JsonFrame, permission = false) {
    const sid = outline.string('params.sessionId');
    if (!sid || this.sessionId && sid !== this.sessionId) throw new Error('The Agent reported another session.');
    const update = outline.string('params.update.sessionUpdate');
    const tool = update === 'tool_call' || update === 'tool_call_update';
    const id = outline.string(tool ? 'params.update.toolCallId' : 'params.update.messageId');
    this.observer.missed(sid, this.observationOrigin);
    const status = outline.string('params.update.status');
    if (tool && id && !envelopeOnly) {
      const locations: Array<{ path: string }> = [];
      for (let i = 0; i < 4; i++) {
        const path = outline.string('params.update.locations.' + i + '.path');
        const diff = 'params.update.content.' + i;
        const other = outline.string(diff + '.type') === 'diff' && outline.string(diff + '.path');
        if (path) locations.push({ path });
        if (other) locations.push({ path: other });
      }
      const known = status === 'completed' || status === 'failed' || status === 'in_progress' || status === 'pending';
      this.observer.update({ sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: id,
        ...(known ? { status } : {}), ...(locations.length ? { locations } : {}) } }, this.observationOrigin, true);
    }
    if (!this.active || this.phase !== 'prompt') return;
    const kind = permission ? 'permission' : tool ? 'tool' : update === 'agent_message_chunk' ? 'answer' : 'observation';
    const preview = kind === 'answer' && !envelopeOnly ? outline.answer() : undefined;
    this.active.event({ type: 'omission', kind, id, bytes, ...(preview ? { partial: true } : {}) });
    if (preview) this.active.event({ type: 'step', append: true,
      step: { kind: 'text', at: new Date().toISOString(), id, text: preview.text, cut: true } });
    if (tool && id && !envelopeOnly) {
      const outcome = status === 'completed' ? 'returned' : status === 'failed' ? 'rejected'
        : status === 'pending' || status === 'in_progress' ? 'requested' : 'unknown';
      this.active.event({ type: 'step', updateOnly: update === 'tool_call_update', step: { kind: 'tool', at: new Date().toISOString(), id, outcome } });
    }
  }
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  private closing: Promise<void> | null = null;
  private observer: SessionObserver;
  private observationOrigin: ObservationOrigin = 'initial';
  constructor(private options: AcpConversationOptions) {
    new JsonLines(options.limits); // Reject invalid limits before spawning.
    const { maxOutputBytes, maxStderrBytes, maxPendingBytes, maxPendingRequests, maxWriteBytes, maxWriteMessages, maxTransportBytes } = options.limits;
    for (const n of [maxOutputBytes, maxStderrBytes, maxPendingBytes, maxPendingRequests, maxWriteBytes, maxWriteMessages, maxTransportBytes])
      if (n != null && (!Number.isSafeInteger(n) || n < 1)) throw new RangeError('ACP budgets must be positive safe integers.');
    this.sessionId = options.sessionId;
    this.observer = new SessionObserver(value => options.observe?.(value), options.observation, options.observationLimits,
      options.limits.maxObservationBytes, () => { this.fault = 'The Agent observation could not be recorded.'; void this.close(); });
    if (this.sessionId) this.observer.identity(this.sessionId);
  }
  get connected() { return !!this.connection && !this.connection.signal.aborted && !!this.identity && !this.closing; }
  get pid() { return this.child?.pid ?? null; }

  private observe(params: acp.SessionNotification) {
    if (this.sessionId && params.sessionId !== this.sessionId) {
      this.fault = 'The Agent reported another session; the original message was kept.';
      this.active?.event({ type: 'limit', reason: 'identity' }); void this.close(); return;
    }
    // Session observation outlives a prompt. Replayed history stays distinguishable
    // and never enters the current message's steps.
    this.observer.update(params, this.observationOrigin);
    if (this.phase !== 'prompt' || !this.active) return;
    const u = params.update, at = new Date().toISOString();
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      this.active.event({ type: 'step', append: true, step: { kind: 'text', at, id: u.messageId ?? undefined, text: u.content.text } });
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      const meta = u._meta?.claudeCode as Record<string, unknown> | undefined;
      const input = u.rawInput as Record<string, unknown> | undefined;
      const name = ('name' in u && typeof u.name === 'string' ? u.name : undefined) ?? (typeof meta?.toolName === 'string' ? meta.toolName : undefined);
      const toolName = name ?? u.title;
      if (toolName && this.toolTitles.size < 512) this.toolTitles.set(u.toolCallId,bounded(toolName, 1024));
      const operation = /^(mcp__rho__|mcp\.rho\.)rho_call$/.test(toolName ?? '') && typeof input?.operation === 'string'
        ? bounded(input.operation, 512)
        : /^(mcp__rho__|mcp\.rho\.)rho_kernel_run$/.test(toolName ?? '')
          ? 'kernel.run'
          : undefined;
      const title = stepText(u.title), detail = toolDetail(input);
      const purpose = typeof input?.command === 'string' ? stepText(input.description, 200) : undefined;
      const toolKind = 'kind' in u && toolKinds.includes(u.kind as AgentToolKind) ? u.kind as AgentToolKind : undefined;
      // A command's printed output and exit arrive on the terminal extension this client asks for.
      const terminal = u._meta as { terminal_output?: { data?: unknown }; terminal_exit?: { exit_code?: unknown } } | undefined;
      const printed = typeof terminal?.terminal_output?.data === 'string' ? commandOutput(terminal.terminal_output.data) : undefined;
      const exitCode = Number.isSafeInteger(terminal?.terminal_exit?.exit_code) ? terminal!.terminal_exit!.exit_code as number : undefined;
      this.active.event({ type: 'step', updateOnly: u.sessionUpdate === 'tool_call_update', step: { kind: 'tool', at, id: u.toolCallId,
        ...(name || u.title ? { tool: bounded((name ?? u.title)!, 512) } : {}), ...(operation ? { operation } : {}),
        ...(title ? { title } : {}), ...(toolKind ? { toolKind } : {}), ...(detail ? { detail, ...(detail.endsWith('…') ? { detailCut: true } : {}) } : {}), ...(purpose ? { purpose } : {}),
        ...(printed ? { output: printed } : {}), ...(exitCode !== undefined ? { exitCode } : {}),
        ...(u.status ? { outcome: u.status === 'completed' ? 'returned' : u.status === 'failed' ? 'rejected' : 'requested' } : {}) } });
    }
    // Thought chunks, other tool content and vendor diagnostics are not retained.
  }

  private async connect(turn: AgentTurn) {
    const o = this.options;
    const env = { ...process.env, ...o.env }, command = o.command;
    const missing = o.client ? missingClient(o.client, env) : null;
    if (missing) { this.fault = missing; throw new Error(missing); }
    const child = spawnProgram(command.file, command.args, { cwd: o.cwd, env, ...ownGroup, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child; this.exit = null;
    this.childEnded = new Promise(resolve => {
      child.once('error', error => { this.fault = visibleError(error, env); this.connection?.close(); resolve(); });
      child.once('close', (code, signal) => { this.exit = { code, signal }; this.connection?.close(); resolve(); });
    });
    child.stdin.on('error', () => {});
    turn.event({ type: 'started', pid: child.pid ?? null });
    let printed: Buffer = Buffer.alloc(0);
    child.stderr.on('data', (chunk: Buffer) => { printed = diagnosticTail(printed, chunk, o.limits.maxStderrBytes); });
    const stream = this.transport = acpStream(child.stdout, child.stdin, o.limits, {
      count: n => {
        if (this.phase !== 'prompt' || !this.active || o.limits.maxOutputBytes == null || this.outputBytes > o.limits.maxOutputBytes) return;
        this.outputBytes += n;
        if (this.outputBytes > o.limits.maxOutputBytes) {
          this.fault = 'The prompt exceeded maxOutputBytes (' + o.limits.maxOutputBytes + ' bytes).';
          this.active.event({ type: 'limit', reason: 'output-limit' });
          this.cancel?.();
        }
      },
      omitted: (frame, permission) => this.omitted(frame, permission),
      failure: reason => {
        this.fault ??= reason;
        this.active?.event({ type: 'limit', reason: 'line-limit' });
        void this.close();
      }
    });
    this.connection = acp.client({ name: 'rho-agent' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        try { this.observe(params); } catch (error) { this.fault = visibleError(error, env); void this.close(); }
      })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
        if (!this.active || this.phase !== 'prompt' || params.sessionId !== this.sessionId || this.active.signal.aborted || signal.aborted) return { outcome: { outcome: 'cancelled' as const } };
        const ids = params.options.map(x => x.optionId);
        if (!ids.length || ids.length > 8 || new Set(ids).size !== ids.length ||
            ids.some(id => !id || id.length > 512 || [...id].length > 256) || Buffer.byteLength(params.toolCall.toolCallId) > 1024) {
          this.active.event({ type: 'omission', kind: 'permission' });
          return { outcome: { outcome: 'cancelled' as const } };
        }
        const input = params.toolCall.rawInput as Record<string, unknown> | undefined;
        const details = [input?.command, input?.file_path, input?.path].find(x => typeof x === 'string') as string | undefined;
        const request = { id: randomUUID(), toolCallId: params.toolCall.toolCallId,
          title: bounded(params.toolCall.title ?? this.toolTitles.get(params.toolCall.toolCallId) ?? 'Agent tool', 1024),
          ...(details && details !== params.toolCall.title ? { details: bounded(details, 2048) } : {}),
          options: params.options.map(x => ({ id: x.optionId, name: bounded(x.name, 160), kind: x.kind })) };
        try {
          const option = await this.active.permission(request, signal);
          if (this.active?.signal.aborted || signal.aborted || !request.options.some(x => x.id === option)) return { outcome: { outcome: 'cancelled' as const } };
          return { outcome: { outcome: 'selected' as const, optionId: option! } };
        } catch { this.active?.event({ type: 'omission', kind: 'permission' }); return { outcome: { outcome: 'cancelled' as const } }; }
      }).connect(stream);
    const connection = this.connection;
    connection.signal.addEventListener('abort', () => this.observer.disconnected(), { once: true });
    const timer = setTimeout(() => { this.fault = 'The Agent did not establish a session within connectTimeoutMs.'; void this.close(); }, o.limits.connectTimeoutMs);
    timer.unref();
    try {
      const initialized = await connection.agent.request(acp.methods.agent.initialize, { protocolVersion: 1, clientInfo: { name: 'rho-agent', version: '0.4.13' }, clientCapabilities: { _meta: { terminal_output: true } } });
      if (initialized.protocolVersion !== 1) throw new Error('The selected Agent does not support ACP v1.');
      this.canCloseSession = initialized.agentCapabilities?.sessionCapabilities?.close != null;
      this.canDeleteSession = initialized.agentCapabilities?.sessionCapabilities?.delete != null;
      const caps: any = initialized.agentCapabilities;
      const sendSystemPrompt = Boolean(
        o.instructions && (
          o.supportsSessionSystemPrompt === true
          || Boolean(caps?.systemPrompt)
          || Boolean(caps?._meta?.systemPrompt)
          || Boolean(caps?.sessionCapabilities?.systemPrompt)
        )
      );
      this.pendingPromptInstructions = o.instructions && !sendSystemPrompt ? o.instructions : undefined;
      const params = { cwd: o.cwd, mcpServers: o.mcpServers, ...(o.sessionMeta ? { _meta: o.sessionMeta } : {}),
        ...(sendSystemPrompt ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: o.instructions! }] } } : {}) } as acp.NewSessionRequest;
      let model: string | undefined;
      this.observationOrigin = this.sessionId ? 'history' : 'initial';
      if (this.sessionId) {
        if (caps?.loadSession) {
          const loaded = await this.restore(connection.agent.request(acp.methods.agent.session.load, { ...params, sessionId: this.sessionId }));
          this.settings = (loaded as { configOptions?: acp.SessionConfigOption[] | null }).configOptions ?? [];
        } else if (caps?.sessionCapabilities?.resume) {
          // ACP session/resume (e.g. dsh): restore the persisted session on a fresh process. It composes
          // the request's MCP connections and validates only the workspace, so the non-standard
          // systemPrompt is omitted; history is restored from the Agent's own persistence, not replayed.
          const resumed: any = await this.restore(connection.agent.request(acp.methods.agent.session.resume, { cwd: o.cwd, mcpServers: o.mcpServers, sessionId: this.sessionId } as any));
          this.settings = resumed?.configOptions ?? [];
        } else {
          throw new Error('This Agent cannot load the original session. Nothing was resent.');
        }
      } else if (o.forkFrom) {
        if (!caps?.sessionCapabilities?.fork) throw new Error('This Agent cannot continue a copy of a session. Nothing was sent.');
        const forked: any = await connection.agent.request('session/fork' as any, { ...params, sessionId: o.forkFrom } as any);
        if (typeof forked?.sessionId !== 'string' || !forked.sessionId || Buffer.byteLength(forked.sessionId) > 1024 || forked.sessionId === o.forkFrom) throw new Error('The Agent did not create a separate copy of the session. Nothing was sent.');
        this.sessionId = forked.sessionId; this.settings = forked.configOptions ?? [];
      } else {
        const created = await connection.agent.request(acp.methods.agent.session.new, params);
        if (!created.sessionId || Buffer.byteLength(created.sessionId) > 1024) throw new Error('Invalid ACP session identity. Nothing was sent.');
        this.sessionId = created.sessionId; this.settings = created.configOptions ?? [];
        for (const [id, preferred] of Object.entries(o.preferred ?? {})) {
          const option = this.settings.find(x => x.id === id);
          if (option && !(id in (o.config ?? {})) && preferred.replaces.includes(option.currentValue)) {
            if (offers(option, preferred.value)) {
              try {
                await this.set(id, preferred.value);
              } catch {
                if (preferred.fallback !== undefined && offers(option, preferred.fallback)) {
                  await this.set(id, preferred.fallback).catch(() => {});
                }
              }
            } else if (preferred.fallback !== undefined && offers(option, preferred.fallback)) {
              await this.set(id, preferred.fallback).catch(() => {});
            }
          }
        }
      }
      for (const [id, value] of Object.entries(o.config ?? {})) await this.set(id, value);
      model = this.currentModel() ?? o.model;
      this.observer.configured(this.settings, this.observationOrigin === 'history' ? 'history' : 'initial');
      this.identity = { acpSessionId: this.sessionId, protocolVersion: 1,
        ...(initialized.agentInfo ? { adapter: { name: bounded(initialized.agentInfo.name, 512), version: bounded(initialized.agentInfo.version ?? '', 512) } } : {}), ...(model ? { model } : {}) };
      this.observationOrigin = 'live';
    } catch (error) {
      await Promise.race([this.childEnded, new Promise(resolve => setTimeout(resolve, 300))]);
      const last = printed.toString('utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
      // The process may have ended while this waited, which the type of exit does not follow.
      const exit = this.exit as { code: number | null } | null;
      if (exit && last && !this.fault) throw new Error(`The Agent exited before it answered${exit.code !== null ? ' (exit ' + exit.code + ')' : ''}. It printed: ${last.slice(0, 300)}`);
      throw error;
    } finally { clearTimeout(timer); }
  }

  private currentModel() {
    const option = this.settings.find(x => x.category === 'model' && x.type === 'select');
    return option && typeof option.currentValue === 'string' ? bounded(option.currentValue, 512) : undefined;
  }
  // One setting on the open session, checked against what the Agent offers.
  private async set(configId: string, value: string | boolean) {
    const option = this.settings.find(x => x.id === configId);
    if (!option) throw new Error(`The Agent does not offer the setting ${configId}. Nothing was sent.`);
    if (option.currentValue === value) return;
    if (!offers(option, value))
      throw new Error(`The Agent does not offer ${String(value)} for ${option.name}. Nothing was sent.`);
    const params: acp.SetSessionConfigOptionRequest = option.type === 'boolean'
      ? { sessionId: this.sessionId!, configId, type: 'boolean' as const, value: value as boolean } : { sessionId: this.sessionId!, configId, value: value as string };
    const apply = async () => await this.connection!.agent.request(acp.methods.agent.session.setConfigOption, params);
    const changed = await this.transport!.submit<acp.SetSessionConfigOptionResponse>(params, apply);
    this.settings = changed.configOptions ?? this.settings;
  }
  /** The settings the Agent offers on this session now, bounded as observed. */
  get configuration() { return configOptions(this.settings); }
  /** Changes one setting for the messages that follow. Only between messages, on a connected session. */
  async configure(configId: string, value: string | boolean) {
    if (!this.connected || !this.sessionId) throw new Error('This Agent connection is not open.');
    if (this.phase !== 'idle') throw new Error('The Agent is answering. Change its settings after this message.');
    await this.set(configId, value);
    if (this.identity) { const model = this.currentModel(); this.identity = { ...this.identity, ...(model ? { model } : {}) }; }
    this.observer.configured(this.settings, 'live');
    return this.configuration;
  }
  /** Opens a session only to read the settings the Agent offers, then removes it and ends the
   * process. No message is sent. This starts the Agent, so it is an explicit action, never a read. */
  async inspect() {
    if (this.options.sessionId) throw new Error('Inspect a new session, not a retained one.');
    const quiet: AgentTurn = { text: '', signal: new AbortController().signal, event() {}, async session() {}, async permission() { return null; } };
    try {
      await this.connect(quiet);
      if (this.fault) throw new Error(this.fault);
      return { adapter: this.identity?.adapter ?? null, ...this.configuration };
    } catch (error) { throw new Error(this.fault ?? visibleError(error, this.options.env)); }
    finally {
      if (this.canDeleteSession && this.sessionId && this.connection && !this.connection.signal.aborted)
        await this.connection.agent.request(acp.methods.agent.session.delete, { sessionId: this.sessionId }).then(() => { this.canCloseSession = false; }, () => {});
      await this.close();
    }
  }

  async run(turn: AgentTurn): Promise<AgentCompletion> {
    if (this.active) throw new Error('The Agent is already answering a message.');
    if (this.closing) throw new Error('This Agent connection is closed.');
    this.active = turn; this.toolTitles.clear(); this.phase = 'setup'; this.fault = null; this.unavailable = false;
    let sent = false; const started = Date.now();
    let stopping = false;
    const stop = this.cancel = () => {
      if (stopping) return;
      stopping = true;
      if (this.phase === 'prompt' && this.connection && this.sessionId) {
        void this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId }).catch(() => {});
        this.stopTimer = setTimeout(() => { this.fault ??= 'The Agent did not confirm cancellation. The outcome of unfinished work is unknown.'; this.connection?.close(); void this.close(); }, this.options.limits.stopGraceMs);
        this.stopTimer.unref();
      } else void this.close();
    };
    turn.signal.addEventListener('abort', stop, { once: true });
    try {
      if (turn.signal.aborted) return { state: 'stopped', result: null, exit: null, problem: null };
      if (!this.connected) await this.connect(turn);
      else turn.event({ type: 'started', pid: this.pid });
      await turn.session(this.identity!);
      if (this.connection?.signal.aborted) throw new Error('The Agent disconnected while its session was being retained.');
      try { this.observer.attached(this.sessionId!); }
      catch (error) { this.fault = visibleError(error, this.options.env); void this.close(); throw error; }
      if (turn.signal.aborted) return { state: 'stopped', result: null, exit: this.exit, problem: null };
      if (this.identity?.model) turn.event({ type: 'model', model: this.identity.model });
      this.outputBytes = 0;
      let promptBlocks: acp.ContentBlock[] = [{ type: 'text', text: turn.text }];
      if (this.pendingPromptInstructions) {
        // Escape leading `/slash` tokens with U+2060 word joiner so strict ACP agents never
        // interpret workspace instructions as client slash commands.
        const safeInstructions = this.pendingPromptInstructions.replace(/^(\s*)\//gm, '$1/\u2060');
        const contextBlock = `[Rho workspace session context]\n${safeInstructions}\n[/Rho workspace session context]`;
        if (/^\s*\//.test(turn.text)) {
          // Preserve a user's leading `/command` at byte 0 of the first block so strict ACP
          // agents still parse Turn-1 slash commands/skills while keeping workspace context.
          promptBlocks = [{ type: 'text', text: turn.text }, { type: 'text', text: contextBlock }];
        } else {
          promptBlocks = [{ type: 'text', text: `${contextBlock}\n\n${turn.text}` }];
        }
        this.pendingPromptInstructions = undefined;
      }
      const params: acp.PromptRequest = { sessionId: this.sessionId!, prompt: promptBlocks };
      const deliver = async () => await this.connection!.agent.request(acp.methods.agent.session.prompt, params);
      const response = await this.transport!.submit<acp.PromptResponse>(params, deliver, () => { this.phase = 'prompt'; sent = true; });
      const reason = response.stopReason;
      if (!reason || typeof reason !== 'string') {
        void this.close();
        return { state: 'unknown', exit: this.exit, result: null, problem: 'The Agent returned no valid stop reason. The prompt was not resent.' };
      }
      const state = reason === 'end_turn' ? 'completed' : reason === 'cancelled' ? 'stopped' : 'failed';
      return { state, exit: null, problem: state === 'stopped' ? this.fault : null, result: { isError: state === 'failed', kind: 'acp', reason, steps: null,
        durationMs: Date.now() - started, costUsd: null,
        message: state === 'failed' ? `The Agent ended this message: ${reason}.` : null } };
    } catch (error) {
      if (localResponseLoss(error)) {
        const detail = frameLimit(this.options.limits);
        if (sent) void this.close();
        return { state: sent ? 'unknown' : 'failed', exit: this.exit, result: null,
          problem: detail + (sent ? ' Outcome unknown. The message was not resent.' : ' Nothing was sent.') };
      }
      const lost = this.connection?.signal.aborted || this.closing || this.fault;
      return { ...(!sent && this.unavailable ? { sessionUnavailable: true } : {}), state: sent && lost ? 'unknown' : turn.signal.aborted && !sent ? 'stopped' : 'failed', exit: this.exit, result: null,
        problem: this.fault ?? (sent && lost ? 'The Agent connection was lost. Received steps were kept; this message was not sent again.' : visibleError(error, this.options.env)) };
    } finally {
      turn.signal.removeEventListener('abort', stop); if (this.stopTimer) clearTimeout(this.stopTimer);
      this.stopTimer = undefined; this.cancel = undefined; this.phase = 'idle'; this.active = null;
      this.observer.flush();
    }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      // Release the native session writer before terminating the transport. Killing
      // Codex first can leave a live-writer lease that prevents immediate reload.
      if (this.canCloseSession && this.identity && this.connection && !this.connection.signal.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.connection.agent.request(acp.methods.agent.session.close, { sessionId: this.identity.acpSessionId }).catch(() => {}),
            new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.limits.stopGraceMs); timer.unref(); })
          ]);
        } finally { if (timer) clearTimeout(timer); }
      }
      this.connection?.close(); const child = this.child;
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
      await stopAcpProcess(child.pid, this.options.limits.stopGraceMs);
      await this.childEnded;
    })();
    return this.closing;
  }
}
