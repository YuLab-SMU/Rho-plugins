import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { pythonExtension, Figures, parseRecord, markRow, elementMarks } from '@rho-workspace/plugin-figures';

const python = process.env.RHO_PYTHON ?? 'python3';
const skip = spawnSync(python, ['-c', 'import matplotlib, numpy, pandas']).status === 0
  ? false : 'Python with matplotlib, numpy and pandas is not available';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-matrix-'));
  const host = new KernelHost(root, { python, extensions: { python: [pythonExtension] } });
  const figures = new Figures(root, { record: (cell, plot) => host.figureRecord(cell, plot),
    saved: (hash, page) => host.savedFigure(hash, page) });
  t.after(async () => { await host.close({ save: false }); await fs.rm(root, { force: true, recursive: true }); });
  return { root, host, figures };
}

test('imshow maps matrix cells in display order with both origins and a custom extent', { skip }, async t => {
  const { host, figures } = await setup(t);
  const { cell } = await host.run({ language: 'python', changeId: 'image', by: 'browser:local', waitMs: 30000,
    code: `import matplotlib.pyplot as plt
import pandas as pd
data=pd.DataFrame([[4,7],[9,2]], columns=['a','b'], index=['P','Q'])
for origin in ['upper','lower']:
    plt.figure()
    plt.imshow(data, origin=origin, extent=[5,8,2,9])
plt.figure()
plt.imshow([[[1,0,0],[0,1,0]]])` });
  assert.equal(cell.state, 'done');
  for (const plot of [1, 2]) {
    const record = parseRecord((await host.figureRecord(cell.cellId, plot)).bytes);
    assert.equal(record.figure.layers[0]?.geom, 'heatmap', JSON.stringify(record.problems));
    assert.equal(record.figure.layers[0].bound, 'mark');
    assert.equal(record.figure.layers[0].source, 'data');
    assert.equal((record.svg.match(/data-rho=/g) ?? []).length, 4);
    const ref = elementMarks(record, '0.2')[0];
    const picked = markRow(record, ref);
    assert.equal(picked.built.value, 9);
    assert.equal(picked.built.column, 'a');
    const read = await figures.read({ cellId: cell.cellId, plot, where: [{ column: 'value', op: 'eq', value: 2 }] });
    assert.equal(read.rows[0].mark, '0.3');
  }
  const rgb = parseRecord((await host.figureRecord(cell.cellId, 3)).bytes);
  assert.equal(rgb.units.length, 0);
  assert.match(rgb.problems.join(' '), /RGB/);
});

test('a native script can bind grouped bars to explicit source rows without a notebook', { skip }, async t => {
  const { root, figures, host } = await setup(t);
  const script = `import runpy, sys
save_bound_png = runpy.run_path(sys.argv[1])['save_bound_png']
import matplotlib.pyplot as plt
rows = [{"id":"A","score":2},{"id":"B","score":4},{"id":"C","score":3}]
groups = [[0,1],[2]]
fig, ax = plt.subplots(figsize=(4,3),dpi=100)
bars = ax.bar(["AB","C"], [sum(rows[i]["score"] for i in g) for g in groups])
save_bound_png(fig, "bars.png", rows, zip(bars,groups), source="scores", key="id")`;
  await fs.writeFile(path.join(root, 'draw.py'), script);
  execFileSync(python, ['draw.py',pythonExtension], { cwd: root, env: { ...process.env, MPLBACKEND: 'Agg' } });
  const ref = { path: 'bars.png' };
  const { record, figure } = await figures.read({ ...ref, form: 'view' });
  assert.equal(figure.cellId, undefined);
  assert.equal(figure.cell, undefined);
  assert.deepEqual((await host.read()).sessions, []);
  assert.equal(record.figure.layers[0].bound, 'group');
  const marks = elementMarks(record, '0.0').map(r => r.layer + '.' + r.mark);
  const selected = await figures.select({ ...ref, marks, changeId: 'group' }, 'browser:local');
  const { rows } = await figures.read({ ...ref, selection: selected.selection.selectionId });
  assert.deepEqual(rows.map(row => row.key.value), ['A', 'B']);
  assert.equal((await figures.read({ ...ref, where: [{ column: 'id', op: 'eq', value: 'B' }] })).rows[0].mark, '0.1');
  const file = path.join(root, 'bars.png.rho.json');
  const map = JSON.parse(await fs.readFile(file));
  map.regions[0].rows = [3];
  await fs.writeFile(file, JSON.stringify(map));
  await assert.rejects(figures.read(ref), /row/i);
  await fs.appendFile(path.join(root, 'bars.png'), 'changed');
  await assert.rejects(figures.read(ref), /changed|match/i);
  await assert.rejects(figures.read({ ...ref, sha256: figure.sha256 }), /changed|match/i);
});

test('Python PdfPages keeps selections with the closed page that drew the marks', { skip }, async t => {
  const { host, figures } = await setup(t);
  const { cell } = await host.run({ language: 'python', changeId: 'report', by: 'browser:local', waitMs: 30000,
    code: `from matplotlib.backends.backend_pdf import PdfPages
import matplotlib.pyplot as plt
with PdfPages('report.pdf') as pdf:
    for offset in (10, 20):
        fig, ax = plt.subplots()
        ax.scatter([1,2,3], [offset, offset+1, offset+2])
        pdf.savefig(fig)
        plt.close(fig)` });
  assert.equal(cell.state, 'done', JSON.stringify(cell.outputs));
  assert.deepEqual(cell.saved?.map(s => s.page), [1,2]);
  const ref = { path:'report.pdf', page:2 };
  const read = await figures.read({ ...ref, marks:['0.1'] });
  assert.equal(read.rows[0].built.y, 21);
  const selected = await figures.select({ ...ref, marks:['0.1'], changeId:'second' }, 'browser:local');
  assert.equal(selected.selection.page, 2);
  await assert.rejects(figures.read({ ...ref, page:1, selection:selected.selection.selectionId }));
});
