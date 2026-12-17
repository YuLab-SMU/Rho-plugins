import assert from 'node:assert/strict';
import test from 'node:test';
import { countColumn, countLimits } from '../plugins/tables/dist/column-count.js';

test('literal column counts use complete records and preserve exceptions', () => {
  const csv = Buffer.from('\ufeffid,method\r\n"row\n1",new\r\nb,old\r\nc,\r\nd,"new"\r\n');
  assert.deepEqual(countColumn(csv, ',', 'method', 'new'), {
    state: 'counted', rows: 4, matching: 2, exceptions: [{ record: 2, value: 'old' }, { record: 3, value: '' }]
  });
  assert.equal(countColumn(csv, ',', 'unseen', 'new').state, 'absent');
  assert.equal(countColumn(Buffer.from('name\t方法\nA\t新\nB\t新\n'), '\t', '方法', '新').matching, 2);
  assert.equal(countColumn(Buffer.from('method\n'), ',', 'method', 'new').rows, 0);
});

test('ambiguous, malformed and over-budget records cannot yield a count', () => {
  const count = data => countColumn(Buffer.from(data), ',', 'x', 'v');
  assert.equal(count('x,x\nv,v\n').state, 'ambiguous');
  assert.equal(count('x,y\nv,a\nv').state, 'invalid');
  assert.equal(count([120, 10, 255]).state, 'invalid');
  assert.equal(count('x\n' + 'v\n'.repeat(countLimits.rows + 1)).state, 'limited');
  assert.equal(count('x'.repeat(countLimits.bytes + 1)).state, 'limited');
});
