import { Ajv, type ValidateFunction } from 'ajv';
import { canonical, digest, requireThat } from '@rho-workspace/plugin-contracts';
export interface LayeredPorts {
  invoke(method: string, input: any, contractRef?: string): Promise<any>;
  retain(method: string, input: any): Promise<void>;
  // Optional: keep retained knowledge for the next process under the same connection.
  remember?(object: any): Promise<void>;
  forget?(ref: string): Promise<void>;
}
// Complete immutable knowledge only. Live task/resource/authorization state is
// never satisfied from this cache. Bodies are named by the digest of their own
// content, so a body copied by an earlier process is still the same knowledge; the
// service re-checks the current contract reference on every call, so a kept body
// cannot authorize execution the composition no longer offers.
export class LayeredMcp {
  private cache = new Map<string, { object: any; bytes: number; validate?: ValidateFunction }>();
  private used = 0;
  private autoSeq = 0;
  constructor(
    public connection: { profile: string; methods: string[]; pluginFilter?: string[] },
    public ports: LayeredPorts,
    public maxEntries = 128,
    public maxBytes = 4194304,
    public options: { autoResolve?: boolean } = {},
  ) {
    requireThat(['layered-business', 'layered-presentation'].includes(connection.profile) && Number.isSafeInteger(maxEntries) && maxEntries > 0 && maxEntries <= 128 && Number.isSafeInteger(maxBytes) && maxBytes > 0, 'invalid', 'Invalid selected layered profile or knowledge-cache budget.');
  }
  private get(ref: string) { const record = this.cache.get(ref); if (record) { this.cache.delete(ref); this.cache.set(ref, record); } return record; }
  // Returns true only for a body this cache now holds; a body too large for the budget
  // is returned to the caller but is never remembered as proof of anything.
  private put(object: any): boolean {
    requireThat(object && ['contract', 'skill'].includes(object.kind) && digest(canonical(object.content)) === object.ref, 'condition', 'Resolved object is not the complete immutable body named by its reference.');
    if (this.get(object.ref)) return true;
    let validate;
    if (object.kind === 'contract') {
      requireThat(object.content.inputSchema && object.content.outputSchema && object.content.definitions && Array.isArray(object.content.requiredSkillRefs), 'condition', 'Complete input/output schema and dependency closure are required.');
      try { const ajv = new Ajv({ strict: false, allowUnionTypes: true, validateFormats: false }); validate = ajv.compile({ ...object.content.inputSchema, definitions: object.content.definitions }); ajv.compile({ ...object.content.outputSchema, definitions: object.content.definitions }); }
      catch { requireThat(false, 'condition', 'Resolved contract has an incomplete or unsupported schema dependency.'); }
    } else requireThat(digest(object.content.content) === object.content.digest, 'condition', 'Resolved Skill digest changed.');
    const bytes = Buffer.byteLength(JSON.stringify(object));
    if (bytes > this.maxBytes) return false;
    const old = this.cache.get(object.ref); if (old) { this.used -= old.bytes; this.cache.delete(object.ref); }
    while (this.cache.size >= this.maxEntries || this.used + bytes > this.maxBytes) { const key = this.cache.keys().next().value!; this.used -= this.cache.get(key)!.bytes; this.cache.delete(key); }
    this.cache.set(object.ref, { object, bytes, validate }); this.used += bytes;
    return true;
  }
  // Knowledge an earlier process kept under this connection. Each body is checked as if it
  // had just been resolved, so a corrupt or superseded file can only be ignored, never trusted.
  seed(objects: any[]) {
    let kept = 0;
    for (const object of objects) { try { if (this.put(object)) kept++; } catch { /* not knowledge this cache may hold */ } }
    return kept;
  }
  // Inspect cached operation name for a verified contractRef without altering LRU order.
  operationOf(contractRef: string): string | undefined {
    const object = this.cache.get(contractRef)?.object;
    return object?.kind === 'contract' && typeof object.content?.method === 'string' ? object.content.method : undefined;
  }
  // Inspect cached verified contractRef for an operation name (newest LRU match) without altering order.
  contractRefOf(operation: string): string | undefined {
    let matched: string | undefined;
    for (const [ref, entry] of this.cache.entries()) {
      if (entry.object?.kind === 'contract' && entry.object.content?.method === operation) matched = ref;
    }
    return matched;
  }
  async index(input: any) {
    const role = this.connection.profile === 'layered-presentation' ? 'presentation' : this.connection.methods.includes('binding.activity.append') ? 'adapter' : 'business';
    const search = input.search ?? input.query;
    return this.ports.invoke('capability.index', { role, query: { after: 0, cursor: input.cursor ?? null, limit: 20, maxBytes: input.maxBytes ?? 16384, ...(input.owner ? { owner: input.owner } : {}), ...(search ? { search } : {}) } });
  }
  async resolve(input: any) {
    const knownRefs = (input.knownRefs ?? []).filter((ref: string) => this.get(ref));
    const result = await this.ports.invoke('capability.resolve', { cursor: null, maxBytes: 16384, ...input, knownRefs });
    // Kept knowledge outlives this process only as far as it was actually retained here.
    if (result.ok) for (const object of result.value.items) if (this.put(object)) await this.ports.remember?.(object).catch(() => {});
    return result;
  }
  resolveOperationAlias(rawOp: string | undefined): string | undefined {
    if (!rawOp) return undefined;
    if (this.connection.methods.includes(rawOp)) return rawOp;
    const aliases: Record<string, string> = {
      'annotations.list': 'annotation.list',
      'annotations.read': 'annotation.read',
      'annotations.reply': 'annotation.reply',
      'annotations.update': 'annotation.update',
      'annotations.create': 'annotation.create',
      'annotations.delete': 'annotation.delete',
      'note.list': 'annotation.list',
      'note.read': 'annotation.read',
      'note.reply': 'annotation.reply',
      'note.update': 'annotation.update',
      'graph.note.read': 'annotation.read',
      'graph.note.reply': 'annotation.reply',
      'graph.note.update': 'annotation.update',
    };
    const mapped = aliases[rawOp.trim()];
    return mapped && this.connection.methods.includes(mapped) ? mapped : undefined;
  }
  // Transparently resolve and cache an authorized operation's verified contract on first call.
  // Preserves full x-rho-contract-ref server validation and never widens connection scope.
  private async autoResolveContract(operation: string): Promise<string | undefined> {
    if (!this.connection.methods.includes(operation)) return undefined;
    if (this.connection.profile === 'layered-presentation' && !['workspace.observe', 'workspace.enhance'].includes(operation)) return undefined;
    try {
      const idx = await this.index({ search: operation });
      if (!idx?.ok || typeof idx.value?.catalogRef !== 'string' || !Array.isArray(idx.value?.entries)) return undefined;
      const matched = idx.value.entries.find((e: any) => e && e.id === operation);
      if (!matched) return undefined;
      if (this.connection.pluginFilter && matched.owner !== 'rho' && !this.connection.pluginFilter.includes(matched.owner)) return undefined;
      const knownRefs = [...this.cache.keys()];
      const resolved = await this.resolve({ catalogRef: idx.value.catalogRef, selected: [operation], knownRefs });
      if (!resolved?.ok) return undefined;
      return this.contractRefOf(operation);
    } catch {
      return undefined;
    }
  }
  // Safely infer an unambiguous authorized operation when a caller omits both `operation` and `contractRef`.
  // Never widens connection scope or guesses between ambiguous operations (e.g. `{ operationId }`).
  inferOperationFromInput(rawInput: unknown): string | undefined {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
    const obj = rawInput as Record<string, unknown>;
    const can = (op: string) => this.connection.methods.includes(op)
      && (this.connection.profile !== 'layered-presentation' || ['workspace.observe', 'workspace.enhance'].includes(op));
    if (
      typeof obj.annotationId === 'string'
      && (typeof obj.text === 'string' || typeof obj.message === 'string' || typeof obj.body === 'string' || typeof obj.content === 'string')
      && can('annotation.reply')
    ) {
      return 'annotation.reply';
    }
    if ((obj.sections !== undefined || typeof obj.body === 'string') && (typeof obj.title === 'string' || typeof obj.heading === 'string') && can('notes.append')) {
      return 'notes.append';
    }
    if ((obj.resource !== undefined || typeof obj.resourceId === 'string') && obj.x === undefined && obj.y === undefined && obj.maxBytes === undefined && can('data.page')) {
      return 'data.page';
    }
    if (typeof obj.language === 'string' && typeof obj.code === 'string' && can('kernel.run')) {
      return 'kernel.run';
    }
    return undefined;
  }
  private normalizeNotesAppendInput(clean: Record<string, unknown>): Record<string, unknown> {
    if (!clean.title && typeof clean.heading === 'string' && clean.heading.trim()) {
      clean.title = clean.heading.trim();
      delete clean.heading;
    }
    if (!clean.changeId) {
      clean.changeId = `notes-${Date.now().toString(36)}-${++this.autoSeq}`;
    }
    const extraBodyParts: string[] = [];
    if (typeof clean.body === 'string' && clean.body.trim()) extraBodyParts.push(clean.body.trim());

    const keyAliases: Record<string, 'question' | 'dataAndMethod' | 'keyResults' | 'choices' | 'files' | 'todo'> = {
      question: 'question',
      questions: 'question',
      dataandmethod: 'dataAndMethod',
      dataandmethods: 'dataAndMethod',
      datamethod: 'dataAndMethod',
      method: 'dataAndMethod',
      methods: 'dataAndMethod',
      keyresults: 'keyResults',
      keyresult: 'keyResults',
      results: 'keyResults',
      findings: 'keyResults',
      choices: 'choices',
      choice: 'choices',
      decisions: 'choices',
      files: 'files',
      file: 'files',
      artifacts: 'files',
      todo: 'todo',
      todos: 'todo',
      nextsteps: 'todo',
    };
    const normKey = (raw: string) => keyAliases[raw.toLowerCase().replace(/[^a-z0-9]+/g, '')];
    const stringifyVal = (val: unknown): string => {
      if (typeof val === 'string') return val.trim();
      if (Array.isArray(val)) return val.map(v => typeof v === 'string' ? v.trim() : JSON.stringify(v)).filter(Boolean).join('\n');
      if (val && typeof val === 'object') return JSON.stringify(val);
      return val == null ? '' : String(val);
    };

    const canonicalSections: Record<string, string> = {};
    const mergeSection = (rawName: string, rawVal: unknown) => {
      const text = stringifyVal(rawVal);
      if (!text) return;
      const mapped = normKey(rawName);
      if (mapped) {
        canonicalSections[mapped] = canonicalSections[mapped] ? `${canonicalSections[mapped]}\n${text}` : text;
      } else {
        extraBodyParts.push(`### ${rawName.trim()}\n${text}`);
      }
    };

    if (typeof clean.sections === 'string') {
      const text = clean.sections.trim();
      if (text) extraBodyParts.push(text);
      delete clean.sections;
    } else if (Array.isArray(clean.sections)) {
      for (const item of clean.sections) {
        if (typeof item === 'string') {
          if (item.trim()) extraBodyParts.push(item.trim());
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          const heading = String(rec.heading ?? rec.title ?? rec.name ?? rec.section ?? '').trim();
          const content = rec.content ?? rec.text ?? rec.body ?? rec.items ?? rec.value;
          if (heading) mergeSection(heading, content);
          else {
            const txt = stringifyVal(content);
            if (txt) extraBodyParts.push(txt);
          }
        }
      }
      if (Object.keys(canonicalSections).length) clean.sections = canonicalSections;
      else delete clean.sections;
    } else if (clean.sections && typeof clean.sections === 'object') {
      for (const [k, v] of Object.entries(clean.sections as Record<string, unknown>)) {
        mergeSection(k, v);
      }
      if (Object.keys(canonicalSections).length) clean.sections = canonicalSections;
      else delete clean.sections;
    }

    if (extraBodyParts.length) clean.body = extraBodyParts.join('\n\n');
    if (typeof clean.title !== 'string' || !clean.title.trim()) {
      const h2 = typeof clean.body === 'string' ? /^##\s+(.+)$/m.exec(clean.body) : null;
      clean.title = h2 ? h2[1]!.trim().slice(0, 120) : 'Session notes';
    }
    if (Array.isArray(clean.replies)) {
      clean.replies = clean.replies.map((r: any) => {
        if (!r || typeof r !== 'object') return r;
        const copy: Record<string, unknown> = { ...r };
        if (copy.text === undefined && typeof copy.message === 'string') {
          copy.text = copy.message;
          delete copy.message;
        }
        return copy;
      });
    }
    return clean;
  }
  private normalizeCallInput(operation: string, raw: Record<string, unknown>, inputSchema: any): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const clean: Record<string, unknown> = { ...raw };
    const props = (inputSchema?.properties && typeof inputSchema.properties === 'object') ? inputSchema.properties : {};
    // Strip accidental outer rho_call envelope keys leaked inside `input`.
    if (!Object.hasOwn(props, 'contractRef') && typeof clean.contractRef === 'string' && /^[a-f0-9]{64}$/.test(clean.contractRef)) {
      delete clean.contractRef;
    }
    if (!Object.hasOwn(props, 'operation') && typeof clean.operation === 'string' && clean.operation === operation) {
      delete clean.operation;
    }
    if (operation === 'notes.append') {
      return this.normalizeNotesAppendInput(clean);
    }
    if (
      (operation === 'annotation.read' || operation === 'annotation.reply' || operation === 'annotation.update' || operation === 'annotation.delete')
      && typeof clean.annotationId === 'string'
      && clean.annotationId.startsWith('note:')
    ) {
      clean.annotationId = clean.annotationId.slice(5);
    }
    if (operation === 'annotation.reply') {
      if (clean.text === undefined && clean.draft === undefined) {
        for (const alias of ['message', 'body', 'content', 'reply'] as const) {
          if (typeof clean[alias] === 'string') {
            clean.text = clean[alias];
            delete clean[alias];
            break;
          }
        }
      }
      if (!clean.changeId && typeof clean.annotationId === 'string') {
        const suffix = `${Date.now().toString(36)}-${++this.autoSeq}`;
        const idPart = clean.annotationId.slice(0, Math.max(8, 120 - suffix.length));
        clean.changeId = `reply-${idPart}-${suffix}`;
      }
    }
    // Accept concise `resource: "<id>@<ver>"` or `{ resourceId, version }` shorthand on `data.page`.
    if (operation === 'data.page') {
      if (typeof clean.resource === 'string') {
        const m = /^([^@\s]+)@([a-f0-9]{64})$/.exec(clean.resource.trim());
        if (m) clean.resource = { id: m[1], version: m[2] };
      } else if (!clean.resource && typeof clean.resourceId === 'string' && clean.resourceId.trim()) {
        const rawId = clean.resourceId.trim();
        const at = /^([^@\s]+)@([a-f0-9]{64})$/.exec(rawId);
        const ver = typeof clean.version === 'string' ? clean.version.trim()
          : typeof clean.resourceVersion === 'string' ? clean.resourceVersion.trim()
          : '';
        if (at) {
          clean.resource = { id: at[1], version: at[2] };
          delete clean.resourceId;
        } else if (/^[a-f0-9]{64}$/.test(ver)) {
          clean.resource = { id: rawId, version: ver };
          delete clean.resourceId;
          delete clean.version;
          delete clean.resourceVersion;
        }
      }
    }
    return clean;
  }
  // Unwrap unambiguous double-nested `rho_call` envelopes such as
  // `{ input: { operation: "notes.append", input: { ... } } }` or
  // `{ operation: "notes.append", input: { operation: "notes.append", input: { ... } } }`
  // without altering legitimate domain payloads or bypassing contract verification.
  unwrapCallEnvelope(raw: Record<string, unknown>): Record<string, unknown> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    let base: Record<string, unknown> = raw;
    if (typeof raw.input === 'string') {
      const trimmed = raw.input.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            base = { ...raw, input: parsed };
          }
        } catch {
          return raw;
        }
      }
    }
    const inner = base.input;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return base;
    const innerRec = inner as Record<string, unknown>;
    const nestedPayload = innerRec.input;
    if (!nestedPayload || typeof nestedPayload !== 'object' || Array.isArray(nestedPayload)) return base;
    const nestedRec = nestedPayload as Record<string, unknown>;
    const hasInnerOp = typeof innerRec.operation === 'string' && innerRec.operation.length > 0;
    const hasInnerRef = typeof innerRec.contractRef === 'string' && /^[a-f0-9]{64}$/.test(innerRec.contractRef);
    const hasInnerChangeId = typeof innerRec.changeId === 'string' && innerRec.changeId.length > 0;
    const hasOuterOp = typeof base.operation === 'string' && base.operation.length > 0;
    if (!hasInnerOp && !hasInnerRef && !(hasOuterOp && hasInnerChangeId)) return base;
    const allowedEnvelopeKeys = new Set(['operation', 'contractRef', 'input', 'maxBytes', 'changeId']);
    if (!Object.keys(innerRec).every(k => allowedEnvelopeKeys.has(k))) return base;
    if (hasOuterOp && hasInnerOp && base.operation !== innerRec.operation) {
      return base;
    }
    if (typeof base.contractRef === 'string' && base.contractRef.length > 0 && hasInnerRef && base.contractRef !== innerRec.contractRef) {
      return base;
    }
    if (Object.hasOwn(innerRec, 'changeId')) {
      if (!hasInnerChangeId) return base;
      if (nestedRec.changeId !== undefined && nestedRec.changeId !== innerRec.changeId) return base;
    }
    const finalPayload = hasInnerChangeId && nestedRec.changeId === undefined
      ? { ...nestedRec, changeId: innerRec.changeId }
      : nestedRec;
    const unwrapped: Record<string, unknown> = { ...base, input: finalPayload };
    if ((!unwrapped.operation || typeof unwrapped.operation !== 'string') && hasInnerOp) {
      unwrapped.operation = innerRec.operation;
    }
    if ((!unwrapped.contractRef || typeof unwrapped.contractRef !== 'string') && hasInnerRef) {
      unwrapped.contractRef = innerRec.contractRef;
    }
    if (unwrapped.maxBytes === undefined && typeof innerRec.maxBytes === 'number') {
      unwrapped.maxBytes = innerRec.maxBytes;
    }
    return unwrapped;
  }
  async call(rawCallInput: any) {
    const input = (rawCallInput && typeof rawCallInput === 'object' && !Array.isArray(rawCallInput))
      ? this.unwrapCallEnvelope(rawCallInput as Record<string, unknown>)
      : rawCallInput;
    const inferredOp = (!input.operation && !input.contractRef) ? this.inferOperationFromInput(input.input) : undefined;
    const explicitRef = typeof input.contractRef === 'string' && input.contractRef.length > 0 ? input.contractRef : undefined;
    const rawRequestedOp = typeof input.operation === 'string' && input.operation.length > 0 ? input.operation : inferredOp;
    const requestedOp = (!explicitRef && rawRequestedOp)
      ? (this.resolveOperationAlias(rawRequestedOp) ?? rawRequestedOp)
      : rawRequestedOp;
    requireThat(Boolean(explicitRef || requestedOp), 'invalid', 'Pass operation and input (e.g. { operation: "data.page", input: { ... } }).');
    const opAuthorized = Boolean(
      requestedOp
      && this.connection.methods.includes(requestedOp)
      && (this.connection.profile !== 'layered-presentation' || ['workspace.observe', 'workspace.enhance'].includes(requestedOp)),
    );
    // Prefer the verified contract for an explicit authorized `operation`:
    // 1. Operation-only calls (no explicit `contractRef`) transparently auto-resolve on cache miss.
    // 2. When `options.autoResolve` is enabled (default in live MCP), copying an uncached `contractRef`
    //    from `rho_index` alongside an authorized `operation` also transparently resolves and verifies it.
    // 3. Mismatched neighboring cached contractRefs pasted onto an authorized operation heal cleanly.
    let effectiveRef: string | undefined;
    if (requestedOp && opAuthorized) {
      const explicitOp = explicitRef ? this.operationOf(explicitRef) : undefined;
      const cachedOpRef = this.contractRefOf(requestedOp);
      if (explicitRef && explicitOp === requestedOp) {
        effectiveRef = explicitRef;
      } else if (cachedOpRef) {
        effectiveRef = cachedOpRef;
      } else if (!explicitRef || this.options.autoResolve || (explicitOp && explicitOp !== requestedOp)) {
        const autoRef = await this.autoResolveContract(requestedOp);
        if (autoRef) effectiveRef = autoRef;
        else if (!effectiveRef) effectiveRef = explicitRef;
      } else {
        effectiveRef = explicitRef;
      }
      const existing = effectiveRef ? this.get(effectiveRef) : undefined;
      const missingSkill = existing?.object?.kind === 'contract'
        && !existing.object.content.requiredSkillRefs.every((ref: string) => this.get(ref)?.object.kind === 'skill');
      if (existing && missingSkill && (!explicitRef || this.options.autoResolve)) {
        const autoRef = await this.autoResolveContract(requestedOp);
        if (autoRef) effectiveRef = autoRef;
      }
    } else {
      effectiveRef = explicitRef ?? (requestedOp ? this.contractRefOf(requestedOp) : undefined);
    }
    const record = effectiveRef ? this.get(effectiveRef) : undefined;
    const object = record?.object;
    const operation = requestedOp ?? (object?.kind === 'contract' ? object.content.method : undefined);
    const mismatch = object?.kind === 'contract' && requestedOp && object.content.method !== requestedOp;
    const ungrantedOp = Boolean(requestedOp && !explicitRef && !this.connection.methods.includes(requestedOp));
    let ungrantedMessage = '';
    if (ungrantedOp && requestedOp) {
      const dot = requestedOp.indexOf('.');
      const prefix = dot > 0 ? requestedOp.slice(0, dot) : '';
      const siblings = prefix
        ? this.connection.methods.filter(m => m.startsWith(`${prefix}.`)).slice(0, 6)
        : [];
      const siblingHint = siblings.length ? ` Available ${prefix}.* operations: ${siblings.join(', ')}.` : '';
      ungrantedMessage = `Operation "${requestedOp}" is not available or granted on this connection.${siblingHint} Call rho_index to inspect granted operations.`;
    }
    requireThat(
      Boolean(effectiveRef && object?.kind === 'contract' && operation && object.content.method === operation),
      'condition',
      mismatch
        ? `Contract ${String(effectiveRef).slice(0, 12)}… belongs to "${object.content.method}", not "${requestedOp}". Omit contractRef or pass operation "${object.content.method}".`
        : ungrantedMessage || `Resolve this complete selected contract first${requestedOp ? ` via rho_resolve({ catalogRef, selected: ["${requestedOp}"] })` : ' via rho_resolve'}; summary, stale references and partial pages cannot authorize execution.`,
    );
    requireThat(this.connection.methods.includes(operation) && (this.connection.profile !== 'layered-presentation' || ['workspace.observe', 'workspace.enhance'].includes(operation)), 'scope', 'Selected profile does not grant this operation.');
    requireThat(!this.connection.pluginFilter || object.content.owner === 'rho' || this.connection.pluginFilter.includes(object.content.owner), 'scope', 'Selected plugin filter excludes this operation.');
    requireThat(object.content.requiredSkillRefs.every((ref: string) => this.get(ref)?.object.kind === 'skill'), 'condition', 'Relevant complete guidance is missing from the bounded cache. Resolve again without its knownRef.');
    const normalizedInput = this.normalizeCallInput(operation, input.input, object.content.inputSchema);
    if (
      operation === 'annotation.reply'
      && this.options.autoResolve
      && normalizedInput
      && typeof normalizedInput === 'object'
      && normalizedInput.expectedVersion === undefined
      && typeof normalizedInput.annotationId === 'string'
      && normalizedInput.annotationId.length > 0
    ) {
      let thread: any = null;
      if (this.connection.methods.includes('annotation.list')) {
        const listRef = this.contractRefOf('annotation.list') ?? await this.autoResolveContract('annotation.list');
        if (listRef) {
          const listed = await this.ports.invoke('annotation.list', {}, listRef).catch(() => null);
          if (listed?.ok && Array.isArray(listed.value)) {
            thread = listed.value.find((t: any) => t?.annotationId === normalizedInput.annotationId) ?? null;
          }
        }
      } else if (this.connection.methods.includes('annotation.read')) {
        const readRef = this.contractRefOf('annotation.read') ?? await this.autoResolveContract('annotation.read');
        if (readRef) {
          const current = await this.ports.invoke('annotation.read', { annotationId: normalizedInput.annotationId }, readRef).catch(() => null);
          if (current?.ok && current.value) thread = current.value;
        }
      }
      if (thread && typeof thread.version === 'number') {
        const priorReceipt = typeof normalizedInput.changeId === 'string' && Array.isArray(thread.receipts)
          ? thread.receipts.find((r: any) => r?.changeId === normalizedInput.changeId)
          : undefined;
        normalizedInput.expectedVersion = typeof priorReceipt?.version === 'number' && priorReceipt.version >= 1
          ? priorReceipt.version - 1
          : thread.version;
      }
    }
    const inputValid = !Object.hasOwn(normalizedInput, 'projectId') && Boolean(record!.validate!(normalizedInput));
    if (!inputValid) {
      const errs = (record!.validate!.errors ?? []).slice(0, 3).map((e: any) => {
        const at = e.instancePath || '/';
        if (e.keyword === 'required' && e.params?.missingProperty) return `missing required property "${e.params.missingProperty}" at ${at}`;
        if (e.keyword === 'additionalProperties' && e.params?.additionalProperty) return `unexpected property "${e.params.additionalProperty}" at ${at}`;
        return `${at}: ${e.message ?? e.keyword}`;
      });
      requireThat(false, 'invalid', Object.hasOwn(normalizedInput, 'projectId')
        ? 'Input does not match the complete selected contract; projectId is injected automatically by the private connection.'
        : `Input does not match contract "${operation}"${errs.length ? `: ${errs.join('; ')}` : ''}.`,
      errs.length ? { operation, issues: errs } : { operation });
    }
    await this.ports.retain(operation, normalizedInput);
    const result = await this.ports.invoke(operation, normalizedInput, effectiveRef);
    // A contract the composition no longer offers is not knowledge to keep across messages.
    if (!result.ok && ['stale', 'unavailable', 'scope', 'unauthorized'].includes(result.error.kind)) { this.used -= record!.bytes; this.cache.delete(effectiveRef!); await this.ports.forget?.(effectiveRef!).catch(() => {}); }
    return result;
  }
}
