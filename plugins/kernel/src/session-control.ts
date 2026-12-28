import { now, requireThat } from '@rho-workspace/plugin-contracts';
import type { KernelHostPorts } from './index.js';
import type { KernelCheckpoints } from './checkpoints.js';
import type { CellRecord, Live, SessionRecord } from './kernel-types.js';

type DeliverPorts = Pick<KernelHostPorts,
  | 'pump' | 'save' | 'signal'
>;

export async function deliverInterrupt(this: DeliverPorts, live: Live, cell: CellRecord) {
  const connection = live.child;
  const active = () => (!live.remoteShim || live.scopedSignals) && (cell.language !== 'python' || live.startNotice) && live.current === cell && !live.processExited && !live.stopping && !live.detaching &&
    live.resultQueued !== cell.cellId && !live.blocked && !live.unconfirmed && !live.remoteShim?.detached &&
    !live.replayTo && !live.pendingDispatch && !live.awaitingStart && live.child === connection;
  if (!active() || live.attempted === cell.cellId || !cell.interrupt) return;
  live.attempted = cell.cellId;
  // A restarted service cannot prove whether a signal in flight was delivered.
  // Persist the attempt before sending and never chase another connection or cell.
  const sending = (async () => {
    await this.save();
    if (active()) await this.signal(live, 'SIGINT');
  })();
  live.signalling = sending;
  try { await sending; }
  catch (error) {
    if (live.current === cell) cell.problem = 'Interrupt delivery is unconfirmed. Inspect the cell before stopping this session.';
    throw error;
  } finally {
    if (live.signalling === sending) live.signalling = undefined;
    if (!live.current) await this.pump(live);
  }
}

type InterruptPorts = Pick<KernelHostPorts,
  | 'afterSave' | 'cells' | 'changed' | 'deliverInterrupt' | 'finish'
  | 'live' | 'options' | 'save' | 'upsertReceipt'
>;

export async function interrupting(this: InterruptPorts, cellId: string, by: string) {
  const cell = this.cells.find(c => c.cellId === cellId);
  requireThat(cell, 'not_found', 'This cell is not in the session record.');
  const live = [...this.live.values()].find(l => l.record.sessionId === cell.sessionId);
  if (live && cell.state === 'running' && live.current === cell && !cell.interrupt) {
    requireThat(!live.blocked && !live.unconfirmed && !live.remoteShim?.detached &&
      (!live.remoteShim || live.scopedSignals) && (cell.language !== 'python' || live.startNotice),
      'unavailable', 'The current connection cannot target this cell safely. Observe its result or stop the session explicitly.');
    cell.interrupt = { by, at: now() };
    this.upsertReceipt(cell);
    // The dispatch write may itself be waiting for cancellation. Its continuation
    // sees this flag and saves the not-run receipt without touching the interpreter.
    if (live.pendingDispatch === cell) this.changed();
    else if (live.awaitingStart || live.replayTo) await this.save();
    else await this.deliverInterrupt(live, cell);
    this.options.onChange?.();
  } else if (live && cell.state === 'queued') {
    live.queue.splice(live.queue.indexOf(cell), 1);
    Object.assign(cell, { state: 'not-run', endedAt: now(), interrupt: { by, at: now() } });
    this.upsertReceipt(cell);
    await this.save(); this.afterSave(); this.finish(cell);
  }
  return { cell: structuredClone(cell) };
}

type StopPorts = Pick<KernelHostPorts,
  | 'changed' | 'checkpointOf' | 'endRunnerInput' | 'limits' | 'live'
  | 'save' | 'signal' | 'stopSupervisor'
>;

export async function stopping(this: StopPorts, checkpoints: Pick<KernelCheckpoints, 'autoCheckpoint'>,
  sessions: SessionRecord[], sessionId: string, by: string, options: { save?: boolean } = {}) {
  const record = sessions.find(s => s.sessionId === sessionId);
  requireThat(record, 'not_found', 'This session is not in the session record.');
  const live = [...this.live.values()].find(l => l.record === record);
  if (!live) return { session: structuredClone(record) };
  if (!live.stopping) {
    clearTimeout(live.slurmTimer);
    if (options.save === false) {
      const prev = this.checkpointOf(record.language, record.notebook, record.place?.placeId);
      if (prev && prev.autoRestore) { prev.autoRestore = false; await this.save(); }
    } else if (!live.remoteShim?.detached && live.record.state === 'idle' && !live.current && !live.queue.length) {
      await checkpoints.autoCheckpoint(live, by);
    }
    live.stopping = true; live.record.stop = { by, at: now() };
    this.stopSupervisor(live);
    this.endRunnerInput(live); this.signal(live, 'SIGTERM');
    setTimeout(() => this.signal(live, 'SIGKILL'), this.limits.stopGraceMs).unref();
    this.changed();
  }
  return { session: structuredClone(live.record) };
}
