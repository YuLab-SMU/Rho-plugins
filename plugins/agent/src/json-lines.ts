// One framer for the owned ACP peer, CLI, and the passive tap. Never retain a
// slice of a pipe buffer past the current iteration. An oversized line still
// has to be valid JSON before its envelope can be trusted.
export interface LineLimits {
  maxLineBytes: number;
  maxProjectionLineBytes?: number;
  maxDrainBytes?: number;
  partialFrameIdleMs?: number;
}
const MiB = 1024 * 1024;
export const lineDefaults = {
  maxLineBytes: 4 * MiB, maxProjectionLineBytes: 64 * MiB, maxDrainBytes: 128 * MiB, partialFrameIdleMs: 60000
};
const fields = new Set([
  'jsonrpc', 'method', 'id', 'result', 'error', 'params', 'params.sessionId', 'params.update',
  'params.update.sessionUpdate', 'params.update.toolCallId', 'params.update.messageId',
  'params.update.status', 'params.update.content', 'params.update.content.type',
  'type', 'subtype', 'session_id', 'message', 'message.content'
]);
type Phase = 'key' | 'firstKey' | 'colon' | 'value' | 'firstValue' | 'end';
type Scope = { array: boolean; path: string; field: string; phase: Phase };
const stringStop = /["\\\x00-\x1f]/g;
const atomStop = /[,\x20\t\r\]}]/g;
const invalid = () => new Error('Invalid or ambiguous JSON record.');
const complex = Symbol();
const presence = new Set(['result', 'error', 'message', 'message.content', 'params.update.content']);
type Scalar = string | number | boolean | null;
export class Outline {
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private stack: Scope[] = [];
  private started = false;
  private quoted = false;
  private key = false;
  private slash = false;
  private hex = 0;
  private atom = '';
  private raw = '';
  private long = false;
  private path = '';
  private count = 0;
  private values = new Map<string, Scalar | symbol>();
  get nodes() { return this.count; }
  has(key: string) { return this.values.has(key); }
  string(key: string) {
    const value = this.values.get(key);
    return typeof value === 'string' ? value : undefined;
  }
  id() {
    const id = this.values.get('id');
    if (typeof id === 'string' || typeof id === 'number' && Number.isSafeInteger(id)) return id;
    throw invalid();
  }
  private remember(value: Scalar | symbol) {
    if (!this.path || !fields.has(this.path)) return;
    if (this.values.has(this.path)) throw invalid();
    if (typeof value === 'string' && Buffer.byteLength(value) > 1024) {
      if (!presence.has(this.path)) throw invalid();
      value = complex;
    }
    this.values.set(this.path, value);
  }
  private token() {
    if (!this.atom) return;
    if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(this.atom)) throw invalid();
    if (this.path === 'id' && !/^-?(?:0|[1-9]\d*)$/.test(this.atom)) throw invalid();
    if (this.path) this.remember(JSON.parse(this.atom));
    this.atom = '';
  }
  private closeString() {
    const s = this.stack.at(-1)!;
    if (this.key) {
      const key: string = this.long ? '' : JSON.parse('"' + this.raw + '"');
      // A literal dot in a key cannot impersonate an object boundary.
      const field = !key || key.includes('.') || s.path === '-' ? '' : (s.path ? s.path + '.' : '') + key;
      s.field = fields.has(field) ? field : '';
      s.phase = 'colon';
    } else if (this.path) {
      // A long CLI result or error body only needs a presence bit.
      if (this.long && !presence.has(this.path)) throw invalid();
      this.remember(this.long ? complex : JSON.parse('"' + this.raw + '"'));
    }
    this.raw = ''; this.long = this.quoted = false;
  }
  private append(part: string) {
    if (this.long || (!this.key && !this.path)) return;
    if (this.raw.length + part.length > (this.key ? 256 : 6144)) { this.long = true; this.raw = ''; }
    else this.raw += part;
  }
  push(bytes: Uint8Array) {
    const text = this.decoder.decode(bytes, { stream: true });
    let i = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (this.quoted) {
        if (this.hex) {
          if (!/[a-fA-F0-9]/.test(c)) throw invalid();
          this.hex--; this.append(c); i++;
        } else if (this.slash) {
          if (c === 'u') this.hex = 4;
          else if (!/["\\\/bfnrt]/.test(c)) throw invalid();
          this.slash = false; this.append(c); i++;
        } else if (c === '"') { this.closeString(); i++; }
        else if (c === '\\') { this.append(c); this.slash = true; i++; }
        else {
          if (c < ' ') throw invalid();
          stringStop.lastIndex = i;
          const end = stringStop.exec(text)?.index ?? text.length;
          this.append(text.slice(i, end)); i = end;
        }
        continue;
      }
      if (this.atom && !/[,\x20\t\r\]}]/.test(c)) {
        atomStop.lastIndex = i;
        const end = atomStop.exec(text)?.index ?? text.length;
        if (end - i + this.atom.length > 128) throw invalid();
        this.atom += text.slice(i, end); i = end; continue;
      }
      this.token(); i++;
      if (c === ' ' || c === '\r' || c === '\t') continue;
      const s = this.stack.at(-1);
      if (!s) {
        if (this.started || c !== '{') throw invalid();
        this.started = true; this.path = '';
      } else if (c === '}' || c === ']') {
        if (s.array !== (c === ']') || !['end', 'firstKey', 'firstValue'].includes(s.phase)) throw invalid();
        this.stack.pop(); continue;
      } else if (s.phase === 'end') {
        if (c !== ',') throw invalid();
        s.phase = s.array ? 'value' : 'key'; continue;
      } else if (s.phase === 'firstKey' || s.phase === 'key') {
        if (c !== '"') throw invalid();
        this.quoted = this.key = true; continue;
      } else if (s.phase === 'colon') {
        if (c !== ':') throw invalid();
        s.phase = 'value'; continue;
      } else {
        this.path = s.field; s.phase = 'end';
      }
      this.count++;
      if (c === '{' || c === '[') {
        if (this.stack.length >= 128) throw invalid();
        this.remember(complex);
        this.stack.push({ array: c === '[', path: !s ? '' : this.path || '-', field: '', phase: c === '[' ? 'firstValue' : 'firstKey' });
      } else if (c === '"') { this.quoted = true; this.key = false; }
      else if (/[-0-9tfn]/.test(c)) this.atom = c;
      else throw invalid();
    }
  }
  finish() {
    this.decoder.decode();
    if (this.quoted || this.stack.length || this.atom) throw invalid();
    return this.started;
  }
}
export interface JsonFrame {
  bytes: number; outline: Outline; value?: any; envelopeOnly: boolean;
}
export class JsonLines {
  readonly limits: Required<LineLimits>;
  private buffer = Buffer.alloc(0);
  private scan = new Outline();
  private size = 0;
  private skipping = false;
  constructor(limits: Partial<LineLimits>, private onInvalid?: () => void) {
    this.limits = { maxLineBytes: limits.maxLineBytes ?? lineDefaults.maxLineBytes,
      maxProjectionLineBytes: limits.maxProjectionLineBytes ?? lineDefaults.maxProjectionLineBytes,
      maxDrainBytes: limits.maxDrainBytes ?? lineDefaults.maxDrainBytes,
      partialFrameIdleMs: limits.partialFrameIdleMs ?? lineDefaults.partialFrameIdleMs };
    const l = this.limits;
    if (Object.values(l).some(n => !Number.isSafeInteger(n) || n <= 0) ||
        l.maxLineBytes > lineDefaults.maxLineBytes || l.maxLineBytes > l.maxProjectionLineBytes ||
        l.maxProjectionLineBytes > l.maxDrainBytes || l.partialFrameIdleMs > 2147483647)
      throw new RangeError('Invalid JSON line limits. Check maxLineBytes (up to 4 MiB), maxProjectionLineBytes and maxDrainBytes.');
  }
  get partial() { return this.size > 0; }
  private append(part: Buffer) {
    const next = this.size + part.length;
    if (next > this.limits.maxDrainBytes) throw new Error('Agent record exceeded maxDrainBytes (' + this.limits.maxDrainBytes + ' bytes).');
    // Even the first large chunk may contain an entire giant string.
    for (let start = 0; start < part.length; start += 65536) this.scan.push(part.subarray(start, start + 65536));
    if (next <= this.limits.maxLineBytes && this.scan.nodes <= 100000) {
      if (next > this.buffer.length) {
        const fresh = Buffer.allocUnsafe(Math.min(this.limits.maxLineBytes, Math.max(next, 1024, this.buffer.length * 2)));
        this.buffer.copy(fresh, 0, 0, this.size); this.buffer = fresh;
      }
      part.copy(this.buffer, this.size);
    } else if (this.buffer.length) this.buffer = Buffer.alloc(0);
    this.size = next;
  }
  private reset() {
    this.buffer = Buffer.alloc(0); this.scan = new Outline(); this.size = 0; this.skipping = false;
  }
  *push(chunk: Buffer, count?: (n: number) => void): Generator<JsonFrame> {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start), end = lf < 0 ? chunk.length : lf;
      count?.(end - start + (lf < 0 ? 0 : 1));
      let frame: JsonFrame | undefined;
      if (!this.skipping) try {
        this.append(chunk.subarray(start, end));
        if (lf >= 0 && this.scan.finish()) {
          frame = { bytes: this.size, outline: this.scan, envelopeOnly: this.size > this.limits.maxProjectionLineBytes };
          if (this.buffer.length) frame.value = JSON.parse(this.buffer.toString('utf8', 0, this.size));
        }
      } catch (err) {
        if (!this.onInvalid) throw err;
        this.reset(); this.skipping = true; this.onInvalid();
      }
      start = end + 1;
      if (lf >= 0) this.reset();
      if (frame) yield frame;
    }
  }
  *finish() { if (this.partial) yield* this.push(Buffer.from('\n')); }
}
