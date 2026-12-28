import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { Figures, pythonExtension } from '@rho-workspace/plugin-figures';
import { projectFigureNote } from '@rho-workspace/plugin-annotations/ui';

const python = process.env.RHO_PYTHON ?? 'python3';
const pySkip = spawnSync(python, ['-c', 'import matplotlib, numpy, pandas']).status === 0
  ? false : 'Python with matplotlib, numpy and pandas is not available';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-fig-rev-'));
  const host = new KernelHost(root, { python, extensions: { python: [pythonExtension] } });
  const figures = new Figures(root, {
    record: (cell, plot) => host.figureRecord(cell, plot),
    saved: (hash, page) => host.savedFigure(hash, page),
    savedMatches: filter => host.savedFigureMatches(filter),
    listPlotCandidates: () => host.listPlotCandidates(),
  });
  t.after(async () => { await host.close({ save: false }); await fs.rm(root, { force: true, recursive: true }); });
  return { root, host, figures };
}

test('byte-identical overwrites at one path keep distinct revisions, protect delayed clicks, and check receipts before moving locators', { skip: pySkip, timeout: 120000 }, async t => {
  const { host, figures } = await setup(t);
  const run = (changeId, code) => host.run({ language: 'python', changeId, by: 'browser:local', waitMs: 60000, code });

  await run('r1', `import pandas as pd, matplotlib.pyplot as plt
df = pd.DataFrame({'trip_id': ['T0001', 'T0002', 'T0003'], 'x': [1, 2, 3], 'y': [10, 20, 30]})
fig, ax = plt.subplots(figsize=(4, 3))
ax.scatter(df['x'], df['y'])
fig.savefig('total.png', dpi=100)
plt.close(fig)`);
  const firstRead = await figures.read({ path: 'total.png', form: 'view' });
  const rev1 = firstRead.figure.revision;
  const occ1 = firstRead.figure.occurrenceId;
  assert.match(rev1, /^fr-[a-f0-9]{32}$/);
  assert.match(occ1, /^fo-[a-f0-9]{24}$/);

  // Save a selection on run 1 using the moving locator before run 2 happens, to verify receipt-first retry later.
  const firstPreSel = await figures.select({ path: 'total.png', sha256: firstRead.figure.sha256, marks: ['0.0'], changeId: 'retry-me' }, 'browser:local');
  assert.equal(firstPreSel.selection.revision, rev1);
  assert.equal(firstPreSel.selection.cellId, firstRead.figure.cellId);

  // Second run produces a byte-identical PNG at the exact same path, with different underlying keys (T0004 replacing T0001).
  await run('r2', `df = pd.DataFrame({'trip_id': ['T0004', 'T0002', 'T0003'], 'x': [1, 2, 3], 'y': [10, 20, 30]})
fig, ax = plt.subplots(figsize=(4, 3))
ax.scatter(df['x'], df['y'])
fig.savefig('total.png', dpi=100)
plt.close(fig)`);
  const secondRead = await figures.read({ path: 'total.png', form: 'view' });
  const rev2 = secondRead.figure.revision;
  const occ2 = secondRead.figure.occurrenceId;
  assert.equal(secondRead.figure.sha256, firstRead.figure.sha256, 'both runs produce byte-identical PNGs');
  assert.notEqual(occ1, occ2, 'distinct runs have distinct occurrence identities');
  assert.notEqual(rev1, rev2, 'distinct occurrences have distinct revisions');
  assert.equal(secondRead.figure.occurrences, 2);

  // 1. Delayed selection from an open Run 1 view carrying rev1 binds to Run 1 (T0001), NEVER Run 2 (T0004).
  const delayed = await figures.select({ revision: rev1, marks: ['0.0'], note: 'First run click', changeId: 'delayed-1' }, 'browser:local');
  assert.equal(delayed.selection.revision, rev1);
  assert.equal(delayed.selection.cellId, firstRead.figure.cellId);
  const delayedRows = await figures.read({ revision: rev1, selection: delayed.selection.selectionId });
  assert.equal(delayedRows.rows[0].key.value, 'T0001');

  // 2. A fresh unpinned write using only the ambiguous (path, sha256) locator is rejected with conflict rather than guessing Run 2.
  await assert.rejects(
    figures.select({ path: 'total.png', sha256: firstRead.figure.sha256, marks: ['0.0'], changeId: 'unpinned-ambiguous' }, 'browser:local'),
    e => e.kind === 'conflict' && e.details?.reason === 'ambiguous_figure_occurrence',
  );

  // 3. Retrying the earlier changeId checks receipts BEFORE consulting the moving locator and returns the retained Run 1 selection.
  const retried = await figures.select({ path: 'total.png', sha256: firstRead.figure.sha256, marks: ['0.0'], changeId: 'retry-me' }, 'browser:local');
  assert.deepEqual(retried.selection, firstPreSel.selection);

  // 4. Conflicting reuse of the same changeId with different marks or a different revision is rejected.
  await assert.rejects(
    figures.select({ path: 'total.png', sha256: firstRead.figure.sha256, marks: ['0.1'], changeId: 'retry-me' }, 'browser:local'),
    e => e.kind === 'conflict',
  );
  await assert.rejects(
    figures.select({ revision: rev2, marks: ['0.0'], changeId: 'delayed-1' }, 'browser:local'),
    e => e.kind === 'conflict',
  );

  // 5. Reading Run 1's selection against Run 2's revision returns conflict, while Run 2 can save its own pinned selection.
  await assert.rejects(
    figures.read({ revision: rev2, selection: delayed.selection.selectionId }),
    e => e.kind === 'conflict',
  );
  const secondSel = await figures.select({ revision: rev2, marks: ['0.0'], note: 'Second run click', changeId: 'sel-2' }, 'browser:local');
  assert.equal(secondSel.selection.revision, rev2);
  assert.equal((await figures.read({ revision: rev2, selection: secondSel.selection.selectionId })).rows[0].key.value, 'T0004');
});

test('cold reads keep path ambiguity and check the figure budget when bytes are requested', { skip: pySkip, timeout: 120000 }, async t => {
  const { root, host } = await setup(t);
  const { cell } = await host.run({ language: 'python', changeId: 'save-copies', by: 'browser:local', waitMs: 60000, code: `import matplotlib.pyplot as plt
fig, ax = plt.subplots()
ax.scatter([1, 2], [3, 4])
fig.savefig('left.png')
fig.savefig('right.png')
plt.close(fig)` });
  const { sha256 } = cell.saved.find(saved => saved.path === 'left.png');
  const limits = {};
  const events = [];
  const cold = new KernelHost(root, { limits, onProcessChange: event => events.push(event) });
  try {
    const matches = await cold.savedFigureMatches({ sha256, cellId: cell.cellId });
    assert.deepEqual(matches.map(m => m.output.path).sort(), ['left.png', 'right.png']);
    const { byPath } = await cold.savedFigure(sha256);
    await assert.rejects(byPath('other.png'), /original saved figure path/);
    const record = await byPath(matches[0].output.path);
    assert.deepEqual(await matches[0].readBytes(), record.bytes);
    limits.maxFigureBytes = record.bytes.length - 1;
    for (const read of [matches[0].readBytes, () => byPath(matches[0].output.path)]) {
      await assert.rejects(read(), e => e.kind === 'not_found' && e.details?.saved === true);
    }
    limits.maxFigureBytes++;
    assert.deepEqual(await matches[0].readBytes(), record.bytes);
  } finally {
    await cold.close();
  }
  assert.deepEqual(events, []);
});

test('replacing an external figure map sidecar invalidates its old revision rather than silently rebinding', { skip: pySkip }, async t => {
  const { root, figures } = await setup(t);
  const draw = rowsJson => `import runpy, sys, json
save_bound_png = runpy.run_path(sys.argv[1])['save_bound_png']
import matplotlib.pyplot as plt
rows = json.loads(sys.argv[2])
fig, ax = plt.subplots(figsize=(4, 3), dpi=100)
bars = ax.bar(["AB"], [6])
save_bound_png(fig, "bars.png", rows, [(bars[0], [0, 1])], source="scores", key="id")`;
  await fs.writeFile(path.join(root, 'draw.py'), draw(''));
  execFileSync(python, ['draw.py', pythonExtension, JSON.stringify([{ id: 'A', score: 2 }, { id: 'B', score: 4 }])], { cwd: root, env: { ...process.env, MPLBACKEND: 'Agg' } });
  const r1 = await figures.read({ path: 'bars.png', form: 'view' });
  const rev1 = r1.figure.revision;

  // Replace the sidecar map with different keys for the identical PNG.
  execFileSync(python, ['draw.py', pythonExtension, JSON.stringify([{ id: 'X', score: 2 }, { id: 'Y', score: 4 }])], { cwd: root, env: { ...process.env, MPLBACKEND: 'Agg' } });
  const r2 = await figures.read({ path: 'bars.png', form: 'view' });
  assert.equal(r2.figure.sha256, r1.figure.sha256);
  assert.notEqual(r2.figure.revision, rev1);

  // Attempting to select on rev1 fails with conflict instead of binding to the replaced map.
  await assert.rejects(
    figures.select({ revision: rev1, path: 'bars.png', sha256: r1.figure.sha256, marks: ['0.0'], changeId: 'stale-map' }, 'browser:local'),
    e => e.kind === 'conflict' && e.details?.reason === 'figure_revision_unavailable',
  );
});

test('projectFigureNote distinguishes revisions sharing identical sha256 and isolates PDF pages', () => {
  const rev1 = 'fr-' + '1'.repeat(32);
  const rev2 = 'fr-' + '2'.repeat(32);
  const sha = 'a'.repeat(64);
  const thread = {
    anchor: {
      kind: 'figure',
      figure: { revision: rev1, path: 'total.png', sha256: sha, page: 1 },
      marks: ['0.10'],
      entities: { keyColumn: 'trip_id', values: ['T0001'] },
    },
  };
  assert.equal(projectFigureNote(thread, { revision: rev1, path: 'total.png', sha256: sha, page: 1 }).state, 'exact');
  // Same sha256 + path but different revision must NOT be treated as exact!
  assert.equal(projectFigureNote(thread, { revision: rev2, path: 'total.png', sha256: sha, page: 1 }).state, 'outdated');
  const projected = projectFigureNote(thread, {
    revision: rev2,
    path: 'total.png',
    sha256: sha,
    page: 1,
    marksByEntity: new Map([['T0001', ['0.4']]]),
  });
  assert.equal(projected.state, 'projected');
  assert.deepEqual(projected.marks, ['0.4']);
  // Different page must not apply.
  assert.equal(projectFigureNote(thread, { revision: rev1, path: 'total.png', sha256: sha, page: 2 }).applies, false);
});
