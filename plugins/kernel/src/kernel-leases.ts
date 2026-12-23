import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { KernelLeaseSummary, LeaseFile } from './kernel-types.js';
import { readJson } from '@rho-workspace/plugin-contracts';

// Short Unix socket path so macOS's 103-byte sun_path bound is never exceeded.
export function supervisorSocketPath() {
  if (process.platform === 'win32') return `\\\\.\\pipe\\rho-ks-${randomBytes(12).toString('hex')}`;
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  return path.join(base.length > 60 ? '/tmp' : base, `rho-ks-${randomBytes(10).toString('hex')}.sock`);
}
export const processExists = (pid: number | null | undefined) => {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (/\)\s+Z(?:\s|$)/.test(stat)) return false;
    }
    return true;
  } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

export function isKernelSupervisorSocket(socketPath: string): boolean {
  return process.platform !== 'win32' && path.basename(socketPath).startsWith('rho-ks-') && socketPath.endsWith('.sock');
}

// Cold, read-only inspection of local kernel lease files under one project folder.
// Never creates directories, starts sessions, or returns lease authentication tokens.
export async function inspectKernelLeases(projectRoot: string): Promise<KernelLeaseSummary[]> {
  const resolvedRoot = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const leasesDir = path.join(resolvedRoot, '.rho', 'plugins', 'kernel', 'leases');
  const names = (await fs.readdir(leasesDir).catch(() => [] as string[]))
    .filter(name => name.endsWith('.json') && !name.endsWith('.cfg.json'));
  const summaries: KernelLeaseSummary[] = [];
  for (const name of names) {
    const leaseFile = path.join(leasesDir, name);
    const lease = await readJson<LeaseFile | null>(leaseFile, null);
    if (!lease || typeof lease.sessionId !== 'string' || !Number.isInteger(lease.supervisorPid) || typeof lease.socketPath !== 'string') continue;
    summaries.push({
      sessionId: lease.sessionId,
      supervisorPid: lease.supervisorPid,
      pid: typeof lease.pid === 'number' && Number.isInteger(lease.pid) ? lease.pid : null,
      socketPath: lease.socketPath,
      startedAt: typeof lease.startedAt === 'string' ? lease.startedAt : '',
      leaseFile,
      projectRoot: typeof lease.projectRoot === 'string' && lease.projectRoot ? lease.projectRoot : resolvedRoot,
      ...(lease.language === 'r' || lease.language === 'python' ? { language: lease.language } : {}),
      ...(typeof lease.notebook === 'string' && lease.notebook ? { notebook: lease.notebook } : {}),
      ...(typeof lease.ownerStateDir === 'string' && lease.ownerStateDir ? { ownerStateDir: lease.ownerStateDir } : {}),
      ...(lease.ephemeralOwnerState ? { ephemeralOwnerState: true } : {}),
      ...(lease.detachedAt !== undefined ? { detachedAt: lease.detachedAt } : {}),
      supervisorAlive: processExists(lease.supervisorPid),
      runnerAlive: processExists(lease.pid),
    });
  }
  return summaries;
}

// Orderly stop of a detached local kernel supervisor identified by its lease file:
// prefers authenticated socket `stop`, falls back to signaling supervisor + runner group,
// and cleans up the lease file and Unix socket once exited.
export async function stopDetachedKernelLease(
  leaseFile: string,
  options: { timeoutMs?: number } = {},
): Promise<{ stopped: boolean; method: 'socket' | 'signal' | 'already-exited'; cleaned: boolean; pid: number | null; supervisorPid: number | null }> {
  const timeoutMs = options.timeoutMs ?? 4500;
  const lease = await readJson<LeaseFile | null>(leaseFile, null);
  if (!lease || !Number.isInteger(lease.supervisorPid)) {
    return { stopped: true, method: 'already-exited', cleaned: false, pid: null, supervisorPid: null };
  }
  const supervisorPid = lease.supervisorPid;
  const pid = typeof lease.pid === 'number' && Number.isInteger(lease.pid) ? lease.pid : null;
  const cleanupFiles = async () => {
    await fs.rm(leaseFile, { force: true }).catch(() => {});
    if (typeof lease.socketPath === 'string' && isKernelSupervisorSocket(lease.socketPath)) {
      await fs.rm(lease.socketPath, { force: true }).catch(() => {});
    }
  };
  const waitGone = async (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!processExists(supervisorPid) && !processExists(pid)) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    return !processExists(supervisorPid) && !processExists(pid);
  };
  if (!processExists(supervisorPid) && !processExists(pid)) {
    await cleanupFiles();
    return { stopped: true, method: 'already-exited', cleaned: true, pid, supervisorPid };
  }

  let sentSocketStop = false;
  if (typeof lease.socketPath === 'string' && typeof lease.token === 'string' && lease.token) {
    sentSocketStop = await new Promise<boolean>(resolve => {
      let done = false;
      const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(timer); try { socket.destroy(); } catch {} resolve(ok); } };
      const socket = net.createConnection(lease.socketPath);
      socket.setEncoding('utf8');
      const timer = setTimeout(() => finish(false), Math.min(1500, timeoutMs));
      let buf = '';
      socket.once('connect', () => {
        socket.write(JSON.stringify({ auth: lease.token, fromSeq: 2147483647 }) + '\n');
      });
      socket.on('data', chunk => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const first = buf.slice(0, nl);
        try {
          const msg = JSON.parse(first);
          if (msg?.stream === 'attached') {
            socket.write(JSON.stringify({ op: 'stop' }) + '\n', () => finish(true));
            return;
          }
        } catch {}
        finish(false);
      });
      socket.once('error', () => finish(false));
      socket.once('close', () => finish(false));
    });
  }
  if (sentSocketStop && await waitGone(timeoutMs)) {
    await cleanupFiles();
    return { stopped: true, method: 'socket', cleaned: true, pid, supervisorPid };
  }

  const signalPid = (target: number | null, sig: NodeJS.Signals, group = false) => {
    if (!target || target <= 1 || !processExists(target)) return;
    try {
      if (group && process.platform !== 'win32') process.kill(-target, sig);
      else process.kill(target, sig);
    } catch {}
  };
  signalPid(supervisorPid, 'SIGTERM', false);
  signalPid(pid, 'SIGTERM', true);
  if (!await waitGone(2500)) {
    signalPid(pid, 'SIGKILL', true);
    signalPid(supervisorPid, 'SIGKILL', false);
    await waitGone(500);
  }
  const stopped = !processExists(supervisorPid) && !processExists(pid);
  if (stopped) await cleanupFiles();
  return { stopped, method: 'signal', cleaned: stopped, pid, supervisorPid };
}
