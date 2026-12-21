// Run in the checkout being measured. One warm Python process in a disposable
// project. Count replaced bytes, including sealed pages, inside the reply window.
// These timings overlap (e.g. queue time includes storage) and must not be added.
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { KernelHost } from '@rho-workspace/plugin-kernel';
const records = (s) => s.cells?.records ?? s.cells;
const count = Number(process.argv[2] || 120);
const payload = Number(process.argv[3] || 8192);
assert.ok(Number.isSafeInteger(count) && count > 0 && count < 65536);
assert.ok(Number.isSafeInteger(payload) && payload >= 7 && payload <= 262144);
const code = (i) =>
  process.env.DISTINCT
    ? 'print("' + String(i).padStart(6, '0') + '"+"x"*' + (payload - 7) + ')'
    : 'print("x"*' + (payload - 1) + ')';
const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-cost-')));
const dir = path.join(root, '.rho/plugins/kernel');
const host = new KernelHost(root, { keepSessions: true });
const run = (i) =>
  host.run({ by: 'operator', language: 'python', changeId: 'cell-' + i, code: code(i), waitMs: 15000 });
const latencies = [],
  bytes = [],
  times = { serialize: 0, queue: 0, dispatch: 0, reply: 0, write: 0, sync: 0, rename: 0 },
  original = { open: fs.open, rename: fs.rename };
const percentile = (samples, f) => samples.slice().sort((a, b) => a - b)[Math.ceil(samples.length * f) - 1];
let detached = false,
  writing = 0,
  replacements = 0;
const orig = JSON.stringify;
const audit = [],
  costs = [];
const save = host.save.bind(host);
let depth = 0,
  peakDepth = 0;
host.save = function (...a) {
  const start = performance.now();
  peakDepth = Math.max(peakDepth, ++depth);
  const p = save(...a);
  const done = () => {
    depth--;
    costs.push(performance.now() - start);
  };
  p.then(done, done);
  return p;
};
try {
  const warm = await run('init');
  assert.equal(warm.cell.state, 'done');
  JSON.stringify = function (value, ...args) {
    if (!value?.retiredRuns || !value?.sessions) return orig(value, ...args);
    const start = performance.now(),
      result = orig(value, ...args);
    times.serialize += performance.now() - start;
    if (audit.length < 25)
      audit.push([
        records(value).at(-1)?.changeId,
        records(value).at(-1)?.state,
        Object.values(value.supervisorSeqs)[0],
        records(value).at(-1)?.bytes,
        Buffer.byteLength(result),
      ]);
    return result;
  };
  fs.open = async (file, ...args) => {
    const handle = await original.open(file, ...args);
    if (typeof file === 'string' && file.startsWith(dir)) {
      for (const [key, label] of [
        ['writeFile', 'write'],
        ['sync', 'sync'],
      ]) {
        const call = handle[key].bind(handle);
        handle[key] = async (...a) => {
          const from = performance.now();
          try {
            return await call(...a);
          } finally {
            times[label] += performance.now() - from;
          }
        };
      }
    }
    return handle;
  };
  fs.rename = async (from, to) => {
    if (!to.startsWith(dir)) return original.rename(from, to);
    const size = (await fs.stat(from)).size,
      start = performance.now();
    await original.rename(from, to);
    writing += size;
    replacements++;
    times.rename += performance.now() - start;
  };
  syncBuiltinESMExports();
  for (let i = 0; i < count; i++) {
    const before = writing,
      start = performance.now();
    const { cell } = await run(i);
    times.queue += Date.parse(cell.startedAt) - Date.parse(cell.queuedAt);
    times.dispatch += Date.parse(cell.endedAt) - Date.parse(cell.startedAt);
    times.reply += Date.now() - Date.parse(cell.endedAt);
    latencies.push(performance.now() - start);
    bytes.push(writing - before);
    assert.equal(cell.state, 'done');
    assert.equal(cell.bytes, payload);
  }
  const persisted = JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(records(persisted).at(-1).state, 'done');
  if (count > 4096) {
    assert.equal(persisted.receipts.length, 4096);
    assert.equal(records(persisted).length, 500);
    assert.ok(Object.keys(persisted.retiredRuns).length >= 2);
    const retired = await run(0);
    assert.equal(retired.cell.changeId, 'cell-0');
    assert.ok(Object.values(persisted.retiredRuns).some((r) => r.cellId === retired.cell.cellId));
  }
  JSON.stringify = orig;
  const restart = performance.now();
  Object.assign(fs, original);
  syncBuiltinESMExports();
  await host.close({ detach: true });
  detached = true;
  const other = new KernelHost(root, { keepSessions: true });
  try {
    const recovered = await other.run({
      by: 'operator',
      language: 'python',
      changeId: 'cell-' + (count - 1),
      code: code(count - 1),
      waitMs: 10000,
    });
    const recoverMs = performance.now() - restart;
    assert.equal(recovered.cell.cellId, records(persisted).at(-1).cellId);
    assert.equal(recovered.cell.outputs[0].text.length, payload);
    console.log(
      JSON.stringify({
        count,
        payload,
        writing,
        replacements,
        ms: times,
        audit,
        peakDepth,
        p95Save: percentile(costs, 0.95),
        p50: percentile(latencies, 0.5),
        p95: percentile(latencies, 0.95),
        ...(count >= 1000 ? { p99: percentile(latencies, 0.99) } : {}),
        last10: percentile(latencies.slice(-10), 0.5),
        last10Bytes: percentile(bytes.slice(-10), 0.5),
        recoverMs,
        rssKiB: process.resourceUsage().maxRSS,
        latencies,
        bytes,
      }),
    );
  } finally {
    await other.close({ detach: false });
  }
} finally {
  JSON.stringify = orig;
  Object.assign(fs, original);
  syncBuiltinESMExports();
  if (!detached) await host.close({ detach: false });
  await fs.rm(root, { recursive: true, force: true });
}
