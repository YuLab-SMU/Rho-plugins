import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { KernelHost } from '@rho-workspace/plugin-kernel';
import { checkpointRequest } from '../plugins/kernel/dist/checkpoint-runner.js';

async function observe(host, id, ready) {
  const deadline = Date.now() + 15_000;
  do {
    const cell = (await host.read()).cells.find(c => c.changeId === id);
    if (cell && ready(cell)) return cell;
    await setTimeout(20);
  } while (Date.now() < deadline);
  assert.fail('Cell did not reach its test condition: ' + id);
}

for (const detach of [false, true]) {
  test((detach ? 'detaching' : 'closing') + ' releases both waiting calls without dispatching the queued cell', async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'rho-close-'));
    const options = { keepSessions: detach, python: process.env.RHO_PYTHON ?? 'python3' };
    const host = new KernelHost(root, options);
    let owner = host;
    t.after(async () => {
      await owner.close({ detach: false });
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const active = { language: 'python', by: 'browser:local', changeId: 'active',
      code: 'import time\nprint("entered", flush=True)\ntime.sleep(60)' };
    const next = { ...active, by: 'agent:a', changeId: 'queued', code: 'raise Exception("never run")' };
    const replies = new Map();
    const submit = request => host.run({ ...request, waitMs: 15_000 }).then(({ cell }) => replies.set(request.changeId, cell));
    const running = submit(active);
    const current = await observe(host, 'active', c => c.outputs.some(o => o.text?.includes('entered')));
    const waiting = submit(next);
    const queued = await observe(host, 'queued', c => c.state === 'queued');
    await host.close({ detach });
    owner = new KernelHost(root, options);
    const cold = await owner.read();
    assert.equal(cold.cells.find(c => c.cellId === queued.cellId).state, 'not-run');
    if (detach) await owner.reattach();
    await setImmediate();
    assert.equal(replies.size, 2, 'the old host has finished observing both calls before their wait budgets expire');
    await Promise.all([running, waiting]);
    assert.equal(replies.get('active').state, detach ? 'running' : 'unknown');
    assert.equal(replies.get('queued').state, 'not-run');
    const again = (await owner.run(next)).cell;
    assert.equal(again.cellId, queued.cellId);
    assert.equal(again.state, 'not-run');
    if (detach) {
      await owner.interrupt(current.cellId, 'browser:local');
      await observe(owner, 'active', c => c.state === 'interrupted');
    }
    const retried = (await owner.run(active)).cell;
    assert.equal(retried.cellId, current.cellId);
    assert.equal(retried.state, detach ? 'interrupted' : 'unknown');
    assert.equal((await owner.read()).cells.length, 2);
  });
}

test('a late save reply releases just its own runner and restoration never pumps before ready', async () => {
  const live = { looking: null };
  const sent = [], signals = [], pumps = [];
  const runner = {
    limits: { maxVariables: 42, inspectGiveUpMs: 5 },
    signal: (session, name) => signals.push([session, name]),
    pump: session => pumps.push(session),
    writeRunner: (_, data) => sent.push(JSON.parse(data)),
  };
  const save = checkpointRequest(runner, live, '/save', 5, { op: 'checkpoint', maxBytes: 40, maxObjectBytes: 16 });
  const first = live.looking;
  assert.equal(first.id, sent[0].id);
  assert.deepEqual(await save, { ok: false, problem: 'Saving the checkpoint took too long.' });
  assert.equal(live.looking, first);
  assert.deepEqual(signals, [[live, 'SIGINT']]);
  assert.deepEqual(pumps, []);
  first.done({ ok: true });
  assert.equal(live.looking, null);
  assert.deepEqual(pumps, [live]);
  const request = { op: 'restore', expectedCount: 1, expectedNames: ['a'], expectedBytes: 20, packages: [] };
  const restore = checkpointRequest(runner, live, '/restore', 1000, request);
  const second = live.looking;
  assert.deepEqual(sent[1], { ...request, id: second.id, dir: '/restore', maxVariables: 42 });
  first.done({ ok: true });
  assert.equal(live.looking, second);
  second.done({ ok: true, missingPackages: ['pkg'] });
  assert.deepEqual(await restore, { ok: true, missingPackages: ['pkg'] });
  assert.equal(live.looking, null);
  assert.deepEqual(pumps, [live]);
});

test('a synchronous checkpoint write failure releases the inspection slot and cancels the interrupt', async () => {
  const live = { looking: null };
  let signals = 0;
  const runner = { limits: { inspectGiveUpMs: 1 }, signal: () => signals++, writeRunner() { throw new Error('disconnected'); } };
  await assert.rejects(checkpointRequest(runner, live, '/save', 1, { op: 'checkpoint' }), /disconnected/);
  assert.equal(live.looking, null);
  await setTimeout(10);
  assert.equal(signals, 0);
});
