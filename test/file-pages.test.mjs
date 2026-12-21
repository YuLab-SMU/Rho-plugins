import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Files } from '@rho-workspace/plugin-files';

test('file registration, verification and range reads never buffer entire source or snapshot files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-byte-pages-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = Buffer.alloc(3 * 1024 * 1024), file = path.join(root, 'large.bin');
  for (let i = 0; i < bytes.length; ++i) bytes[i] = i % 251;
  await fs.writeFile(file, bytes);
  const owner = new Files(root, 'p', { maxReadBytes: 4096 });
  const readFile = fs.readFile;
  fs.readFile = async (name, ...args) => { assert.ok(String(name) !== file && !String(name).includes('/snapshots/'), 'large bytes must use bounded IO'); return readFile(name, ...args); };
  try {
    const registered = await owner.register('large.bin', { operationId: 'source' }, 'available'), ref = { id: registered.id, version: registered.version };
    for (const offset of [0, 4096, 40960, 65535, 65536, bytes.length - 11, bytes.length]) {
      const page = await owner.read(ref, offset); assert.deepEqual(Buffer.from(page.data, 'base64'), bytes.subarray(offset, offset + 4096)); assert.equal(page.maxReadBytes, 4096);
    }
    await assert.rejects(owner.read(ref, 0, 0), { kind: 'limit' });
    await assert.rejects(owner.read(ref, 0, 4097), { kind: 'limit' });
    const handle = await fs.open(file, 'r+'); await handle.write(Buffer.from('changed'), 0, 7, 4096); await handle.close();
    await assert.rejects(owner.read(ref, 4096), { kind: 'stale' });
  } finally { fs.readFile = readFile; }
});

test('comparison blocks and sequential snapshot cursors preserve exact ranges, isolation and cold fallback', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-file-sequence-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = Buffer.alloc(3 * 1024 * 1024 + 19);
  for (let i = 0; i < data.length; ++i) data[i] = (i + (i >>> 16)) % 251;
  await fs.writeFile(path.join(root, 'input'), data);
  const files = new Files(root, 'p', { maxReadBytes: 100003, maxSnapshotReads: 1 });
  const r = await files.register('input', { operationId: 'test' }, 'available');
  const original = path.join(root, 'input');
  const stored = path.join(root, (await files.list())[0].storage);
  const page = (offset, cursor, caller = 'A') => files.read(r, offset, undefined, cursor, caller);
  const check = p => assert.deepEqual(Buffer.from(p.data, 'base64'), data.subarray(p.offset, p.nextOffset));
  for (const off of [0, 65532, 1000000, 2050000, data.length]) check(await page(off));
  const first = await page(0, 'start');
  check(first);
  assert.ok(first.nextSnapshotCursor);
  assert.equal((await page(0, 'start')).nextSnapshotCursor, undefined);
  for (const [offset, principal] of [[first.nextOffset, 'B'], [10, 'A']]) {
    const independent = await page(offset, first.nextSnapshotCursor, principal);
    check(independent);
    assert.equal(independent.nextSnapshotCursor, undefined);
  }
  let p = first;
  while (p.more) {
    const next = await page(p.nextOffset, p.nextSnapshotCursor);
    assert.equal(!!next.nextSnapshotCursor, next.more);
    check(next);
    p = next;
  }
  assert.equal(p.nextOffset, data.length);
  assert.equal((await page(first.nextOffset, first.nextSnapshotCursor)).nextSnapshotCursor, undefined);
  // A later change entirely outside a requested page also invalidates a standalone read.
  for (const name of [original, stored]) {
    const before = await page(0, 'start');
    const other = Buffer.from(data);
    other[other.length - 1] ^= 127;
    await fs.writeFile(name, other);
    await assert.rejects(page(0), { kind: 'stale' });
    await assert.rejects(page(before.nextOffset, before.nextSnapshotCursor), { kind: 'stale' });
    await fs.writeFile(name, data);
    check(await page(0));
  }
  files.limits.maxReadCacheBytes = 0;
  files.limits.maxSnapshotReads = 0;
  check(await page(0, 'start'));
  assert.equal((await page(0, 'start')).nextSnapshotCursor, undefined);
});
