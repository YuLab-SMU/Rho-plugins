import type { AnyMessage, Stream } from '@agentclientprotocol/sdk';
import type { Readable, Writable } from 'node:stream';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { JsonLines, type JsonFrame } from './json-lines.js';
import type { AgentProcessLimits } from './conversation.js';

// Data identity survives the SDK's RequestError mapper. A peer cannot forge
// this local condition by returning the same error code or message.
const lost = new WeakSet<object>();
export const localResponseLoss = (e: unknown) => lost.has((e as any)?.data);
export function frameLimit(limits: AgentProcessLimits) {
  return 'The ACP response exceeded maxLineBytes (' + limits.maxLineBytes + ' bytes) or its structural limit.';
}
export function diagnosticTail(previous: Buffer, chunk: Buffer, max = 4096) {
  if (chunk.length >= max) return Buffer.from(chunk.subarray(chunk.length - max));
  return Buffer.concat([previous.subarray(Math.max(0, previous.length + chunk.length - max)), chunk]);
}

// Includes retained wire payloads and reply reservations across owned connections.
// The framer buffer and decoded JS objects have separate structural limits.
let charged = 0;
type Reservation = { payload: number; reply: number };
export type Transport = Stream & {
  stats(): { bytes: number; inbound: number; outbound: number; writes: number; queued: number; timers: number;
    peakPending: number; peakBytes: number; peakWrite: number; peakWrites: number; global: number; received: number };
  submit<T>(params: unknown, send: () => Promise<T>, accepted?: () => void): Promise<T>;
};

// One pull, one record. The SDK reads again before its async handlers settle,
// so handler payloads count against a second budget until the reply is written.
export function acpStream(input: Readable, output: Writable, limits: AgentProcessLimits, hooks: {
  count(n: number): void; omitted(frame: JsonFrame, permission?: boolean): void;
  failure(reason: string): void;
}): Transport {
  const lines = new JsonLines(limits);
  const capacity = limits.maxPendingRequests ?? 32, bytes = limits.maxPendingBytes ?? 8388608;
  const writeLimit = limits.maxWriteBytes ?? 8388608;
  const globalLimit = limits.maxTransportBytes ?? 96 * 1024 * 1024;
  const messages = limits.maxWriteMessages ?? 128;
  const reserved = Math.min(262144, Math.floor(writeLimit / 4));
  const inbound = new Map<string | number, Reservation>(), outbound = new Set<string | number>();
  const submissions = new Map<object, number>();
  let received = 0, writing = 0, promised = 0, submitting = 0, pendingReplies = 0;
  let peakPending = 0, peakWrite = 0, peakWrites = 0, peakBytes = 0;
  let abortWrite: (() => void) | undefined;
  function measure() {
    peakPending = Math.max(peakPending, inbound.size);
    peakWrite = Math.max(peakWrite, queued + promised + submitting);
    peakWrites = Math.max(peakWrites, writing + pendingReplies + submissions.size);
    peakBytes = Math.max(peakBytes, held);
  }
  function room(size: number, control: boolean) {
    const pending = writing + pendingReplies + submissions.size;
    return pending < messages - (control ? 0 : Math.min(8, Math.floor(messages / 4))) &&
      size + queued + promised + submitting <= writeLimit - (control ? 0 : reserved) &&
      charged + size <= globalLimit - (control ? 0 : Math.min(reserved, globalLimit / 4));
  }
  function shutdown() {
    if (closed) return;
    closed = true; clearTimeout(timer); timer = undefined;
    charged -= held + promised + submitting;
    inbound.clear(); outbound.clear(); submissions.clear();
    held = promised = submitting = pendingReplies = 0;
    abortWrite?.(); input.destroy();
  }
  // The SDK serializes writes internally. Acquire the slot before calling it.
  async function submit<T>(params: unknown, send: () => Promise<T>, accepted?: () => void): Promise<T> {
    const cost = Buffer.byteLength(JSON.stringify(params)) + 128;
    if (closed || submissions.size + outbound.size >= capacity || !room(cost, false))
      throw new Error('ACP request capacity exceeded. Nothing was sent.');
    const token = {};
    submissions.set(token, cost); submitting += cost; charged += cost; measure();
    try { accepted?.(); return await send(); }
    finally { if (submissions.delete(token)) { submitting -= cost; charged -= cost; } }
  }
  let held = 0, queued = 0, closed = false, timer: NodeJS.Timeout | undefined;
  let writes = Promise.resolve();
  function write(message: AnyMessage) {
    const data = Buffer.from(JSON.stringify(message) + '\n');
    const request = 'method' in message && 'id' in message;
    // Convert admitted reservations to actual wire bytes. SDK writes are FIFO.
    if (request && submissions.size) {
      const token = submissions.keys().next().value!;
      const cost = submissions.get(token)!;
      submitting -= cost; charged -= cost; submissions.delete(token);
    } else if (!('method' in message) && message.id != null) {
      const entry = inbound.get(message.id);
      if (entry?.reply) { promised -= entry.reply; charged -= entry.reply; entry.reply = 0; pendingReplies--; }
    }
    if (closed || !room(data.length, !request))
      return Promise.reject(new Error('ACP output queue exceeded maxWriteBytes.'));
    if (request && message.id != null) {
      if (outbound.size >= capacity) return Promise.reject(new Error('Too many pending ACP requests.'));
      outbound.add(message.id);
    }
    queued += data.length; charged += data.length; writing++; measure();
    const sent = writes.then(() => new Promise<void>((resolve, reject) => {
      if (closed) return reject(new Error('ACP transport closed.'));
      let settled = false;
      function settle(err?: Error | null) {
        if (settled) return;
        settled = true; clearTimeout(watchdog); abortWrite = undefined;
        if (err) reject(err); else resolve();
      }
      const watchdog = setTimeout(() => settle(new Error('ACP pipe stopped accepting writes.')), limits.connectTimeoutMs);
      abortWrite = () => settle(new Error('ACP transport closed.'));
      watchdog.unref();
      try { output.write(data, settle); } catch { settle(new Error('ACP pipe is unavailable.')); }
    })).finally(() => { charged -= data.length; queued -= data.length; writing--; });
    writes = sent.catch(() => { if (!closed) { shutdown(); hooks.failure('The Agent pipe stopped accepting writes.'); } });
    return sent;
  }
  async function* receive() {
    let records = 0, scanned = 0;
    const frames = async function* () {
      for await (const chunk of input) {
        clearTimeout(timer); timer = undefined; received += chunk.length;
        for (const frame of lines.push(chunk, hooks.count)) yield frame;
        if (lines.partial) {
          timer = setTimeout(() => input.destroy(new Error('Incomplete ACP record exceeded partialFrameIdleMs.')), lines.limits.partialFrameIdleMs);
          timer.unref();
        }
      }
      yield* lines.finish();
    };
    try {
      for await (const frame of frames()) {
        if (closed) return;
        scanned += frame.bytes;
        if (++records >= 128 || scanned >= 1024 * 1024) { records = scanned = 0; await yieldToIO(); }
        const x = frame.outline, method = x.string('method');
        if (x.string('jsonrpc') !== '2.0' || x.has('method') !== !!method) throw new Error('Invalid ACP envelope.');
        const id = x.has('id') ? x.id() : undefined;
        if (method) {
          if (x.has('result') || x.has('error')) throw new Error('Ambiguous ACP envelope.');
          if (id !== undefined) {
            if (inbound.has(id)) throw new Error('Duplicate ACP request identity.');
            const reply = Buffer.byteLength(JSON.stringify(id)) + 2048;
            if (!frame.value || inbound.size >= capacity || held + frame.bytes > bytes || !room(reply, false)
              || charged + frame.bytes + reply > globalLimit - Math.min(reserved, globalLimit / 4)) {
              const permission = method === 'session/request_permission';
              if (permission) hooks.omitted(frame, true);
              await write(permission
                ? { jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } }
                : { jsonrpc: '2.0', id, error: { code: -32600, message: 'ACP record or pending request limit exceeded.' } });
              continue;
            }
            inbound.set(id, { payload: frame.bytes, reply }); held += frame.bytes;
            promised += reply; charged += frame.bytes + reply; pendingReplies++; measure();
          } else if (!frame.value) {
            if (method !== 'session/update') throw new Error('Unrecognized oversized ACP notification.');
            hooks.omitted(frame); continue;
          }
        } else {
          if (id === undefined || x.has('result') === x.has('error') || !outbound.delete(id))
            throw new Error('Unattributed ACP response.');
          if (!frame.value) {
            const data = {}; lost.add(data);
            yield { jsonrpc: '2.0' as const, id, error: { code: -32001, message: frameLimit(limits), data } };
            continue;
          }
        }
        yield frame.value as AnyMessage;
      }
    } catch (e) {
      if (!closed) hooks.failure(e instanceof RangeError || e instanceof SyntaxError || e instanceof TypeError
        ? 'The Agent sent an invalid JSON record.' : (e as Error).message);
      throw e;
    } finally { shutdown(); }
  }
  const iterator = receive();
  return {
    submit,
    stats: () => ({ bytes: held, inbound: inbound.size, outbound: outbound.size, queued: queued + promised + submitting,
      writes: writing + pendingReplies + submissions.size, timers: Number(!!timer) + Number(!!abortWrite),
      peakPending, peakWrite, peakWrites, peakBytes, global: charged, received }),
    readable: new ReadableStream<AnyMessage>({
      async pull(controller) {
        const next = await iterator.next();
        if (next.done || closed) controller.close(); else controller.enqueue(next.value);
      },
      cancel() {
        shutdown(); void iterator.return(undefined).catch(() => {});
      }
    }, { highWaterMark: 0 }),
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        await write(message);
        if (!('method' in message) && message.id != null) {
          const size = inbound.get(message.id)?.payload ?? 0;
          held -= size; charged -= size; inbound.delete(message.id);
        }
      }
    })
  };
}
