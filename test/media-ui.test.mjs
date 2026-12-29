import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readWhole } from '@rho-workspace/plugin-media/ui';
import { mediaUrl } from '../plugins/media/dist/ui-url.js';
const ref = { id: 'a'.repeat(64), version: 'b'.repeat(64) };
function source(data, limit = 4096) {
  const calls = [];
  return { calls, async call(method, input) {
    calls.push(input); assert.equal(method, 'resource.read');
    const size = input.maxBytes ?? limit; assert.ok(size <= limit);
    const end = Math.min(data.length, input.offset + size);
    return { resource: { ...ref, bytes: data.length }, encoding: 'base64', offset: input.offset, nextOffset: end, more: end < data.length, maxReadBytes: limit, data: data.subarray(input.offset, end).toString('base64') };
  } };
}
test('media negotiates a non-default owner page size and preserves every byte', async () => {
  const bytes = Buffer.from(Array.from({ length: 150 * 1024 }, (_, i) => i % 251)), client = source(bytes);
  assert.deepEqual(Buffer.from(await readWhole(client, 'p', ref)), bytes);
  assert.ok(client.calls.length > 30); assert.equal(client.calls[0].maxBytes, undefined);
  assert.ok(client.calls.slice(1).every(c => c.maxBytes === 4096));
});
test('oversized media is refused after metadata instead of downloading the whole file', async () => {
  const client = source(Buffer.alloc(100000));
  await assert.rejects(readWhole(client, 'p', ref, 8192), /display budget/); assert.equal(client.calls.length, 1);
});
test('media rejects inconsistent progress, changed references and early EOF', async () => {
  for (const override of [{ nextOffset: 0 }, { offset: 8 }, { resource: { ...ref, version: 'c'.repeat(64), bytes: 9000 } }, { more: false }]) {
    const client = source(Buffer.alloc(9000)), call = client.call.bind(client);
    client.call = async (...args) => ({ ...await call(...args), ...override });
    await assert.rejects(readWhole(client, 'p', ref), /in order|identity/);
  }
});
test('closing a media view cancels paging without another resource request', async () => {
  const controller = new AbortController(), client = source(Buffer.alloc(9000)), call = client.call.bind(client);
  client.call = async (...args) => { const page = await call(...args); controller.abort(); return page; };
  await assert.rejects(readWhole(client, 'p', ref, 10000, undefined, controller.signal), { name: 'AbortError' }); assert.equal(client.calls.length, 1);
});

test('a detached image retains its own URL until decoding succeeds or fails', async () => {
  for (const fails of [false, true]) {
    const pending = Promise.withResolvers();
    const first = mediaUrl(new Blob(['first'])), second = mediaUrl(new Blob(['second']));
    first.attach({ complete: false, decode: () => pending.promise });
    first.attach(null);
    first.release();
    second.attach({ complete: true });
    second.release();
    await assert.rejects(fetch(second.url));
    assert.equal(await (await fetch(first.url)).text(), 'first');
    if (fails) pending.reject(new Error('decoding cancelled'));
    else pending.resolve();
    await pending.promise.catch(() => {});
    await assert.rejects(fetch(first.url));
  }
  const unused = mediaUrl(new Blob(['unmounted before render']));
  unused.release();
  await assert.rejects(fetch(unused.url));
});
test('Office reader bounds inflated XML even for untrusted sizes and refuses broken packages', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  const { readOffice } = await import('../plugins/media/dist/ui-office.js');
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const oversized = new Uint8Array(12 * 1024 * 1024 + 1);
  const zip = zipSync({ 'word/document.xml': oversized });
  assert.throws(() => readOffice(zip, mime), /Preview limit/);
  new DataView(zip.buffer).setUint32(22, 1, true);
  assert.throws(() => readOffice(zip, mime), /Preview limit/);
  assert.throws(() => readOffice(zipSync({
    'word/document.xml': strToU8('<!DOCTYPE root><document/>'),
    'word/media/unused.bin': oversized,
  }), mime), /Cannot read/);
  assert.throws(() => readOffice(new Uint8Array([0x50, 0x4b, 3, 4, 0xff]), mime), /Cannot read/);
});
