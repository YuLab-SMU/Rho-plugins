import * as fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { requireThat } from '@rho-workspace/plugin-contracts';

// Equal metadata can span multiple writes. Fingerprints can reject changes
// during a scan, but every claim about bytes needs its own digest.
const chunkBytes = 64 * 1024;
const fingerprint = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');

async function opened(file: string, maximum: number) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    requireThat(stat.isFile() && stat.size <= BigInt(maximum), 'limit', 'File exceeds the configured byte budget.', { limit: 'maxFileBytes', maximum });
    return { handle, stat, fingerprint: fingerprint(stat) };
  } catch (error) { await handle.close(); throw error; }
}

async function scan(handle: fs.FileHandle, maximum: number, target?: fs.FileHandle,
  page?: { offset: number; data: Buffer }) {
  const hash = createHash('sha256'), buffer = Buffer.alloc(Math.min(chunkBytes, maximum + 1));
  let bytes = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maximum - bytes + 1), bytes);
    if (!bytesRead) break;
    bytes += bytesRead;
    requireThat(bytes <= maximum, 'limit', 'File grew beyond the configured byte budget.', { limit: 'maxFileBytes', maximum });
    const part = buffer.subarray(0, bytesRead); hash.update(part);
    if (page) {
      // Return bytes from the very stream that was hashed, including when
      // a page straddles chunks or damage is outside the requested interval.
      const start = bytes - bytesRead;
      const left = Math.max(start, page.offset), right = Math.min(bytes, page.offset + page.data.length);
      if (left < right) part.copy(page.data, left - page.offset, left - start, right - start);
    }
    if (target) {
      let written = 0;
      while (written < bytesRead) {
        const result = await target.write(part, written, bytesRead - written);
        requireThat(result.bytesWritten > 0, 'storage', 'Artifact snapshot write did not advance.');
        written += result.bytesWritten;
      }
    }
  }
  return { digest: hash.digest('hex'), bytes };
}

export async function verifyFile(file: string, maximum: number, expected?: string) {
  const openedFile = await opened(file, maximum);
  try {
    const value = await scan(openedFile.handle, maximum);
    requireThat(fingerprint(await openedFile.handle.stat({ bigint: true })) === openedFile.fingerprint, 'stale', 'File changed while its bytes were checked.');
    requireThat(!expected || value.digest === expected, 'stale', 'File bytes differ from the selected resource version.');
    return value;
  } finally { await openedFile.handle.close(); }
}

export async function snapshotFile(source: string, directory: string, maximum: number, expected: string) {
  const from = await opened(source, maximum), temporary = path.join(directory, '.partial-' + randomUUID());
  let target: fs.FileHandle | undefined;
  try {
    target = await fs.open(temporary, 'wx', 0o600);
    const value = await scan(from.handle, maximum, target);
    requireThat(value.digest === expected && fingerprint(await from.handle.stat({ bigint: true })) === from.fingerprint, 'stale', 'Source changed while the artifact snapshot was written.');
    await target.sync(); await target.close(); target = undefined;
    await fs.rename(temporary, path.join(directory, expected));
    // Windows refuses to flush a directory (EPERM); NTFS journals the rename itself.
    if (process.platform !== 'win32') {
      const durableDirectory = await fs.open(directory, 'r');
      try { await durableDirectory.sync(); } finally { await durableDirectory.close(); }
    }
  } finally { await target?.close(); await from.handle.close(); await fs.rm(temporary, { force: true }); }
}

export async function readRange(file: string, maximum: number, version: string, offset: number, length: number) {
  const source = await opened(file, maximum);
  try {
    const total = Number(source.stat.size);
    requireThat(offset <= total, 'invalid', 'Offset is beyond the resource.');
    const data = Buffer.alloc(Math.min(length, total - offset));
    const value = await scan(source.handle, maximum, undefined, { offset, data });
    requireThat(value.bytes === total && value.digest === version &&
      fingerprint(await source.handle.stat({ bigint: true })) === source.fingerprint,
      'stale', 'Stored bytes differ from the selected resource version.');
    return { data, total };
  } finally { await source.handle.close(); }
}

// One bounded comparison window shared by the service's short-lived Files
// owners. Never trust a timestamp, a path, or a cached digest as proof of
// current content. Each page must match BOTH streams, even outside its range.
// Exact equality to previously hashed blocks avoids hashing those bytes again.
export class PageVerifier {
  readonly snapshots = new SnapshotReads();
  private expiry?: NodeJS.Timeout;
  private saved?: { version: string; size: number; blocks: Buffer[] };
  private busy = false;
  private scratch?: [Buffer, Buffer];
  private readonly blockSize = 1024 * 1024;

  async page(original: string, snapshot: string, version: string, size: number, maximum: number,
      budget: number, offset: number, length: number) {
    if (this.busy || size <= length || !Number.isSafeInteger(size) || !Number.isSafeInteger(budget) ||
        size > budget || size > maximum) {
      await verifyFile(original, maximum, version);
      return readRange(snapshot, maximum, version, offset, length);
    }
    this.busy = true;
    try {
      // Always open by the freshly confined paths. A concurrent caller uses
      // private streaming buffers and never borrows these comparison blocks.
      if (this.saved?.version !== version || this.saved.size !== size) {
        this.saved = undefined;
        const blocks: Buffer[] = [];
        const source = await opened(snapshot, maximum);
        try {
          requireThat(Number(source.stat.size) === size, 'stale', 'Stored resource length changed.');
          const hash = createHash('sha256');
          for (let at = 0; at < size; at += this.blockSize) {
            const block = Buffer.allocUnsafe(Math.min(size - at, this.blockSize));
            await readFully(source.handle, block, at);
            hash.update(block);
            blocks.push(block);
          }
          requireThat(hash.digest('hex') === version &&
            fingerprint(await source.handle.stat({ bigint: true })) === source.fingerprint,
            'stale', 'Stored bytes differ from the selected resource version.');
        } finally { await source.handle.close(); }
        this.saved = { version, size, blocks };
        await verifyFile(original, maximum, version);
      } else {
        const scratch = this.scratch ??= [Buffer.allocUnsafe(this.blockSize), Buffer.allocUnsafe(this.blockSize)];
        const blocks = this.saved.blocks;
        const check = async (file: string, work: Buffer) => {
          const source = await opened(file, maximum);
          try {
            requireThat(Number(source.stat.size) === size, 'stale', 'Resource length changed.');
            let at = 0;
            for (const block of blocks) {
              const bytes = work.length === block.length ? work : work.subarray(0, block.length);
              await readFully(source.handle, bytes, at);
              requireThat(bytes.equals(block), 'stale', 'File bytes differ from the selected resource version.');
              at += block.length;
            }
            requireThat(fingerprint(await source.handle.stat({ bigint: true })) === source.fingerprint,
              'stale', 'File changed while its bytes were checked.');
          } finally { await source.handle.close(); }
        };
        const results = await Promise.allSettled([check(original, scratch[0]), check(snapshot, scratch[1])]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      }
      requireThat(offset <= size, 'invalid', 'Offset is beyond the resource.');
      const data = Buffer.alloc(Math.min(length, size - offset));
      for (let pos = 0; pos < data.length;) {
        const at = offset + pos;
        const block = this.saved.blocks[Math.floor(at / this.blockSize)]!;
        pos += block.copy(data, pos, at % this.blockSize);
      }
      return { data, total: size };
    } finally {
      this.busy = false;
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => {
        if (!this.busy) { this.saved = undefined; this.scratch = undefined; }
      }, 30000);
      this.expiry.unref();
    }
  }
}

async function readFully(handle: fs.FileHandle, bytes: Buffer, at: number) {
  for (let filled = 0; filled < bytes.length;) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, at + filled);
    requireThat(bytesRead > 0, 'stale', 'File changed while its bytes were checked.');
    filled += bytesRead;
  }
}

// A cursor is an optimization for assembling one immutable version. It is
// not a grant. The server checks the caller, current catalog and paths on
// every request. The first and last page check both complete files. Each
// intermediate page verifies all overlapping blocks of both files against
// the first snapshot, so readers never mix versions, even at equal stamps.
type ReadIndex = {
  scope: string; next: number; expires: number; hashes: Buffer[];
  sourceStamp: string; snapshotStamp: string;
};
export class SnapshotReads {
  private indices = new Map<string, ReadIndex>();
  private building = 0;

  async page(scope: string, cursor: string, original: string, snapshot: string, version: string, total: number,
      offset: number, length: number, limits: { maxFileBytes: number; maxSnapshotReads: number; snapshotReadMs: number }) {
    const { maxFileBytes: maximum, maxSnapshotReads, snapshotReadMs } = limits;
    requireThat(Number.isSafeInteger(total) && total >= 0 && total <= maximum && offset <= total,
      'invalid', 'The selected range is outside the stored resource.');
    for (const [key, index] of this.indices) if (index.expires <= performance.now()) this.indices.delete(key);
    const index = this.indices.get(cursor);
    const next = Math.min(total, offset + length);
    const continuing = index && index.scope === scope && index.next === offset;
    if (continuing) this.indices.delete(cursor);
    // A displaced/expired cursor, random access, or a full pool falls back to
    // an independent verified page. No client needs to retry a lost response.
    const opening = cursor === 'start' && offset === 0 && maxSnapshotReads > this.indices.size + this.building && snapshotReadMs > 0;
    if ((!opening && !continuing) || next === total) return;
    this.building++;
    try {
      const source = await opened(original, maximum);
      try {
        const stored = await opened(snapshot, maximum);
        try {
          requireThat(source.stat.size === BigInt(total) && stored.stat.size === BigInt(total),
            'stale', 'The resource length changed during the read.');
          const data = Buffer.alloc(next - offset);
          const left = Buffer.allocUnsafe(chunkBytes), right = Buffer.allocUnsafe(chunkBytes);
          const hashes = continuing ? index.hashes : [];
          const whole = continuing ? null : createHash('sha256');
          if (continuing) requireThat(index.sourceStamp === source.fingerprint && index.snapshotStamp === stored.fingerprint,
            'stale', 'A file changed during the snapshot read.');
          const start = continuing ? Math.floor(offset / chunkBytes) * chunkBytes : 0;
          for (let at = start; at < (continuing ? next : total); at += chunkBytes) {
            const n = Math.min(total - at, chunkBytes);
            const a = left.subarray(0, n), b = right.subarray(0, n);
            await readFully(source.handle, a, at);
            await readFully(stored.handle, b, at);
            const hash = createHash('sha256').update(b).digest();
            requireThat(a.equals(b) && (!continuing || hash.equals(hashes[at / chunkBytes]!)),
              'stale', 'A snapshot block no longer matches the requested version.');
            if (whole) { whole.update(b); hashes.push(hash); }
            const lo = Math.max(offset, at), hi = Math.min(next, at + n);
            if (hi > lo) b.copy(data, lo - offset, lo - at, hi - at);
          }
          requireThat((!whole || whole.digest('hex') === version) &&
            source.fingerprint === fingerprint(await source.handle.stat({ bigint: true })) &&
            stored.fingerprint === fingerprint(await stored.handle.stat({ bigint: true })),
            'stale', 'File changed during the snapshot read.');
          const nextSnapshotCursor = randomUUID();
          this.indices.set(nextSnapshotCursor, { scope, next, hashes, expires: performance.now() + snapshotReadMs,
            sourceStamp: source.fingerprint, snapshotStamp: stored.fingerprint });
          return { data, total, nextSnapshotCursor };
        } finally { await stored.handle.close(); }
      } finally { await source.handle.close(); }
    } finally { this.building--; }
  }
}
