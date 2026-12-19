import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Documents } from '@rho-workspace/plugin-documents';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { DocumentSync } from '../plugins/documents/dist/ui-model.js';

const posix = { skip: process.platform === 'win32' && 'The disposable server uses POSIX permissions and a shell.' };
const author = 'browser:local';
const change = (doc, changeId) => ({ changeId, expectedRevision: doc.revision });
const edit = (docs, doc, content) => docs.edit(doc.id, doc.version, [{ from: 0, to: doc.content.length, insert: content }], 'typed', author, change(doc, 'edit-' + doc.version));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-direct-'));
  const project = path.join(root, 'local'), folder = path.join(root, 'server folder');
  const hoploom = path.join(root, 'hoploom');
  const host = new KernelHost(project, { hoploom, ssh: '/missing' });
  t.after(async () => { await host.close(); await fs.rm(root, { recursive: true, force: true }); });
  await fs.mkdir(project);
  await fs.mkdir(folder);
  await fs.writeFile(hoploom, `#!/bin/sh
if [ "$1" = server ]; then echo '[{"alias":"demo"}]'; exit; fi
[ "$1" = exec ] && [ "$2" = demo ] || exit 1
binary=no
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
  if [ "$1" = --stdin-binary ]; then binary=yes; fi
  shift
done
shift
if [ "$binary" = yes ]; then exec "$@"; else exec "$@" </dev/null; fi
`, { mode: 0o755 });
  const docs = new Documents(project, { maxBufferBytes: 256 });
  const server = { destination: 'demo', folder, placeId: 'demo', via: 'hoploom' };
  await host.setPlace({ place: server }, author);
  const access = host.serverDocument.bind(host);
  const open = name => docs.open(name, author, server, access);
  const save = doc => docs.save(doc.id, doc.version, doc.diskDigest, author, change(doc, 'save-' + doc.revision), access);
  return { docs, server, host, folder, project, access, open, save };
}

test('remote text has one retained owner, native write conditions, mode, history and no project copy', posix, async t => {
  const { docs, server, host, folder, project, access, open, save } = await fixture(t);
  const name = "测量 '$(echo no)'.R", file = path.join(folder, name);
  await fs.writeFile(file, 'a <- 1\nb <- 2\n', { mode: 0o750 });
  const doc = await open(name);
  assert.equal(doc.path, 'server://demo/' + name);
  const updated = await edit(docs, doc, 'a <- 3\nb <- 2\n');
  assert.equal((await open(name)).id, updated.id);
  assert.equal((await new Documents(project).read(doc.id)).content, updated.content);
  await assert.rejects(docs.open(name, author, server), { kind: 'unauthorized' });
  await assert.rejects(docs.open(doc.path, author), { kind: 'scope' });
  await assert.rejects(docs.save(doc.id, updated.version, updated.diskDigest, author, change(updated, 'forbidden')), { kind: 'unauthorized' });
  await fs.writeFile(file, 'a <- 1\nb <- 4\n');
  await assert.rejects(save(updated), { kind: 'conflict' });
  assert.equal((await docs.read(doc.id)).pendingSave, undefined);
  assert.equal(await fs.readFile(file, 'utf8'), 'a <- 1\nb <- 4\n');
  const merged = await open(name);
  assert.equal(merged.content, 'a <- 3\nb <- 4\n');
  const saved = await save(merged);
  assert.equal(saved.dirty, false);
  assert.equal((await save(merged)).revision, saved.revision);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o750);
  assert.equal(await fs.readFile(file, 'utf8'), merged.content);
  const again = await edit(docs, saved, 'oops');
  const undo = await docs.undoOwn(doc.id, again.version, author, change(again, 'undo'));
  assert.equal(undo.content, merged.content);
  assert.equal(undo.dirty, false);
  assert.equal((await save(await edit(docs, undo, ''))).content, '');
  assert.equal((await fs.stat(file)).size, 0);
  assert.deepEqual(await fs.readdir(project), ['.rho']);
  assert.deepEqual((await host.places()).copies, []);
  assert.deepEqual(await fs.readdir(folder), [name]);
  assert.equal((await docs.restore(saved, author)).state, 'conflict');
  await assert.rejects(docs.open(name, author, { ...server, destination: 'another' }, access), { kind: 'scope' });
});

test('server document access refuses out-of-root paths, links, binary, excess bytes and target changes', posix, async t => {
  const { docs, server, host, folder, project, open, save } = await fixture(t);
  for (const name of ['', '/etc/passwd', '../outside', '.git/config', '.rho/x', 'a//b', './file']) await assert.rejects(open(name), { kind: 'scope' });
  await fs.symlink(project, path.join(folder, 'link'));
  for (const name of ['link', 'link/file']) await assert.rejects(open(name), { kind: 'scope' });
  const file = path.join(folder, 'test.R');
  await assert.rejects(open('test.R'), { kind: 'not_found' });
  for (const binary of [Buffer.from([0]), Buffer.from([255])]) {
    await fs.writeFile(file, binary);
    await assert.rejects(open('test.R'), { kind: 'invalid' });
  }
  await fs.writeFile(file, 'x'.repeat(257));
  await assert.rejects(open('test.R'), { kind: 'limit' });
  await fs.writeFile(file, 'first');
  const draft = await edit(docs, await open('test.R'), 'second');
  await fs.link(file, file + '-other');
  await assert.rejects(save(draft), { kind: 'scope' });
  await fs.unlink(file + '-other');
  await fs.rename(folder, folder + '-old');
  await fs.mkdir(folder);
  await fs.writeFile(file, 'first');
  await assert.rejects(save(draft), { kind: 'scope' });
  assert.notEqual((await open('test.R')).id, draft.id);
  await host.setPlace({ place: { ...server, folder: folder + '-old' } }, author);
  await assert.rejects(save(draft), { kind: 'scope' });
  assert.equal((await docs.read(draft.id)).content, draft.content);
  assert.equal(await fs.readFile(file, 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(folder + '-old', 'test.R'), 'utf8'), 'first');
});

test('a missing server reply retains the original save across reconnect without a second replacement', posix, async t => {
  const { docs, folder, access, open } = await fixture(t);
  const file = path.join(folder, 'notes.md');
  await fs.writeFile(file, 'before');
  const draft = await edit(docs, await open('notes.md'), 'after');
  const calls = [];
  let lose = true;
  const client = { async call(method, b) {
    if (method === 'document.read') return docs.read(b.documentId);
    assert.equal(method, 'document.save');
    calls.push(b.changeId);
    return docs.save(b.documentId, b.expectedVersion, b.expectedDiskDigest, author, b, async (...args) => {
      const result = await access(...args);
      if (lose) {
        lose = false;
        throw Object.assign(new Error('Disconnected'), { kind: 'unavailable', details: { writeUnconfirmed: true } });
      }
      return result;
    });
  } };
  const sync = new DocumentSync(client, 'project', draft.id, author);
  await sync.load();
  assert.equal(await sync.save(), false);
  assert.equal(sync.confirmed.pendingSave.change.changeId, calls[0]);
  const written = await fs.stat(file);
  const next = new DocumentSync(client, 'project', draft.id, author);
  await next.load();
  assert.equal(await next.save(), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.equal((await fs.stat(file)).ino, written.ino);
  assert.equal((await docs.read(draft.id)).dirty, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'after');
});
