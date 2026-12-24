import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scopedCells } from '../plugins/kernel/dist/session-scope.js';
import { askCell, takeCell, askPlot, takePlot } from '../plugins/kernel/dist/ui-notebook-target.js';

test('the timeline opens code only in the addressed Notebook once its cell is present', () => {
  askCell('cell', { projectId: 'alpha', viewId: 'target' });
  assert.equal(takeCell(() => true, 'beta', 'target'), null);
  assert.equal(takeCell(() => true, 'alpha', 'other'), null);
  assert.equal(takeCell(() => false, 'alpha', 'target'), null);
  assert.equal(takeCell(() => true, 'alpha', 'target'), 'cell');
  assert.equal(takeCell(() => true, 'alpha', 'target'), null);
  askCell('legacy');
  assert.equal(takeCell(() => true), 'legacy');
});

test('a timeline plot request belongs to one project and view even outside the live strip', () => {
  askPlot('cell-a', 2, { projectId: 'alpha', viewId: 'plots' });
  assert.equal(takePlot(() => true, 'beta', 'plots'), null);
  assert.equal(takePlot(() => true, 'alpha', 'other'), null);
  const taken = takePlot(() => false, 'alpha', 'plots');
  assert.equal(taken.cellId, 'cell-a');
  assert.equal(taken.plot, 2);
  assert.equal(takePlot(() => true, 'alpha', 'plots'), null);
  askPlot('cell-b', 3);
  assert.equal(takePlot(() => false), null);
  assert.equal(takePlot((id, plot) => id === 'cell-b' && plot === 3).cellId, 'cell-b');
});

test('native conversation receipts select exact cells even when conversations share a grant and R session', () => {
  const cell = (cellId, second, by = 'shared-grant') => ({ cellId, by, sessionId: 'r-session', queuedAt: new Date(second * 1000).toISOString() });
  const all = [cell('older', 1), cell('mine', 3), cell('another-conversation', 4), cell('person-before', 1, 'browser:local'), cell('person-after', 5, 'browser:local')];
  const scope = { principal: 'shared-grant', cellIds: ['mine'], since: 2000, at: null };
  assert.deepEqual(scopedCells(all, scope).map(c => c.cellId), ['mine', 'person-after']);
  assert.deepEqual(scopedCells(all, { ...scope, at: 4000 }).map(c => c.cellId), ['mine']);
  assert.deepEqual(scopedCells(all, { ...scope, cellIds: [], at: 4000 }), [], 'missing receipts do not claim the grant\'s other cells');
  assert.equal(scopedCells(all), all, 'the project Notebook keeps its existing full-session view');
});
