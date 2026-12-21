import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '@rho-workspace/plugin-contracts';
import { Files, verifyArtifacts } from '@rho-workspace/plugin-files';

async function setup(t, values, limits = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-verified-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const save = (name, bytes) => fs.writeFile(path.join(root, name), bytes);
  const items = values.map((v, i) => ({ path: i + '.txt', sha256: digest(v), bytes: Buffer.byteLength(v) }));
  const manifest = { schemaVersion: 1, complete: true, artifacts: items };
  await save('inventory.json', JSON.stringify(manifest));
  for (const [i, v] of values.entries()) await save(i + '.txt', v);
  const run = { projectId: 'test', operationId: 'one', core: { caller: 'one', requestId: 'request' },
    plan: { code: '', output: '.', completion: 'inventory.json',
      source: { artifacts: items.map(item => ({ kind: 'file', path: item.path, format: { mimeType: 'text/plain' } })) } } };
  const files = new Files(root, 'test', limits);
  const check = publish => verifyArtifacts(root, run, files, publish);
  return { root, run, files, save, check, manifest };
}

test('the whole check has one visibility boundary, one charge per digest and no premature reads', async t => {
  const { root, files, check } = await setup(t, ['abc', 'abc', 'def'], { maxArtifactBytes: 6 });
  await assert.rejects(check(async batch => {
    assert.equal(batch.resources.length, 3);
    assert.deepEqual(await files.list(), []);
    await assert.rejects(files.read(batch.resources[0], 0), { kind: 'not_found' });
    throw new Error('before publication');
  }), /before publication/);
  assert.deepEqual(await files.list(), []);
  const result = await check();
  assert.equal(result.resources.length, 3);
  assert.equal((await fs.readdir(path.join(root, '.rho/plugins/snapshots'))).length, 2);
  assert.ok(result.resources.every(r => !('storage' in r)));
  assert.deepEqual(await new Files(root, 'test').list(), await files.list());
});

test('limits, duplicate declarations, changed final bytes and invalid manifests leave nothing visible', async t => {
  for (const limits of [{ maxArtifactBytes: 5 }, { maxResources: 1 }, { maxFileBytes: 2 }, { maxReadBytes: 8 }]) {
    const { check, files } = await setup(t, ['abc', 'def'], limits);
    await assert.rejects(check(), { kind: 'limit' });
    assert.deepEqual(await files.list(), []);
  }
  const { check, files, save, run, manifest } = await setup(t, ['abc', 'def']);
  await save('1.txt', 'BAD');
  await assert.rejects(check(), { kind: 'condition' });
  await save('1.txt', 'def');
  const declarations = run.plan.source.artifacts;
  run.plan.source.artifacts = [...declarations, declarations[1]];
  await assert.rejects(check(), { kind: 'condition' });
  run.plan.source.artifacts = declarations;
  for (const list of [[null], manifest.artifacts.slice(0, 1), [manifest.artifacts[0], manifest.artifacts[0]]]) {
    await save('inventory.json', JSON.stringify({ ...manifest, artifacts: list }));
    await assert.rejects(check(), { kind: 'condition' });
  }
  assert.deepEqual(await files.list(), []);
  assert.deepEqual((await (await setup(t, [])).check()).resources, []);
});

test('a known version is protected against re-registration, drift and damaged storage', async t => {
  const { root, run, files, check, save } = await setup(t, ['abc']);
  const original = await check();
  const [stored] = await files.list();
  await save('0.txt', 'def');
  await assert.rejects(files.register('0.txt', stored.provenance, 'available', {}, run.plan.source.artifacts[0]), { kind: 'condition' });
  await assert.rejects(files.read(stored, 0), { kind: 'stale' });
  await save('0.txt', 'abc');
  await save(stored.storage, 'def');
  await assert.rejects(check(), { kind: 'stale' });
  await fs.unlink(path.join(root, stored.storage));
  await assert.rejects(check(), { kind: 'condition' });
  assert.equal((await files.list())[0].version, original.resources[0].version);
});

test('a parallel capture and registration survive publication and interrupted cleanup', async t => {
  const { check, save, root, files } = await setup(t, ['abc', 'def']);
  await save('other.txt', 'original');
  const second = new Files(root, 'test');
  await Promise.all([check(), second.capture('other.txt'), files.register('other.txt', { operationId: 'other' }, 'available')]);
  const rows = await files.list();
  assert.equal(new Set(rows.map(r => r.id)).size, 4);
  await save('.rho/plugins/pending-snapshots.json', JSON.stringify([digest('abc')]));
  await check();
  assert.equal(await fs.readFile(path.join(root, '.rho/plugins/snapshots', digest('abc')), 'utf8'), 'abc');
});

test('identical file metadata cannot transfer a verified version to other bytes', async t => {
  // Model a filesystem where two equal-size writes share the same timestamps.
  const { root, run, files, check, save } = await setup(t, ['abc']);
  const stamps = new Map();
  const open = fs.open;
  fs.open = async (file, ...args) => {
    const handle = await open(file, ...args);
    if (typeof file === 'string' && file.startsWith(root + path.sep)) {
      const stat = handle.stat.bind(handle);
      handle.stat = async options => {
        const current = await stat(options);
        if (options?.bigint && current.isFile() && current.size === 3n) {
          if (!stamps.has(file)) stamps.set(file, current);
          return stamps.get(file);
        }
        return current;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = open; syncBuiltinESMExports(); });
  const original = await check();
  const [stored] = await files.list();
  const page = await files.read(stored, 1, 1);
  assert.equal(Buffer.from(page.data, 'base64').toString(), 'b');
  await save('0.txt', 'def');
  await assert.rejects(files.register('0.txt', stored.provenance, 'available', {}, run.plan.source.artifacts[0]), { kind: 'condition' });
  await assert.rejects(check(), { kind: 'condition' });
  await assert.rejects(files.read(stored, 1, 1), { kind: 'stale' });
  await save('0.txt', 'abc');
  // Corruption outside the requested page must invalidate it too.
  await save(stored.storage, 'abz');
  await assert.rejects(files.read(stored, 1, 1), { kind: 'stale' });
  await assert.rejects(check(), { kind: 'stale' });
  assert.equal((await files.list())[0].version, original.resources[0].version);
});
