import { fileMetadata } from '@rho-workspace/plugin-contracts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { run, queue } from './run-queue.js';
import { feedAnswers, wireSupervisorStreams, connectSupervisor, recoveredSession, blockReplay, clearCurrent, retiredCompletion, acceptAttachment, reattachSupervised, wireRemoteShimChild, connectRemoteAttach, reattachRemoteLive, reattachRemoteFromLease } from './session-attachment.js';
import { ensure } from './session-launch.js';
import { take, hold, marked, printed, resume, signal, remoteRunner, pump, cancelDispatch, append, answer, finish, end } from './runner-output.js';
import { placeState, savePlaces, placeOf, resources, places, setPlace, check, disconnectFiles, browse, connectFiles, list, serverDocument, copy, servers, serverSkill, touchPlaceHeartbeat } from './remote-places.js';
import { parseSkillFile, digest, type ProjectRecords, requireThat, confined, stateDirectory, readJson, now, atomicBytes } from '@rho-workspace/plugin-contracts';
import { readFileSync, constants as fsConstants } from 'node:fs';
import { notebookPattern, completionTypes } from './contract.js';
import { viewPresentations, presentation, operationPresentation } from './presentation.js';
import { operationContracts } from './operations.js';
import { type SessionRecord, type CellRecord, type KernelRunReceipt, type RetiredRun, type CheckpointRecord, type CheckpointReceipt, type Live, type Language, type Places, type KernelProcessEvent, type Frame, requestKey, type PersistedKernelState, checkpointDigest, type LeaseFile, type RemoteLeaseFile, type Variable, type CheckpointInput, type InspectInput, type Completion, type InspectedFigureEntry, type Output, type SavedFigure } from './kernel-types.js';
import { type DispatchPhase, replayGap } from './recovery.js';
import { KernelStateFile, upgradeProblem } from './output-store.js';
import { Ssh, type Place, type Transport, remoteShimStopCommand } from './places.js';
import { Hoploom } from './servers.js';
import { FileConnection } from './file-connection.js';
import { type KernelLimits, kernelLimits } from './kernel-limits.js';
import { checkpointDirectory, copyCheckpoint } from './checkpoint-store.js';
import { scopeKey, ended, slot, id, sessionName } from './runner-io.js';
import { runRequestDigest, sessionSummarySnapshot, fallbackSessionRecord, inheritCellPlaces, unverifiedRemote, readKernelHistory, readKernelSnapshotCold, kernelEvents, checkpointFailed } from './kernel-history.js';
import { processExists, isKernelSupervisorSocket } from './kernel-leases.js';
import { slurmTiming } from './slurm-time.js';
import { execFile } from 'node:child_process';
import { sampleResources } from './session-resources.js';
export { type Language, type Variable, type SkippedVariable, type RestoredFrom, type CheckpointRecord, type SessionRecord, type SessionPlace, type Places, type Asked, type FigureSummary, type Output, type SavedFigure, type CellRecord, type KernelRunReceipt, type Completion, type InspectInput, type KernelLeaseSummary, type KernelProcessEvent, type PersistedKernelState } from './kernel-types.js';
export { lineageLimits, kernelLimits, type KernelLimits } from './kernel-limits.js';
export { inspectKernelLeases, stopDetachedKernelLease } from './kernel-leases.js';
export { remoteKernelLeaseIds, readKernelHistory, readKernelSnapshotCold, kernelEvents, readKernelPlacesCold } from './kernel-history.js';

export { exportInlineKernelState } from './output-store.js';
export { KernelRecordIndex } from './record-index.js';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));

// The live R and Python sessions of one project's notebooks, each notebook's own, and the cells
// run in them. A notebook shown in several views is one notebook with one set of sessions. A cell keeps its
// identity: the same changeId from the same caller returns the same cell and never runs it
// twice. Cells run one at a time in their session, in the order they came. Reading never
// starts a session. When Rho closes, its sessions end with it: a later start records each as
// ended and a cell that was running as unknown, and runs nothing again.
export interface KernelFigureOffer {
  kind: 'cell-plot' | 'cell-saved' | 'kernel-inspect';
  cell: { cellId: string; number: number; by: string; purpose: string | null; code: string; language: string; endedAt: string | null; sessionId: string };
  plot?: number;
  savedNumber?: number;
  path?: string;
  sha256?: string;
  page?: number;
  pages?: number;
  output?: Record<string, unknown>;
  mediaBytes?: Uint8Array | null;
  recordBytes: Uint8Array;
  observedInputs?: Array<{ path: string; how: 'read' | 'wrote'; basis: 'observed' | 'declared' }>;
}
export class KernelHost {
  // Keep one owner for all mutable state. Domain functions receive only the
  // fields and callbacks they use, with live access across reloads.
  private readonly operations: KernelHostPorts = this.operationPorts();
  private operationPorts() {
    const host = this;
    return {
      get acceptAttachment() { return host.acceptAttachment.bind(host); },
      get afterSave() { return host.afterSave.bind(host); },
      get answer() { return host.answer.bind(host); },
      get append() { return host.append.bind(host); },
      get armSlurmSave() { return host.armSlurmSave.bind(host); },
      get beginFrame() { return host.beginFrame.bind(host); },
      get blockReplay() { return host.blockReplay.bind(host); },
      get browse() { return host.browse.bind(host); },
      get cancelDispatch() { return host.cancelDispatch.bind(host); },
      get cells() { return host.cells; },
      get changed() { return host.changed.bind(host); },
      get checkpointOf() { return host.checkpointOf.bind(host); },
      get checkpoints() { return host.checkpoints; },
      set checkpoints(value: CheckpointRecord[]) { host.checkpoints = value; },
      get clearCurrent() { return host.clearCurrent.bind(host); },
      get closingFiles() { return host.closingFiles; },
      get commitAnswer() { return host.commitAnswer.bind(host); },
      get connectRemoteAttach() { return host.connectRemoteAttach.bind(host); },
      get connectSupervisor() { return host.connectSupervisor.bind(host); },
      get deliverInterrupt() { return host.deliverInterrupt.bind(host); },
      get disconnectFiles() { return host.disconnectFiles.bind(host); },
      get dispatchPhases() { return host.dispatchPhases; },
      get durableSeqs() { return host.durableSeqs; },
      get end() { return host.end.bind(host); },
      get endRunnerInput() { return host.endRunnerInput.bind(host); },
      get ensure() { return host.ensure.bind(host); },
      get exclusive() { return host.exclusive.bind(host); },
      get feedAnswers() { return host.feedAnswers.bind(host); },
      get fileLinks() { return host.fileLinks; },
      get finish() { return host.finish.bind(host); },
      get folder() { return host.folder.bind(host); },
      get hold() { return host.hold.bind(host); },
      get hoploom() { return host.hoploom; },
      get leases() { return host.leases.bind(host); },
      get limits() { return host.limits; },
      get live() { return host.live; },
      get load() { return host.load.bind(host); },
      get marked() { return host.marked.bind(host); },
      get named() { return host.named.bind(host); },
      get notifyProcess() { return host.notifyProcess.bind(host); },
      get options() { return host.options; },
      get placeOf() { return host.placeOf.bind(host); },
      get placesRead() { return host.placesRead; },
      set placesRead(value: KernelHost['placesRead']) { host.placesRead = value; },
      get placeState() { return host.placeState.bind(host); },
      get placesWriting() { return host.placesWriting; },
      set placesWriting(value: KernelHost['placesWriting']) { host.placesWriting = value; },
      get plots() { return host.plots.bind(host); },
      get printed() { return host.printed.bind(host); },
      get program() { return host.program.bind(host); },
      get programs() { return host.programs; },
      get pump() { return host.pump.bind(host); },
      get queue() { return host.queue.bind(host); },
      get reattachRemoteLive() { return host.reattachRemoteLive.bind(host); },
      get receipts() { return host.receipts; },
      get recoveredSession() { return host.recoveredSession.bind(host); },
      get rememberFrame() { return host.rememberFrame.bind(host); },
      get remoteLeases() { return host.remoteLeases.bind(host); },
      get remoteRunner() { return host.remoteRunner.bind(host); },
      get resourceReads() { return host.resourceReads; },
      get restoreInto() { return host.restoreInto.bind(host); },
      get resume() { return host.resume.bind(host); },
      get retiredCompletion() { return host.retiredCompletion.bind(host); },
      get retiredRuns() { return host.retiredRuns; },
      get root() { return host.root; },
      get save() { return host.save.bind(host); },
      get savePlaces() { return host.savePlaces.bind(host); },
      get sessionFor() { return host.sessionFor.bind(host); },
      get sessions() { return host.sessions; },
      get signal() { return host.signal.bind(host); },
      get soon() { return host.soon.bind(host); },
      get stopping() { return host.stopping.bind(host); },
      get stopSupervisor() { return host.stopSupervisor.bind(host); },
      get supervisorSeqs() { return host.supervisorSeqs; },
      get take() { return host.take.bind(host); },
      get touchPlaceHeartbeat() { return host.touchPlaceHeartbeat.bind(host); },
      get transport() { return host.transport.bind(host); },
      get unresolved() { return host.unresolved; },
      get upsertReceipt() { return host.upsertReceipt.bind(host); },
      get waiters() { return host.waiters; },
      get wireRemoteShimChild() { return host.wireRemoteShimChild.bind(host); },
      get wireSupervisorStreams() { return host.wireSupervisorStreams.bind(host); },
      get writeRunner() { return host.writeRunner.bind(host); },
      get writing() { return host.writing; },
    };
  }
  private sessions: SessionRecord[] | null = null;
  private cells: CellRecord[] = [];
  private receipts: KernelRunReceipt[] = [];
  private retiredRuns = new Map<string, RetiredRun>();
  private checkpoints: CheckpointRecord[] = [];
  private checkpointReceipts = new Map<string, CheckpointReceipt>();
  private supervisorSeqs: Record<string, number> = {};
  private durableSeqs: Record<string, number> = {};
  private dispatchPhases: Record<string, DispatchPhase> = {};
  private unresolved = new Set<string>();
  private live = new Map<string, Live>();
  private waiters = new Map<string, Array<() => void>>();
  private writing: Promise<void> = Promise.resolve();
  // Only requests that arrive before the next immutable snapshot share its result.
  private pendingSave?: Promise<void>;
  private stateFile?: KernelStateFile;
  private saveTimer?: NodeJS.Timeout;
  // Requests arrive together (a person and an Agent, a repeated request): the record is read
  // once, and what changes it (queueing, interrupting, stopping) is done one at a time.
  private loading?: Promise<SessionRecord[]>;
  private turn: Promise<unknown> = Promise.resolve();
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.turn.then(work, work);
    this.turn = next.catch(() => {});
    return next;
  }
  // The program each language's sessions start with when the project has named one (a path in
  // the project, as named): the last one a cell named, until another is named.
  private programs: Partial<Record<Language, string>> = {};
  private placesRead?: Promise<Places>;
  private placesWriting: Promise<void> = Promise.resolve();
  private ssh: Ssh;
  private hoploom: Hoploom;
  private fileLinks = new Map<string, { at: string; root: string; until: number; link?: FileConnection }>();
  private closingFiles = false;
  // extensions.r and extensions.python: files a local session loads to describe what its plots draw
  // (the figures plugin's). A session on a server has none: its plots stay pictures.
  // keepSessions keeps local sessions alive under supervisor.mjs across Rho restarts and reattaches.
  constructor(private root: string, private options: { metadata?: typeof fileMetadata; records?: ProjectRecords; limits?: Partial<KernelLimits>; rscript?: string; python?: string; ssh?: string; hoploom?: string; serverctl?: string; keepSessions?: boolean; ownerStateDir?: string; ephemeralOwnerState?: boolean; onProcessChange?: (event: KernelProcessEvent) => void | Promise<void>; onFigureOutput?: (offer: KernelFigureOffer) => Promise<unknown>; onChange?: () => void; extensions?: { r?: string[]; python?: string[] }; remoteExtensions?: { r?: string[]; python?: string[] } } = {}) {
    this.ssh = new Ssh(options.ssh ?? 'ssh');
    const limits = this.limits;
    this.hoploom = new Hoploom(options.hoploom ?? options.serverctl, { reuseS: 60, sessionS: limits.serverctlSessionS, readMs: limits.serverctlReadMs, skillBytes: limits.serverSkillBytes });
  }
  private notifyProcess(event: KernelProcessEvent) {
    try {
      const pending = this.options.onProcessChange?.(event);
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        void (pending as Promise<void>).catch(() => {});
      }
    } catch {}
  }
  // A program named for a session: one in a folder of the project, such as the python of a
  // virtual environment made there (.venv/bin/python, on Windows .venv/Scripts/python.exe). Its
  // folder must be the project's own; the file itself may be the link a virtual environment makes to
  // the Python it was made from, and it is started by that name so the environment is the one that
  // runs. A folder of the project that is not there names no program (on Windows a venv has no bin).
  private async program(named: string) {
    const root = await fs.realpath(this.root), file = path.resolve(root, named);
    const inside = (folder: string) => folder === root || folder.startsWith(root + path.sep);
    const folder = await fs.realpath(path.dirname(file)).catch(() => null);
    requireThat(folder ? inside(folder) : inside(path.dirname(file)), 'scope', `Name a program in a folder of this project, such as .venv/bin/python; ${named} is not.`, { interpreter: named });
    requireThat(folder, 'not_found', `${named} is not a program that can run here.`, { interpreter: named });
    const program = path.join(folder, path.basename(file));
    const runs = await fs.stat(program).then(s => s.isFile(), () => false) && await fs.access(program, fsConstants.X_OK).then(() => true, () => false);
    requireThat(runs, 'not_found', `${named} is not a program that can run here.`, { interpreter: named });
    return program;
  }
  // A program in the project is named relative to it (.venv/bin/python), so the record stays true
  // when the project moves; any other keeps the path the session reported.
  private named(live: Live, program: string) {
    return !live.place && program.startsWith(live.root + path.sep) ? path.relative(live.root, program) : program;
  }
  private transport(place: Place): Transport { return place.via === 'ssh' ? this.ssh : this.hoploom; }
  private get limits(): KernelLimits { return { ...kernelLimits, ...this.options.limits }; }
  private async folder() {
    // Resolve every component on each use. Only the creation path needs a
    // second traversal after mkdir.
    try { return await confined(this.root, '.rho/plugins/kernel'); }
    catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
      return stateDirectory(this.root, '.rho/plugins/kernel');
    }
  }
  private async plots() { const folder = path.join(await this.folder(), 'plots'); await fs.mkdir(folder, { recursive: true, mode: 0o700 }); return folder; }
  private async leases() { const folder = path.join(await this.folder(), 'leases'); await fs.mkdir(folder, { recursive: true, mode: 0o700 }); return folder; }
  private async remoteLeases() { const folder = path.join(await this.folder(), 'remote-leases'); await fs.mkdir(folder, { recursive: true, mode: 0o700 }); return folder; }
  private checkpointOf(language: Language, notebook?: string | null, placeId = 'local') {
    return this.checkpoints.find(c => c.language === language && (c.notebook ?? null) === (notebook ?? null)
      && (c.place?.placeId ?? 'local') === placeId);
  }
  private async checkpointPath(c: Pick<CheckpointRecord, 'language' | 'notebook' | 'checkpointId' | 'place' | 'via'>,
    action: 'prepare' | 'read' | 'remove', place: Place | null) {
    requireThat(c.place ? place && c.place.placeId === place.placeId && c.place.destination === place.destination &&
      c.place.folder === place.folder && c.via === place.via : !place, 'conflict',
      'The checkpoint belongs to another place or the destination changed. Restore its original place before continuing.');
    return checkpointDirectory(this.root, await this.folder(), scopeKey(c.language, c.notebook), c.checkpointId,
      place ? { place, transport: this.transport(place) } : null, action, this.limits.remoteListTimeoutMs);
  }
  private writeRunner(live: Live, data: string, runId?: string) {
    if (live.supervised) { if (!live.supervised.socket.destroyed) live.supervised.socket.write(JSON.stringify({ op: 'write', data, runId }) + '\n'); }
    else if (live.remoteShim) { if (!live.remoteShim.detached && live.child?.stdin && !live.child.stdin.destroyed) live.child.stdin.write(JSON.stringify({ op: 'write', data, runId }) + '\n'); }
    else live.child?.stdin?.write(data);
  }
  private endRunnerInput(live: Live) {
    if (live.supervised) { if (!live.supervised.socket.destroyed) live.supervised.socket.write(JSON.stringify({ op: 'endStdin' }) + '\n'); }
    else if (live.remoteShim) { if (!live.remoteShim.detached && live.child?.stdin && !live.child.stdin.destroyed) live.child.stdin.write(JSON.stringify({ op: 'endStdin' }) + '\n'); }
    else live.child?.stdin?.end();
  }
  private stopSupervisor(live: Live) {
    if (live.supervised && !live.supervised.socket.destroyed) live.supervised.socket.write(JSON.stringify({ op: 'stop' }) + '\n');
    else if (live.remoteShim) {
      if (!live.remoteShim.detached && live.child?.stdin && !live.child.stdin.destroyed) {
        live.child.stdin.write(JSON.stringify({ op: 'stop' }) + '\n');
      } else {
        void this.transport(live.remoteShim.place).run(
          live.remoteShim.place,
          remoteShimStopCommand(live.remoteShim.place, live.remoteShim.shimPath, live.remoteShim.sessionId),
          { timeoutMs: this.limits.remoteSignalTimeoutMs, maxBytes: 4096 },
        ).catch(() => {});
      }
      void fs.rm(live.remoteShim.leaseFile, { force: true }).catch(() => {});
    }
  }
  // Received, fully applied and durably acknowledged positions have different lifetimes.
  // A frame can contain several answers, an incomplete line, or only part of an output mark.
  private beginFrame(live: Live, seq: number) {
    const channel = live.supervised ?? live.remoteShim;
    if (!channel || !Number.isSafeInteger(seq) || seq <= 0) return false;
    if (seq <= channel.seq) return false;
    if (seq !== channel.seq + 1 && !live.blocked) {
      this.blockReplay(live, replayGap(channel.seq + 1, seq));
      live.answers = '';
      this.changed();
    }
    channel.seq = seq;
    live.frame = { seq };
    return true;
  }

  private rememberFrame(live: Live, seq: number) {
    const frame = live.frame;
    live.frame = undefined;
    if (!frame || frame.seq !== seq) return;
    frame.complete = !live.held.length && !live.awaiting && !live.answers && !live.printed;
    live.order = live.order.then(async () => {
      if (live.processExited || live.detaching || live.blocked) return;
      if (frame.complete) this.supervisorSeqs[live.record.sessionId] = seq;
      if (live.replayTo && seq >= live.replayTo) {
        live.replayTo = undefined;
        if (live.current?.interrupt && !live.attempted && live.startNotice && live.awaitingStart !== live.current) {
          await this.deliverInterrupt(live, live.current);
        }
        await this.pump(live);
      }
    });
  }

  private async commitAnswer(live: Live, msg: unknown, frame?: Frame) {
    const id = live.record.sessionId;
    if (frame?.complete && frame.last === msg && !live.processExited && !live.blocked) {
      this.supervisorSeqs[id] = frame.seq;
    }
    const seq = this.supervisorSeqs[id] ?? 0;
    const channel = live.child;
    // The replay owner retains unacknowledged frames on any storage failure.
    try { await this.save(); } catch { return; }
    if (live.detaching || live.blocked || live.child !== channel) return;
    this.afterSave();
    if (live.supervised && !live.supervised.socket.destroyed && seq > 0) {
      live.supervised.socket.write(JSON.stringify({ op: 'ack', seq }) + '\n');
    } else if (live.remoteShim && !live.remoteShim.detached && live.child?.stdin && !live.child.stdin.destroyed && seq > 0) {
      live.child.stdin.write(JSON.stringify({ op: 'ack', seq }) + '\n');
    }
  }
  private upsertReceipt(cell: CellRecord, requestDigest?: string) {
    const existing = this.receipts.find(r => r.changeId === cell.changeId && r.by === cell.by);
    const session = this.sessions?.find(s => s.sessionId === cell.sessionId);
    const digestVal = requestDigest ?? existing?.requestDigest ?? runRequestDigest({
      language: cell.language,
      code: cell.code,
      notebook: cell.notebook,
      replaces: cell.replaces,
    });
    const next: KernelRunReceipt = {
      by: cell.by,
      changeId: cell.changeId,
      requestDigest: digestVal,
      cellId: cell.cellId,
      sessionId: cell.sessionId,
      language: cell.language,
      ...(cell.notebook ? { notebook: cell.notebook } : {}),
      ...(cell.replaces ? { replaces: cell.replaces } : {}),
      purpose: cell.purpose,
      queuedAt: cell.queuedAt,
      startedAt: cell.startedAt,
      endedAt: cell.endedAt,
      state: cell.state,
      number: cell.number,
      bytes: cell.bytes,
      interrupt: cell.interrupt ? structuredClone(cell.interrupt) : null,
      problem: cell.problem,
      ...(cell.program !== undefined ? { program: cell.program } : {}),
      ...(cell.version !== undefined ? { version: cell.version } : {}),
      // sessionFor resolves retained sessions directly. A remote receipt also needs
      // its place for a compact retry. Preserve legacy snapshots on upgrade.
      ...(session && (session.place || existing?.session) ? { session: sessionSummarySnapshot(session) }
        : existing?.session ? { session: existing.session } : {}),
    };
    if (existing) Object.assign(existing, next);
    else this.receipts.push(next);
    const maxReceipts = Math.max(this.limits.maxReceipts, this.limits.maxCells);
    while (this.receipts.length > maxReceipts) {
      const idx = this.receipts.findIndex(r => ended(r.state) && !this.cells.some(c => c.cellId === r.cellId));
      if (idx < 0) break;
      const old = this.receipts.splice(idx, 1)[0]!;
      const { requestDigest, cellId, sessionId, queuedAt, startedAt, endedAt, state, number, bytes } = old;
      this.retiredRuns.set(requestKey(old.by, old.changeId), {
        requestDigest, cellId, sessionId, queuedAt, startedAt, endedAt, state, number, bytes,
        ...(old.session?.place ? { placeId: old.session.place.placeId } : {}),
      });
    }
  }
  private sessionFor(cell: Pick<CellRecord, 'sessionId' | 'language' | 'notebook' | 'by' | 'queuedAt' | 'endedAt' | 'number' | 'program' | 'version'>, receipt?: KernelRunReceipt): SessionRecord {
    const live = this.sessions?.find(s => s.sessionId === cell.sessionId);
    if (live) return structuredClone(live);
    if (receipt?.session) return structuredClone(receipt.session);
    return fallbackSessionRecord(cell);
  }
  private load() { return this.loading ??= this.readRecord(); }
  private async readRecord() {
    let folder: string, savedState: PersistedKernelState | null;
    try {
      folder = await this.folder();
      const reader = new KernelStateFile(this.options.records);
      savedState = await reader.read(folder);
      const problem = await upgradeProblem(folder, savedState);
      if (problem) requireThat(false, 'unavailable', problem);
      this.stateFile = reader;
    } catch (error) {
      // Only the passive preflight may be retried. Never replay a failed adoption.
      this.loading = undefined;
      throw error;
    }
    const state: PersistedKernelState = savedState ?? { sessions: [], cells: [] };
    inheritCellPlaces(state);
    this.programs = state.programs ?? {};
    this.checkpoints = state.checkpoints ?? [];
    this.checkpointReceipts = new Map(Object.entries(state.checkpointReceipts ?? {}));
    // Import still-visible identities on upgrade before an automatic save can replace them.
    for (const c of this.checkpoints) if (c.changeId) {
      const key = requestKey(c.by, c.changeId);
      if (this.checkpointReceipts.has(key)) continue;
      const legacyPlace = c.place?.placeId ?? 'local';
      const requestDigest = checkpointDigest({ language: c.language, purpose: c.purpose ?? undefined,
        notebook: c.forkedFrom ? c.forkedFrom.notebook ?? undefined : c.notebook,
        forkTo: c.forkedFrom ? c.notebook : undefined, fromCheckpointId: c.forkedFrom?.checkpointId }, legacyPlace);
      this.checkpointReceipts.set(key, { requestDigest, checkpointId: c.checkpointId, legacyPlace });
    }
    this.supervisorSeqs = state.supervisorSeqs ?? {};
    this.durableSeqs = { ...this.supervisorSeqs };
    this.dispatchPhases = state.dispatchPhases ?? {};
    this.sessions = state.sessions; this.cells = state.cells;
    this.receipts = Array.isArray(state.receipts) ? state.receipts : [];
    this.retiredRuns = new Map(Object.entries(state.retiredRuns ?? {}));
    let changed = false;
    const root = await fs.realpath(this.root).catch(() => this.root);
    for (const s of state.sessions) if (s.state !== 'ended') {
      const leaseFile = path.join(folder, 'leases', `${s.sessionId}.json`);
      const lease = !s.place ? await readJson<LeaseFile | null>(leaseFile, null) : null;
      if (lease && (processExists(lease.supervisorPid) || processExists(lease.pid))) {
        if (lease.sessionId !== s.sessionId || lease.language && lease.language !== s.language ||
            lease.notebook !== s.notebook || lease.projectRoot && lease.projectRoot !== root) {
          this.unresolved.add(s.sessionId);
          s.problem = 'The retained supervisor lease does not match this session. Check the original project before reconnecting.';
          continue;
        }
        const reattached = await this.reattachSupervised(s, state.cells, root, lease, leaseFile, this.supervisorSeqs[s.sessionId] ?? 0);
        if (reattached.ok) {
          if (reattached.changed) changed = true;
          continue;
        }
        this.unresolved.add(s.sessionId);
        s.problem = 'The original supervisor could not be reached. Check its status and reopen this project to reconnect.';
        continue;
      }
      if (s.place && (this.options.keepSessions || s.place.slurm)) {
        const remoteLeaseFile = path.join(folder, 'remote-leases', `${s.sessionId}.json`);
        const remoteLease = await readJson<RemoteLeaseFile | null>(remoteLeaseFile, null);
        const place = remoteLease ? (await this.placeState()).places.find(p => p.placeId === remoteLease.placeId) ?? null : null;
        if (remoteLease && place && remoteLease.sessionId === s.sessionId &&
            remoteLease.placeId === s.place.placeId && remoteLease.language === s.language &&
            remoteLease.notebook === s.notebook && remoteLease.startedAt === s.startedAt &&
            place.destination === s.place.destination && /^\.cache\/rho\/remote-sessions\/shim-[a-f0-9]{16}\.py$/.test(remoteLease.shimPath)) {
          const reattached = await this.reattachRemoteFromLease(s, state.cells, root, place, remoteLease, remoteLeaseFile, this.supervisorSeqs[s.sessionId] ?? 0);
          if (reattached.ok) {
            if (reattached.changed) changed = true;
            continue;
          }
          if (!reattached.gone) {
            // Remote host may be temporarily unreachable; keep lease and session record in live detached state.
            if (reattached.changed) changed = true;
            continue;
          }
          await fs.rm(remoteLeaseFile, { force: true }).catch(() => {});
        } else if (remoteLease) {
          this.unresolved.add(s.sessionId);
          s.problem = unverifiedRemote;
          continue;
        }
      }
      if (lease) {
        await fs.rm(leaseFile, { force: true }).catch(() => {});
        if (!processExists(lease.supervisorPid) && typeof lease.socketPath === 'string' && isKernelSupervisorSocket(lease.socketPath)) {
          await fs.rm(lease.socketPath, { force: true }).catch(() => {});
        }
      }
      delete this.supervisorSeqs[s.sessionId];
      const saved = this.checkpointOf(s.language, s.notebook, s.place?.placeId);
      Object.assign(s, { state: 'ended', endedAt: s.endedAt ?? now(), ending: 'rho-closed', variables: [], variablesOmitted: 0,
        problem: saved && saved.autoRestore ? 'Rho closed while this session ran; its saved checkpoint can be restored.' : 'Rho closed while this session ran; its variables are gone.' });
      for (const c of state.cells) if (c.sessionId === s.sessionId && !ended(c.state)) {
        Object.assign(c, c.state === 'running' ? { state: 'unknown', endedAt: c.endedAt ?? now(), problem: 'Rho closed while this cell ran; how it ended was not observed.' } : { state: 'not-run', endedAt: c.endedAt ?? now(), problem: 'Rho closed before this cell ran.' });
        this.upsertReceipt(c);
      }
      changed = true;
    }
    for (const c of state.cells) if (!ended(c.state) && !this.unresolved.has(c.sessionId) && ![...this.live.values()].some(l => l.record.sessionId === c.sessionId)) {
      Object.assign(c, c.state === 'running' ? { state: 'unknown', endedAt: c.endedAt ?? now(), problem: 'Rho closed while this cell ran; how it ended was not observed.' } : { state: 'not-run', endedAt: c.endedAt ?? now(), problem: 'Rho closed before this cell ran.' });
      this.upsertReceipt(c);
      changed = true;
    }
    if (changed) await this.save();
    return this.sessions;
  }
  private save() {
    clearTimeout(this.saveTimer); this.saveTimer = undefined;
    if (this.pendingSave) return this.pendingSave;
    // Keep each caller's failure visible but permit a later write to retain the evidence.
    this.writing = this.writing.catch(() => {}).then(async () => {
      let folder: string;
      try { folder = await this.folder(); }
      finally { this.pendingSave = undefined; }
      for (const live of this.live.values()) {
        const { sessionId, startedAt, pid, language, notebook } = live.record;
        if (live.processExited) continue;
        this.dispatchPhases[sessionId] = { startedAt, pid, language, notebook, startNotice: live.startNotice,
          awaiting: live.awaitingStart?.cellId, attempted: live.attempted };
      }
      for (const s of this.sessions ?? []) if (s.state === 'ended') delete this.dispatchPhases[s.sessionId];
      const positions = { ...this.supervisorSeqs };
      const writer = this.stateFile ??= new KernelStateFile(this.options.records);
      await writer.save(folder, {
        retiredRuns: Object.fromEntries(this.retiredRuns), checkpointReceipts: Object.fromEntries(this.checkpointReceipts),
        sessions: this.sessions ?? [], cells: this.cells, receipts: this.receipts, programs: this.programs,
        checkpoints: this.checkpoints, supervisorSeqs: positions, dispatchPhases: this.dispatchPhases,
      }, this.limits.outputBatchCells, this.limits.maxHistoryEvents);
      this.durableSeqs = positions;
    });
    this.pendingSave = this.writing;
    return this.writing;
  }
  // Output arrives in many small pieces; it is written at most twice a second.
  private soon() { this.options.onChange?.(); this.saveTimer ??= setTimeout(() => this.changed(), 500); }
  // The record port announces durable saves with its commit. Keep the
  // separate live progress signal for output not yet flushed to history.
  private afterSave() { if (!this.options.records) this.options.onChange?.(); }
  private changed() { void this.save().then(() => this.afterSave(), () => {}); }

  // A detached transport must not authorize replacing a potentially running workspace.
  connectedRemoteSessionIds() {
    return new Set([...this.live.values()].filter(l => l.remoteShim && !l.remoteShim.detached &&
      !l.processExited && l.child && !l.stopping).map(l => l.record.sessionId));
  }

  // Explicit service-lifecycle reattachment to any surviving local or remote supervised sessions.
  // Never dispatches queued cells that had not started before the previous host exited.
  async reattach() {
    await this.load();
    await this.reattachRemote();
  }

  // Reconnects any detached persistent remote sessions (e.g. after Wi-Fi drop or laptop sleep),
  // replaying buffered output and completed cell answers without losing remote process state.
  async reattachRemote(sessionId?: string): Promise<{ reattached: string[]; failed: string[] }> {
    await this.load();
    const reattached: string[] = [];
    const failed: string[] = [];
    for (const live of [...this.live.values()]) {
      if (!live.remoteShim?.detached || live.stopping || live.processExited) continue;
      if (sessionId && live.record.sessionId !== sessionId) continue;
      const ok = await this.reattachRemoteLive(live);
      if (ok) reattached.push(live.record.sessionId);
      else failed.push(live.record.sessionId);
    }
    return { reattached, failed };
  }

  // Full retained cell history (up to maxCells), without read()'s default 200-cell display window.
  activeCells() {
    return this.visibleCells(this.cells.filter(c => c.state === 'queued' || c.state === 'running'));
  }
  private async observedCells() {
    if (!this.loading) return (await readKernelHistory(this.root, this.options.records)).cells;
    await this.loading;
    return this.cells;
  }

  // The durable intent precedes dispatch. While it is being saved the host
  // can still cancel without ever writing a request to the runner.
  private visibleCells(cells: CellRecord[]) {
    const pending = new Set([...this.live.values()].map(l => l.pendingDispatch));
    return structuredClone(cells.map(cell => pending.has(cell)
      ? { ...cell, state: 'queued' as const, startedAt: null } : cell));
  }

  async retainedCells() {
    if (!this.loading) {
      const { cells, omitted } = await readKernelHistory(this.root, this.options.records);
      return { cells, omitted };
    }
    await this.loading;
    return {
      cells: this.visibleCells(this.cells),
      omitted: Math.max(0, this.receipts.length - this.cells.length),
    };
  }

  async read(limit = 200, cellId?: string) {
    if (!this.loading) return readKernelSnapshotCold(this.root, limit, cellId, this.options.records);
    const sessions = await this.loading;
    const cells = cellId ? this.cells.filter(c => c.cellId === cellId) : this.cells.slice(-limit);
    return {
      sessions: structuredClone([...sessions].reverse()),
      cells: this.visibleCells(cells),
      omitted: cellId ? 0 : Math.max(0, this.cells.length - limit),
      checkpoints: structuredClone(this.checkpoints),
    };
  }

  async events(limit = 200) { return kernelEvents(await this.read(limit)); }
  run = run.bind(this.operations);
  private queue = queue.bind(this.operations);
  private feedAnswers = feedAnswers.bind(this.operations);
  private wireSupervisorStreams = wireSupervisorStreams.bind(this.operations);
  private connectSupervisor = connectSupervisor.bind(this.operations);
  private recoveredSession = recoveredSession.bind(this.operations);
  private blockReplay = blockReplay.bind(this.operations);
  private clearCurrent = clearCurrent.bind(this.operations);
  private retiredCompletion = retiredCompletion.bind(this.operations);
  private acceptAttachment = acceptAttachment.bind(this.operations);
  private reattachSupervised = reattachSupervised.bind(this.operations);
  private wireRemoteShimChild = wireRemoteShimChild.bind(this.operations);
  private connectRemoteAttach = connectRemoteAttach.bind(this.operations);
  private reattachRemoteLive = reattachRemoteLive.bind(this.operations);
  private reattachRemoteFromLease = reattachRemoteFromLease.bind(this.operations);
  private ensure = ensure.bind(this.operations);
  private take = take.bind(this.operations);
  private hold = hold.bind(this.operations);
  private marked = marked.bind(this.operations);
  private printed = printed.bind(this.operations);
  private resume = resume.bind(this.operations);
  private signal = signal.bind(this.operations);
  private remoteRunner = remoteRunner.bind(this.operations);
  private pump = pump.bind(this.operations);
  private cancelDispatch = cancelDispatch.bind(this.operations);
  private append = append.bind(this.operations);
  private answer = answer.bind(this.operations);
  private finish = finish.bind(this.operations);
  private end = end.bind(this.operations);

  // Interrupting a running cell stops it and leaves its session; a waiting cell is not run. A
  // cell that has ended is returned as it is, so a repeated request changes nothing.
  async interrupt(cellId: string, by: string) {
    await this.load();
    // The first dispatch can hold the host serializer while its receipt is being flushed.
    // This synchronous flag only cancels that specific, still unsent cell.
    if ([...this.live.values()].some(l => l.pendingDispatch?.cellId === cellId)) return this.interrupting(cellId, by);
    return this.exclusive(async () => this.interrupting(cellId, by));
  }
  private async deliverInterrupt(live: Live, cell: CellRecord) {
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

  private async interrupting(cellId: string, by: string) {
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

  // One host timer for this exact allocation. It never starts/attaches a runner,
  // queries the scheduler or depends on a mounted Sessions view.
  private armSlurmSave(live: Live, afterCell = false) {
    const record = live.record;
    if (!record.place?.slurm || !record.jobId || !live.remoteShim || live.remoteShim.detached ||
        live.detaching || live.stopping || live.processExited || record.state === 'starting' || this.closingFiles) return;
    clearTimeout(live.slurmTimer);
    // A lease written before the allocation clock was recorded has only a request time.
    const timing = record.slurmTime ??= { ...slurmTiming(Date.parse(record.startedAt), record.place.slurm.minutes, this.limits.slurmCheckpointLeadMs), status: 'scheduled' };
    const left = Date.parse(timing.endAt) - Date.now();
    const until = Date.parse(timing.saveAt) - Date.now();
    if (left <= 0) {
      if (afterCell || timing.status !== 'saved') timing.status = 'missed';
      return;
    }
    if (!afterCell && until <= 0 && timing.status === 'saved') return;
    timing.status = until > 0 ? 'scheduled' : 'waiting';
    // A later edit inside the save window refreshes the snapshot after the queue drains.
    // Coalesce bursts of cells. Node timers cannot span more than 2^31-1 ms.
    const delay = until > 0 ? until : afterCell && left > 15000 ? 1500 : 0;
    const timer = setTimeout(() => {
      void this.exclusive(async () => {
        if (live.slurmTimer !== timer || this.live.get(slot(record.language, record.notebook)) !== live ||
            live.detaching || live.stopping || live.processExited || live.remoteShim?.detached || this.closingFiles) return;
        if (Date.now() < Date.parse(timing.saveAt)) { this.armSlurmSave(live); return; }
        if (Date.now() >= Date.parse(timing.endAt)) timing.status = 'missed';
        else if (live.current || live.queue.length || record.state !== 'idle') timing.status = 'waiting';
        else if (this.hasCurrentCheckpoint(record)) timing.status = 'saved';
        else {
          timing.status = 'saving';
          this.changed();
          timing.status = await this.autoCheckpoint(live, 'system:slurm', 'Save before the Slurm time limit for job ' + record.jobId);
        }
        this.changed();
      }).catch(() => {
        timing.status = 'failed';
        this.options.onChange?.();
      });
    }, Math.min(delay, 2147483647)).unref();
    live.slurmTimer = timer;
  }

  // A manual save has a larger budget. Do not replace it with a smaller
  // automatic snapshot when the user has not run another cell.
  private hasCurrentCheckpoint(record: SessionRecord) {
    const previous = this.checkpointOf(record.language, record.notebook, record.place?.placeId);
    if (!previous?.autoRestore) return false;
    return previous.sessionId === record.sessionId && previous.afterCellNumber === record.cells ||
      !record.cells && previous.checkpointId === record.restoredFrom?.checkpointId;
  }

  private async autoCheckpoint(live: Live, by: string, purpose: string | null = null): Promise<'saved' | 'failed' | 'empty'> {
    const record = live.record;
    if (record.variables.length || record.variablesOmitted) {
      const saving = live.lookups.then(() => this.captureCheckpoint(live, { by, purpose, changeId: null, auto: true }));
      live.lookups = saving.then(() => {}, () => {});
      if (await saving.catch(() => null)) return 'saved';
      record.problem = checkpointFailed;
    }
    // A failed save or an empty workspace must not resurrect old values.
    const prev = this.checkpointOf(record.language, record.notebook, record.place?.placeId);
    if (prev?.autoRestore) { prev.autoRestore = false; await this.save(); }
    if (record.variables.length || record.variablesOmitted) return 'failed';
    if (record.problem === checkpointFailed) record.problem = null;
    return 'empty';
  }

  private async captureCheckpoint(live: Live, opts: { by: string; purpose: string | null; changeId: string | null; auto: boolean; forkTo?: string; requestDigest?: string }): Promise<CheckpointRecord | null> {
    if (live.remoteShim?.detached || live.stopping || live.processExited || live.record.state !== 'idle' || live.current || live.queue.length) return null;
    const limits = this.limits;
    const maxBytes = opts.auto ? limits.checkpointAutoBytes : limits.checkpointManualBytes;
    const maxObjectBytes = opts.auto ? limits.checkpointAutoObjectBytes : limits.checkpointManualObjectBytes;
    const timeoutMs = opts.auto ? limits.checkpointAutoTimeoutMs : limits.checkpointManualTimeoutMs;
    const ckptId = id('ckpt-');
    // A running session reports an expanded working directory. Match future
    // starts against the configured folder (e.g. ~/work), independent of cwd.
    const place = live.place && { placeId: live.place.placeId, label: live.place.label,
      destination: live.place.destination, folder: live.place.folder };
    if (live.place) {
      const configured = await this.placeOf(live.place.placeId);
      requireThat(configured.destination === live.place.destination && configured.folder === live.place.folder &&
        configured.via === live.place.via, 'conflict', 'The place changed after this session started.');
    }
    const notebook = opts.forkTo ?? live.record.notebook;
    const target = { ...live.record, notebook, place, via: live.place?.via, checkpointId: ckptId };
    const targetDir = await this.checkpointPath(target, 'prepare', live.place);
    // The remote folder check can outlive a connection or the job itself.
    requireThat(!live.detaching && !live.remoteShim?.detached && !live.stopping && !live.processExited && !live.looking,
      'unavailable', 'The session became unavailable while preparing the checkpoint.');
    const msg: any = await new Promise(resolve => {
      const lookId = id('cp-');
      let told = false;
      const tell = (got: any) => { if (!told) { told = true; resolve(got); } };
      const slow = setTimeout(() => this.signal(live, 'SIGINT'), timeoutMs);
      const giveUp = setTimeout(() => tell({ ok: false, problem: 'Saving the checkpoint took too long.' }), timeoutMs + limits.inspectGiveUpMs);
      live.looking = { id: lookId, done: reply => { clearTimeout(slow); clearTimeout(giveUp); if (live.looking?.id === lookId) live.looking = null; tell(reply); void this.pump(live); } };
      this.writeRunner(live, JSON.stringify({ op: 'checkpoint', id: lookId, dir: targetDir, maxBytes, maxObjectBytes, maxVariables: limits.maxVariables }) + '\n');
    });
    if (!msg?.ok) {
      await this.checkpointPath(target, 'remove', live.place).catch(() => {});
      if (!opts.auto) throw Object.assign(new Error(String(msg?.problem ?? 'The checkpoint could not be saved.')), { kind: 'unavailable' });
      return null;
    }
    const lastCell = [...this.cells].reverse().find(c => c.sessionId === live.record.sessionId && ended(c.state));
    const ckpt: CheckpointRecord = {
      checkpointId: ckptId,
      sessionId: live.record.sessionId,
      language: live.record.language,
      ...(notebook ? { notebook } : {}),
      ...(opts.forkTo ? { forkedFrom: { notebook: live.record.notebook ?? null } } : {}),
      place,
      ...(live.place ? { via: live.place.via } : {}),
      createdAt: now(),
      by: opts.by,
      purpose: opts.purpose,
      changeId: opts.changeId,
      autoRestore: true,
      afterCellId: lastCell?.cellId ?? null,
      afterCellNumber: lastCell?.number ?? live.record.cells,
      bytes: Number(msg.bytes) || 0,
      packages: Array.isArray(msg.packages) ? msg.packages.filter((p: unknown): p is string => typeof p === 'string').slice(0, 200) : [],
      variables: Array.isArray(msg.variables) ? msg.variables : [],
      variablesOmitted: Math.max(0, Number(msg.variablesOmitted) || 0),
      skipped: Array.isArray(msg.skipped) ? msg.skipped : [],
    };
    const previous = this.checkpointOf(live.record.language, notebook, live.place?.placeId);
    this.checkpoints = [...this.checkpoints.filter(c => c !== previous), ckpt];
    if (!opts.forkTo) {
      live.record.checkpointId = ckptId;
      if (live.record.problem === checkpointFailed) live.record.problem = null;
      const timing = live.record.slurmTime;
      if (timing && Date.now() >= Date.parse(timing.saveAt)) timing.status = 'saved';
    }
    if (opts.changeId && opts.requestDigest) {
      this.checkpointReceipts.set(requestKey(opts.by, opts.changeId), { requestDigest: opts.requestDigest, checkpointId: ckptId });
    }
    await this.save();
    if (previous && previous.checkpointId !== ckptId) {
      await this.checkpointPath(previous, 'remove', live.place).catch(() => {});
    }
    this.afterSave();
    return ckpt;
  }

  private async restoreInto(live: Live, ckpt: CheckpointRecord) {
    const targetDir = await this.checkpointPath(ckpt, 'read', live.place);
    const limits = this.limits, timeoutMs = limits.checkpointRestoreTimeoutMs;
    const msg: any = await new Promise(resolve => {
      const lookId = id('rs-');
      let told = false;
      const tell = (got: any) => { if (!told) { told = true; resolve(got); } };
      const slow = setTimeout(() => this.signal(live, 'SIGINT'), timeoutMs);
      const giveUp = setTimeout(() => tell({ ok: false, problem: 'Restoring the saved checkpoint took too long.' }), timeoutMs + limits.inspectGiveUpMs);
      live.looking = { id: lookId, done: reply => { clearTimeout(slow); clearTimeout(giveUp); if (live.looking?.id === lookId) live.looking = null; tell(reply); } };
      this.writeRunner(live, JSON.stringify({ op: 'restore', id: lookId, dir: targetDir, packages: ckpt.packages,
        expectedNames: ckpt.variables.map(v => v.name), expectedCount: ckpt.variables.length + ckpt.variablesOmitted,
        expectedBytes: ckpt.bytes, maxVariables: limits.maxVariables }) + '\n');
    });
    if (!msg?.ok || msg.failed?.length) {
      throw new Error(msg?.problem || msg?.failed?.[0]?.problem || 'The saved checkpoint could not be restored.');
    }
    const items: Variable[] = msg.variables?.items ?? ckpt.variables;
    const omitted = Number(msg.variables?.omitted ?? ckpt.variablesOmitted) || 0;
    const missingPackages = Array.isArray(msg.missingPackages) ? msg.missingPackages.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0) : [];
    Object.assign(live.record, {
      variables: items,
      variablesOmitted: omitted,
      variablesAt: now(),
      restoredFrom: {
        checkpointId: ckpt.checkpointId,
        sessionId: ckpt.sessionId,
        afterCellId: ckpt.afterCellId,
        afterCellNumber: ckpt.afterCellNumber,
        restoredAt: now(),
        count: items.length + omitted,
        skippedCount: ckpt.skipped.length,
        ...(missingPackages.length ? { missingPackages } : {}),
      },
    });
  }

  // A workspace restore only archives local files. Keep remote payloads at
  // their original places and require an explicit Restore to use them again.
  async deactivateRemoteCheckpoints() {
    await this.load();
    return this.exclusive(async () => {
      const active = this.checkpoints.filter(c => c.place && c.autoRestore);
      for (const c of active) c.autoRestore = false;
      if (active.length) await this.save();
      return active.length;
    });
  }

  async checkpoint(input: CheckpointInput, by: string) {
    await this.load();
    requireThat(input.notebook === undefined || new RegExp(notebookPattern).test(input.notebook), 'invalid', 'Name the notebook by the identity its cells carry.');
    return this.exclusive(async () => {
      const { forkTo, fromCheckpointId } = input;
      requireThat(fromCheckpointId === undefined || !!forkTo, 'invalid', 'Name the new notebook with forkTo.');
      if (forkTo !== undefined) {
        requireThat(new RegExp(notebookPattern).test(forkTo) && forkTo !== input.notebook &&
          !input.discard && !!input.changeId, 'invalid', 'A fork needs a different notebook identity and a changeId.');
      }
      const key = input.changeId ? requestKey(by, input.changeId) : undefined;
      const receipt = key ? this.checkpointReceipts.get(key) : undefined;
      const requestDigest = checkpointDigest(input, receipt?.legacyPlace);
      if (receipt) {
        requireThat(receipt.requestDigest === requestDigest, 'conflict', 'This change identity already names a different checkpoint.');
        await this.writing.catch(() => this.save());
        if (receipt.checkpointId === null) return { checkpoint: null };
        const known = this.checkpoints.find(c => c.checkpointId === receipt.checkpointId);
        requireThat(known, 'not_found', 'Checkpoint ' + receipt.checkpointId + ' was replaced or discarded. No new checkpoint was saved.',
          { checkpointId: receipt.checkpointId });
        return { checkpoint: structuredClone(known) };
      }
      requireThat(!key || this.checkpointReceipts.size < this.limits.maxCheckpointRequests, 'limit',
        'Checkpoint request history is full. Increase maxCheckpointRequests before submitting another identity.',
        { limit: 'maxCheckpointRequests', maximum: this.limits.maxCheckpointRequests });
      if (input.discard) {
        const chosen = input.place ?? (await this.placeState()).use[input.language] ?? 'local';
        const prev = this.checkpointOf(input.language, input.notebook, chosen);
        if (prev) {
          await this.checkpointPath(prev, 'remove', prev.place ? await this.placeOf(chosen) : null);
          this.checkpoints = this.checkpoints.filter(c => c !== prev);
        }
        if (key) this.checkpointReceipts.set(key, { requestDigest, checkpointId: null });
        if (prev || key) await this.save();
        if (prev) this.afterSave();
        return { checkpoint: null };
      }
      if (forkTo) {
        const used = (c: { notebook?: string; language: Language }) => c.notebook === forkTo && c.language === input.language;
        requireThat(!this.live.has(slot(input.language, forkTo)) && !this.checkpoints.some(used) &&
          !this.sessions!.some(used) && !this.cells.some(used), 'conflict', 'Fork into an unused notebook. The destination already has work.');
        if (fromCheckpointId) {
          const source = this.checkpoints.find(c => c.checkpointId === fromCheckpointId);
          requireThat(source && source.language === input.language && source.notebook === input.notebook &&
            (!input.place || input.place === (source.place?.placeId ?? 'local')), 'conflict', 'The source checkpoint changed. Read it again.');
          const place = source.place ? await this.placeOf(source.place.placeId) : null;
          const copy: CheckpointRecord = { ...structuredClone(source), by, changeId: input.changeId!, notebook: forkTo,
            checkpointId: id('ckpt-'), createdAt: now(), purpose: input.purpose?.trim().slice(0, 200) || null,
            autoRestore: true, forkedFrom: { notebook: source.notebook ?? null, checkpointId: source.checkpointId } };
          const from = await this.checkpointPath(source, 'read', place);
          const to = await this.checkpointPath(copy, 'prepare', place);
          try {
            await copyCheckpoint(from, to, place ? { place, transport: this.transport(place) } : null,
              this.limits.checkpointManualTimeoutMs, this.limits.checkpointManualBytes);
          } catch (e) {
            await this.checkpointPath(copy, 'remove', place).catch(() => {});
            throw e;
          }
          this.checkpoints.push(copy);
          this.checkpointReceipts.set(key!, { requestDigest, checkpointId: copy.checkpointId });
          await this.save();
          this.afterSave();
          return { checkpoint: structuredClone(copy) };
        }
      }
      const which = sessionName(input.language, input.notebook);
      const live = this.live.get(slot(input.language, input.notebook));
      requireThat(live && !live.stopping && live.record.state !== 'ended', 'condition', `There is no live ${which} to checkpoint.`);
      requireThat(!input.place || input.place === (live.place?.placeId ?? 'local'), 'conflict', 'The selected place differs from the running session.');
      requireThat(!live.remoteShim?.detached && !live.blocked && !live.replayTo && !live.signalling, 'unavailable', live.record.problem ?? 'Reconnect the remote session before saving a checkpoint.');
      requireThat(live.record.state === 'idle' && !live.current && !live.queue.length, 'conflict', `Wait for the running cell in the ${which} to finish before saving a checkpoint.`);
      const saving = live.lookups.then(() => this.captureCheckpoint(live, {
        by, forkTo, requestDigest, purpose: input.purpose?.trim().slice(0, 200) || null, changeId: input.changeId ?? null, auto: false,
      }));
      live.lookups = saving.then(() => {}, () => {});
      const saved = await saving;
      return { checkpoint: saved ? structuredClone(saved) : null };
    });
  }

  // A session started without a cell, as the person starts or restarts one: the notebook's live
  // session of the language is returned as it is, and one that is stopping is waited for first. It
  // starts where the place names, else where the project runs that language, with the program it
  // runs it with.
  async start(input: { language: Language; place?: string; notebook?: string; restore?: boolean }, by: string) {
    await this.load();
    requireThat(input.notebook === undefined || new RegExp(notebookPattern).test(input.notebook), 'invalid', 'Name the notebook by the identity its cells carry.');
    const stopping = this.live.get(slot(input.language, input.notebook));
    if (stopping?.stopping) await stopping.ended;
    const live = await this.exclusive(() => this.ensure(input.language, by, input.place, undefined, input.notebook, input.restore));
    if (live.record.state === 'starting' && (input.restore === true || (input.restore !== false &&
        this.checkpointOf(input.language, input.notebook, live.place?.placeId)?.autoRestore))) await live.readySettled;
    return { session: structuredClone(live.record) };
  }

  // Stopping names its session: a session that has ended is returned as it is.
  async stop(sessionId: string, by: string, options: { save?: boolean } = {}) {
    const sessions = await this.load();
    return this.exclusive(async () => this.stopping(sessions, sessionId, by, options));
  }
  private async stopping(sessions: SessionRecord[], sessionId: string, by: string, options: { save?: boolean } = {}) {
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
        await this.autoCheckpoint(live, by);
      }
      live.stopping = true; live.record.stop = { by, at: now() };
      this.stopSupervisor(live);
      this.endRunnerInput(live); this.signal(live, 'SIGTERM');
      setTimeout(() => this.signal(live, 'SIGKILL'), this.limits.stopGraceMs).unref();
      this.changed();
    }
    return { session: structuredClone(live.record) };
  }

  // Reading a value never starts a session and never waits for a cell. While a cell runs, a
  // session that keeps a fork of itself is read there, as it was when the cell started
  // (runningCell names the cell). Other sessions may serve an explicitly requested, dated preview.
  // Readings of one session go one at a time, and a cell queued meanwhile starts when a reading
  // of the session itself ends. The value is read as the session holds it now.
  async inspect(input: InspectInput, tries = 0): Promise<{ state: string; sessionId: string | null; afterCell: number; runningCell: number | null; readAt: string; problem: string | null; object: unknown }> {
    await this.loading;
    const live = this.live.get(slot(input.language, input.notebook));
    const answer = (state: string, extra: { problem?: string | null; object?: unknown; runningCell?: number | null } = {}) => ({ state, sessionId: live?.record.sessionId ?? null, afterCell: live?.record.cells ?? 0, runningCell: extra.runningCell ?? null, readAt: now(), problem: extra.problem ?? null, object: extra.object ?? null });
    if (!live || live.stopping || live.record.state === 'ended') return answer('none', { problem: `There is no live ${sessionName(input.language, input.notebook)}.` });
    if (live.remoteShim?.detached || live.blocked || live.replayTo || live.signalling) return answer('busy', { problem: live.record.problem ?? 'Reconnect to the remote session before inspecting it.' });
    // Between saving a result and pumping its successor there is no interpreter
    // snapshot for the queued cell yet. Observe the same ordered transition.
    if (!live.current && live.queue.length && live.record.state === 'idle' && !live.looking && tries < 3) {
      await live.order;
      return this.inspect(input, tries + 1);
    }
    const cell = live.current;
    const page = JSON.stringify(this.question(input));
    if (cell && live.forks && tries < 3) {
      const reading = live.lookups.then(() => live.current === cell ? this.askFork(live, cell, input) : null).catch(() => null);
      live.lookups = reading;
      const got = await reading;
      // The cell ended meanwhile: the session itself is read, or the next cell's fork.
      if (!got) return this.inspect(input, tries + 1);
      if (got.state !== 'busy' || !input.snapshot) return got.state === 'busy' ? answer('busy', { ...got, runningCell: cell.number }) : { ...answer(got.state, got), afterCell: cell.number - 1, runningCell: cell.number };
    }
    const busy = () => live.record.state === 'starting' ? 'The session is starting.' : live.current ? `Cell ${live.current.number} is running in the session; the value can be read when it ends.` : live.queue.length ? 'A cell is queued in the session; the value can be read when it ends.' : null;
    if (cell && input.snapshot && live.record.variablesAt) {
      const afterCell = cell.number - 1, readAt = live.record.variablesAt;
      const show = (object: unknown, detail: string) => ({ ...answer('shown', { object, runningCell: cell.number,
        problem: 'Cell ' + cell.number + ' is running. ' + detail + ' after cell ' + afterCell + '.' }), readAt, afterCell });
      const cached = live.previews?.get(page);
      if (cached) return show(JSON.parse(cached.toString()), 'Cached preview');
      const v = live.record.variables.find(v => v.name === input.name);
      if (v && !input.path?.length && !input.offset && !input.sort && !input.filter) {
        const drawing = input.picture && live.drawings?.get(v.name);
        const png = drawing && drawing.number === afterCell && await this.plot(drawing.cellId, drawing.plot).catch(() => null);
        const picture = png && Buffer.byteLength(png.data, 'base64') <= this.limits.inspectPictureBytes ?
          { data: png.data, width: png.width, height: png.height } : undefined;
        return show({ name: v.name, expression: v.name, trail: [], kind: 'other', type: v.type, size: v.size,
          bytes: v.bytes, facts: [{ label: 'Summary', value: v.summary }], ...(picture ? { picture } : {}) },
          picture ? 'Saved drawing and summary' : 'Summary only');
      }
    }
    if (busy()) return answer('busy', { problem: busy(), runningCell: live.current?.number ?? null });
    const cacheKey = `${live.record.sessionId}:${live.record.cells}:${input.name}:${JSON.stringify(input.path ?? [])}`;
    const cachedFigure = live.inspectedFigures?.get(cacheKey);
    const version = live.record.variablesAt;
    const reading = live.lookups.then(() => {
      if (busy() || live.stopping || live.record.state === 'ended') return answer(live.record.state === 'ended' ? 'ended' : 'busy', { problem: busy() ?? 'The session ended.', runningCell: live.current?.number ?? null });
      return new Promise<ReturnType<typeof answer>>(resolve => {
        const lookId = id('i-'), limits = this.limits;
        let told = false;
        const tell = (msg: any) => {
          if (told) return;
          told = true;
          if (msg.state === 'shown' && msg.object && typeof msg.object === 'object') {
            void this.attachInspectedFigure(live, input, cacheKey, msg.object).then(
              () => resolve(answer(msg.state, { problem: msg.problem, object: msg.object })),
              () => resolve(answer(msg.state, { problem: msg.problem, object: msg.object })),
            );
            return;
          }
          resolve(answer(msg.state, { problem: msg.problem, object: msg.object }));
        };
        const slow = setTimeout(() => this.signal(live, 'SIGINT'), limits.inspectTimeoutMs);
        const giveUp = setTimeout(() => tell({ state: 'timeout', problem: 'Reading the value took too long; the session has not answered yet.' }), limits.inspectTimeoutMs + limits.inspectGiveUpMs);
        // The session stays held until it answers, whatever the caller was told.
        live.looking = { id: lookId, done: msg => { clearTimeout(slow); clearTimeout(giveUp); if (live.looking?.id === lookId) live.looking = null; tell(msg); void this.pump(live); } };
        this.writeRunner(live, JSON.stringify({ op: 'inspect', id: lookId, ...this.question(input, !!cachedFigure) }) + '\n');
      });
    });
    live.lookups = reading.catch(() => {});
    const result = await reading;
    if (result.state === 'shown' && result.object && version === live.record.variablesAt) {
      const bytes = Buffer.from(JSON.stringify(result.object));
      if (bytes.length <= this.limits.inspectSnapshotBytes) {
        const pages = live.previews ??= new Map<string, Buffer>();
        pages.delete(page);
        pages.set(page, bytes);
        let total = [...pages.values()].reduce((sum, buf) => sum + buf.length, 0);
        for (const [key, buf] of pages) {
          if (total <= this.limits.inspectSnapshotBytes) break;
          pages.delete(key); total -= buf.length;
        }
      }
    }
    return result;
  }
  // The names that may follow a line being typed, asked of the live session between cells. It
  // starts no session and waits for no cell: while one runs or waits the answer is busy. The
  // session is held while it answers; one that has not answered within completeTimeoutMs is
  // interrupted, and the cells waiting go on whether it answers or not.
  async complete(input: { language: Language; notebook?: string; line: string }) {
    await this.loading;
    const limits = this.limits, live = this.live.get(slot(input.language, input.notebook));
    requireThat(input.line.length <= limits.completeLineChars, 'invalid', `A line of at most ${limits.completeLineChars} characters is completed.`, { limit: 'completeLineChars' });
    const answer = (state: string, extra: { from?: number; items?: Completion[]; omitted?: number; problem?: string | null } = {}) => ({ state, sessionId: live?.record.sessionId ?? null, from: extra.from ?? input.line.length, items: extra.items ?? [], omitted: extra.omitted ?? 0, problem: extra.problem ?? null });
    if (!live || live.stopping) return answer('none');
    const busy = () => !!live.remoteShim?.detached || !!live.blocked || !!live.replayTo || !!live.signalling || live.record.state !== 'idle' || !!live.current || live.queue.length > 0;
    if (busy()) return answer('busy');
    const reading = live.lookups.then(() => {
      if (busy() || live.stopping) return answer(live.record.state === 'ended' ? 'ended' : 'busy');
      return new Promise<ReturnType<typeof answer>>(resolve => {
        const lookId = id('i-');
        let told = false;
        const tell = (got: ReturnType<typeof answer>) => { if (!told) { told = true; resolve(got); } };
        const slow = setTimeout(() => this.signal(live, 'SIGINT'), limits.completeTimeoutMs);
        const giveUp = setTimeout(() => tell(answer('timeout', { problem: 'The session took too long to complete the line.' })), limits.completeTimeoutMs + limits.inspectGiveUpMs);
        // The session stays held until it answers, whatever the caller was told.
        live.looking = { id: lookId, done: msg => {
          clearTimeout(slow); clearTimeout(giveUp); if (live.looking?.id === lookId) live.looking = null;
          void this.pump(live);
          if (msg.state !== 'shown') return tell(answer(['timeout', 'failed', 'ended'].includes(msg.state) ? msg.state : 'failed', { problem: typeof msg.problem === 'string' ? msg.problem.slice(0, 500) : null }));
          // The session counts the name being completed in characters; the line is counted here as it was sent.
          const back = Math.max(0, Math.min(Number(msg.back) || 0, [...input.line].length)), typed = back ? [...input.line].slice(-back).join('') : '';
          const all: Completion[] = (Array.isArray(msg.items) ? msg.items : []).filter((i: any) => typeof i?.label === 'string' && i.label.length > 0 && i.label.length <= 512)
            .map((i: any): Completion => ({ label: i.label, type: (completionTypes as readonly string[]).includes(i.type) ? i.type : 'name' }));
          tell(answer('shown', { from: input.line.length - typed.length, items: all.slice(0, limits.completeItems), omitted: Math.max(0, Number(msg.omitted) || 0) + Math.max(0, all.length - limits.completeItems) }));
        } };
        this.writeRunner(live, JSON.stringify({ op: 'complete', id: lookId, line: input.line, maxItems: limits.completeItems }) + '\n');
      });
    });
    live.lookups = reading.catch(() => {});
    return reading;
  }
  // What a reading asks its session, or the session's fork.
  private question(input: InspectInput, skipFigure = false) {
    const limits = this.limits;
    return { name: input.name, path: input.path ?? [], offset: input.offset ?? 0, limit: Math.min(input.limit ?? limits.inspectRows, 200), sort: input.sort ?? null, filter: input.filter ?? null, picture: !!input.picture, ...(skipFigure ? { skipFigure: true } : {}),
      limits: { maxColumns: limits.inspectColumns, maxChildren: limits.inspectChildren, maxCellChars: limits.inspectCellChars, maxText: limits.inspectTextBytes, maxSortRows: limits.inspectSortRows, maxPicture: limits.inspectPictureBytes } };
  }
  private async attachInspectedFigure(live: Live, input: InspectInput, cacheKey: string, object: Record<string, any>) {
    live.inspectedFigures ??= new Map();
    const figFile = typeof object.figureFile === 'string' ? object.figureFile : null;
    delete object.figureFile;
    if (figFile) {
      try {
        const bytes = await fs.readFile(figFile);
        if (bytes.length > this.limits.maxFigureBytes) {
          const problem = `The figure record takes ${(bytes.length / 1048576).toFixed(1)} MB, more than the ${(this.limits.maxFigureBytes / 1048576).toFixed(0)} MB limit.`;
          delete object.figure;
          object.figureProblem = problem;
          live.inspectedFigures.set(cacheKey, { problem });
          return;
        }
        const sha256 = digest(bytes);
        const plotsDir = await this.plots();
        await atomicBytes(path.join(plotsDir, `inspected-${sha256.slice(0, 32)}.figure.json`), bytes);
        const raw = (object.figure && typeof object.figure === 'object' ? object.figure : {}) as Record<string, unknown>;
        const summary = {
          sha256,
          ...(typeof raw.describer === 'string' ? { describer: raw.describer } : {}),
          ...(typeof raw.marks === 'number' ? { marks: Math.max(0, Math.floor(raw.marks)) } : {}),
          ...(typeof raw.bound === 'number' ? { bound: Math.max(0, Math.floor(raw.bound)) } : {}),
        };
        const indexPath = path.join(await this.folder(), 'inspected-figures.json');
        const prev = await (this.options.metadata ?? fileMetadata).readJson<InspectedFigureEntry[]>(indexPath, []);
        const entry: InspectedFigureEntry = {
          ...summary,
          expression: String(object.expression ?? input.name),
          language: live.record.language,
          sessionId: live.record.sessionId,
          afterCell: live.record.cells,
          at: now(),
        };
        const merged = [entry, ...prev.filter(e => e.sha256 !== sha256)];
        const keep = merged.slice(0, this.limits.maxInspectedFigures);
        const drop = merged.slice(this.limits.maxInspectedFigures);
        await (this.options.metadata ?? fileMetadata).atomicJson(indexPath, keep);
        for (const old of drop) await fs.rm(path.join(plotsDir, `inspected-${old.sha256.slice(0, 32)}.figure.json`), { force: true }).catch(() => {});
        object.figure = summary;
        live.inspectedFigures.set(cacheKey, summary);
        if (this.options.onFigureOutput) {
          const lastCell = [...this.cells].reverse().find(c => c.sessionId === entry.sessionId && (entry.afterCell === 0 || c.number <= entry.afterCell));
          const cellInfo = {
            cellId: lastCell?.cellId ?? ('k-' + sha256.slice(0, 16)),
            number: entry.afterCell,
            by: lastCell?.by ?? 'browser:local',
            purpose: `Inspect ${entry.expression}`,
            code: lastCell?.code ?? entry.expression,
            language: entry.language,
            endedAt: entry.at,
            sessionId: entry.sessionId,
          };
          await this.options.onFigureOutput({
            kind: 'kernel-inspect',
            cell: cellInfo,
            path: `${entry.language === 'python' ? 'Python' : 'R'} object ${entry.expression}`,
            sha256,
            page: 1,
            output: { path: `${entry.language === 'python' ? 'Python' : 'R'} object ${entry.expression}`, sha256, origin: 'inspect', expression: entry.expression, figure: summary },
            recordBytes: bytes,
          }).catch(() => {});
        }
      } catch (error) {
        delete object.figure;
        object.figureProblem = error instanceof Error ? error.message : 'The figure record could not be kept.';
      } finally {
        await fs.rm(figFile, { force: true }).catch(() => {});
      }
      return;
    }
    if (typeof object.figureProblem === 'string' && object.figureProblem) {
      delete object.figure;
      live.inspectedFigures.set(cacheKey, { problem: object.figureProblem });
      return;
    }
    delete object.figure;
    const cached = live.inspectedFigures.get(cacheKey);
    if (cached && object.picture) {
      if ('sha256' in cached) {
        const exists = await fs.stat(path.join(await this.plots(), `inspected-${cached.sha256.slice(0, 32)}.figure.json`)).catch(() => null);
        if (exists) object.figure = cached;
        else live.inspectedFigures.delete(cacheKey);
      } else {
        object.figureProblem = cached.problem;
      }
    }
  }
  // One reading of the fork a session made when this cell started. The reading is left as a file
  // in the cell's folder and the fork answers in another; null says the cell ended meanwhile.
  private async askFork(live: Live, cell: CellRecord, input: InspectInput): Promise<{ state: string; problem?: string | null; object?: unknown } | null> {
    const box = path.join(live.forks!, cell.cellId), limits = this.limits;
    const running = () => live.current === cell && !live.stopping && live.record.state !== 'ended';
    const read = async (name: string) => { try { return JSON.parse(await fs.readFile(path.join(box, name), 'utf8')); } catch { return null; } };
    const wait = async (name: string, ms: number, alive: () => boolean = () => true) => {
      for (const end = Date.now() + ms;;) {
        const got = await read(name);
        if (got) return got;
        if (!running() || !alive() || Date.now() >= end) return read(name);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    const waits = (why: string) => ({ state: 'busy', problem: `Cell ${cell.number} is running. ${why} The value can be read when the cell ends.` });
    const gone = (why: string) => { live.forkGone = { cell, problem: why }; return waits(why); };
    if (live.forkGone?.cell === cell) return waits(live.forkGone.problem);
    const state = await wait('state.json', limits.inspectForkStartMs);
    if (!running()) return null;
    if (!state) return gone('Its session made no copy of itself to read meanwhile.');
    if (state.state !== 'ready') return gone(typeof state.problem === 'string' ? state.problem : 'Its session made no copy of itself to read meanwhile.');
    const pid = Number(state.pid), alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const lookId = id('i-'), asked = path.join(box, `q-${lookId}.json`), answered = `a-${lookId}.json`;
    try {
      await fs.writeFile(asked + '.tmp', JSON.stringify({ id: lookId, ...this.question(input) }));
      await fs.rename(asked + '.tmp', asked);
    } catch { return running() ? gone('The copy its session kept to read meanwhile is gone.') : null; }
    // A reading that takes too long is taken back and the fork alone interrupted: with the
    // question gone it knows the interrupt was for the reading, not for the cell.
    const slow = setTimeout(() => void fs.rm(asked, { force: true }).catch(() => {}).then(() => this.signalFork(live, pid, 'SIGINT')), limits.inspectTimeoutMs);
    const got = await wait(answered, limits.inspectTimeoutMs + limits.inspectGiveUpMs, alive);
    clearTimeout(slow);
    void fs.rm(asked, { force: true }).catch(() => {}); void fs.rm(path.join(box, answered), { force: true }).catch(() => {});
    if (got) return got.state === 'missing' && !(input.path ?? []).length ? { state: 'missing', problem: `${input.name} was not in the session when cell ${cell.number} started, and the cell is still running.` } : { state: String(got.state), problem: got.problem ?? null, object: got.object ?? null };
    // A reading the fork did not come back from holds it for good, so it is ended: at once, or
    // after the time a reading may take when the cell ended first.
    if (!running()) { setTimeout(() => void this.signalFork(live, pid, 'SIGKILL'), limits.inspectTimeoutMs + limits.inspectGiveUpMs).unref(); return null; }
    if (!alive()) return gone('The copy its session kept to read meanwhile has ended.');
    void this.signalFork(live, pid, 'SIGKILL');
    live.forkGone = { cell, problem: 'A reading of the copy its session kept took too long, and the copy was ended.' };
    return { state: 'timeout', problem: 'Reading the value took too long.' };
  }
  // Signals a session's fork: only while it is still that session's child, as its number may
  // name another process by now.
  private async signalFork(live: Live, pid: number, signal: 'SIGINT' | 'SIGKILL') {
    const parent = await new Promise<number>(resolve => execFile('ps', ['-o', 'ppid=', '-p', String(pid)], (error, stdout) => resolve(error ? NaN : Number(String(stdout).trim()))));
    if (live.record.pid && parent === live.record.pid) try { process.kill(pid, signal); } catch { /* it ended meanwhile */ }
  }
  private placeState = placeState.bind(this.operations);
  private savePlaces = savePlaces.bind(this.operations);
  private touchPlaceHeartbeat = touchPlaceHeartbeat.bind(this.operations);
  private placeOf = placeOf.bind(this.operations);
  // Observe the original live connection only. Never load a cold session or follow a changed place.
  private resourceReads = new Map<string, ReturnType<typeof sampleResources>>();
  resources = resources.bind(this.operations);
  places = places.bind(this.operations);
  setPlace = setPlace.bind(this.operations);
  check = check.bind(this.operations);
  private disconnectFiles = disconnectFiles.bind(this.operations);
  private browse = browse.bind(this.operations);
  connectFiles = connectFiles.bind(this.operations);
  list = list.bind(this.operations);
  serverDocument = serverDocument.bind(this.operations);
  copy = copy.bind(this.operations);
  servers = servers.bind(this.operations);
  serverSkill = serverSkill.bind(this.operations);

  async plot(cellId: string, plot: number) {
    const cell = (await this.observedCells()).find(c => c.cellId === cellId);
    requireThat(cell, 'not_found', 'This cell is not in the session record.');
    const output = cell.outputs.find(o => o.kind === 'plot' && o.plot === plot) as Extract<Output, { kind: 'plot' }> | undefined;
    requireThat(output, 'not_found', 'This cell kept no such plot.');
    const data = await fs.readFile(path.join(await this.plots(), `${cellId}-${plot}.png`));
    return { mediaType: 'image/png' as const, data: data.toString('base64'), width: output.width, height: output.height };
  }

  // The figure record an extension kept for a plot, as it wrote it; the figures plugin reads it.
  async figureRecord(cellId: string, plot: number) {
    const cell = (await this.observedCells()).find(c => c.cellId === cellId);
    requireThat(cell, 'not_found', 'This cell is not in the session record.');
    const output = cell.outputs.find(o => o.kind === 'plot' && o.plot === plot) as Extract<Output, { kind: 'plot' }> | undefined;
    requireThat(output, 'not_found', 'This cell kept no such plot.');
    requireThat(output.figure, 'not_found', output.figureProblem ?? 'This plot is a picture only: nothing described what it draws.');
    const file = path.join(await this.plots(), `${cellId}-${plot}.figure.json`);
    const stat = await fs.stat(file).catch(() => null);
    requireThat(stat && stat.size <= this.limits.maxFigureBytes, 'not_found', 'The figure record is no longer kept.');
    return { cell: { cellId: cell.cellId, number: cell.number, by: cell.by, purpose: cell.purpose, code: cell.code, language: cell.language, endedAt: cell.endedAt, sessionId: cell.sessionId }, output: structuredClone(output), bytes: await fs.readFile(file) };
  }

  // Return every retained saved-figure occurrence matching the optional filter, newest first,
  // without collapsing distinct cells that wrote byte-identical files to the same path.
  async savedFigureMatches(filter: { sha256?: string; path?: string; page?: number; cellId?: string; savedNumber?: number } = {}) {
    const cells = await this.observedCells();
    const plotsDir = await this.plots();
    const out: Array<{
      cell: { cellId: string; number: number; by: string; purpose: string | null; code: string; language: string; endedAt: string | null; sessionId: string };
      output: SavedFigure & { origin?: 'inspect'; expression?: string };
      readBytes(): Promise<Uint8Array>;
    }> = [];
    for (const cell of [...cells].reverse()) {
      if (filter.cellId !== undefined && cell.cellId !== filter.cellId) continue;
      for (const saved of [...(cell.saved ?? [])].reverse()) {
        if (filter.sha256 !== undefined && saved.sha256 !== filter.sha256) continue;
        if (filter.path !== undefined && saved.path !== filter.path) continue;
        if (filter.page !== undefined && (saved.page ?? 1) !== filter.page) continue;
        if (filter.savedNumber !== undefined && saved.number !== filter.savedNumber) continue;
        const cellInfo = { cellId: cell.cellId, number: cell.number, by: cell.by, purpose: cell.purpose, code: cell.code, language: cell.language, endedAt: cell.endedAt, sessionId: cell.sessionId };
        const copy = structuredClone(saved);
        out.push({
          cell: cellInfo,
          output: copy,
          readBytes: async () => {
            requireThat(saved.figure, 'not_found', saved.figureProblem ?? 'This saved file has no figure record.', { saved: true });
            const file = path.join(plotsDir, `${cell.cellId}-s${saved.number}.figure.json`);
            const stat = await fs.stat(file).catch(() => null);
            requireThat(stat && stat.size <= this.limits.maxFigureBytes, 'not_found', 'The figure record is no longer kept.', { saved: true });
            return fs.readFile(file);
          },
        });
      }
    }
    if ((filter.page ?? 1) === 1 && filter.savedNumber === undefined && filter.path === undefined) {
      const inspectedList = await (this.options.metadata ?? fileMetadata).readJson<InspectedFigureEntry[]>(path.join(await this.folder(), 'inspected-figures.json'), []);
      for (const inspected of inspectedList) {
        if (filter.sha256 !== undefined && inspected.sha256 !== filter.sha256) continue;
        const lastCell = [...cells].reverse().find(c => c.sessionId === inspected.sessionId && (inspected.afterCell === 0 || c.number <= inspected.afterCell));
        const syntheticCellId = lastCell?.cellId ?? ('k-' + inspected.sha256.slice(0, 16));
        if (filter.cellId !== undefined && syntheticCellId !== filter.cellId) continue;
        const file = path.join(plotsDir, `inspected-${inspected.sha256.slice(0, 32)}.figure.json`);
        const stat = await fs.stat(file).catch(() => null);
        if (!stat || stat.size > this.limits.maxFigureBytes) continue;
        out.push({
          cell: { cellId: syntheticCellId, number: inspected.afterCell, by: lastCell?.by ?? 'browser:local', purpose: `Inspect ${inspected.expression}`, code: lastCell?.code ?? inspected.expression, language: inspected.language, endedAt: inspected.at, sessionId: inspected.sessionId },
          output: { number: 0, bytes: 0, path: `${inspected.language === 'python' ? 'Python' : 'R'} object ${inspected.expression}`, sha256: inspected.sha256, origin: 'inspect', expression: inspected.expression, figure: { describer: inspected.describer ?? 'ggplot', marks: inspected.marks ?? 0, bound: inspected.bound ?? 0, kind: 'plot', layers: 1, geoms: [], file: `inspected-${inspected.sha256.slice(0, 32)}.figure.json` } } as SavedFigure & { origin: 'inspect'; expression: string },
          readBytes: async () => fs.readFile(file),
        });
      }
    }
    return out;
  }

  async listPlotCandidates() {
    const cells = await this.observedCells();
    const out: Array<{ cellId: string; plot: number }> = [];
    for (const cell of [...cells].reverse()) {
      for (const output of [...cell.outputs].reverse()) {
        if (output.kind === 'plot' && output.figure) out.push({ cellId: cell.cellId, plot: output.plot });
      }
    }
    return out;
  }

  // Identical rendered bytes may have different row bindings. Keep the latest
  // occurrence per path, loading another record only when the caller names it.
  async savedFigure(sha256: string, page = 1) {
    const cells = await this.observedCells();
    let problem: string | undefined;
    const matches = new Map<string, { cell: CellRecord; saved: SavedFigure }>();
    for (const cell of [...cells].reverse()) for (const saved of [...(cell.saved ?? [])].reverse()) {
      if (saved.sha256 === sha256 && (saved.page ?? 1) === page && !matches.has(saved.path)) matches.set(saved.path, { cell, saved });
    }
    const read = async (filePath: string) => {
      const match = matches.get(filePath);
      requireThat(match, 'not_found', 'Multiple files have these bytes. Name the original saved figure path.');
      const { cell, saved } = match;
      requireThat(saved.figure, 'not_found', saved.figureProblem ?? 'This saved file has no figure record.', { saved: true });
      const file = path.join(await this.plots(), `${cell.cellId}-s${saved.number}.figure.json`);
      const stat = await fs.stat(file).catch(() => null);
      requireThat(stat && stat.size <= this.limits.maxFigureBytes, 'not_found', 'The figure record is no longer kept.', { saved: true });
      return { cell: { cellId: cell.cellId, number: cell.number, by: cell.by, purpose: cell.purpose, code: cell.code, language: cell.language, endedAt: cell.endedAt, sessionId: cell.sessionId }, output: structuredClone(saved), bytes: await fs.readFile(file) };
    };
    const newest = matches.keys().next().value;
    if (matches.size > 1) return { byPath: read };
    if (newest !== undefined) return read(newest);
    requireThat(page === 1, 'not_found', 'No figure record is kept for this page.');
    // Also resolve plot variables described during kernel.inspect (cached under inspected-*.figure.json)
    // so Variables -> ObjectView supports interactive hover, brushing, Table linking and Agent selection.
    const inspectedList = await (this.options.metadata ?? fileMetadata).readJson<InspectedFigureEntry[]>(path.join(await this.folder(), 'inspected-figures.json'), []);
    const inspected = inspectedList.find(e => e.sha256 === sha256);
    if (inspected) {
      const file = path.join(await this.plots(), `inspected-${sha256.slice(0, 32)}.figure.json`);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && stat.size <= this.limits.maxFigureBytes) {
        const lastCell = [...this.cells].reverse().find(c => c.sessionId === inspected.sessionId && (inspected.afterCell === 0 || c.number <= inspected.afterCell));
        return {
          cell: { cellId: lastCell?.cellId ?? ('k-' + sha256.slice(0, 16)), number: inspected.afterCell, by: lastCell?.by ?? 'browser:local', purpose: `Inspect ${inspected.expression}`, code: lastCell?.code ?? inspected.expression, language: inspected.language, endedAt: inspected.at, sessionId: inspected.sessionId },
          output: { path: `${inspected.language === 'python' ? 'Python' : 'R'} object ${inspected.expression}`, sha256, figure: { describer: inspected.describer ?? 'ggplot', marks: inspected.marks ?? 0, bound: inspected.bound ?? 0 } },
          bytes: await fs.readFile(file),
        };
      }
      problem ??= 'The inspected figure record is no longer kept.';
    }
    // A file a cell saved but could not describe says why; one no cell saved is simply a picture.
    requireThat(false, 'not_found', problem ?? 'No Notebook cell saved a figure as this file with these bytes: it is a picture only.', problem ? { saved: true } : {});
    throw new Error('unreachable');
  }

  // Closing detaches supervised local sessions when detach is true (default when keepSessions was
  // chosen), leaving their processes and values alive for the next KernelHost; otherwise it ends
  // the sessions (optionally checkpointing idle local sessions first).
  async close(options: { detach?: boolean; save?: boolean } = {}) {
    this.closingFiles = true;
    for (const id of this.fileLinks.keys()) this.disconnectFiles(id);
    // A read-only host (for example a plot lookup) owns neither sessions nor state.
    if (!this.loading) return;
    await this.loading;
    const detach = options.detach ?? !!this.options.keepSessions;
    const toStop: Live[] = [];
    for (const live of [...this.live.values()]) {
      clearTimeout(live.slurmTimer);
      if (detach && live.supervised && !live.stopping && !live.processExited) {
        live.detaching = true;
        // Cells still queued in this host were never sent to the runner: settle them as not-run
        // while keeping the active running cell and live session variables intact across restart.
        for (const cell of live.queue) {
          Object.assign(cell, { state: 'not-run', endedAt: now(), problem: 'Rho closed before this cell ran.' });
          this.upsertReceipt(cell);
          this.finish(cell);
        }
        live.queue.length = 0;
        live.looking?.done({ state: 'ended', problem: 'Rho closed while the value was read.' });
        if (live.forks) void fs.rm(live.forks, { recursive: true, force: true }).catch(() => {});
        clearTimeout(live.timer); clearTimeout(live.release);
        live.supervised.socket.removeAllListeners('data');
        live.supervised.socket.end();
        this.notifyProcess({
          action: 'register', sessionId: live.record.sessionId, language: live.record.language,
          ...(live.record.notebook ? { notebook: live.record.notebook } : {}),
          root: live.root, pid: live.record.pid, supervisorPid: live.supervised.supervisorPid,
          leaseFile: live.supervised.leaseFile, socketPath: live.supervised.socketPath,
          startedAt: live.record.startedAt, detached: true,
        });
        live.resolveReady();
        live.settle();
      } else if (detach && live.remoteShim && !live.stopping && !live.processExited) {
        live.detaching = true;
        for (const cell of live.queue) {
          Object.assign(cell, { state: 'not-run', endedAt: now(), problem: 'Rho closed before this cell ran.' });
          this.upsertReceipt(cell);
          this.finish(cell);
        }
        live.queue.length = 0;
        live.looking?.done({ state: 'ended', problem: 'Rho closed while the value was read.' });
        clearTimeout(live.timer); clearTimeout(live.release);
        // Close SSH attach stdin WITHOUT sending stop: remote zero-Node shim keeps runner alive!
        if (live.child) {
          live.child.stdout?.removeAllListeners('data');
          live.child.stderr?.removeAllListeners('data');
          live.child.removeAllListeners('close');
          try { live.child.stdin?.end(); } catch {}
        }
        live.resolveReady();
        live.settle();
      } else {
        toStop.push(live);
      }
    }
    if (!detach && options.save) {
      for (const live of toStop) {
        if (!live.remoteShim?.detached && !live.stopping && !live.processExited && live.record.state === 'idle' && !live.current && !live.queue.length) {
          await this.autoCheckpoint(live, 'operator');
        }
      }
    }
    const exits = toStop.map(live => new Promise<void>(resolve => {
      live.stopping = true;
      if (live.remoteShim) {
        delete this.supervisorSeqs[live.record.sessionId];
        void fs.rm(live.remoteShim.leaseFile, { force: true }).catch(() => {});
        if (live.processExited) return resolve();
        if (!live.remoteShim.detached && live.child && live.child.exitCode === null && live.child.signalCode === null) {
          const timer = setTimeout(() => { this.signal(live, 'SIGKILL'); resolve(); }, this.limits.stopGraceMs);
          live.child.once('exit', () => { clearTimeout(timer); resolve(); });
          this.stopSupervisor(live);
          return;
        }
        // Detached remote shim: stop cleanly over one-shot remoteShimStopCommand.
        void this.transport(live.remoteShim.place).run(
          live.remoteShim.place,
          remoteShimStopCommand(live.remoteShim.place, live.remoteShim.shimPath, live.remoteShim.sessionId),
          { timeoutMs: this.limits.stopGraceMs + 1000, maxBytes: 4096 },
        ).catch(() => {}).finally(() => resolve());
        return;
      }
      if (live.processExited || (live.child && (live.child.exitCode !== null || live.child.signalCode !== null))) return resolve();
      const timer = setTimeout(() => { this.signal(live, 'SIGKILL'); resolve(); }, this.limits.stopGraceMs);
      if (live.child) {
        live.child.once('exit', () => { clearTimeout(timer); resolve(); });
        live.child.stdin!.end();
      } else if (live.supervised) {
        live.supervised.socket.once('close', () => { clearTimeout(timer); resolve(); });
        this.stopSupervisor(live);
      } else { clearTimeout(timer); resolve(); }
      this.signal(live, 'SIGTERM');
    }));
    for (const live of toStop) {
      live.looking?.done({ state: 'ended', problem: 'Rho closed while the value was read.' });
      if (live.forks) void fs.rm(live.forks, { recursive: true, force: true }).catch(() => {});
      const saved = this.checkpointOf(live.record.language, live.record.notebook, live.place?.placeId);
      Object.assign(live.record, { state: 'ended', endedAt: now(), ending: 'rho-closed', variables: [], variablesOmitted: 0,
        ...(saved && saved.autoRestore ? { problem: 'Rho closed; its saved checkpoint can be restored.' } : {}) });
      if (live.current) { Object.assign(live.current, { state: 'unknown', endedAt: now(), problem: 'Rho closed while this cell ran.' }); this.upsertReceipt(live.current); }
      for (const cell of live.queue) { Object.assign(cell, { state: 'not-run', endedAt: now(), problem: 'Rho closed before this cell ran.' }); this.upsertReceipt(cell); }
      const stoppedSnap = sessionSummarySnapshot(live.record);
      for (const r of this.receipts) if (r.session && r.sessionId === live.record.sessionId) r.session = stoppedSnap;
      clearTimeout(live.timer); clearTimeout(live.release);
      if (live.child) {
        for (const stream of live.child.stdio) { stream?.removeAllListeners('data'); }
        live.child.removeAllListeners('close');
      }
      if (live.supervised) {
        delete this.supervisorSeqs[live.record.sessionId];
        void fs.rm(live.supervised.leaseFile, { force: true }).catch(() => {});
        live.supervised.socket.removeAllListeners('data');
        this.notifyProcess({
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
    await Promise.all(exits);
    clearTimeout(this.saveTimer); this.saveTimer = undefined;
    // The final snapshot needs each detached session's interrupt phase together
    // with its processed frame position. A consumed start notice will not replay.
    try { await this.save(); }
    finally { this.live.clear(); }
  }
}

const content = readSkillFile(new URL('../skills/kernel-session/SKILL.md', import.meta.url)).body;
// What each view keeps in its props: the Notebook's form, and which value or notebook a view shows.
// For Variables/Plots/Flow, omitting `notebook` follows the active notebook, `null` locks the project's
// shared notebook, and a string locks that named notebook.
const notebookPropSchema = { anyOf: [{ type: 'string', pattern: notebookPattern }, { type: 'null' }] };
const viewProps: Record<keyof typeof viewPresentations, Record<string, unknown>> = {
  'rho.notebook': { form: { enum: ['notebook', 'console'] }, notebook: notebookPropSchema }, 'rho.sessions': {},
  'rho.variables': { notebook: notebookPropSchema },
  'rho.plots': { notebook: notebookPropSchema },
  'rho.flow': { notebook: notebookPropSchema },
  'rho.servers': {},
  'rho.object': { language: { enum: ['r', 'python'] }, name: { type: 'string', minLength: 1 }, notebook: notebookPropSchema },
};
export const plugin = { entryVersion: '1.0' as const, id: 'kernel', package: '@rho-workspace/plugin-kernel', version: '0.5.8', requires: [] as string[], capabilities: ['kernel'], presentation, timeline: 'kernel.events',
  operations: Object.entries(operationContracts).map(([method, contract]) => ({ method, presentation: operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, ...structuredClone(contract), requires: [...contract.requires] })),
  skills: [{ id: 'kernel.session', version: '1.0', content, digest: digest(content), presentation: { displayName: 'Live session', description: 'Explains how to run code in the project\'s live R and Python sessions.' },
    intent: 'Run code in the live session and read what it printed.', requires: ['kernel.run', 'kernel.read'],
    example: { method: 'kernel.run', input: { language: 'r', code: 'summary(cars)', purpose: 'Summarise the cars data', changeId: 'cell-1', waitMs: 30000 } },
    failureRecipes: [{ kind: 'limit', message: 'Too many cells are waiting.', next: 'Wait for the running cell, or interrupt it, then run again with a new changeId.' }],
    verify: { command: 'npm run test:notebook', description: 'Runs R and Python cells, keeps their output, plots and variables, interrupts and stops sessions, and keeps identity across a restart.' } }],
  // Views of the sessions, all bound to nothing: each reads the project's sessions itself.
  components: Object.entries(viewPresentations).map(([id, presentation]) => ({ id, version: '1', owner: 'rho-plugins.kernel', bindings: {}, ui: './ui', presentation,
    propsSchema: { type: 'object', properties: { title: { type: 'string' }, ...viewProps[id as keyof typeof viewPresentations] } } })),
};

export type KernelHostPorts = ReturnType<KernelHost['operationPorts']>;
export type { PlaceCheck, Copy, RemoteEntry } from './places.js';
export type { Servers, ServerSkill } from './servers.js';
