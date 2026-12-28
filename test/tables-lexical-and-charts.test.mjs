import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Files } from '@rho-workspace/plugin-files';
import { Documents } from '@rho-workspace/plugin-documents';
import { Fault } from '@rho-workspace/plugin-contracts';
import { Tables, declarationValidator, lexicalCsvDeclaration, visitDelimitedRecords } from '@rho-workspace/plugin-tables';
import { Charts } from '@rho-workspace/plugin-charts';

const ref = r => ({ id: r.id, version: r.version });

test('a table preview explains which header prevents reading the data', () => {
  assert.throws(() => lexicalCsvDeclaration(Buffer.from('\n'), 'empty.tsv'), /no header row/);
  const header = Array.from({ length: 300 }, (_, i) => 'field' + i).join('\t');
  assert.throws(() => lexicalCsvDeclaration(Buffer.from(header), 'wide.tsv'), /256 columns.*300/);
});

test('R row-name count matrices, tab-delimited .csv, and legacy row-name captures open directly as tables', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-csv-rowname-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Files(root, 'test', {}, [declarationValidator]);
  const tables = new Tables(files, { maxPageRows: 50 });

  // Exact real-world DESeq2 / R export shape: leading \t on first header, 8 header fields, 9 data fields
  const rawCounts = Buffer.from('\tKO1,KO2,WT1,WT2\nENSMUSG00000000001,5424.67,5957.84,7148.09,8003.04\nENSMUSG00000000003,0,0,0,0\n');
  const decl = lexicalCsvDeclaration(rawCounts, 'data/raw_counts_mouseKO.csv');
  assert.deepEqual(decl.format.columns.map(c => c.name), ['row', 'KO1', 'KO2', 'WT1', 'WT2']);
  const captured = await files.captureBytes(rawCounts, decl, { kind: 'disk', path: 'data/raw_counts_mouseKO.csv' });
  const page = await tables.page(ref(captured), 0, 10, { column: 'KO1', direction: 'desc' });
  assert.equal(page.total, 2);
  assert.deepEqual(page.columns.map(c => c.name), ['row', 'KO1', 'KO2', 'WT1', 'WT2']);
  assert.equal(page.rows[0].row, 'ENSMUSG00000000001');
  assert.equal(page.rows[0].KO1, '5424.67');
  assert.deepEqual(page.parseNote, {
    kind: 'rowname-header',
    headerFields: 4,
    rowFields: 5,
    addedColumn: 'row',
    trimmedLeadingTab: true,
    rawFirstHeader: '\tKO1',
    delimiter: ',',
  });

  // Legacy already-captured observation (stored with old 1-line 4-column declaration) also reads cleanly
  const legacyDecl = {
    path: 'data/raw_counts_mouseKO.csv',
    kind: 'table',
    format: {
      encoding: 'csv',
      columns: ['\tKO1', 'KO2', 'WT1', 'WT2'].map(name => ({ name, type: 'string', nullValues: [] })),
      key: null,
    },
  };
  const legacy = await files.captureBytes(rawCounts, legacyDecl, { kind: 'disk', path: 'data/legacy_raw_counts.csv' });
  const legacyPage = await tables.page(ref(legacy), 0, 10);
  assert.deepEqual(legacyPage.columns.map(c => c.name), ['row', 'KO1', 'KO2', 'WT1', 'WT2']);
  assert.equal(legacyPage.rows[0].row, 'ENSMUSG00000000001');
  assert.equal(legacyPage.rows[0].KO1, '5424.67');

  // Streaming visitor aligns the same row-name header too
  const visited = [];
  visitDelimitedRecords(rawCounts, ',', row => visited.push(row));
  assert.deepEqual(visited[0], ['', 'KO1', 'KO2', 'WT1', 'WT2']);
  assert.equal(visited.length, 3);

  // Tab-delimited .csv file opens cleanly as tsv
  const tabCsv = Buffer.from('gene\tKO1\tWT1\nCd74\t10\t200\n');
  const tabDecl = lexicalCsvDeclaration(tabCsv, 'counts_tab.csv');
  assert.equal(tabDecl.format.encoding, 'tsv');
  const tabCap = await files.captureBytes(tabCsv, tabDecl, { kind: 'disk', path: 'counts_tab.csv' });
  const tabPage = await tables.page(ref(tabCap), 0, 10);
  assert.deepEqual(tabPage.rows, [{ gene: 'Cd74', KO1: '10', WT1: '200' }]);
});

test('dirty observed CSVs render leniently with anomaly parseNote while registered typed tables stay strict', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-csv-faults-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Files(root, 'test', {}, [declarationValidator]);
  const tables = new Tables(files, { maxPageRows: 50 });

  // 1. Observed lexical CSV with ragged rows renders as a table (short rows blank, extra fields kept) + parseNote
  const ragged = Buffer.from('WT_1,KO_1\nGene1,10,20\nGene2,30\n');
  const raggedDecl = lexicalCsvDeclaration(ragged, 'ragged.csv');
  const raggedRes = await files.captureBytes(ragged, raggedDecl, { kind: 'disk', path: 'ragged.csv' });
  const raggedPage = await tables.page(ref(raggedRes), 0, 10);
  assert.deepEqual(raggedPage.columns.map(c => c.name), ['WT_1', 'KO_1', 'column 3']);
  assert.deepEqual(raggedPage.rows, [
    { WT_1: 'Gene1', KO_1: '10', 'column 3': '20' },
    { WT_1: 'Gene2', KO_1: '30', 'column 3': '' },
  ]);
  assert.equal(raggedPage.parseNote?.kind, 'lenient');
  assert.equal(raggedPage.parseNote?.raggedRows, 1);
  assert.deepEqual(raggedPage.parseNote?.raggedLines, [2]);

  // 2. Observed lexical CSV with an unclosed quote preserves clean quoted rows and renders offending row + parseNote
  const unclosed = Buffer.from('gene,note\nA,"hello, world"\nCd74,"unterminated\nH2-Eb1,ok\n');
  const unclosedDecl = lexicalCsvDeclaration(unclosed, 'broken.csv');
  const unclosedRes = await files.captureBytes(unclosed, unclosedDecl, { kind: 'disk', path: 'broken.csv' });
  const unclosedPage = await tables.page(ref(unclosedRes), 0, 10);
  assert.deepEqual(unclosedPage.rows, [
    { gene: 'A', note: 'hello, world' },
    { gene: 'Cd74', note: '"unterminated' },
    { gene: 'H2-Eb1', note: 'ok' },
  ]);
  assert.equal(unclosedPage.parseNote?.kind, 'lenient');
  assert.equal(unclosedPage.parseNote?.relaxedQuotes, true);
  assert.equal(unclosedPage.parseNote?.quoteIssueRows, 1);
  assert.deepEqual(unclosedPage.parseNote?.quoteIssueLines, [3]);

  // 3. Registered typed tables remain strictly validated (never silently relaxed)
  await fs.writeFile(path.join(root, 'strict-ragged.csv'), ragged);
  const strictRagged = await files.register('strict-ragged.csv', { operationId: 'strict-ragged' }, 'available', {}, {
    path: 'strict-ragged.csv',
    kind: 'table',
    format: {
      encoding: 'csv',
      columns: [
        { name: 'WT_1', type: 'string', nullValues: [] },
        { name: 'KO_1', type: 'string', nullValues: [] },
      ],
      key: null,
    },
  });
  await assert.rejects(
    tables.page(ref(strictRagged), 0, 10),
    err => err instanceof Fault
      && err.kind === 'invalid'
      && err.details.code === 'CSV_RECORD_INCONSISTENT_FIELDS_LENGTH'
      && err.details.line === 2
      && err.details.expectedFields === 2
      && err.details.actualFields === 3,
  );

  await fs.writeFile(path.join(root, 'strict-broken.csv'), unclosed);
  const strictBroken = await files.register('strict-broken.csv', { operationId: 'strict-broken' }, 'available', {}, {
    path: 'strict-broken.csv',
    kind: 'table',
    format: {
      encoding: 'csv',
      columns: [
        { name: 'gene', type: 'string', nullValues: [] },
        { name: 'note', type: 'string', nullValues: [] },
      ],
      key: null,
    },
  });
  await assert.rejects(
    tables.page(ref(strictBroken), 0, 10),
    err => err instanceof Fault
      && err.kind === 'invalid'
      && err.details.code === 'CSV_QUOTE_NOT_CLOSED'
      && err.details.line === 4,
  );

  // 4. Invalid declared json-rows payload stays strictly rejected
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

test('figure and file filters preserve row identity and handle text, numeric strings and empty cells', async () => {
  const { rowFilter } = await import('../plugins/tables/dist/filter.js');
  const { filterOps, isNumericColumn } = await import('../plugins/tables/dist/ui-shared.js');
  const rows = ['Alpha', 'Beta', 'Gamma', null].map((city, i) => ({ city, count: [12, '2', 3, ''][i], __marks: [i] }));
  for (const source of ['figure', 'file']) {
    const select = (column, op, value) => rows.filter(rowFilter({ column, op, value }, source));
    assert.equal(select('city', 'contains', 'PH')[0], rows[0]);
    assert.deepEqual(select('city', 'contains', 'ph'), [rows[0]]);
    assert.deepEqual(select('count', 'gt', 2), [rows[0], rows[2]]);
    assert.deepEqual(select('count', 'lt', 3), [rows[1]]);
    assert.deepEqual(select('count', 'isNull'), [rows[3]]);
    assert.deepEqual(select('count', 'eq', 2), source === 'figure' ? [rows[1]] : []);
    assert.deepEqual(select('count', 'unknown', 1), []);
  }
  assert.deepEqual(filterOps('number', true), ['eq', 'lt', 'gt', 'isNull']);
  assert.deepEqual(filterOps('boolean', false), ['eq', 'isNull']);
  const id = { name: 'id', type: 'string' };
  assert.deepEqual(filterOps('string', isNumericColumn(id, [{ id: '001' }])), ['contains', 'eq', 'isNull']);
});
