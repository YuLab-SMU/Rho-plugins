import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KernelHostPorts } from './index.js';
import type { Live, Language, CellRecord, Frame, Output, SavedFigure, Variable } from './kernel-types.js';
import { markStart, runners, ended, figureSummary, fileDigest, slot } from './runner-io.js';
import { type GroupSignal, signalGroup } from './process-group.js';
import { signalCommand } from './places.js';
import { now, atomicBytes, confined } from '@rho-workspace/plugin-contracts';
import { slurmTiming } from './slurm-time.js';
import { lineageLimits } from './kernel-limits.js';
import { sessionSummarySnapshot } from './kernel-history.js';

type TakePorts = Pick<KernelHostPorts,
  | 'answer' | 'blockReplay' | 'resume' | 'touchPlaceHeartbeat'
>;

type PumpPorts = Pick<KernelHostPorts,
  | 'cancelDispatch' | 'limits' | 'options' | 'plots' | 'save'
  | 'upsertReceipt' | 'writeRunner'
>;

type CancelDispatchPorts = Pick<KernelHostPorts,
  | 'changed' | 'clearCurrent' | 'finish' | 'pump' | 'upsertReceipt'
>;

type AnswerPorts = Pick<KernelHostPorts,
  | 'append' | 'armSlurmSave' | 'changed' | 'clearCurrent' | 'commitAnswer'
  | 'deliverInterrupt' | 'endRunnerInput' | 'finish' | 'limits' | 'named'
  | 'options' | 'plots' | 'pump' | 'restoreInto' | 'root'
  | 'signal' | 'soon' | 'stopSupervisor' | 'upsertReceipt'
>;

type EndPorts = Pick<KernelHostPorts,
  | 'changed' | 'checkpointOf' | 'finish' | 'limits' | 'live'
  | 'notifyProcess' | 'receipts' | 'upsertReceipt'
>;

export function take(this: TakePorts, live: Live, msg: unknown) {
  const seenAt = now();
  live.record.lastHeartbeatAt = seenAt;
  if (live.place) this.touchPlaceHeartbeat(live.place.placeId, seenAt);
  const kind = (msg as any)?.kind;
  if (['inspected', 'completed', 'checkpointed', 'restored'].includes(kind)) {
    const looking = live.looking;
    if (looking && looking.id === (msg as any)?.id) looking.done(msg);
    return;
  }
  const frame = live.frame;
  if (frame) frame.last = msg;
  if (kind === 'done' && live.current && (msg as any).id === live.current.cellId) live.resultQueued = live.current.cellId;
  live.order = live.order.then(() => this.answer(live, msg, frame)).catch(() => {
    this.blockReplay(live, 'A session answer could not be applied. Reopen the original session to recover retained output.');
  });
  const seq = (msg as any)?.seq;
  if (!Number.isInteger(seq)) return;
  live.answered = Math.max(live.answered, seq);
  if (live.awaiting && live.answered >= live.awaiting.seq) live.order = live.order.then(() => this.resume(live));
}
export function hold(this: Pick<KernelHostPorts, 'marked'>, live: Live, seq: number, msg: unknown) {
  live.held.push({ seq, msg });
  // A mark that never comes (the code redirected its output) lets the answers through after a second.
  live.release ??= setTimeout(() => { live.release = undefined; this.marked(live, Math.max(...live.held.map(h => h.seq))); }, 1000);
}
export function marked(this: Pick<KernelHostPorts, 'take'>, live: Live, mark: number) {
  live.mark = Math.max(live.mark, mark);
  const ready = live.held.filter(h => h.seq <= live.mark).sort((a, b) => a.seq - b.seq);
  live.held = live.held.filter(h => h.seq > live.mark);
  for (const h of ready) this.take(live, h.msg);
  if (!live.held.length) { clearTimeout(live.release); live.release = undefined; }
}
// Standard output in order: text before a mark belongs before the answer that mark names, and
// text after it after that answer, which may come later on its own stream (a relay, ssh).
export function printed(this: Pick<KernelHostPorts, 'marked' | 'resume'>, live: Live, chunk: string, place: (text: string) => void) {
  live.printed += chunk;
  if (live.awaiting) return;
  // Printed text joins the answers' queue, so it lands after an answer taken before it.
  const put = (text: string) => {
    if (!text) return;
    if (live.frame) live.frame.last = text;
    live.order = live.order.then(() => place(text)).catch(() => {});
  };
  for (;;) {
    const at = live.printed.indexOf(markStart);
    if (at < 0) {
      // Keep a tail that may be the start of a mark split across reads.
      let keep = 0;
      for (let k = Math.min(markStart.length - 1, live.printed.length); k > 0; k--) if (live.printed.endsWith(markStart.slice(0, k))) { keep = k; break; }
      put(live.printed.slice(0, live.printed.length - keep)); live.printed = live.printed.slice(live.printed.length - keep);
      return;
    }
    put(live.printed.slice(0, at));
    const end = live.printed.indexOf(live.record.place?.slurm ? '\n' : '\x1e', at + markStart.length);
    if (end < 0) { live.printed = live.printed.slice(at); return; }
    const mark = Number(live.printed.slice(at + markStart.length, end));
    live.printed = live.printed.slice(end + 1);
    if (!Number.isInteger(mark)) continue;
    this.marked(live, mark);
    // An answer that never comes (the session died writing it) lets the text through after a second.
    if (live.answered < mark) { live.awaiting = { seq: mark, place, timer: setTimeout(() => this.resume(live), 1000) }; return; }
  }
}
export function resume(this: Pick<KernelHostPorts, 'printed'>, live: Live) {
  if (!live.awaiting) return;
  const { place, timer } = live.awaiting;
  clearTimeout(timer); live.awaiting = undefined;
  this.printed(live, '', place);
}
// A session on a server is signalled there, through the shared connection; until it has said
// which process it is, and when it is killed, its ssh ends here too. Once its ssh has ended
// nothing is sent there: the id may since name another process. Windows reuses a process id
// soon, so a session here that has ended is not signalled there either. There a Python session
// is interrupted with Ctrl+C, which wakes it from a wait as SIGINT does; R takes Ctrl+Break.
export function signal(this: Pick<KernelHostPorts, 'limits' | 'options' | 'transport'>, live: Live, name: GroupSignal) {
  // The Windows supervisor handles stop for the whole tree. A concurrent Ctrl+Break
  // could end the runner before taskkill enumerates it. Python interrupts still use Ctrl+C.
  if (process.platform === 'win32' && name === 'SIGTERM' && live.supervised && !live.supervised.socket.destroyed) return;
  const exited = live.processExited || (!live.remoteShim && !!live.child && (live.child.exitCode !== null || live.child.signalCode !== null));
  if (!live.place) {
    if (!live.record.pid || (exited && process.platform === 'win32')) return;
    return signalGroup(live.record.pid, name, {
      python: live.record.language === 'python' ? this.options.python ?? 'python' : undefined,
    });
  }
  if (exited) return;
  if (live.remoteShim && !live.remoteShim.detached && live.child?.stdin && !live.child.stdin.destroyed) {
    live.child.stdin.write(JSON.stringify({ op: 'signal', signal: name, jobId: live.record.jobId,
      ...(name === 'SIGINT' && live.current ? { sessionId: live.record.sessionId, runId: live.current.cellId } : {}) }) + '\n');
    return;
  }
  // A compute PID has no meaning on the login node. Only its supervisor owns srun.
  if (live.record.place?.slurm) return;
  const sent = live.remotePid ? this.transport(live.place).run(live.place, signalCommand(live.remotePid, name), { timeoutMs: this.limits.remoteSignalTimeoutMs, maxBytes: 4096 }).catch(() => null) : undefined;
  if (!live.remotePid || name === 'SIGKILL') { if (live.child?.pid) void signalGroup(live.child.pid, 'SIGKILL'); }
  return sent;
}

// Bundle only explicitly selected portable describers with the content-addressed runner.
// Keep local extension paths and the rest of the desktop environment off the wire.
export async function remoteRunner(this: Pick<KernelHostPorts, 'options'>, language: Language) {
  const source = await fs.readFile(runners[language], 'utf8');
  const bundled = await Promise.all((this.options.remoteExtensions?.[language] ?? []).map(async file =>
    (await fs.readFile(file)).toString('base64')));
  if (!bundled.length) return Buffer.from(source);
  const code = language === 'r'
    ? source.replace('list()) { # RHO_REMOTE_DESCRIBERS', 'list(' + bundled.map(b => 'paste0(' +
      JSON.stringify(b.match(/.{1,4096}/g)).slice(1, -1).replaceAll(',', ',\n') + ')').join(',') + ')) {')
    : source.replace('[]:  # RHO_REMOTE_DESCRIBERS', JSON.stringify(bundled) + ':');
  return Buffer.from(code);
}

export async function pump(this: PumpPorts, live: Live) {
  if (live.current || live.looking || live.blocked || live.unconfirmed || live.replayTo || live.signalling || live.record.state !== 'idle' || !live.queue.length ||
      live.detaching || live.stopping || live.processExited || live.remoteShim?.detached) return;
  const cell = live.queue.shift()!;
  live.current = cell; cell.state = 'running'; cell.startedAt = now(); live.record.state = 'busy';
  cell.program = live.record.program ?? null; cell.version = live.record.version;
  this.upsertReceipt(cell);
  // Recovery must allow for a dispatch from the moment the running receipt commits.
  live.pendingDispatch = cell;
  // A 0.5.32 runner supports the notice but its former host did not retain
  // that capability. Request proof for this new cell, never infer it from a PID.
  live.awaitingStart = cell.language === 'python' ? cell : undefined;
  let plots: string | null;
  try {
    plots = live.place ? null : await this.plots();
    await this.save();
  } catch {
    this.cancelDispatch(live, cell, 'The dispatch could not be saved. No code was sent.');
    return;
  } finally {
    if (live.pendingDispatch === cell) live.pendingDispatch = undefined;
  }
  if (live.current !== cell || live.stopping || live.detaching || live.processExited || live.remoteShim?.detached || cell.interrupt) {
    this.cancelDispatch(live, cell, cell.interrupt ? 'Cancelled before dispatch.' : 'The session became unavailable before dispatch.');
    return;
  }
  // A session on a server draws in its own temporary folder and sends each plot with its answer.
  // An interrupt before Python enters its handler can be consumed by
  // readline or setup, leaving the original cell waiting without a reply.
  this.writeRunner(live, JSON.stringify({ op: 'run', notifyStart: live.awaitingStart === cell, id: cell.cellId, number: cell.number, code: cell.code, plots, inline: !!live.place, maxFigureBytes: this.limits.maxFigureBytes, maxPlots: this.limits.maxPlots, maxVariables: this.limits.maxVariables,
    ...(live.forks ? { fork: { dir: live.forks, maxBytes: Math.floor(os.totalmem() * this.limits.inspectForkShare) } } : {}) }) + '\n', cell.cellId);
  this.options.onChange?.();
}

export function cancelDispatch(this: CancelDispatchPorts, live: Live, cell: CellRecord, problem: string) {
  if (live.current !== cell || ended(cell.state)) return;
  Object.assign(cell, { state: 'not-run', endedAt: now(), problem });
  this.clearCurrent(live); live.record.state = 'idle';
  this.upsertReceipt(cell);
  this.changed();
  this.finish(cell);
  void this.pump(live);
}

export function append(this: Pick<KernelHostPorts, 'limits'>, cell: CellRecord, kind: 'stdout' | 'stderr' | 'warning' | 'error', text: string) {
  const bytes = Buffer.byteLength(text);
  cell.bytes += bytes;
  const room = this.limits.maxOutputBytes - cell.kept;
  if (room <= 0) { cell.cut = true; return; }
  const kept = bytes <= room ? text : Buffer.from(text).subarray(0, room).toString('utf8').replace(/�+$/, '');
  if (kept.length < text.length) cell.cut = true;
  cell.kept += Buffer.byteLength(kept);
  const last = cell.outputs.at(-1);
  if (last && last.kind === kind) last.text += kept; else cell.outputs.push({ kind, text: kept });
}

export async function answer(this: AnswerPorts, live: Live, msg: any, frame?: Frame) {
  const record = live.record, cell = live.current;
  if (record.place?.slurm && msg.kind === 'allocation' && !record.jobId && record.state === 'starting' &&
      typeof msg.jobId === 'string' && /^\d{1,12}$/.test(msg.jobId) && typeof msg.host === 'string' &&
      typeof msg.loginHost === 'string' && msg.loginHost && msg.host && msg.host.split('.')[0] !== msg.loginHost) {
    record.jobId = msg.jobId; record.host = msg.host; record.loginHost = msg.loginHost;
    record.lastHeartbeatAt = now();
    record.slurmTime = { ...slurmTiming(Date.now(), record.place.slurm.minutes, this.limits.slurmCheckpointLeadMs, msg.elapsed, msg.timeLimit), status: 'scheduled' };
    this.changed();
    return;
  }
  if (msg.kind === 'ready') {
    if (record.version !== null && record.state !== 'starting') return;
    clearTimeout(live.timer);
    live.startNotice = record.language === 'python' && msg.startNotice === true;
    if (record.place?.slurm && (!live.remoteShim || !record.jobId || record.host !== msg.host || !Number.isInteger(msg.pid) || msg.pid <= 1)) {
      record.problem = 'Slurm did not verify the compute session. No cell was sent.';
      this.stopSupervisor(live);
      this.endRunnerInput(live);
      return;
    }
    Object.assign(record, {
      version: String(msg.version ?? ''),
      program: typeof msg.executable === 'string' && msg.executable ? this.named(live, msg.executable.slice(0, 1024)) : record.program ?? null,
      pid: !live.place && Number.isInteger(msg.pid) && msg.pid > 1 ? msg.pid : record.pid,
      variables: msg.variables?.items ?? [],
      variablesOmitted: msg.variables?.omitted ?? 0,
      variablesAt: now(),
      lastHeartbeatAt: now(),
      host: typeof msg.host === 'string' ? msg.host.slice(0, 256) : null,
    });
    if (live.place) {
      live.remotePid = Number.isInteger(msg.pid) && msg.pid > 1 ? msg.pid : null; record.pid = live.remotePid;
      if (typeof msg.folder === 'string' && record.place) record.place.folder = msg.folder.slice(0, 1024);
    }
    const restoreTarget = live.pendingRestore;
    live.pendingRestore = null;
    const finishReady = async () => {
      if (restoreTarget && !live.stopping && !live.processExited) {
        try {
          await this.restoreInto(live, restoreTarget);
        } catch (error) {
          // Never pump the queue into a partially restored interpreter. Keep the
          // original checkpoint for repair or an explicit Start clean decision.
          record.problem = 'Checkpoint restore failed: ' + String(error instanceof Error ? error.message : error).slice(0, 500);
          live.stopping = true;
          this.stopSupervisor(live);
          this.endRunnerInput(live);
          this.signal(live, 'SIGTERM');
          setTimeout(() => this.signal(live, 'SIGKILL'), this.limits.stopGraceMs).unref();
          this.changed();
          return;
        }
      }
      if (!live.stopping && !live.processExited && record.state !== 'ended') record.state = 'idle';
      live.resolveReady();
      this.armSlurmSave(live);
      await this.commitAnswer(live, msg, frame);
      await this.pump(live);
    };
    if (restoreTarget) { void finishReady(); return; }
    await finishReady(); return;
  }
  if (['inspected', 'completed', 'checkpointed', 'restored'].includes(msg.kind)) { const looking = live.looking; if (looking && looking.id === msg.id) looking.done(msg); return; }
  if (!cell || msg.id !== cell.cellId) return;
  if (msg.kind === 'interruptible') {
    if (live.awaitingStart !== cell) return;
    live.startNotice = true;
    live.awaitingStart = undefined;
    if (cell.interrupt) await this.deliverInterrupt(live, cell);
    return;
  }
  if (['stdout', 'stderr', 'warning', 'error'].includes(msg.kind)) { this.append(cell, msg.kind, String(msg.text ?? '')); this.soon(); return; }
  if (msg.kind === 'plot') {
    const plots = await this.plots(), file = path.resolve(String(msg.file ?? ''));
    const number = Number(/-(\d+)\.png$/.exec(file)?.[1]);
    if (!number || (!live.place && path.dirname(file) !== plots)) return;
    const data = live.place && typeof msg.data === 'string' ? Buffer.from(msg.data, 'base64') : null;
    const size = live.place ? data?.length ?? -1 : await fs.stat(file).then(s => s.size, () => -1);
    if (size < 0) return;
    if (size > this.limits.maxPlotBytes) { if (!live.place) await fs.rm(file, { force: true }); this.append(cell, 'stderr', `A plot of ${size} bytes was larger than maxPlotBytes and was not kept.\n`); }
    else {
      if (data) await atomicBytes(path.join(plots, `${cell.cellId}-${number}.png`), data);
      const output: Extract<Output, { kind: 'plot' }> = { kind: 'plot', plot: number, width: Number(msg.width) || 0, height: Number(msg.height) || 0 };
      const figure = path.join(plots, `${cell.cellId}-${number}.figure.json`);
      if (live.place && typeof msg.figureData === 'string' && msg.figure) {
        const record = Buffer.from(msg.figureData, 'base64');
        if (record.length <= this.limits.maxFigureBytes) {
          await atomicBytes(figure, record);
          output.figure = figureSummary(msg.figure);
        } else output.figureProblem = 'The remote figure exceeds maxFigureBytes.';
      } else if (!live.place && msg.figure && typeof msg.figure === 'object') {
        const bytes = await fs.stat(figure).then(s => s.size, () => -1);
        if (bytes < 0) output.figureProblem = 'The figure record was not written.';
        else if (bytes > this.limits.maxFigureBytes) { await fs.rm(figure, { force: true }); output.figureProblem = `The figure record of ${bytes} bytes was larger than maxFigureBytes and was not kept.`; }
        else output.figure = figureSummary(msg.figure);
      } else if (typeof msg.figureProblem === 'string') output.figureProblem = msg.figureProblem.slice(0, 500);
      if (Array.isArray(msg.names)) {
        live.drawings ??= new Map();
        for (const name of msg.names.slice(0, this.limits.maxVariables)) {
          if (typeof name === 'string' && name.length <= 256) live.drawings.set(name, { cellId: cell.cellId, number: cell.number, plot: number });
        }
      }
      cell.outputs.push(output);
    }
    this.soon(); return;
  }
  if (msg.kind === 'saved') {
    // A file in the project the cell saved a plot to, read as the cell left it.
    const number = Number(msg.number), relative = typeof msg.path === 'string' ? msg.path : '';
    if (live.place || !Number.isSafeInteger(number) || number < 1 || number > this.limits.maxPlots || (cell.saved ?? []).some(s => s.number === number)) return;
    const file = relative.length <= 512 ? await confined(this.root, relative).catch(() => null) : null;
    const stat = file ? await fs.stat(file).catch(() => null) : null;
    if (!file || !stat?.isFile()) return;
    const { sha256, bytes } = await fileDigest(file);
    const saved: SavedFigure = { number, path: relative, bytes, sha256 };
    if (Number.isSafeInteger(msg.page) && Number.isSafeInteger(msg.pages) && msg.page > 0 && msg.page <= msg.pages) {
      saved.page = msg.page; saved.pages = msg.pages;
    }
    const record = path.join(await this.plots(), `${cell.cellId}-s${number}.figure.json`);
    if (msg.figure && typeof msg.figure === 'object') {
      const size = await fs.stat(record).then(s => s.size, () => -1);
      if (size < 0) saved.figureProblem = 'The figure record was not written.';
      else if (size > this.limits.maxFigureBytes) { await fs.rm(record, { force: true }); saved.figureProblem = `The figure record of ${size} bytes was larger than maxFigureBytes and was not kept.`; }
      else saved.figure = figureSummary(msg.figure);
    } else saved.figureProblem = typeof msg.figureProblem === 'string' ? msg.figureProblem.slice(0, 500) : 'Nothing described what this file draws.';
    (cell.saved ??= []).push(saved);
    this.soon(); return;
  }
  if (msg.kind === 'done') {
    cell.state = msg.interrupted ? 'interrupted' : msg.ok ? 'done' : 'error'; cell.endedAt = now();
    // What the cell made or changed, as the session lists its variables before and after it. A
    // name past the listed ones may still be there, so removals are said only of a whole list.
    const after: Variable[] = msg.variables?.items ?? record.variables, mark = (v: Variable) => [v.type, v.size, v.bytes, v.summary].join('\u0000');
    const before = new Map(record.variables.map(v => [v.name, mark(v)]));
    // A name the code assigns to is defined even where its listing reads the same (df$a <- df$a * 2).
    const listed = new Set(after.map(v => v.name)), names = (value: unknown) => Array.isArray(value) ? value.filter((n): n is string => typeof n === 'string' && n.length <= 256).slice(0, this.limits.maxVariables) : [];
    cell.defined = [...new Set([...after.filter(v => before.get(v.name) !== mark(v)).map(v => v.name), ...names(msg.assigned).filter(n => listed.has(n))])];
    cell.used = names(msg.used);
    const validFiles = (raw: unknown) => (Array.isArray(raw) ? raw : []).filter((f: any) => typeof f?.path === 'string' && f.path.length <= 512 && !f.path.startsWith('/') && !f.path.split('/').includes('..') && (f.how === 'read' || f.how === 'wrote'))
      .slice(0, lineageLimits.files).map((f: any) => ({ path: f.path, how: f.how as 'read' | 'wrote' }));
    cell.files = validFiles(msg.files);
    if (Array.isArray(msg.observedFiles)) cell.observedFiles = validFiles(msg.observedFiles);
    cell.removed = record.variablesOmitted || msg.variables?.omitted ? [] : [...before.keys()].filter(name => !after.some(v => v.name === name));
    live.previews?.clear();
    for (const [name, picture] of live.drawings ?? []) if (picture.number !== cell.number) live.drawings!.delete(name);
    Object.assign(record, { state: 'idle', variables: after, variablesOmitted: msg.variables?.omitted ?? 0, variablesAt: now() });
    this.clearCurrent(live);
    if (this.options.onFigureOutput) {
      const cellInfo = { cellId: cell.cellId, number: cell.number, by: cell.by, purpose: cell.purpose, code: cell.code, language: cell.language, endedAt: cell.endedAt, sessionId: cell.sessionId };
      const observedInputs: Array<{ path: string; how: 'read' | 'wrote'; basis: 'observed' | 'declared' }> = [
        ...(cell.observedFiles ?? []).map(f => ({ path: f.path, how: f.how, basis: 'observed' as const })),
        ...(cell.files ?? []).filter(f => !(cell.observedFiles ?? []).some(o => o.path === f.path && o.how === f.how)).map(f => ({ path: f.path, how: f.how, basis: 'declared' as const })),
      ];
      const plotsDir = await this.plots();
      for (const out of cell.outputs) {
        if (out.kind !== 'plot' || !out.figure) continue;
        try {
          const recordBytes = await fs.readFile(path.join(plotsDir, `${cell.cellId}-${out.plot}.figure.json`));
          const mediaBytes = await fs.readFile(path.join(plotsDir, `${cell.cellId}-${out.plot}.png`)).catch(() => null);
          await this.options.onFigureOutput({
            kind: 'cell-plot',
            cell: cellInfo,
            plot: out.plot,
            page: 1,
            output: structuredClone(out) as unknown as Record<string, unknown>,
            mediaBytes,
            recordBytes,
            observedInputs,
          });
        } catch (err: any) {
          out.figureProblem = err?.message ?? 'Figure retention failed.';
        }
      }
      for (const saved of cell.saved ?? []) {
        if (!saved.figure) continue;
        try {
          const recordBytes = await fs.readFile(path.join(plotsDir, `${cell.cellId}-s${saved.number}.figure.json`));
          const mediaFile = await confined(this.root, saved.path).catch(() => null);
          const rawMedia = mediaFile ? await fs.readFile(mediaFile).catch(() => null) : null;
          const mediaBytes = rawMedia && (await fileDigest(mediaFile!)).sha256 === saved.sha256 ? rawMedia : null;
          await this.options.onFigureOutput({
            kind: 'cell-saved',
            cell: cellInfo,
            savedNumber: saved.number,
            path: saved.path,
            sha256: saved.sha256,
            page: saved.page ?? 1,
            ...(saved.pages !== undefined ? { pages: saved.pages } : {}),
            output: structuredClone(saved) as unknown as Record<string, unknown>,
            mediaBytes,
            recordBytes,
            observedInputs,
          });
        } catch (err: any) {
          saved.figureProblem = err?.message ?? 'Figure retention failed.';
        }
      }
    }
    this.upsertReceipt(cell);
    try { await this.commitAnswer(live, msg, frame); }
    finally { this.finish(cell); }
    this.armSlurmSave(live, true);
    await this.pump(live);
  }
}
export function finish(this: Pick<KernelHostPorts, 'waiters'>, cell: CellRecord) { for (const resolve of this.waiters.get(cell.cellId) ?? []) resolve(); this.waiters.delete(cell.cellId); }

export function end(this: EndPorts, live: Live, code: number | null) {
  clearTimeout(live.timer);
  clearTimeout(live.slurmTimer);
  live.resolveReady();
  live.looking?.done({ state: 'ended', problem: 'The session ended while the value was read.' });
  if (live.forks) void fs.rm(live.forks, { recursive: true, force: true }).catch(() => {});
  const record = live.record;
  // ssh ends with 255 when the connection, not the session, ended: the process on the server
  // was not seen to end, and what the running cell did there was not observed.
  const lost = !!live.place && code === 255 && !live.stopping && record.version !== null;
  Object.assign(record, { state: 'ended', endedAt: now(), ending: live.stopping ? 'stopped' : record.version === null ? 'not-started' : lost ? 'disconnected' : 'exited', variables: [], variablesOmitted: 0 });
  if (record.version === null && !live.stopping) record.problem ??= `${record.place?.slurm ? 'Slurm could not start the session' : 'The session did not start'}${live.early.trim() ? ': ' + live.early.trim().slice(0, 600) : ` (exit ${code ?? 'by a signal'}).`}`;
  // Hoploom ends a command at its own time limit, a session's lifetime through it.
  if (live.place && live.place.via !== 'ssh' && code === 124 && !live.stopping) record.problem ??= `Hoploom ended the session at its time limit (${Math.round(this.limits.serverctlSessionS / 3600)} h); its variables are gone.`;
  if (lost) record.problem ??= `The connection to ${live.place!.label} was lost. The session's process there${live.remotePid ? ` (${live.remotePid})` : ''} was not seen to end; its variables are out of reach.`;
  if (!live.stopping && record.version !== null) {
    const saved = this.checkpointOf(record.language, record.notebook, record.place?.placeId);
    if (record.slurmTime && ['scheduled', 'waiting', 'saving'].includes(record.slurmTime.status)) record.slurmTime.status = 'missed';
    record.problem ??= `The session's process ended (exit ${code ?? 'by a signal'}). ` +
      (saved?.autoRestore ? 'A saved checkpoint is available.' : 'Unsaved values are gone.');
  }
  if (live.current) {
    Object.assign(live.current, lost || (!live.stopping && code === null) ? { state: 'unknown', endedAt: now(), problem: lost ? `The connection to ${live.place!.label} was lost while this cell ran; whether it finished there was not observed.` : 'The process ended without confirming this cell’s outcome.' }
      : { state: 'error', endedAt: now(), problem: live.stopping ? 'The session was stopped while this cell ran.' : 'The session ended while this cell ran.' });
    this.upsertReceipt(live.current);
    this.finish(live.current);
  }
  for (const cell of live.queue) { Object.assign(cell, { state: 'not-run', endedAt: now(), problem: record.problem ?? (record.version === null ? 'The session did not start.' : 'The session ended before this cell ran.') }); this.upsertReceipt(cell); this.finish(cell); }
  const endedSnap = sessionSummarySnapshot(record);
  for (const r of this.receipts) if (r.session && r.sessionId === record.sessionId) r.session = endedSnap;
  if (this.live.get(slot(record.language, record.notebook)) === live) this.live.delete(slot(record.language, record.notebook));
  if (live.supervised) {
    this.notifyProcess({
      action: 'unregister', sessionId: record.sessionId, language: record.language,
      ...(record.notebook ? { notebook: record.notebook } : {}),
      root: live.root, pid: record.pid, supervisorPid: live.supervised.supervisorPid,
      leaseFile: live.supervised.leaseFile, socketPath: live.supervised.socketPath, startedAt: record.startedAt,
    });
  }
  live.settle();
  this.changed();
}
