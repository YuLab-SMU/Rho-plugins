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

// One pull, one record. The SDK reads again before its async handlers settle,
// so handler payloads count against a second budget until the reply is written.
export function acpStream(input: Readable, output: Writable, limits: AgentProcessLimits, hooks: {
  count(n: number): void; omitted(frame: JsonFrame, permission?: boolean): void;
  failure(reason: string): void;
}): Stream {
  const lines = new JsonLines(limits);
  const capacity = limits.maxPendingRequests ?? 32, bytes = limits.maxPendingBytes ?? 8388608;
  const writeLimit = limits.maxWriteBytes ?? 8388608;
  const inbound = new Map<string | number, number>(), outbound = new Set<string | number>();
  let held = 0, queued = 0, closed = false, timer: NodeJS.Timeout | undefined;
  let writes = Promise.resolve();
  function write(message: AnyMessage) {
    const data = Buffer.from(JSON.stringify(message) + '\n');
    const request = 'method' in message && 'id' in message;
    if (closed || queued + data.length > writeLimit - (request ? Math.min(262144, writeLimit / 4) : 0))
      return Promise.reject(new Error('ACP output queue exceeded maxWriteBytes.'));
    if (request && message.id != null) {
      if (outbound.size >= capacity) return Promise.reject(new Error('Too many pending ACP requests.'));
      outbound.add(message.id);
    }
    queued += data.length;
    const sent = writes.then(() => new Promise<void>((resolve, reject) => {
      if (closed) return reject(new Error('ACP transport closed.'));
      const watchdog = setTimeout(() => reject(new Error('ACP pipe stopped accepting writes.')), limits.connectTimeoutMs);
      watchdog.unref();
      output.write(data, err => { clearTimeout(watchdog); if (err) reject(err); else resolve(); });
    })).finally(() => { queued -= data.length; });
    writes = sent.catch(() => { closed = true; });
    return sent;
  }
  async function* receive() {
    let records = 0, scanned = 0;
    const frames = async function* () {
      for await (const chunk of input) {
        clearTimeout(timer);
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
            if (!frame.value || inbound.size >= capacity || held + frame.bytes > bytes) {
              const permission = method === 'session/request_permission';
              if (permission) hooks.omitted(frame, true);
              await write( permission
                ? { jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } }
                : { jsonrpc: '2.0', id, error: { code: -32600, message: 'ACP record or pending request limit exceeded.' } });
              continue;
            }
            inbound.set(id, frame.bytes); held += frame.bytes;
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
    } finally { clearTimeout(timer); }
  }
  const iterator = receive();
  return {
    readable: new ReadableStream<AnyMessage>({
      async pull(controller) {
        const next = await iterator.next();
        if (closed) return;
        if (next.done) controller.close(); else controller.enqueue(next.value);
      },
      cancel() {
        closed = true; clearTimeout(timer); input.destroy();
        inbound.clear(); outbound.clear(); void iterator.return(undefined).catch(() => {});
      }
    }, { highWaterMark: 0 }),
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        await write(message);
        if (!('method' in message) && message.id != null) {
          held -= inbound.get(message.id) ?? 0; inbound.delete(message.id);
        }
      }
    })
  };
}
