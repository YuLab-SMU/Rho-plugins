import { readFile } from 'node:fs/promises';
import { now, requireThat } from '@rho-workspace/plugin-contracts';
import type { Place, Transport } from './places.js';
import { resourceFields, slurmStates } from './contract.js';

// Never send a shell command from the caller, run the place's setup again or attach to a kernel.
// Only the fields in the public schema leave the probe. Login banners are not diagnostics.
export async function sampleResources(transport: Transport, place: Place, sessionId: string, pid: number, host: string, mode: 'direct' | 'supervised', timeoutMs: number, maxBytes: number, jobId?: string) {
  requireThat(/^s-[a-f0-9]{16}$/.test(sessionId) && Number.isSafeInteger(pid) && pid > 1 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(host),
    'condition', 'The runner did not report a usable host and process ID.');
  const input = await readFile(new URL('../runners/session-resources.py', import.meta.url));
  const result = await transport.run(place, ['python3', '-I', '-', sessionId, String(pid), host, ...(jobId ? ['slurm', jobId] : [mode])], { input, timeoutMs, maxBytes });
  requireThat(!result.timedOut, 'condition', 'The resource check timed out. Try again.');
  requireThat(!result.cut, 'condition', 'The resource reply exceeded the configured size limit.');
  requireThat(result.code !== 3, 'condition', 'Could not verify the session on this host. It may have ended or moved.');
  const line = result.out.toString('utf8').split('\n').findLast(l => l.startsWith('RHO_RESOURCES '));
  requireThat(result.code === 0 && line, 'condition', 'Could not read remote resources. Check the connection, Linux process access and Python 3 on the server.');
  let raw;
  try { raw = JSON.parse(line.slice('RHO_RESOURCES '.length)); } catch { /* Invalid responses carry no trusted facts. */ }
  requireThat(slurmStates.includes(raw?.slurm) && (jobId ? raw.jobId === jobId && ['job', 'unverified'].includes(raw.slurm) :
    [raw.cpuPercent, raw.cpuSeconds, raw.threads, raw.rssBytes].every(n => Number.isFinite(n) && n >= 0)),
    'condition', 'The server did not return a valid process sample.');
  const details: Partial<Record<keyof typeof resourceFields, string>> = {};
  for (const key of Object.keys(resourceFields) as (keyof typeof resourceFields)[]) {
    if (typeof raw[key] === 'string' && raw[key]) details[key] = raw[key].length <= 512 ? raw[key] : raw[key].slice(0, 511) + '…';
  }
  return {
    sessionId, pid, host, at: now(), via: place.via === 'ssh' ? 'ssh' as const : 'hoploom' as const,
    ...(!jobId ? { cpuPercent: Number(raw.cpuPercent), cpuSeconds: Number(raw.cpuSeconds), threads: Number(raw.threads), rssBytes: Number(raw.rssBytes) } : {}),
    slurm: raw.slurm as typeof slurmStates[number], ...details,
  };
}
