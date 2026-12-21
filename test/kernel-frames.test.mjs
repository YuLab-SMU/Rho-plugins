import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { recoverDispatch } from '../plugins/kernel/dist/recovery.js';

// Hold transport and storage independently. Only the original session may consume a frame.
function fixture(t) {
  const host = new KernelHost('/unused');
  const record = { sessionId: 'session', language: 'python', pid: 42, state: 'busy', startedAt: 'then',
    place: null, variables: [], version: 'python' };
  const cell = { cellId: 'A', sessionId: 'session', changeId: 'a', by: 'me', language: 'python',
    state: 'running', number: 1, code: 'value=1', outputs: [], bytes: 0, interrupt: null };
  host.sessions = [record];
  host.cells = [cell];
  const live = host.recoveredSession(record, [cell], '/unused', null);
  const ack = [], saved = [];
  live.supervised = { seq: 0, socket: { write: data => ack.push(JSON.parse(data).seq) } };
  live.startNotice = true;
  host.plots = async () => '/unused';
  host.save = async () => saved.push({ seq: host.supervisorSeqs.session, state: cell.state });
  const frame = (seq, chunk) => {
    if (!host.beginFrame(live, seq)) return;
    host.feedAnswers(live, chunk);
    host.rememberFrame(live, seq);
  };
  t.after(() => { clearTimeout(host.saveTimer); clearTimeout(live.release); });
  return { host, record, cell, live, frame, ack, saved };
}
const answer = (kind, extra) => JSON.stringify({ kind, id: 'A', ...extra }) + '\n';

test('one dispatch decision distinguishes an old supervisor, absence, a foreign run, and a missing range', t => {
  const { record } = fixture(t);
  const decide = extras => recoverDispatch(record, 'A', { pid: 42, ...extras }, 6, id => id === 'done');
  assert.equal(decide({}).state, 'unconfirmed');
  assert.equal(decide({ lastRunId: 'A' }).state, 'running');
  for (const lastRunId of [null, 'done']) assert.equal(decide({ lastRunId }).state, 'not-received');
  for (const info of [{ sessionId: 'other' }, { pid: 43 }, { lastRunId: 'other' }]) assert.equal(decide(info).consume, false);
  assert.match(decide({ firstSeq: 10, throughSeq: 11 }).problem, /7–9/);
  assert.equal(decide({ throughSeq: 5 }).state, 'blocked');
});

test('the terminal acknowledgement cannot pass a later half-line or an unfinished earlier answer', async t => {
  const { host, live, frame, saved, ack } = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const apply = host.answer.bind(host);
  host.answer = async (live, msg, ...rest) => {
    if (msg.kind === 'plot') { entered.resolve(); await release.promise; return; }
    return apply(live, msg, ...rest);
  };
  frame(1, answer('plot'));
  frame(2, answer('done', { ok: true }));
  frame(3, '{"kind":"interrupt');
  await entered.promise;
  assert.deepEqual(ack, []);
  assert.deepEqual(saved, []);
  release.resolve();
  await live.order;
  assert.deepEqual(saved, [{ seq: 2, state: 'done' }]);
  assert.deepEqual(ack, [2]);
  assert.equal(host.supervisorSeqs.session, 2);
  frame(4, 'ible","id":"A"}\n');
  await live.order;
  assert.equal(host.supervisorSeqs.session, 4);
  assert.equal(host.beginFrame(live, 4), false);
});

test('a failed flush never acknowledges the result and a replay gap preserves the terminal fact', async t => {
  const { host, cell, live, frame, ack } = fixture(t);
  host.save = async () => { throw Error('storage'); };
  frame(1, answer('done', { ok: true }));
  await live.order;
  assert.equal(cell.state, 'done');
  assert.deepEqual(ack, []);
  assert.equal(host.durableSeqs.session, undefined);
  frame(3, answer('done', { ok: false }));
  await live.order;
  assert.equal(cell.state, 'done');
  assert.match(live.blocked, /2–2/);
  assert.deepEqual(ack, []);
});

test('a late start, a result already received, and a duplicate interrupt do not escape the original cell', async t => {
  const { host, live, cell, frame } = fixture(t);
  let signals = 0;
  host.signal = () => { signals++; };
  live.awaitingStart = cell;
  cell.interrupt = { by: 'me', at: 'now' };
  frame(1, answer('interruptible', { id: 'old' }));
  await live.order;
  assert.equal(live.awaitingStart, cell);
  frame(2, answer('interruptible') + answer('done', { ok: true }));
  frame(3, answer('interruptible'));
  await live.order;
  assert.equal(cell.state, 'done');
  assert.equal(signals, 0);
});

test('a delayed signal holds the next dispatch until its transport settles', async t => {
  const { host, live, cell, frame } = fixture(t);
  const started = Promise.withResolvers(), end = Promise.withResolvers();
  cell.interrupt = { by: 'me', at: 'now' };
  const dispatched = [];
  live.queue.push({ ...cell, state: 'queued', interrupt: null, cellId: 'B', changeId: 'b' });
  host.signal = () => { started.resolve(); return end.promise; };
  host.writeRunner = (live, data, id) => dispatched.push(id);
  const pending = host.deliverInterrupt(live, cell);
  await started.promise;
  await host.deliverInterrupt(live, cell);
  frame(1, answer('done', { ok: true }));
  await live.order;
  assert.deepEqual(dispatched, []);
  end.resolve();
  await pending;
  assert.deepEqual(dispatched, ['B']);
});
