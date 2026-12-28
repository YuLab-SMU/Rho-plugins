import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedRead, readSessions } from '../plugins/kernel/dist/ui-kernel-read.js';

test('kernel reads coalesce within one client, project and cursor and ignore superseded completions', async () => {
  const calls = [];
  const client = { call(method, params) {
    assert.equal(method, 'kernel.read');
    assert.equal(params.limit, 500);
    const pending = Promise.withResolvers();
    calls.push({ ...pending, project: params.projectId });
    return pending.promise;
  } };
  const a = readSessions(client, 'a', 1);
  assert.equal(readSessions(client, 'a', 1), a);
  const b = readSessions(client, 'b', 1);
  const newer = readSessions(client, 'b', 2);
  assert.equal(calls.length, 3);
  calls[2].resolve('new');
  await newer;
  calls[0].resolve('a');
  calls[1].resolve('old');
  await Promise.all([a, b]);
  assert.equal(cachedRead(client, 'b'), 'new');
  assert.equal(cachedRead(client, 'a'), 'a');
  assert.equal(cachedRead({ ...client }, 'a'), null);
  const disconnected = readSessions(client, 'b', 3);
  calls.at(-1).reject(Error('offline'));
  await assert.rejects(disconnected, /offline/);
  assert.equal(cachedRead(client, 'b'), 'new');
  const retry = readSessions(client, 'b', 3);
  assert.notEqual(retry, disconnected);
  calls.at(-1).resolve('back');
  await retry;
  assert.equal(cachedRead(client, 'b'), 'back');
  for (let i = 0; i < 8; i++) {
    const next = readSessions(client, String(i), 4);
    calls.at(-1).resolve(String(i));
    await next;
  }
  assert.equal(cachedRead(client, 'b'), null);
});
