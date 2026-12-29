import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { Figures, findMarksForKeys, markRow, marksEntityMembership, parseRecord, pythonExtension, rExtension } from '@rho-workspace/plugin-figures';
import { dedupeFigureNotes } from '@rho-workspace/plugin-figures/ui';

const rscript = process.env.RHO_RSCRIPT ?? 'Rscript';
const rSkip = spawnSync(rscript, ['-e', 'cat(all(vapply(c("ggplot2","svglite","xml2","jsonlite"), requireNamespace, TRUE, quietly = TRUE)))'], { encoding: 'utf8' }).stdout?.trim() === 'TRUE'
  ? false : 'R with ggplot2, svglite, xml2 and jsonlite is not available';
const python = process.env.RHO_PYTHON ?? 'python3';
const pySkip = spawnSync(python, ['-c', 'import matplotlib, numpy, pandas']).status === 0
  ? false : 'Python with matplotlib, numpy and pandas is not available';

function extractCircles(svg) {
  const out = [];
  const re = /<circle\b[^>]*>/g;
  let m;
  while ((m = re.exec(svg)) !== null) {
    const tag = m[0];
    const cx = /\bcx=["']([^"']+)["']/.exec(tag);
    const cy = /\bcy=["']([^"']+)["']/.exec(tag);
    if (cx && cy) out.push([Number(cx[1]), Number(cy[1])]);
  }
  return out;
}

test('R single-draw capture matches saved unpinned geom_jitter positions within 1 pt and binds ggplot2 geom_bar membership', { skip: rSkip, timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-r-single-draw-'));
  const figures = new Figures(root, {});
  const host = new KernelHost(root, {
    rscript,
    extensions: { r: [rExtension] },
    onFigureOutput: offer => figures.capture(offer),
  });
  t.after(async () => { await host.close({ save: false }); await fs.rm(root, { force: true, recursive: true }); });
  const run = (changeId, code) => host.run({ language: 'r', changeId, by: 'browser:local', waitMs: 90000, code });

  // 1. Reproduce the exact FIGURE-ASSETS.md jitter test: mtcars, unpinned geom_jitter(), set.seed(391), 7x4 svglite.
  const jitterCell = await run('jitter', `library(ggplot2)
set.seed(391)
p <- ggplot(mtcars, aes(factor(cyl), mpg)) + geom_jitter()
ggsave("jitter.svg", p, width = 7, height = 4)`);
  assert.equal(jitterCell.cell.state, 'done', JSON.stringify(jitterCell.cell.outputs));

  const savedSvg = await fs.readFile(path.join(root, 'jitter.svg'), 'utf8');
  const view = await figures.read({ path: 'jitter.svg', form: 'view' });
  assert.equal(view.record.geometryBasis, 'single-draw');
  assert.equal(view.record.geometryAligned, true);

  const savedPts = extractCircles(savedSvg);
  const interactivePts = extractCircles(view.record.svg);
  assert.equal(savedPts.length, 32, '32 mtcars circles in saved SVG');
  assert.equal(interactivePts.length, 32, '32 mtcars circles in interactive SVG');
  let shifted = 0;
  let maxDist = 0;
  for (let i = 0; i < 32; i++) {
    const d = Math.hypot(savedPts[i][0] - interactivePts[i][0], savedPts[i][1] - interactivePts[i][1]);
    maxDist = Math.max(maxDist, d);
    if (d > 1.0) shifted++;
  }
  assert.equal(shifted, 0, `expected 0 shifted jitter points > 1 pt, got ${shifted} (max shift ${maxDist.toFixed(3)} pt)`);

  // 2. ggplot2 geom_bar() retains exact 1-to-many row membership per bar while keeping layer.source === null.
  const barCell = await run('bars', `ggplot(mtcars, aes(factor(cyl))) + geom_bar()`);
  assert.equal(barCell.cell.state, 'done', JSON.stringify(barCell.cell.outputs));
  const barView = await figures.read({ cellId: barCell.cell.cellId, plot: 1, form: 'view' });
  const barRec = parseRecord(JSON.stringify(barView.record));
  assert.equal(barRec.figure.layers[0].source, null, 'computed bar keeps 1-to-1 source null');
  assert.equal(barRec.figure.layers[0].membershipSource, 'data');
  const cyl4 = markRow(barRec, { layer: 0, mark: 0 });
  assert.equal(cyl4.built.count, 11);
  assert.equal(cyl4.memberCount, 11);
  assert.equal(cyl4.memberKeys.column, '.rownames');
  assert.ok(cyl4.memberKeys.values.includes('Datsun 710'));
  const foundBar = await figures.read({ cellId: barCell.cell.cellId, plot: 1, where: [{ column: '.rownames', op: 'eq', value: 'Datsun 710' }] });
  assert.deepEqual(foundBar.matched.marks, ['0.0']);
});

test('Python groupby bars automatically capture exact aggregate keys across byte-identical runs and refuse ambiguous heuristics', { skip: pySkip, timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-py-agg-'));
  const figures = new Figures(root, {});
  const host = new KernelHost(root, {
    python,
    extensions: { python: [pythonExtension] },
    onFigureOutput: offer => figures.capture(offer),
  });
  t.after(async () => { await host.close({ save: false }); await fs.rm(root, { force: true, recursive: true }); });
  const run = (changeId, code) => host.run({ language: 'python', changeId, by: 'browser:local', waitMs: 60000, code });

  // Two runs mimicking the bike-share swap: identical Union Station bar count (2), different trip_ids (T0001 vs T0004).
  const r1 = await run('run-1', `import pandas as pd, matplotlib.pyplot as plt
trips = pd.DataFrame({
    'trip_id': ['T0001', 'T0002', 'T0003', 'T0004'],
    'rider_type': ['Casual', 'Member', 'Casual', 'Member'],
    'start_station': ['Union Station', 'Union Station', 'Museum Row', 'Museum Row'],
})
all_trips = trips.groupby('start_station', sort=True).size()
member_trips = trips[trips['rider_type'] == 'Member'].groupby('start_station', sort=True).size()
for name, series in [('total', all_trips), ('member', member_trips)]:
    fig, ax = plt.subplots(figsize=(5, 3))
    ax.barh(series.index, series.to_numpy(), color='#287165')
    fig.savefig(name + '.png', dpi=100)
    plt.close(fig)`);
  assert.equal(r1.cell.state, 'done', JSON.stringify(r1.cell.outputs));
  const total1 = await figures.read({ path: 'total.png', form: 'view' });
  const member1 = await figures.read({ path: 'member.png', form: 'view' });

  // Run 2 swaps T0001 and T0004's start stations -> byte-identical total.png, member count at Union Station rises from 1 to 2!
  const r2 = await run('run-2', `trips = pd.DataFrame({
    'trip_id': ['T0001', 'T0002', 'T0003', 'T0004'],
    'rider_type': ['Casual', 'Member', 'Casual', 'Member'],
    'start_station': ['Museum Row', 'Union Station', 'Museum Row', 'Union Station'],
})
all_trips = trips.groupby('start_station', sort=True).size()
member_trips = trips[trips['rider_type'] == 'Member'].groupby('start_station', sort=True).size()
for name, series in [('total', all_trips), ('member', member_trips)]:
    fig, ax = plt.subplots(figsize=(5, 3))
    ax.barh(series.index, series.to_numpy(), color='#287165')
    fig.savefig(name + '.png', dpi=100)
    plt.close(fig)`);
  assert.equal(r2.cell.state, 'done', JSON.stringify(r2.cell.outputs));
  const total2 = await figures.read({ path: 'total.png', form: 'view' });
  const member2 = await figures.read({ path: 'member.png', form: 'view' });

  assert.equal(total1.figure.sha256, total2.figure.sha256, 'both total.png images are byte-identical');
  assert.notEqual(total1.figure.revision, total2.figure.revision);

  const rec1 = parseRecord(JSON.stringify(total1.record));
  const rec2 = parseRecord(JSON.stringify(total2.record));
  const union1 = [0, 1].map(m => markRow(rec1, { layer: 0, mark: m })).find(r => r.built.label === 'Union Station');
  const union2 = [0, 1].map(m => markRow(rec2, { layer: 0, mark: m })).find(r => r.built.label === 'Union Station');
  assert.equal(union1.memberCount, 2);
  assert.deepEqual(union1.memberKeys.values, ['T0001', 'T0002']);
  assert.equal(union2.memberCount, 2);
  assert.deepEqual(union2.memberKeys.values, ['T0002', 'T0004']);

  // Entity reverse lookup finds T0004 in both total2 (partial 1/2) and member2 (partial 1/2).
  const hitsTotal2 = findMarksForKeys(rec2, { keys: ['T0004'], keyColumn: 'trip_id' });
  assert.equal(hitsTotal2.length, 1);
  assert.equal(hitsTotal2[0].totalMembers, 2);
  assert.equal(hitsTotal2[0].partial, true);
  const hitsMember2 = findMarksForKeys(parseRecord(JSON.stringify(member2.record)), { keys: ['T0004'], keyColumn: 'trip_id' });
  assert.equal(hitsMember2.length, 1);
  const hitsMember1 = findMarksForKeys(parseRecord(JSON.stringify(member1.record)), { keys: ['T0001', 'T0002'], keyColumn: 'trip_id' });
  assert.equal(hitsMember1.length, 1);
  assert.deepEqual(hitsMember1[0].matchedKeys, ['T0002'], 'intersection of Run 1 Union bar with member1 yields only Member trip T0002');

  // Negative cases: opaque .apply() does NOT guess membership, and repeated bar labels refuse membership.
  const neg = await run('neg-cases', `udf_counts = trips.groupby('start_station')['rider_type'].apply(lambda s: (s == 'Member').sum())
fig, ax = plt.subplots()
ax.barh(udf_counts.index, udf_counts.to_numpy())
fig.savefig('udf.png', dpi=100)
plt.close(fig)

fig, ax = plt.subplots()
ax.bar(['Dup', 'Dup'], [2, 2])
fig.savefig('dup.png', dpi=100)
plt.close(fig)`);
  assert.equal(neg.cell.state, 'done', JSON.stringify(neg.cell.outputs));
  const udfRec = parseRecord(JSON.stringify((await figures.read({ path: 'udf.png', form: 'view' })).record));
  assert.equal(udfRec.figure.layers[0].membershipSource, undefined, 'opaque apply() must not fabricate membership');
  const dupRec = parseRecord(JSON.stringify((await figures.read({ path: 'dup.png', form: 'view' })).record));
  assert.equal(dupRec.figure.layers[0].membershipSource, undefined, 'duplicate category labels must not guess membership');
  assert.match((dupRec.figure.layers[0].notes ?? []).join(' '), /repeat|ambiguous/i);

  // Explicit bind_marks() declares resource version + namespace + exact member rows.
  const resVer = 'a'.repeat(64);
  const explicit = await run('explicit-bind', `import runpy
bind_marks = runpy.run_path(${JSON.stringify(pythonExtension)})['bind_marks']
fig, ax = plt.subplots()
bars = ax.bar(['Union Station', 'Museum Row'], [2, 2])
bind_marks(bars, [[1, 3], [0, 2]], data=trips, key='trip_id', source='trips', resource={'id': 'res-trips', 'version': ${JSON.stringify(resVer)}}, namespace='rides')
fig.savefig('explicit.png', dpi=100)
plt.close(fig)`);
  assert.equal(explicit.cell.state, 'done', JSON.stringify(explicit.cell.outputs));
  const expView = await figures.read({ path: 'explicit.png', form: 'view' });
  const expRec = parseRecord(JSON.stringify(expView.record));
  assert.deepEqual(expRec.sources[0].resource, { id: 'res-trips', version: resVer });
  assert.equal(expRec.sources[0].namespace, 'rides');
  const mem = marksEntityMembership(expRec, [{ layer: 0, mark: 0 }]);
  assert.deepEqual(mem[0].keys, ['T0002', 'T0004']);
  assert.equal(expView.figure.evidence.membership, 'verified-keys');
});

test('cold gloss/1 bundle import creates a durable revision with single-draw geometry and entity membership', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-gloss-import-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));

  const figures = new Figures(root, {});
  const resVer = 'b'.repeat(64);
  const receipt = await figures.importGloss({
    schema: 'gloss/1',
    captureId: 'gloss-demo-1',
    title: 'Imported Gloss Bars',
    path: 'exports/gloss-bars.svg',
    size: { width: 400, height: 240, units: 'px' },
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240"><rect data-rho="0.0" x="10" y="20" width="120" height="30"/></svg>',
    marks: [{ geom: 'bar', built: { label: 'Union Station', count: 2 }, source: 'trips', members: [0, 1] }],
    sources: [{
      id: 'trips',
      key: 'trip_id',
      resource: { id: 'res-trips', version: resVer },
      namespace: 'rides',
      rows: [{ trip_id: 'T0001', rider_type: 'Casual' }, { trip_id: 'T0002', rider_type: 'Member' }],
    }],
  });
  assert.equal(receipt.retained, true);
  assert.equal(receipt.manifest.evidence.provenance, 'imported');
  assert.equal(receipt.manifest.evidence.geometry, 'single-draw');
  assert.equal(receipt.manifest.evidence.membership, 'verified-keys');

  const read = await figures.read({ revision: receipt.revision, marks: ['0.0'] });
  assert.equal(read.rows[0].memberCount, 2);
  assert.deepEqual(read.rows[0].memberKeys.values, ['T0001', 'T0002']);
  assert.deepEqual(read.rows[0].resource, { id: 'res-trips', version: resVer });
});

test('R annotation_custom(ggplotGrob(...)) keeps inset drawn without repeating unbound-slot problems, and dedupeFigureNotes collapses legacy duplicates', { skip: rSkip, timeout: 120000 }, async t => {
  const repeated = Array.from({ length: 17 }, () => 'Layer 4 drew 0 elements for 1 marks; they are not bound.');
  assert.deepEqual(
    dedupeFigureNotes(repeated, [{ notes: ['Scale differs.'] }, { notes: ['Scale differs.'] }]),
    ['Layer 4 drew 0 elements for 1 marks; they are not bound. (×17)', 'Scale differs.'],
  );

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-r-custom-ann-'));
  const figures = new Figures(root, {});
  const host = new KernelHost(root, {
    rscript,
    extensions: { r: [rExtension] },
    onFigureOutput: offer => figures.capture(offer),
  });
  t.after(async () => { await host.close({ save: false }); await fs.rm(root, { force: true, recursive: true }); });

  const cell = await host.run({
    language: 'r',
    changeId: 'pca-inset',
    by: 'browser:local',
    waitMs: 90000,
    code: `library(ggplot2)
df <- data.frame(sample = c("KO1", "KO2", "WT1", "WT2"), pc1 = c(-11.65, -11.57, 15.1, 16.2), pc2 = c(16.67, 16.93, -3.2, -4.1))
inset <- ggplot(df[1:2, ], aes(pc1, pc2, label = sample)) + geom_point() + geom_text(vjust = -0.6) + labs(title = "KO1 and KO2 enlarged") + theme_bw(base_size = 8)
p <- ggplot(df, aes(pc1, pc2)) + geom_point(size = 3) + annotation_custom(ggplotGrob(inset), xmin = 0, xmax = 18, ymin = 5, ymax = 20)
ggsave("pca_inset.png", p, width = 6, height = 4, dpi = 120)`,
  });
  assert.equal(cell.cell.state, 'done', JSON.stringify(cell.cell.outputs));

  const view = await figures.read({ path: 'pca_inset.png', form: 'view' });
  const rec = parseRecord(JSON.stringify(view.record));
  assert.deepEqual(rec.problems, [], 'annotation_custom inset must not emit unbound-slot problems');
  assert.match(rec.svg, /KO1 and KO2 enlarged/, 'embedded inset content remains drawn in SVG');
  assert.equal(rec.figure.layers[0].geom, 'Point');
  assert.equal(rec.figure.layers[0].bound, 'mark');
  assert.equal(rec.figure.layers[1].geom, 'CustomAnn');
  assert.equal(rec.figure.layers[1].bound, 'none');
  assert.deepEqual(rec.figure.layers[1].unbound, ['draws a custom annotation']);

  const found = await figures.read({ path: 'pca_inset.png', where: [{ column: 'sample', op: 'eq', value: 'KO1' }] });
  assert.deepEqual(found.matched.marks, ['0.0']);
});
