import type { ChildProcess } from 'node:child_process';
import { digest, Fault, requireThat } from '@rho-workspace/plugin-contracts';
import { documentScript } from './remote-document.js';
import { readList, type Place, type Transport } from './places.js';
import { signalGroup } from './process-group.js';

type Action = 'ping' | 'list' | 'read';
interface Header { seq: number; kind: string; size: number; root?: string; digest?: string; message?: string; cut?: boolean }
const marker = Buffer.from('\x1eRHO\x1e');
const disconnected = 'The Hoploom file connection closed. Try again to reconnect.';

// A single Hoploom exec stream per opted-in project location. No shell input,
// changes or session setup. Serial framing keeps binary file bytes separate
// from headers even if stdout splits a header or contains the marker itself.
export class FileConnection {
  private child: Promise<ChildProcess>;
  private stream!: AsyncIterator<Buffer>;
  private turn: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private seq = 0;
  private idle?: NodeJS.Timeout;
  private ended?: Fault;
  constructor(transport: Transport, place: Place, cwd: string,
    private location: { root: string },
    private limits: { remoteListTimeoutMs: number; remoteBrowseIdleMs: number; remoteBrowseQueue: number; remoteListBytes: number; remoteEntries: number },
    private onClose: () => void) {
    this.child = transport.spawn(place, ['python3', '-I', '-u', '-c', documentScript, '--browse', place.folder], cwd).then(child => {
      const lost = () => this.close();
      child.once('error', lost);
      child.once('close', lost);
      child.stdin!.on('error', lost);
      child.stdout!.on('error', lost);
      child.stderr!.resume();
      this.stream = child.stdout![Symbol.asyncIterator]();
      return child;
    });
  }

  close(message = disconnected) {
    if (this.ended) return;
    this.ended = new Fault('unavailable', message);
    clearTimeout(this.idle);
    this.onClose();
    void this.child.then(child => {
      child.stdin!.end();
      child.stdout!.destroy();
      // Normally EOF ends the remote loop. Reap a stalled owned process group.
      const timer = setTimeout(() => {
        if (child.pid && child.exitCode === null && child.signalCode === null) void signalGroup(child.pid, 'SIGKILL');
      }, 500);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }, () => {});
  }

  private async frame(seq: number, maximum: number) {
    const chunks: Buffer[] = [];
    let length = 0, offset = 0, header: Header | undefined;
    while (true) {
      const next = await this.stream.next();
      if (next.done || this.ended) throw new Error(disconnected);
      chunks.push(next.value);
      length += next.value.length;
      if (length > maximum + 8192) throw new Error('Oversized frame');
      if (!header) {
        const buffer = Buffer.concat(chunks);
        const start = buffer.indexOf(marker);
        const end = start < 0 ? -1 : buffer.indexOf(10, start + marker.length);
        if (end < 0 && length < 8192) continue;
        if (end < 0 || end >= 8192) throw new Error('Invalid header');
        header = JSON.parse(buffer.subarray(start + marker.length, end).toString()) as Header;
        if (header.seq !== seq || !Number.isSafeInteger(header.size) || header.size < 0 || header.size > maximum) throw new Error('Invalid frame');
        offset = end + 1;
      }
      if (length > offset + header.size) throw new Error('Unexpected data');
      if (length === offset + header.size) return { header, bytes: Buffer.concat(chunks).subarray(offset) };
    }
  }

  private async request(action: Action, relative: string, maximum: number) {
    requireThat(this.queued < this.limits.remoteBrowseQueue, 'limit', 'Too many file reads. Try again shortly.', { limit: 'remoteBrowseQueue' });
    clearTimeout(this.idle);
    this.queued++;
    const timeout = setTimeout(() => this.close('The server took too long to answer. Try again to reconnect.'), this.limits.remoteListTimeoutMs);
    const run = this.turn.then(async () => {
      if (this.ended) throw this.ended;
      let frame;
      try {
        const child = await this.child;
        const seq = ++this.seq;
        child.stdin!.write(JSON.stringify([seq, action, relative, maximum, this.location.root]) + '\n');
        frame = await this.frame(seq, maximum);
      } catch {
        this.close();
        throw this.ended;
      }
      const { header, bytes } = frame;
      if (['limit', 'conflict', 'not_found', 'scope', 'condition', 'invalid'].includes(header.kind)) {
        throw new Fault(header.kind, String(header.message), header.kind === 'limit'
          ? { limit: action === 'list' ? 'remoteListBytes' : 'maxBufferBytes', maximum } : {});
      }
      if (header.kind !== action || (action !== 'list' && (!header.root || !/^[a-f0-9]{64}$/.test(header.root) ||
          (this.location.root !== '-' && this.location.root !== header.root))) || (action === 'read' && header.digest !== digest(bytes))) {
        this.close('The server sent an invalid file reply.');
        throw this.ended;
      }
      if (action === 'ping') this.location.root = header.root!;
      return frame;
    });
    this.turn = run.catch(() => {});
    try { return await run; }
    finally {
      clearTimeout(timeout);
      if (--this.queued === 0 && !this.ended) {
        this.idle = setTimeout(() => this.close(), this.limits.remoteBrowseIdleMs);
        this.idle.unref();
      }
    }
  }

  async ping() { await this.request('ping', '', 0); }
  async list(path: string) {
    const { bytes, header } = await this.request('list', path, this.limits.remoteListBytes);
    return readList({ out: bytes, code: 0, signal: null, err: '', timedOut: false, cut: !!header.cut }, this.limits.remoteEntries);
  }
  async read(path: string, maximum: number) {
    const { bytes, header } = await this.request('read', path, maximum);
    return { bytes, rootId: header.root! };
  }
}
