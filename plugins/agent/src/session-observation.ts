import type { SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk';

export const sessionObservationLimits = { maxPlanEntries: 32, maxTools: 32, maxLocations: 4, maxTextChars: 1024, maxConfigOptions: 12, maxConfigValues: 256, maxCommands: 256 };
export type ObservationOrigin = 'initial' | 'history' | 'live';
export interface Stamp { at: string; origin: ObservationOrigin }
export interface SessionTool extends Stamp {
  id: string; tool?: string; operation?: string;
  outcome?: 'requested' | 'returned' | 'rejected' | 'unknown';
  locations: Array<{ path: string; line?: number }>;
}
// A session setting the Agent offers through ACP: its model, reasoning effort, permission mode
// and the like, with the values it accepts and the one in use. Names are the Agent's own.
export interface ConfigValue { value: string; name: string; group?: string; description?: string }
export interface ConfigOption { id: string; name: string; category?: string; description?: string; type: 'select' | 'boolean'; current: string | boolean; values?: ConfigValue[] }
export interface ObservedCommand { name: string; description: string; hint?: string; kind?: 'skill' | 'command' }
const short = (value: string | null | undefined, max: number) => !value ? undefined : value.length <= max ? value : value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
/** The settings an Agent reported, bounded: at most maxConfigOptions settings and maxConfigValues values each; the rest are counted. */
export function configOptions(list: readonly SessionConfigOption[] | null | undefined, limits: Pick<typeof sessionObservationLimits, 'maxConfigOptions' | 'maxConfigValues'> = sessionObservationLimits) {
  let omitted = 0, remaining = 256 * 1024;
  const options: ConfigOption[] = [];
  for (const o of list ?? []) {
    if (options.length >= limits.maxConfigOptions || !o.id || o.id.length > 512 ||
        (typeof o.currentValue === 'string' && o.currentValue.length > 512)) { omitted++; continue; }
    const entry: ConfigOption = { id: o.id, name: short(o.name, 160) ?? o.id,
      ...(o.category ? { category: short(o.category, 64) } : {}),
      ...(o.description ? { description: short(o.description, 240) } : {}),
      type: o.type, current: o.currentValue };
    const size = Buffer.byteLength(JSON.stringify(entry)) + 16;
    if (size > remaining) { omitted++; continue; }
    remaining -= size;
    if (o.type === 'select') {
      entry.values = [];
      for (const group of o.options) {
        const name = 'group' in group ? short(group.name, 160) : undefined;
        for (const v of 'group' in group ? group.options : [group]) {
          if (!v.value || v.value.length > 512 || entry.values.length >= limits.maxConfigValues || remaining < 24) { omitted++; continue; }
          const choice = { value: v.value, name: short(v.name, 160) ?? v.value, ...(name ? { group: name } : {}),
            ...(v.description ? { description: short(v.description, 240) } : {}) };
          const cost = Buffer.byteLength(JSON.stringify(choice)) + 1;
          if (cost > remaining) { omitted++; continue; }
          remaining -= cost; entry.values.push(choice);
        }
      }
    }
    options.push(entry);
  }
  return { options, omitted };
}
export interface SessionObservation {
  source: 'acp'; sessionId: string; sequence: number; at: string; connected: boolean;
  updates: number; historyUpdates: number; omitted: number; unrepresented: number;
  config?: (Stamp & { options: ConfigOption[]; omitted: number }) | null;
  commands?: (Stamp & { items: ObservedCommand[]; omitted: number }) | null;
  plan: (Stamp & { entries: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; priority: 'high' | 'medium' | 'low' }>; omitted: number }) | null;
  usage: (Stamp & { used: number; size: number; cost?: { amount: number; currency: string } | null }) | null;
  info: (Stamp & { title?: string | null; updatedAt?: string | null }) | null;
  tools: SessionTool[];
}

/** A bounded session projection. History may refresh it but never creates a turn.
 * No transcript, reasoning, raw tool input/output or vendor diagnostics are kept. */
export class SessionObserver {
  private value: SessionObservation;
  private ready = false;
  private dirty = false;
  private timer?: NodeJS.Timeout;
  private count(origin: ObservationOrigin) {
    this.value.updates++;
    if (origin === 'history') this.value.historyUpdates++;
    this.dirty = true;
    if (this.ready && !this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; try { this.flush(); } catch { this.failure?.(); } }, 1000);
      this.timer.unref();
    }
  }
  missed(sessionId: string, origin: ObservationOrigin) {
    this.identity(sessionId); this.value.omitted++; this.count(origin);
  }
  flush() { if (this.dirty) this.changed(); }
  readonly limits: typeof sessionObservationLimits;
  constructor(private publish: (value: SessionObservation) => void, previous?: SessionObservation, limits: Partial<typeof sessionObservationLimits> = {}, private maxBytes = 524288, private failure?: () => void) {
    this.limits = { ...sessionObservationLimits, ...limits };
    for (const [key, n] of Object.entries(this.limits)) if (!Number.isSafeInteger(n) || n < 1 || n > sessionObservationLimits[key as keyof typeof sessionObservationLimits]) throw new Error(`Invalid session observation limit: ${key}`);
    this.value = previous ? structuredClone(previous) : { source: 'acp', sessionId: '', sequence: 0, at: new Date().toISOString(), connected: false, updates: 0, historyUpdates: 0, omitted: 0, unrepresented: 0, plan: null, usage: null, info: null, tools: [] };
    this.value.connected = false;
  }
  private text(text: string) {
    if (text.length <= this.limits.maxTextChars) return text;
    this.value.omitted++; return text.slice(0, this.limits.maxTextChars).replace(/[\uD800-\uDBFF]$/, '') + '…';
  }
  private changed() {
    this.dirty = false; clearTimeout(this.timer); this.timer = undefined;
    this.value.at = new Date().toISOString(); this.value.sequence++;
    if (this.ready) {
      const v = this.value;
      const full = () => Buffer.byteLength(JSON.stringify(v)) > this.maxBytes;
      if (full()) {
        if (v.commands) { v.omitted += v.commands.items.length; v.commands = null; }
        if (full() && v.config) { v.omitted += v.config.options.length; v.config = null; }
        if (full() && v.plan) { v.omitted += v.plan.entries.length; v.plan = null; }
        while (v.tools.length && full()) { v.tools.shift(); v.omitted++; }
        if (full()) { v.info = v.usage = null; v.omitted++; }
      }
      try { this.publish(structuredClone(v)); }
      catch (error) { this.ready = false; throw error; }
    }
  }
  identity(sessionId: string) {
    if (this.value.sessionId && this.value.sessionId !== sessionId) throw new Error('The Agent reported another session.');
    this.value.sessionId = sessionId;
  }
  // Called only after the embedding application has durably acknowledged identity.
  attached(sessionId: string) { this.identity(sessionId); this.ready = true; this.value.connected = true; this.changed(); }
  disconnected() {
    if (!this.value.connected) return;
    this.value.connected = false;
    for (const tool of this.value.tools) if (tool.outcome === 'requested') tool.outcome = 'unknown';
    this.changed();
  }
  // The settings the Agent reported when the session started or after a change.
  configured(list: readonly SessionConfigOption[] | null | undefined, origin: ObservationOrigin) {
    const { options, omitted } = configOptions(list, this.limits);
    this.value.omitted += omitted;
    this.value.config = { at: new Date().toISOString(), origin, options, omitted };
    this.changed();
  }
  update(params: SessionNotification, origin: ObservationOrigin, alreadyCounted = false) {
    this.identity(params.sessionId);
    const u = params.update, stamp = { at: new Date().toISOString(), origin };
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
      if (u.sessionUpdate === 'agent_thought_chunk') this.value.unrepresented++;
      this.count(origin); return;
    }
    if (!alreadyCounted) { this.value.updates++; if (origin === 'history') this.value.historyUpdates++; }
    if (u.sessionUpdate === 'plan') {
      this.value.plan = { ...stamp, entries: u.entries.slice(0, this.limits.maxPlanEntries).map(e => ({ content: this.text(e.content), status: e.status, priority: e.priority })), omitted: Math.max(0, u.entries.length - this.limits.maxPlanEntries) };
      this.value.omitted += this.value.plan.omitted;
    } else if (u.sessionUpdate === 'usage_update') {
      this.value.usage = { ...stamp, used: u.used, size: u.size, ...(u.cost !== undefined ? { cost: u.cost === null ? null : { amount: u.cost.amount, currency: this.text(u.cost.currency) } } : {}) };
    } else if (u.sessionUpdate === 'session_info_update') {
      this.value.info = { ...this.value.info, ...stamp, ...(u.title !== undefined ? { title: u.title === null ? null : this.text(u.title) } : {}), ...(u.updatedAt !== undefined ? { updatedAt: u.updatedAt === null ? null : this.text(u.updatedAt) } : {}) };
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      if (Buffer.byteLength(u.toolCallId) > 1024) { this.value.omitted++; this.changed(); return; }
      const meta = u._meta?.claudeCode as Record<string, unknown> | undefined;
      const input = u.rawInput as Record<string, unknown> | undefined;
      const name = ('name' in u && typeof u.name === 'string' ? u.name : undefined) ?? (typeof meta?.toolName === 'string' ? meta.toolName : undefined);
      const old = this.value.tools.find(t => t.id === u.toolCallId);
      const tool: SessionTool = { ...old, ...stamp, id: u.toolCallId, locations: old?.locations ?? [],
        ...(name || u.title ? { tool: this.text(name ?? u.title!) } : {}),
        ...(name === 'mcp__rho__rho_call' && typeof input?.operation === 'string' ? { operation: this.text(input.operation) } : {}),
        ...(u.status ? { outcome: u.status === 'completed' ? 'returned' : u.status === 'failed' ? 'rejected' : 'requested' } : {}) };
      const diffLocations: SessionTool['locations'] = (u.content ?? []).flatMap(c => c.type === 'diff' ? [{ path: c.path }] : []);
      if (u.locations != null || diffLocations.length) {
        // ACP file edits can name their path in a standard diff content block
        // without a separate locations field (as Codex does). Retain only the ref.
        const locations = [...new Map([...(u.locations ?? old?.locations ?? []), ...diffLocations]
          .map(l => [l.path + ':' + ('line' in l ? l.line ?? '' : ''), l])).values()];
        tool.locations = locations.filter(l => Buffer.byteLength(l.path) <= 1024).slice(0, this.limits.maxLocations)
          .map(l => ({ path: l.path, ...('line' in l && l.line != null ? { line: l.line } : {}) }));
        this.value.omitted += locations.length - tool.locations.length;
      }
      if (old) this.value.tools[this.value.tools.indexOf(old)] = tool;
      else { this.value.tools.push(tool); if (this.value.tools.length > this.limits.maxTools) { this.value.tools.shift(); this.value.omitted++; } }
    } else if (u.sessionUpdate === 'config_option_update') {
      const { options, omitted } = configOptions(u.configOptions, this.limits);
      this.value.omitted += omitted;
      this.value.config = { ...stamp, options, omitted };
    } else if (u.sessionUpdate === 'available_commands_update') {
      const raw = Array.isArray(u.availableCommands) ? u.availableCommands : [];
      const omitted = Math.max(0, raw.length - this.limits.maxCommands);
      const items: ObservedCommand[] = [];
      for (const entry of raw.slice(0, this.limits.maxCommands)) {
        const name = entry?.name && entry.name.length <= 120 ? entry.name : undefined;
        if (!name) { this.value.omitted++; continue; }
        const description = short(entry?.description, 240) ?? name;
        const input = entry?.input as { hint?: unknown } | null | undefined;
        const hint = input && typeof input.hint === 'string' ? short(input.hint, 160) : undefined;
        const meta = entry?._meta as Record<string, unknown> | null | undefined;
        const isSkill = name.startsWith('$')
          || Boolean(meta && (typeof meta.skillPath === 'string' || typeof (meta['jetbrains.air'] as Record<string, unknown> | undefined)?.skillPath === 'string' || typeof meta['jetbrains.air.skillPath'] === 'string'));
        items.push({ name, description, ...(hint ? { hint } : {}), kind: isSkill ? 'skill' : 'command' });
      }
      this.value.commands = { ...stamp, items, omitted };
      this.value.omitted += omitted;
    } else {
      // The remaining v1 variants are deliberately not rendered by this projection.
      // Count coverage instead of silently implying that it is a complete transcript.
      this.value.unrepresented++;
    }
    this.changed();
  }
}
