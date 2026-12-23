import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { MetadataFiles } from '@rho-workspace/plugin-contracts';
import { Documents } from '@rho-workspace/plugin-documents';

test('a rejected record batch preserves the document, undo and original merge base', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rho-metadata-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, '.rho/plugins/documents');
  const state = new Map();
  let reject = false;
  const files = new MetadataFiles({
    rhoDirectory: '.rho/db/state',
    handles: file => path.dirname(file) === folder,
    read: file => structuredClone(state.get(file)),
    names: dir => [...state.keys()].filter(file => path.dirname(file) === dir).map(file => path.basename(file)),
    async write(rows) {
      assert.ok(rows.every(row => path.dirname(row.file) === folder));
      if (reject) throw Error('full');
      for (const { file, value } of rows) {
        if (value === null) state.delete(file);
        else state.set(file, structuredClone(value));
      }
    },
  });
  const docs = new Documents(root, {}, undefined, files);
  await fs.writeFile(path.join(root, 'notes.md'), '可读');
  const first = await docs.open('notes.md', 'author');
  const edit = () => docs.edit(first.id, 1, [{ from: 0, to: 0, insert: 'A' }], 'group', 'author');
  reject = true;
  await assert.rejects(edit(), /full/);
  await assert.rejects(files.text(path.join(folder, first.id + '.base')), { code: 'ENOENT' });
  assert.equal((await docs.read(first.id)).content, '可读');
  reject = false;
  await edit();
  assert.equal(await files.text(path.join(folder, first.id + '.base')), '可读');
  assert.equal((await docs.peek('notes.md')).text, 'A可读');
  reject = true;
  await assert.rejects(docs.undo(first.id, 2, 'author'), /full/);
  assert.equal((await docs.read(first.id)).content, 'A可读');
  reject = false;
  assert.equal((await docs.undo(first.id, 2, 'author')).content, '可读');
  assert.equal(state.size, 1);
  assert.deepEqual(await fs.readdir(folder), []);
  await assert.rejects(files.commit([{ file: path.join(root, 'notes.md'), value: {} }]), { kind: 'scope' });
});
