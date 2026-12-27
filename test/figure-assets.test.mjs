import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { Figures, pythonExtension, readFigureIndexCold } from '@rho-workspace/plugin-figures';

const python = process.env.RHO_PYTHON ?? 'python3';
const pySkip = spawnSync(python, ['-c', 'import matplotlib, numpy, pandas']).status === 0
  ? false : 'Python with matplotlib, numpy and pandas is not available';

test('retained figure assets survive 2-cell kernel eviction and read cold without any kernel port', { skip: pySkip, timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-fig-evict-'));
  let host;
  t.after(async () => { await host?.close({ save: false }); await fs.rm(root, { force: true, recursive: true }); });

  const figures = new Figures(root, {});
  host = new KernelHost(root, {
    python,
    limits: { maxCells: 2 },
    extensions: { python: [pythonExtension] },
    onFigureOutput: offer => figures.capture(offer),
  });
  const run = (changeId, code) => host.run({ language: 'python', changeId, by: 'browser:local', waitMs: 60000, code });

  const c1 = await run('cell-1', `import pandas as pd, matplotlib.pyplot as plt
df = pd.DataFrame({'trip_id': ['T1', 'T2', 'T3'], 'x': [1, 2, 3], 'y': [11, 22, 33]})
fig, ax = plt.subplots(figsize=(4, 3))
ax.scatter(df['x'], df['y'])
fig.savefig('persisted.png', dpi=100)
plt.show()`);
  assert.equal(c1.cell.state, 'done', JSON.stringify(c1.cell.outputs));
  const savedRead = await figures.read({ path: 'persisted.png', form: 'view' });
  const inlineRead = await figures.read({ cellId: c1.cell.cellId, plot: 1, form: 'view' });
  assert.equal(savedRead.figure.retained, true);
  assert.equal(inlineRead.figure.retained, true);

  const savedSel = await figures.select({ revision: savedRead.figure.revision, marks: ['0.0'], note: 'Survives eviction', changeId: 'sel-saved' }, 'browser:local');
  const inlineSel = await figures.select({ revision: inlineRead.figure.revision, marks: ['0.1'], note: 'Inline survives', changeId: 'sel-inline' }, 'browser:local');

  // Run 2 more cells to force Kernel to evict cell-1 (maxCells = 2).
  assert.equal((await run('cell-2', 'x = 2')).cell.state, 'done');
  assert.equal((await run('cell-3', 'y = 3')).cell.state, 'done');
  const kernelCells = (await host.read()).cells;
  assert.equal(kernelCells.some(c => c.cellId === c1.cell.cellId), false, 'cell-1 was evicted from Kernel history');
  const evictedKernelPlot = path.join(root, '.rho/plugins/kernel/plots', `${c1.cell.cellId}-s1.figure.json`);
  assert.equal(await fs.stat(evictedKernelPlot).then(() => true, () => false), false, 'Kernel deleted its own plot JSON');

  // Stop Kernel completely and instantiate a brand-new cold Figures reader with NO Kernel port.
  await host.close({ save: false });
  host = null;
  const coldFigures = new Figures(root, {});

  const probe = await coldFigures.read({ path: 'persisted.png', form: 'probe' });
  assert.equal(probe.found, true);
  assert.equal(probe.figure.revision, savedRead.figure.revision);

  const coldSaved = await coldFigures.read({ revision: savedRead.figure.revision, selection: savedSel.selection.selectionId });
  assert.equal(coldSaved.figure.cellId, c1.cell.cellId);
  assert.equal(coldSaved.rows[0].key.value, 'T1');
  assert.equal(coldSaved.figure.retained, true);

  const coldInline = await coldFigures.read({ cellId: c1.cell.cellId, plot: 1, selection: inlineSel.selection.selectionId });
  assert.equal(coldInline.rows[0].key.value, 'T2');
  assert.equal(coldInline.figure.retained, true);

  // Static PNG without any figure record returns { found: false } cleanly on probe.
  await fs.writeFile(path.join(root, 'static.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'));
  const staticProbe = await coldFigures.read({ path: 'static.png', form: 'probe' });
  assert.equal(staticProbe.found, false);
});

test('retained external map selections survive sidecar replacement while path reads reflect the changed file', { skip: pySkip }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-fig-sidecar-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));

  const script = `import runpy, sys, json
save_bound_png = runpy.run_path(sys.argv[1])['save_bound_png']
import matplotlib.pyplot as plt
rows = json.loads(sys.argv[2])
fig, ax = plt.subplots(figsize=(4, 3), dpi=100)
bars = ax.bar(["Group1"], [6])
save_bound_png(fig, "bars.png", rows, [(bars[0], [0, 1])], source="scores", key="id")`;
  await fs.writeFile(path.join(root, 'draw.py'), script);
  execFileSync(python, ['draw.py', pythonExtension, JSON.stringify([{ id: 'A', score: 2 }, { id: 'B', score: 4 }])], { cwd: root, env: { ...process.env, MPLBACKEND: 'Agg' } });

  const figures = new Figures(root, {});
  const initial = await figures.read({ path: 'bars.png', form: 'view' });
  const rev1 = initial.figure.revision;
  const sel = await figures.select({ revision: rev1, marks: ['0.0', '0.1'], note: 'Original pair', changeId: 'ext-1' }, 'browser:local');

  // Corrupt and then overwrite the sidecar on disk.
  await fs.writeFile(path.join(root, 'bars.png.rho.json'), '{"schema":"rho.figure-map/1","sha256":"bad"}');
  await assert.rejects(figures.read({ path: 'bars.png' }), e => e.kind === 'conflict');

  // Pinned rev1 still resolves from Figures' retained blob store!
  const retained = await figures.read({ revision: rev1, selection: sel.selection.selectionId });
  assert.deepEqual(retained.rows.map(r => r.key.value), ['A', 'B']);
  assert.equal(retained.figure.retained, true);
});

test('maxRetainedFigureBytes protects cited revisions, reclaims unprotected blobs first, and refuses overflow cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-fig-quota-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));

  const makeRecord = (tag, padLen = 8000) => Buffer.from(JSON.stringify({
    schema: 'rho.figure/1',
    describer: 'test',
    size: { width: 100, height: 100, units: 'px' },
    versions: {},
    seconds: 0,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><!-- ${tag}:${'x'.repeat(padLen)} --><circle data-rho="0.0" cx="50" cy="50" r="5"/></svg>`,
    problems: [],
    units: [{ layer: 0, panel: 1, marks: [[0]] }],
    figure: {
      kind: 'plot',
      plots: [{ plot: 1, labels: {}, panels: [{ panel: 1, facets: {} }], facet: 'Null', coord: 'cartesian', scales: [], positions: {} }],
      layers: [{ plot: 1, layer: 1, geom: 'point', stat: 'identity', position: 'identity', mapping: {}, constants: {}, source: null, marks: 1, units: 1, bound: 'mark' }],
    },
    marks: [{ panel: [1], group: [1], row: null, columns: [{ name: 'label', type: 'text', values: [tag] }] }],
    sources: [],
  }));

  const annotated = new Set();
  const sampleA = makeRecord('A');
  // Budget fits ~2.4 records: enough for 2 retained records, forcing reclaim on the 3rd.
  const figures = new Figures(root, {}, { maxRetainedFigureBytes: Math.floor(sampleA.length * 2.4) }, undefined, {
    protectedRevisions: async () => annotated,
  });

  const cell = n => ({ cellId: `k-${String(n).padStart(16, '0')}`, number: n, by: 'browser:local', purpose: null, code: `p${n}`, language: 'python', endedAt: new Date(1700000000000 + n * 1000).toISOString(), sessionId: 's-1' });

  const capA = await figures.capture({ kind: 'cell-plot', cell: cell(1), plot: 1, recordBytes: sampleA });
  await figures.select({ revision: capA.revision, marks: ['0.0'], note: 'Pinned A', changeId: 'sel-A' }, 'browser:local');

  const capB = await figures.capture({ kind: 'cell-plot', cell: cell(2), plot: 1, recordBytes: makeRecord('B') });
  // B is unprotected; capturing C should evict B while protecting A.
  const capC = await figures.capture({ kind: 'cell-plot', cell: cell(3), plot: 1, recordBytes: makeRecord('C') });
  assert.deepEqual(capC.evictedRevisions, [capB.revision]);
  assert.equal((await figures.read({ revision: capA.revision, marks: ['0.0'] })).rows[0].built.label, 'A');
  assert.equal((await figures.read({ revision: capC.revision, marks: ['0.0'] })).rows[0].built.label, 'C');
  await assert.rejects(
    figures.read({ revision: capB.revision }),
    e => e.kind === 'conflict' && e.details?.reason === 'figure_revision_unavailable' && e.details?.missing?.includes('scene'),
  );

  // Protect C via annotation citation too; now capturing D must be refused with limit while A and C stay intact.
  annotated.add(capC.revision);
  await assert.rejects(
    figures.capture({ kind: 'cell-plot', cell: cell(4), plot: 1, recordBytes: makeRecord('D') }),
    e => e.kind === 'limit' && e.details?.limit === 'maxRetainedFigureBytes',
  );
  assert.equal((await figures.read({ revision: capA.revision })).figure.retained, true);
  assert.equal((await figures.read({ revision: capC.revision })).figure.retained, true);

  const idx = await readFigureIndexCold(root);
  assert.ok(idx.changeMarker >= 3);
  assert.equal(idx.entries.find(e => e.revision === capB.revision)?.retained, false);
});
