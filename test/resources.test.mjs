import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Files, verifyArtifacts } from '@rho-workspace/plugin-files';
import { Documents } from '@rho-workspace/plugin-documents';
import { captureActivityArtifact } from '@rho-workspace/plugin-agent';
import { Tables, declarationValidator, lexicalCsvDeclaration } from '@rho-workspace/plugin-tables';
import { Charts } from '@rho-workspace/plugin-charts';
import { checkRequirements } from '@rho-workspace/plugin-requirements';
import { planExecution } from '@rho-workspace/plugin-r';
import { digest } from '@rho-workspace/plugin-contracts';
test('observed TSV and TAB snapshots keep their delimiter, literal fields and original versions', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-tab-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = new Files(root, 'test', {}, [declarationValidator]), tables = new Tables(data);
  for (const file of ['scores.TSV', 'data.tab']) {
    const text = 'code\tlabel\tvalue\n001\t"east,\twest"\tNA\n';
    await fs.writeFile(path.join(root, file), text);
    await assert.rejects(captureActivityArtifact(root, 'test', file, undefined, data, lexicalCsvDeclaration, 4), { kind: 'limit' });
    const found = await captureActivityArtifact(root, 'test', file, digest(Buffer.from(text)), data, lexicalCsvDeclaration);
    assert.equal(found.kind, 'table');
    await fs.writeFile(path.join(root, file), 'other\tname\n2\t3\n');
    assert.deepEqual((await tables.page(ref(found), 0, 10)).rows, [{ code: '001', label: 'east,\twest', value: 'NA' }]);
    await assert.rejects(captureActivityArtifact(root, 'test', file, found.version, data, lexicalCsvDeclaration), { kind: 'stale' });
  }
});
const ref = r => ({ id: r.id, version: r.version });
const declaration = (file, key = 'sample_id', namespace = 'samples') => ({ path: file, kind: 'table', format: { encoding: 'csv', columns: [{ name: key, type: 'string', nullValues: [] }, { name: 'label', type: 'string', nullValues: [] }, { name: 'value', type: 'number', nullValues: ['', 'NA'] }], key: { column: key, namespace } } });
test('declared types retain 001 and literal NA; joins retain nulls, namespaces and both input versions', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-data-'));
  const data = new Files(root, 'test', {}, [declarationValidator]), tables = new Tables(data, { maxPageRows: 3 }), charts = new Charts(tables, { maxPoints: 1 });
  await fs.writeFile(path.join(root, 'a.csv'), 'sample_id,label,value\n001,NA,2\n002,other,NA\n');
  const a = await data.register('a.csv', { operationId: 'a' }, 'partial', {}, declaration('a.csv'));
  await fs.writeFile(path.join(root, 'b.csv'), 'record,label,value\n001,NA,1.2\n003,third,9\n');
  const b = await data.register('b.csv', { operationId: 'b' }, 'available', {}, declaration('b.csv', 'record', 'other-samples'));
  const page = await tables.page(ref(a), 0, 3, { column: 'value', direction: 'asc' });
  assert.equal(page.rows[0].sample_id, '001'); assert.equal(page.rows[0].label, 'NA'); assert.equal(page.rows[1].value, null);
  await assert.rejects(tables.page(ref(a), 0, 4), { kind: 'limit' });
  await assert.rejects(tables.page(ref(a), 0, 2, undefined, { column: 'value', op: 'gt', value: '5' }), { kind: 'invalid' });
  const options = { leftKey: 'sample_id', rightKey: 'record', leftNamespace: 'samples', rightNamespace: 'other-samples', mapping: 'equal-string', leftField: 'value', rightField: 'value', join: 'full' };
  await assert.rejects(tables.compare(ref(a), ref(b), { ...options, rightNamespace: 'samples' }), { kind: 'condition' });
  const c = await tables.compare(ref(a), ref(b), options), joined = await tables.page(ref(c), 0, 3);
  assert.deepEqual(joined.rows, [{ key: '001', x: 2, y: 1.2 }, { key: '002', x: null, y: null }, { key: '003', x: null, y: 9 }]);
  assert.deepEqual(c.provenance.inputs, [ref(a), ref(b)]);
  assert.equal((await charts.plot(ref(c), 'x', 'y')).downsampled, true);
  await fs.appendFile(path.join(root, 'b.csv'), '004,fourth,4\n');
  await assert.rejects(tables.page(ref(c), 0, 3), { kind: 'stale' });
});
test('a completion sidecar verifies immutable producer bytes and rejects escaping output declarations', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-inventory-'));
  const resources = new Files(root, 'test'), documents = new Documents(root);
  const d = await documents.open('script.R', 'test');
  const artifact = { path: 'producer.txt', kind: 'file', format: { mimeType: 'text/plain' } };
  const input = { script: { kind: 'buffer', documentId: d.id, version: d.version }, args: [], requirements: [], artifacts: [artifact], completion: 'inventory.json' };
  const environment = { rscript: 'Rscript', libraryPaths: [] };
  await assert.rejects(planExecution(root, { ...input, artifacts: [{ ...artifact, path: '../outside.txt' }] }, 'invalid', environment, resources, documents), { kind: 'scope' });
  const plan = await planExecution(root, input, 'operation', environment, resources, documents);
  // The declared output directory exists before the producer starts: R is handed it
  // as its first argument and opening a file there must not need a directory first.
  assert.equal((await fs.stat(path.join(root, plan.output))).isDirectory(), true);
  const bytes = Buffer.from('original producer bytes');
  await fs.writeFile(path.join(root, plan.output, artifact.path), bytes);
  await fs.writeFile(path.join(root, plan.completion), JSON.stringify({ schemaVersion: 1, complete: true, artifacts: [{ path: artifact.path, bytes: bytes.length, sha256: digest(bytes) }] }));
  const run = { plan, operationId: 'operation', projectId: 'test', action: 'r.execute', actionVersion: '0.2.0', core: { caller: 'test', requestId: 'original' } };
  const facts = await verifyArtifacts(root, run, resources);
  assert.equal(facts.integrity.state, 'verified'); assert.equal(facts.domain.state, 'unchecked');
  assert.deepEqual(await fs.readdir(path.join(root, plan.output)), ['producer.txt']);
  await fs.writeFile(path.join(root, plan.output, artifact.path), 'changed');
  await assert.rejects(verifyArtifacts(root, run, resources), { kind: 'condition' });
  await fs.unlink(path.join(root, plan.output, artifact.path));
  await fs.writeFile(path.join(root, 'outside.txt'), bytes);
  await fs.symlink(path.join(root, 'outside.txt'), path.join(root, plan.output, artifact.path));
  await assert.rejects(verifyArtifacts(root, run, resources), { kind: 'scope' });
});
test('unkeyed tables are readable, keys are never fabricated and declaration changes have distinct identities', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-unkeyed-')), data = new Files(root, 'test', {}, [declarationValidator]), tables = new Tables(data), charts = new Charts(tables);
  await fs.writeFile(path.join(root, 'a.csv'), 'sample_id,label,value\n001,NA,2\n001,other,3\n');
  const d = declaration('a.csv'); d.format.key = null;
  const a = await data.register('a.csv', { operationId: 'a' }, 'available', {}, d);
  assert.equal((await tables.rows(ref(a))).entityKey, null);
  await assert.rejects(charts.plot(ref(a), 'value', 'value'), { kind: 'condition' });
  const b = await data.register('a.csv', { operationId: 'a' }, 'available', {}, declaration('a.csv'));
  assert.notEqual(a.id, b.id); assert.equal(a.version, b.version);
  await assert.rejects(tables.rows(ref(b)), { kind: 'condition' });
  await assert.rejects(data.register('a.csv', { operationId: 'a' }, 'available', {}, d, 'a'.repeat(64)), { kind: 'stale' });
});
test('earlier snapshot bytes count toward storage budget and invalid UTF-8 stays intact', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-data-limit-'));
  const data = new Files(root, 'test', { maxArtifactBytes: 8 });
  await fs.writeFile(path.join(root, 'a.txt'), 'first');
  const a = await data.register('a.txt', { operationId: 'a' }, 'partial');
  await fs.writeFile(path.join(root, 'a.txt'), 'second');
  await assert.rejects(data.register('a.txt', { operationId: 'a' }, 'partial'), { kind: 'limit' });
  assert.equal((await data.list())[0].version, a.version);
  await fs.writeFile(path.join(root, 'invalid.R'), Buffer.from([0xff, 0xfe]));
  await assert.rejects(new Documents(root).open('invalid.R', 'human'), { kind: 'invalid' });
  assert.deepEqual(await fs.readFile(path.join(root, 'invalid.R')), Buffer.from([0xff, 0xfe]));
});
test('empty and base-R requirements need no add-on package; script and argument refs are checked before dispatch', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-r-')), data = new Files(root, 'test', {}, [declarationValidator]), tables = new Tables(data), charts = new Charts(tables);
  const check = await checkRequirements(root, [{ package: 'stats', source: 'cran' }], process.env.RHO_RSCRIPT ?? 'Rscript');
  assert.equal(check.status, 'present'); assert.equal((await checkRequirements(root, [], process.env.RHO_RSCRIPT ?? 'Rscript')).status, 'present');
  assert.equal((await checkRequirements(root, [], path.join(root, 'absent-Rscript'))).status, 'unknown');
  const d = await new Documents(root).open('script.R', 'test');
  await assert.rejects(planExecution(root, { script: { kind: 'buffer', documentId: d.id, version: 9 }, artifacts: [], args: [], completion: null }, 'op', check.environment, data, new Documents(root)), { kind: 'stale' });
});

test('R script limits do not depend on Documents selection or its buffer budget', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-r-budget-'));
  const files = new Files(root, 'test'), documents = new Documents(root, { maxBufferBytes: 1 });
  const code = 'cat("ordinary project")\n';
  await fs.writeFile(path.join(root, 'run.R'), code);
  const input = { script: { kind: 'disk', path: 'run.R', digest: digest(code) }, args: [], artifacts: [], requirements: [], completion: null };
  const environment = { rscript: 'Rscript', libraryPaths: [] };
  const withDocuments = await planExecution(root, input, 'one', environment, files, documents);
  const withoutDocuments = await planExecution(root, input, 'two', environment, files);
  assert.equal(withDocuments.code, withoutDocuments.code);
  await assert.rejects(planExecution(root, input, 'three', environment, files, documents, { maxScriptBytes: 1 }), e => e.kind === 'limit' && e.details.limit === 'maxScriptBytes');
  // Planning does not start a runtime, and document buffers keep their own limit.
  await assert.rejects(documents.open('run.R', 'test'), { kind: 'limit' });
  await assert.rejects(fs.stat(path.join(root, '.rho/core')));
});

test('the declared output directory and each artifact subdirectory exist before the producer runs', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-output-'));
  const resources = new Files(root, 'test'), documents = new Documents(root);
  const d = await documents.open('plot.R', 'test');
  const input = {
    script: { kind: 'buffer', documentId: d.id, version: d.version }, args: [], requirements: [],
    artifacts: [{ path: 'cars.png', kind: 'file', format: { mimeType: 'image/png' } },
      { path: 'nested/table.csv', kind: 'file', format: { mimeType: 'text/csv' } }], completion: null
  };
  const plan = await planExecution(root, input, 'nested', { rscript: 'Rscript', libraryPaths: [] }, resources, documents);
  const output = path.join(root, plan.output);
  assert.equal(await fs.realpath(plan.args[0]), await fs.realpath(output));
  assert.equal((await fs.stat(output)).isDirectory(), true);
  assert.equal((await fs.stat(path.join(output, 'nested'))).isDirectory(), true);
  // Writing where R would write works with no extra setup, which is the whole point.
  await fs.writeFile(path.join(plan.args[0], 'cars.png'), 'png bytes');
  assert.deepEqual(await fs.readdir(output), ['cars.png', 'nested']);
});

test('a plot binds one immutable table version and two numeric columns, and never runs code', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-chart-'));
  const data = new Files(root, 'test', {}, [declarationValidator]), tables = new Tables(data, { maxPageRows: 3 }), charts = new Charts(tables, { maxPoints: 2 });
  await fs.writeFile(path.join(root, 'points.csv'), 'sample_id,label,value\n001,a,1\n002,b,2\n003,c,3\n');
  const r = await data.register('points.csv', { operationId: 'plot' }, 'available', {}, declaration('points.csv'));
  const plot = await charts.plot(ref(r), 'value', 'value');
  assert.deepEqual(ref(plot.resource), ref(r), 'the plot names the exact table version it read');
  assert.deepEqual(plot.spec, { type: 'scatter', entityKey: 'sample_id', namespace: 'samples', x: 'value', y: 'value', missing: 'null' });
  assert.equal(plot.downsampled, true, 'a point budget downsamples instead of reading everything');
  assert.ok(plot.points.length <= 2);
  // The same version keeps plotting; changed bytes make the version stale rather than mixing.
  await fs.appendFile(path.join(root, 'points.csv'), '004,d,4\n');
  await assert.rejects(charts.plot(ref(r), 'value', 'value'), { kind: 'stale' });
});

test('large and wide tables reuse bounded parsed/view caches while re-checking immutable disk bytes', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-wide-'));
  const files = new Files(root, 'test', {}, [declarationValidator]);
  let bytesReads = 0, resolveReads = 0;
  const store = {
    root: files.root,
    register: files.register.bind(files),
    bytes: async r => { bytesReads++; return files.bytes(r); },
    resolve: async r => { resolveReads++; return files.resolve(r); },
  };
  const cols = 60, rowCount = 1500;
  const header = ['id', ...Array.from({ length: cols - 1 }, (_, i) => `m_${i + 1}`)];
  const lines = [header.join(',')];
  for (let i = 0; i < rowCount; i++) {
    const vals = [`row_${String(i).padStart(5, '0')}`];
    for (let j = 1; j < cols; j++) vals.push(String(((i * 31 + j * 17) % 1000) / 10));
    lines.push(vals.join(','));
  }
  await fs.writeFile(path.join(root, 'wide.csv'), lines.join('\n') + '\n');
  const format = {
    encoding: 'csv',
    columns: [
      { name: 'id', type: 'string', nullValues: [] },
      ...Array.from({ length: cols - 1 }, (_, i) => ({ name: `m_${i + 1}`, type: 'number', nullValues: [''] })),
    ],
    key: { column: 'id', namespace: 'wide-rows' },
  };
  const wide = await files.register('wide.csv', { operationId: 'wide' }, 'available', {}, { path: 'wide.csv', kind: 'table', format });
  const tables = new Tables(store, { maxCachedTables: 2, maxCachedCells: 200_000 });

  // First page parses bytes once; subsequent pages (including sorted/filtered) reuse the parsed table and view.
  const p0 = await tables.page(ref(wide), 0, 200);
  const p7 = await tables.page(ref(wide), 1400, 200);
  assert.equal(p0.total, rowCount);
  assert.equal(p0.columns.length, cols);
  assert.equal(p7.rows.length, 100);
  assert.equal(p7.rows.at(-1).id, 'row_01499');
  assert.equal(bytesReads, 1, 'cached table should not re-parse CSV bytes on subsequent pages');
  assert.equal(resolveReads, 1, 'cache hit must still verify immutable disk bytes via resolve');

  const s0 = await tables.page(ref(wide), 0, 100, { column: 'm_1', direction: 'desc' }, { column: 'm_2', op: 'gt', value: 50 });
  const s1 = await tables.page(ref(wide), 100, 100, { column: 'm_1', direction: 'desc' }, { column: 'm_2', op: 'gt', value: 50 });
  assert.equal(s0.filtered, s1.filtered);
  assert.ok(s0.rows.at(-1).m_1 >= s1.rows[0].m_1);
  assert.equal(bytesReads, 1);

  // Oversized cell budget skips caching without blocking reads.
  const uncached = new Tables(store, { maxCachedTables: 2, maxCachedCells: 1000 });
  await uncached.page(ref(wide), 0, 50);
  await uncached.page(ref(wide), 50, 50);
  assert.equal(bytesReads, 3, 'table exceeding maxCachedCells remains readable without entering the cache');

  // External disk edits still report stale on a cached table.
  await fs.appendFile(path.join(root, 'wide.csv'), `row_99999,${Array(cols - 1).fill('1').join(',')}\n`);
  await assert.rejects(tables.page(ref(wide), 0, 50), { kind: 'stale' });
});
