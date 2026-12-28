import * as fs from 'node:fs/promises';
import { now } from '@rho-workspace/plugin-contracts';
import type { KernelHostPorts } from './index.js';
import type { KernelCheckpoints } from './checkpoints.js';
import type { Live, CellRecord } from './kernel-types.js';
import { sessionSummarySnapshot } from './kernel-history.js';
import { remoteShimStopCommand } from './places.js';

type ClosePorts = Pick<KernelHostPorts,
  | 'checkpointOf' | 'limits' | 'live' | 'notifyProcess' | 'options'
  | 'receipts' | 'signal' | 'stopSupervisor' | 'supervisorSeqs' | 'transport'
  | 'upsertReceipt'
>;

function settleQueue(host: Pick<ClosePorts, 'upsertReceipt'>, live: Live) {
  for (const cell of live.queue) {
    Object.assign(cell, { state: 'not-run', endedAt: now(), problem: 'Rho closed before this cell ran.' });
    host.upsertReceipt(cell);
  }
  live.queue.length = 0;
}

function detachSession(host: Pick<ClosePorts, 'upsertReceipt' | 'notifyProcess'>, live: Live) {
  live.detaching = true;
  settleQueue(host, live);
  live.looking?.done({ state: 'ended', problem: 'Rho closed while the value was read.' });
  clearTimeout(live.timer);
  clearTimeout(live.release);
  if (live.supervised) {
    if (live.forks) void fs.rm(live.forks, { recursive: true, force: true }).catch(() => {});
    live.supervised.socket.removeAllListeners('data');
    live.supervised.socket.end();
    host.notifyProcess({
      action: 'register', sessionId: live.record.sessionId, language: live.record.language,
      ...(live.record.notebook ? { notebook: live.record.notebook } : {}),
      root: live.root, pid: live.record.pid, supervisorPid: live.supervised.supervisorPid,
      leaseFile: live.supervised.leaseFile, socketPath: live.supervised.socketPath,
      startedAt: live.record.startedAt, detached: true,
    });
  } else {
    // Closing SSH stdin releases the attachment without stopping the remote runner.
    if (live.child) {
      live.child.stdout?.removeAllListeners('data');
      live.child.stderr?.removeAllListeners('data');
      live.child.removeAllListeners('close');
      try { live.child.stdin?.end(); } catch {}
    }
  }
  live.resolveReady();
  live.settle();
}

function stopRunner(host: Pick<ClosePorts, 'supervisorSeqs' | 'limits' | 'signal' | 'stopSupervisor' | 'transport'>, live: Live) {
  return new Promise<void>(resolve => {
    live.stopping = true;
    if (live.remoteShim) {
      delete host.supervisorSeqs[live.record.sessionId];
      void fs.rm(live.remoteShim.leaseFile, { force: true }).catch(() => {});
      if (live.processExited) return resolve();
      if (!live.remoteShim.detached && live.child && live.child.exitCode === null && live.child.signalCode === null) {
        const timer = setTimeout(() => { host.signal(live, 'SIGKILL'); resolve(); }, host.limits.stopGraceMs);
        live.child.once('exit', () => { clearTimeout(timer); resolve(); });
        host.stopSupervisor(live);
        return;
      }
      // Detached remote shim: stop cleanly over one-shot remoteShimStopCommand.
      void host.transport(live.remoteShim.place).run(
        live.remoteShim.place,
        remoteShimStopCommand(live.remoteShim.place, live.remoteShim.shimPath, live.remoteShim.sessionId),
        { timeoutMs: host.limits.stopGraceMs + 1000, maxBytes: 4096 },
      ).catch(() => {}).finally(() => resolve());
      return;
    }
    if (live.processExited || (live.child && (live.child.exitCode !== null || live.child.signalCode !== null))) return resolve();
    const timer = setTimeout(() => { host.signal(live, 'SIGKILL'); resolve(); }, host.limits.stopGraceMs);
    if (live.child) {
      live.child.once('exit', () => { clearTimeout(timer); resolve(); });
      live.child.stdin!.end();
    } else if (live.supervised) {
      live.supervised.socket.once('close', () => { clearTimeout(timer); resolve(); });
      host.stopSupervisor(live);
    } else { clearTimeout(timer); resolve(); }
    host.signal(live, 'SIGTERM');
  });
}

function endSession(host: Pick<ClosePorts, 'checkpointOf' | 'upsertReceipt' | 'receipts' | 'supervisorSeqs' | 'notifyProcess'>, live: Live) {
  live.looking?.done({ state: 'ended', problem: 'Rho closed while the value was read.' });
  if (live.forks) void fs.rm(live.forks, { recursive: true, force: true }).catch(() => {});
  const saved = host.checkpointOf(live.record.language, live.record.notebook, live.place?.placeId);
  Object.assign(live.record, { state: 'ended', endedAt: now(), ending: 'rho-closed', variables: [], variablesOmitted: 0,
    ...(saved && saved.autoRestore ? { problem: 'Rho closed; its saved checkpoint can be restored.' } : {}) });
  if (live.current) {
    Object.assign(live.current, { state: 'unknown', endedAt: now(), problem: 'Rho closed while this cell ran.' });
    host.upsertReceipt(live.current);
  }
  settleQueue(host, live);
  const stoppedSnap = sessionSummarySnapshot(live.record);
  for (const r of host.receipts) if (r.session && r.sessionId === live.record.sessionId) r.session = stoppedSnap;
  clearTimeout(live.timer); clearTimeout(live.release);
  if (live.child) {
    for (const stream of live.child.stdio) { stream?.removeAllListeners('data'); }
    live.child.removeAllListeners('close');
  }
  if (live.supervised) {
    delete host.supervisorSeqs[live.record.sessionId];
    void fs.rm(live.supervised.leaseFile, { force: true }).catch(() => {});
    live.supervised.socket.removeAllListeners('data');
    host.notifyProcess({
      action: 'unregister', sessionId: live.record.sessionId, language: live.record.language,
      ...(live.record.notebook ? { notebook: live.record.notebook } : {}),
      root: live.root, pid: live.record.pid, supervisorPid: live.supervised.supervisorPid,
      leaseFile: live.supervised.leaseFile, socketPath: live.supervised.socketPath,
      startedAt: live.record.startedAt,
    });
  }
  live.answering?.removeAllListeners('data'); live.answering?.destroy(); live.pipe?.close();
  live.resolveReady();
  live.settle();
}

// Detach leaves the active cell with its runner. Closing ends observation with
// an unknown outcome. Neither path can dispatch work still queued in this host.
export async function closeSessions(host: ClosePorts, checkpoints: Pick<KernelCheckpoints, 'autoCheckpoint'>,
  options: { detach?: boolean; save?: boolean }) {
  const waiting: CellRecord[] = [];
  const detach = options.detach ?? !!host.options.keepSessions;
  const toStop: Live[] = [];
  for (const live of [...host.live.values()]) {
    clearTimeout(live.slurmTimer);
    if (detach && (live.supervised || live.remoteShim) && !live.stopping && !live.processExited) {
      if (live.current) waiting.push(live.current);
      waiting.push(...live.queue);
      detachSession(host, live);
    } else {
      toStop.push(live);
    }
  }
  if (!detach && options.save) {
    for (const live of toStop) {
      if (!live.remoteShim?.detached && !live.stopping && !live.processExited && live.record.state === 'idle' && !live.current && !live.queue.length) {
        await checkpoints.autoCheckpoint(live, 'operator');
      }
    }
  }
  const exits = toStop.map(live => stopRunner(host, live));
  for (const live of toStop) {
    if (live.current) waiting.push(live.current);
    waiting.push(...live.queue);
    endSession(host, live);
  }
  await Promise.all(exits);
  return waiting;
}
