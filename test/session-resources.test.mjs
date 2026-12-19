import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sampleResources } from '../plugins/kernel/dist/session-resources.js';

const id = 's-1234567812345678';
const script = fileURLToPath(new URL('../plugins/kernel/runners/session-resources.py', import.meta.url));
const measure = { cpuPercent: 31, cpuSeconds: 12, threads: 2, rssBytes: 65536, slurm: 'unknown' };
const fake = (out, options = {}) => ({ run: async () => ({ code: 0, out: Buffer.from('banner\nRHO_RESOURCES ' + JSON.stringify(out)), ...options }) });

test('a sample is bound to the original runner and carries only the resource fields', async () => {
  const read = (transport, host = 'node-01') => sampleResources(transport, { via: 'hoploom' }, id, 321, host, 'supervised', 18000, 16384);
  const sample = await read(fake({ ...measure, unrelated: 'private' }));
  assert.deepEqual(sample, { ...measure, host: 'node-01', pid: 321, via: 'hoploom', sessionId: id, at: sample.at });
  await assert.rejects(read(fake(measure), '-invalid'), /host and process/);
  await assert.rejects(read(fake(measure, { code: 3 })), /verify/);
  await assert.rejects(read(fake(measure, { timedOut: true })), /timed out/);
  await assert.rejects(read(fake(measure, { cut: true })), /size limit/);
  await assert.rejects(read(fake({ slurm: 'job' })), /valid process sample/);
});

test('Slurm node capacity, allocation and per-step statistics stay separate', { skip: process.platform === 'win32' }, () => {
  const fixture = `
import os, runpy, sys
scheduler = runpy.run_path(sys.argv[1])['scheduler']
node = 'NodeName=n01 State=MIXED CPUTot=32 CPUAlloc=12 AllocMem=20000 RealMemory=64000'
job = 'JobId=45 UserId=someone(%s) JobState=RUNNING NodeList=n[01-02] Partition=short TRES=cpu=4,mem=8G' % os.getuid()
answers = {'node': node, 'job': job, 'sacct': '45|cpu=2,mem=8G|cpu=4,mem=8G', 'sstat': '45.0|00:01|512M'}
def command(*args):
    return answers.get(args[3] if args[0] == 'scontrol' and args[1] == '-o' else args[0])
scheduler.__globals__['command'] = command
sample = scheduler('n01', '45', 123)
assert sample['slurm'] == 'job' and sample['jobState'] == 'RUNNING' and sample['nodes'] == 'n[01-02]'
assert sample['nodeState'] == 'MIXED' and sample['nodeCpuAlloc'] == '12'
assert sample['allocated'] == 'cpu=4,mem=8G' and sample['requested'] == 'cpu=2,mem=8G'
assert 'max RSS 512M' in sample['steps']
del answers['sstat'], answers['sacct']
sample = scheduler('n01', '45', 123)
assert 'steps' not in sample and 'requested' not in sample and sample['tres'] == 'cpu=4,mem=8G'
answers['job'] = 'JobId=45 UserId=other(999999999) NodeList=unrelated'
sample = scheduler('n01', '45', 123)
assert sample['slurm'] == 'unverified' and 'nodes' not in sample
assert scheduler('n01', '', 123)['slurm'] == 'not-detected'
answers.clear()
assert scheduler('n01', '', 123)['slurm'] == 'unknown'
`;
  const result = spawnSync('python3', ['-I', '-c', fixture, script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('the Linux process sample rejects a different session even with the right host and PID', { skip: process.platform !== 'linux' }, () => {
  const result = spawnSync('python3', ['-I', '-c', `
import os, runpy, sys, socket
inspect = runpy.run_path(sys.argv[1])['inspect_process']
pid, host = os.getpid(), socket.gethostname()
usage, _ = inspect(sys.argv[2], pid, host, 'direct')
assert usage['threads'] > 0 and usage['rssBytes'] > 0
try:
    inspect('s-aaaaaaaaaaaaaaaa', pid, host, 'direct')
except ValueError:
    pass
else:
    raise AssertionError('accepted an unrelated session')
`, script, id], { env: { ...process.env, RHO_KERNEL_SESSION_ID: id }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
