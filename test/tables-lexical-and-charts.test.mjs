import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Files } from '@rho-workspace/plugin-files';
import { Documents } from '@rho-workspace/plugin-documents';
import { Fault } from '@rho-workspace/plugin-contracts';
import { Tables, declarationValidator, lexicalCsvDeclaration } from '@rho-workspace/plugin-tables';
import { Charts } from '@rho-workspace/plugin-charts';

const ref = r => ({ id: r.id, version: r.version });

test('a table preview explains which header prevents reading the data', () => {
  assert.throws(() => lexicalCsvDeclaration(Buffer.from('\n'), 'empty.tsv'), /no header row/);
  const header = Array.from({ length: 300 }, (_, i) => 'field' + i).join('\t');
  assert.throws(() => lexicalCsvDeclaration(Buffer.from(header), 'wide.tsv'), /256 columns.*300/);
});

test('malformed CSV rows, broken quotes, and invalid json-rows report typed Fault errors', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-csv-faults-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Files(root, 'test', {}, [declarationValidator]);
  const tables = new Tables(files, { maxPageRows: 50 });

  // R write.table style: header has 2 names, data row has 3 fields
  const ragged = Buffer.from('WT_1,KO_1\nGene1,10,20\n');
  const raggedDecl = lexicalCsvDeclaration(ragged, 'raw_counts.csv');
  const raggedRes = await files.captureBytes(ragged, raggedDecl, { kind: 'disk', path: 'raw_counts.csv' });
  await assert.rejects(
    tables.page(ref(raggedRes), 0, 10),
    err => err instanceof Fault
      && err.kind === 'invalid'
      && err.details.code === 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH'
      && /different numbers of fields/i.test(err.message),
  );

  // Unclosed quote in a later row
  const unclosed = Buffer.from('gene,note\nCd74,"unterminated\n');
  const unclosedDecl = lexicalCsvDeclaration(unclosed, 'broken.csv');
  const unclosedRes = await files.captureBytes(unclosed, unclosedDecl, { kind: 'disk', path: 'broken.csv' });
  await assert.rejects(
    tables.page(ref(unclosedRes), 0, 10),
    err => err instanceof Fault
      && err.kind === 'invalid'
      && err.details.code === 'CSV_QUOTE_NOT_CLOSED'
      && /inconsistent quoting/i.test(err.message),
  );

  // Invalid declared json-rows payload
  await fs.writeFile(path.join(root, 'bad.json'), '{not-json');
  const badJson = await files.register('bad.json', { operationId: 'bad-json' }, 'available', {}, {
    path: 'bad.json',
    kind: 'table',
    format: { encoding: 'json-rows', columns: [{ name: 'a', type: 'string', nullValues: [] }], key: null },
  });
  await assert.rejects(
    tables.page(ref(badJson), 0, 10),
    err => err instanceof Fault && err.kind === 'invalid' && /Invalid declared JSON rows/.test(err.message),
  );
});

test('lexical CSV supports contains, numeric lt/gt with number value, numeric sort, and explicit keyColumn plotting', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-lexical-'));
  const files = new Files(root, 'test', {}, [declarationValidator]);
  const tables = new Tables(files, { maxPageRows: 50 });
  const charts = new Charts(tables, { maxPoints: 50 });

  await fs.writeFile(
    path.join(root, 'tips.csv'),
    'species,group,body_mass,trait_A\nHuman,Primate,70,8.5\nChimp,Primate,50,7.2\nMouse,Rodent,0.03,2.1\nElephant,Proboscidea,5000,9.1\n',
  );
  const csv = await files.register('tips.csv', { operationId: 'cap' }, 'available', {}, {
    path: 'tips.csv',
    kind: 'table',
    format: {
      encoding: 'csv',
      columns: [
        { name: 'species', type: 'string', nullValues: [] },
        { name: 'group', type: 'string', nullValues: [] },
        { name: 'body_mass', type: 'string', nullValues: [] },
        { name: 'trait_A', type: 'string', nullValues: [] },
      ],
      key: null,
    },
  });

  // Substring contains filter on text column (case-insensitive)
  const containsPage = await tables.page(ref(csv), 0, 10, undefined, { column: 'species', op: 'contains', value: 'imp' });
  assert.equal(containsPage.filtered, 1);
  assert.equal(containsPage.rows[0].species, 'Chimp');

  // Numeric gt on lexical numeric column requires numeric filter.value
  const gtPage = await tables.page(ref(csv), 0, 10, undefined, { column: 'body_mass', op: 'gt', value: 50 });
  assert.deepEqual(gtPage.rows.map(r => r.species).sort(), ['Elephant', 'Human']);

  // Non-numeric text column still strictly rejects ordered gt/lt
  await assert.rejects(tables.page(ref(csv), 0, 10, undefined, { column: 'species', op: 'gt', value: 50 }), { kind: 'invalid' });

  // Numeric sort on lexical numeric column orders 0.03 < 50 < 70 < 5000 (not lexicographical "0.03", "50", "5000", "70")
  const sortedPage = await tables.page(ref(csv), 0, 10, { column: 'body_mass', direction: 'asc' });
  assert.deepEqual(sortedPage.rows.map(r => r.species), ['Mouse', 'Chimp', 'Human', 'Elephant']);

  // data.plot without keyColumn still rejects keyless table
  await assert.rejects(charts.plot(ref(csv), 'body_mass', 'trait_A'), { kind: 'condition' });

  // data.plot with explicit unique keyColumn succeeds with exact numeric coords
  const plot = await charts.plot(ref(csv), 'body_mass', 'trait_A', 50, 'species');
  assert.equal(plot.spec.entityKey, 'species');
  assert.equal(plot.spec.namespace, 'csv:species');
  assert.equal(plot.points.length, 4);
  const chimp = plot.points.find(p => p.key === 'Chimp');
  assert.deepEqual(chimp, { key: 'Chimp', x: 50, y: 7.2 });

  // Non-unique keyColumn is strictly rejected
  await assert.rejects(charts.plot(ref(csv), 'body_mass', 'trait_A', 50, 'group'), { kind: 'condition' });
});

test('document.undoOwn and undo clear dirty flag when content matches last disk bytes', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'rho-doc-dirty-'));
  await fs.writeFile(path.join(root, 'notes.md'), 'Original line\n');
  const docs = new Documents(root);
  const opened = await docs.open('notes.md', 'browser:local');
  assert.equal(opened.dirty, false);

  const edited = await docs.edit(opened.id, opened.version, [{ from: opened.content.length, to: opened.content.length, insert: 'Added line\n' }], 'typing', 'browser:local', { changeId: 'e1', expectedRevision: opened.revision });
  assert.equal(edited.dirty, true);

  const undone = await docs.undoOwn(opened.id, edited.version, 'browser:local', { changeId: 'u1', expectedRevision: edited.revision });
  assert.equal(undone.content, 'Original line\n');
  assert.equal(undone.dirty, false);
});
