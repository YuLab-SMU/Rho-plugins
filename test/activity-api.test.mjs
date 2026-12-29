import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { digest } from '../packages/contracts/dist/index.js';
import { Files } from '../plugins/files/dist/index.js';
import { Tables, lexicalCsvDeclaration, declarationValidator } from '../plugins/tables/dist/index.js';
import { declarationValidator as mediaValidator } from '../plugins/media/dist/index.js';
import { readAgentActivity, activityOutputs, captureActivityArtifact } from '../plugins/agent/dist/activity-api.js';

test('activity projection uses read-only pages and preserves loss without exposing native storage paths', async () => {
  const seen = [];
  const call = async (method, args) => {
    seen.push({ method, args });
    if (method === 'activity-list') return { streams: [{ source: { stream_id: 's', producer: 'dsh', session_id: 'native', metadata: { normalizer: 'rho-agent-activity/1', source: '/private/native/path' } }, next_sequence: 9, retained_from: 7, dropped_events: 6 }] };
    return { entries: [{ cursor: 8, event: { sequence: 7, kind: 'tool.returned', data: {} } }], next_cursor: 8, more: true, gap: true };
  };
  const result = await readAgentActivity(call, 's', 3);
  assert.equal(result.page.gap, true); assert.equal(result.page.more, true);
  assert.equal(result.page.nextCursor, 8); assert.equal(result.streams[0].droppedEvents, 6);
  assert.doesNotMatch(JSON.stringify(result), /private\/native/);
  assert.deepEqual(seen.map(x => x.method), ['activity-list', 'activity-read']);
  await assert.rejects(readAgentActivity(call, 'other'), /not available/);
});

test('observed CSV captures exact bytes through Files and preserves lexical values without invented entities', async () => {
  const root = await fs.realpath(await fs.mkdtemp('/tmp/rho-observed-'));
  try {
    await fs.mkdir(path.join(root, 'outputs'));
    const source = 'id,value\n001,NA\n002,3.5\n';
    await fs.writeFile(path.join(root, 'outputs/table.csv'), source);
    const files = new Files(root, 'p', {}, [declarationValidator, mediaValidator]);
    const outputs = await activityOutputs(root, 'outputs');
    assert.equal(outputs.files[0].producer_confirmed, false);
    const first = await captureActivityArtifact(root, 'p', 'outputs/table.csv', digest(source), files, lexicalCsvDeclaration);
    const page = await new Tables(files).page(first, 0, 20);
    assert.deepEqual(page.rows, [{ id: '001', value: 'NA' }, { id: '002', value: '3.5' }]);
    assert.equal(page.entityKey, null);
    assert.equal((await files.resolve(first)).provenance.producerConfirmed, false);
    await fs.writeFile(path.join(root, 'outputs/table.csv'), 'id,value\n003,changed\n');
    await assert.rejects(captureActivityArtifact(root, 'p', 'outputs/table.csv', digest(source), files, lexicalCsvDeclaration), /changed/);
    assert.deepEqual((await new Tables(files).page(first, 0, 20)).rows, page.rows);
    const nextSource = await fs.readFile(path.join(root, 'outputs/table.csv'));
    const next = await captureActivityArtifact(root, 'p', 'outputs/table.csv', digest(nextSource), files, lexicalCsvDeclaration);
    assert.notEqual(next.id, first.id);
    assert.deepEqual((await new Tables(files).page(first, 0, 20)).rows, page.rows);
    await fs.symlink('/etc/passwd', path.join(root, 'outputs/link.csv'));
    await assert.rejects(captureActivityArtifact(root, 'p', 'outputs/link.csv', digest(source), files, lexicalCsvDeclaration));
    await assert.rejects(activityOutputs(root, '.rho'), /internal state/);
    await assert.rejects(activityOutputs(root, '../outside'), /inside/);
    await assert.rejects(activityOutputs(root, path.join(root, 'outputs')), /inside/);
    assert.throws(() => lexicalCsvDeclaration(Buffer.from('a,a\n1,2\n'), 'bad.csv'), /unique/);
    // pandas' to_csv() and R's write.csv() write the index or row names under an empty header.
    await fs.writeFile(path.join(root, 'outputs/pandas.csv'), ',baseMean,padj\nENSG01,997.4,4.1e-159\nENSG02,2341.8,\n');
    const pandas = await captureActivityArtifact(root, 'p', 'outputs/pandas.csv', undefined, files, lexicalCsvDeclaration);
    assert.deepEqual((await new Tables(files).page(pandas, 0, 20)).rows, [{ row: 'ENSG01', baseMean: '997.4', padj: '4.1e-159' }, { row: 'ENSG02', baseMean: '2341.8', padj: '' }]);
    await fs.writeFile(path.join(root, 'outputs/r.csv'), '"","row","x",""\n"a","1","2","3"\n');
    const r = await captureActivityArtifact(root, 'p', 'outputs/r.csv', undefined, files, lexicalCsvDeclaration);
    assert.deepEqual((await new Tables(files).page(r, 0, 20)).rows, [{ 'row 2': 'a', row: '1', x: '2', 'column 4': '3' }]);
    // One file is observed on its own: at the project root, beside more files than an
    // output scan reads, and without a digest it is the current bytes.
    await fs.writeFile(path.join(root, 'top.csv'), 'id,value\n9,9\n');
    for (let i = 0; i < 70; i++) await fs.writeFile(path.join(root, 'outputs', `extra-${i}.txt`), String(i));
    const top = await captureActivityArtifact(root, 'p', 'top.csv', undefined, files, lexicalCsvDeclaration);
    assert.equal(top.version, digest('id,value\n9,9\n'));
    assert.deepEqual((await new Tables(files).page(top, 0, 20)).rows, [{ id: '9', value: '9' }]);
    const again = await captureActivityArtifact(root, 'p', 'outputs/table.csv', undefined, files, lexicalCsvDeclaration);
    assert.equal(again.id, next.id);
    await assert.rejects(captureActivityArtifact(root, 'p', 'missing.csv', undefined, files, lexicalCsvDeclaration), /not in the project/);
    await assert.rejects(captureActivityArtifact(root, 'p', '.rho/x.csv', undefined, files, lexicalCsvDeclaration), /internal state/);
    await fs.writeFile(path.join(root, 'outputs/report.pdf'), '%PDF-1.7');
    const pdf = await captureActivityArtifact(root, 'p', 'outputs/report.pdf', digest('%PDF-1.7'), files, lexicalCsvDeclaration);
    assert.equal(pdf.kind, 'media');
    assert.equal(pdf.version, digest('%PDF-1.7'));
    await fs.writeFile(path.join(root, 'outputs/archive.zip'), 'PK\x03\x04');
    await assert.rejects(captureActivityArtifact(root, 'p', 'outputs/archive.zip', digest('PK\x03\x04'), files, lexicalCsvDeclaration), /compatible viewer/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a configured CSV capture cap protects all three readers and leaves other snapshots bounded', async () => {
  const root = await fs.realpath(await fs.mkdtemp('/tmp/rho-observed-'));
  try {
    const pathName = 'cohorts.csv', data = Buffer.from('key,fulltext\n001,Y\n002,N\n');
    await fs.writeFile(path.join(root, pathName), data);
    const maximum = data.length, files = new Files(root, 'p', { maxCsvSnapshotBytes: maximum }, [declarationValidator]);
    const declare = (bytes, name) => lexicalCsvDeclaration(bytes, name, maximum);
    const observe = () => captureActivityArtifact(root, 'p', pathName, undefined, files, declare, maximum);
    const kept = await observe();
    await fs.appendFile(path.join(root, pathName), '003,Y\n');
    await assert.rejects(observe(), /preview limit/);
    const longer = await fs.readFile(path.join(root, pathName));
    assert.throws(() => declare(longer, pathName), /snapshot byte limit/);
    await assert.rejects(files.captureBytes(longer, declare(data, pathName), {}), /snapshot byte limit/);
    assert.deepEqual((await new Tables(files).page(kept, 0, 10)).rows, [{ key: '001', fulltext: 'Y' }, { key: '002', fulltext: 'N' }]);
    assert.equal((await files.list()).length, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
test('image and Office captures preserve the selected bytes and reject unrelated extensions', async t => {
  const { Media } = await import('../plugins/media/dist/index.js');
  const { mimeTypeSchema } = await import('../plugins/media/dist/contract.js');
  const root = await fs.realpath(await fs.mkdtemp('/tmp/rho-media-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Files(root, 'p', {}, [mediaValidator]);
  const media = new Media(files);
  const found = new Set();
  for (const ext of ['png', 'apng', 'jpg', 'jpeg', 'jfif', 'SVG', 'gif', 'webp', 'avif', 'bmp', 'ico', 'tif', 'tiff', 'pdf', 'DOCX', 'xlsx', 'pptx']) {
    const relative = '测量.' + ext, bytes = Buffer.from([0, 255, 1, 128]);
    await fs.writeFile(path.join(root, relative), bytes);
    const ref = await captureActivityArtifact(root, 'p', relative, digest(bytes), files);
    const info = await media.describe(ref);
    assert.equal(ref.version, digest(bytes));
    assert.equal(info.rendering, 'unobserved');
    found.add(info.mimeType);
    if (/^(docx|xlsx|pptx)$/i.test(ext)) {
      assert.match(info.mimeType, /^application\/vnd.openxmlformats-officedocument\./);
      await assert.rejects(media.region(ref, { page: 1, units: 'pixels', x: 0, y: 0, width: 1, height: 1 }), /Only images and PDF/);
    }
  }
  assert.deepEqual(found, new Set(mimeTypeSchema.enum));
  await fs.writeFile(path.join(root, 'legacy.doc'), 'binary');
  await assert.rejects(captureActivityArtifact(root, 'p', 'legacy.doc', undefined, files), /supported image/);
});
