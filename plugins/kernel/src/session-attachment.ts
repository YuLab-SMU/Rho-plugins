import net from 'node:net';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import type { KernelHostPorts } from './index.js';
import type { Live, LeaseFile, LocalAttachment, SessionRecord, CellRecord, RemoteAttachment, RemoteLeaseFile } from './kernel-types.js';
import { newlines, ended, slot } from './runner-io.js';
import { type Place, remoteShimAttachCommand } from './places.js';
import { now } from '@rho-workspace/plugin-contracts';
import { type Attachment, recoverDispatch } from './recovery.js';
import type { ChildProcess } from 'node:child_process';
import { unverifiedRemote } from './kernel-history.js';

type WireSupervisorStreamsPorts = Pick<KernelHostPorts,
  | 'append' | 'beginFrame' | 'end' | 'feedAnswers' | 'marked'
  | 'printed' | 'rememberFrame' | 'resume' | 'soon' | 'supervisorSeqs'
>;

type AcceptAttachmentPorts = Pick<KernelHostPorts,
  | 'blockReplay' | 'cells' | 'clearCurrent' | 'finish' | 'receipts'
  | 'retiredCompletion' | 'save' | 'upsertReceipt'
>;

type ReattachSupervisedPorts = Pick<KernelHostPorts,
  | 'acceptAttachment' | 'connectSupervisor' | 'limits' | 'live' | 'notifyProcess'
  | 'recoveredSession' | 'unresolved' | 'wireSupervisorStreams'
>;

type WireRemoteShimChildPorts = Pick<KernelHostPorts,
  | 'append' | 'beginFrame' | 'blockReplay' | 'changed' | 'end'
  | 'feedAnswers' | 'hold' | 'marked' | 'printed' | 'rememberFrame'
  | 'resume' | 'soon' | 'supervisorSeqs' | 'take' | 'transport'
>;

type ReattachRemoteLivePorts = Pick<KernelHostPorts,
  | 'acceptAttachment' | 'armSlurmSave' | 'connectRemoteAttach' | 'durableSeqs' | 'end'
  | 'limits' | 'live' | 'marked' | 'options' | 'pump'
  | 'resume' | 'save' | 'supervisorSeqs' | 'wireRemoteShimChild'
>;

type ReattachRemoteFromLeasePorts = Pick<KernelHostPorts,
  | 'acceptAttachment' | 'armSlurmSave' | 'connectRemoteAttach' | 'live' | 'recoveredSession'
  | 'unresolved' | 'wireRemoteShimChild'
>;

export function feedAnswers(this: Pick<KernelHostPorts, 'blockReplay' | 'hold' | 'take'>, live: Live, chunk: string) {
  live.answers += chunk;
  for (let at = live.answers.indexOf('\n'); at >= 0; at = live.answers.indexOf('\n')) {
    const line = live.answers.slice(0, at); live.answers = live.answers.slice(at + 1);
    let msg: any;
    try { msg = JSON.parse(line); } catch {
      if (live.frame) this.blockReplay(live, 'An answer was incomplete. Inspect saved output before stopping this session.');
      continue;
    }
    if (!msg || typeof msg !== 'object') continue;
    if (Number.isInteger(msg.seq) && msg.seq > live.mark) this.hold(live, msg.seq, msg);
    else this.take(live, msg);
  }
}

export function wireSupervisorStreams(this: WireSupervisorStreamsPorts, live: Live, socket: net.Socket, programName: string) {
  const windows = process.platform === 'win32';
  const out = windows ? newlines() : (text: string) => text, err = windows ? newlines() : (text: string) => text;
  const raw = (kind: 'stdout' | 'stderr') => (text: string) => {
    if (!text) return;
    if (live.current) { this.append(live.current, kind, text); this.soon(); }
    else if (live.record.version === null && live.early.length < 2048) live.early += text;
  };
  const feedAnswers = (chunk: string) => this.feedAnswers(live, chunk);
  const finishExit = (code: number | null) => {
    if (live.processExited) return;
    live.processExited = true;
    delete this.supervisorSeqs[live.record.sessionId];
    live.answered = Number.MAX_SAFE_INTEGER; this.marked(live, Number.MAX_SAFE_INTEGER);
    live.order = live.order.then(() => this.resume(live)).then(() => this.end(live, code));
  };
  let buf = '';
  socket.on('data', (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      let ev: any;
      try { ev = JSON.parse(line); } catch { continue; }
      if (!this.beginFrame(live, ev?.seq)) continue;
      if (ev.stream === 'stdout') this.printed(live, out(String(ev.data ?? '')), raw('stdout'));
      else if (ev.stream === 'stderr') raw('stderr')(err(String(ev.data ?? '')));
      else if (ev.stream === 'answers') feedAnswers(String(ev.data ?? ''));
      else if (ev.stream === 'error') {
        live.record.problem = ev.data?.code === 'ENOENT' ? `${programName} was not found. Install ${live.record.language === 'r' ? 'R' : 'Python'}, or name the program where the application is started.` : String(ev.data?.message ?? 'Session error.');
      } else if (ev.stream === 'exit') {
        const restOut = out('', true), restErr = err('', true);
        if (restOut) this.printed(live, restOut, raw('stdout'));
        if (restErr) raw('stderr')(restErr);
        finishExit(ev.data?.code ?? null);
      }
      if (Number.isInteger(ev.seq) && ev.seq > 0) this.rememberFrame(live, ev.seq);
    }
  });
  socket.on('close', () => {
    if (!live.detaching && !live.processExited) finishExit(null);
  });
  socket.on('error', () => {});
}

export function connectSupervisor(this: unknown, lease: LeaseFile, fromSeq: number, timeoutMs = 2000): Promise<LocalAttachment | null> {
  return new Promise(resolve => {
    let settled = false, buf = '';
    const socket = net.createConnection(lease.socketPath);
    socket.setEncoding('utf8');
    const done = (val: LocalAttachment | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      socket.removeAllListeners('data'); socket.removeAllListeners('error'); socket.removeAllListeners('close');
      if (!val) { try { socket.destroy(); } catch {} }
      resolve(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.once('connect', () => {
      socket.write(JSON.stringify({ auth: lease.token, fromSeq }) + '\n');
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const first = buf.slice(0, nl), rest = buf.slice(nl + 1);
      let msg: any;
      try { msg = JSON.parse(first); } catch { done(null); return; }
      if (msg?.stream !== 'attached') { done(null); return; }
      socket.pause();
      done({ ...msg, socket, pid: Number.isInteger(msg.pid) ? msg.pid : null, initialLines: rest ? [rest] : [] });
    });
    socket.once('error', () => done(null));
    socket.once('close', () => done(null));
  });
}

export function recoveredSession(this: Pick<KernelHostPorts, 'dispatchPhases' | 'upsertReceipt'>, record: SessionRecord, cells: CellRecord[], root: string, place: Place | null) {
  let settle = () => {}, resolveReady = () => {};
  const endedPromise = new Promise<void>(r => { settle = r; });
  const readySettled = new Promise<void>(r => { resolveReady = r; });
  if (record.state !== 'starting') resolveReady();
  const current = cells.find(c => c.sessionId === record.sessionId && c.state === 'running') ?? null;
  const started = !place && record.program && !path.isAbsolute(record.program) ? path.resolve(root, record.program) : record.program ?? null;
  const live: Live = {
    started, root, ended: endedPromise, settle, readySettled, resolveReady, record, child: null,
    processExited: false, pendingRestore: null, place, remotePid: place ? record.pid : null,
    answers: '', early: '', order: Promise.resolve(), queue: [], current, stopping: false,
    printed: '', mark: 0, held: [], answered: 0, looking: null, lookups: Promise.resolve(), forks: null, forkGone: null,
  };
  const phase = this.dispatchPhases[record.sessionId];
  if (phase && phase.startedAt === record.startedAt && phase.pid === record.pid &&
      phase.language === record.language && phase.notebook === record.notebook) {
    live.startNotice = phase.startNotice;
    if (current && phase.awaiting === current.cellId) live.awaitingStart = current;
    if (current && phase.attempted === current.cellId) live.attempted = current.cellId;
  }
  // Only a host restart abandons queued work. A dropped transport keeps its in-process queue.
  for (const cell of cells) if (cell.sessionId === record.sessionId && cell.state === 'queued') {
    Object.assign(cell, { state: 'not-run', endedAt: cell.endedAt ?? now(), problem: 'Rho closed before this cell ran.' });
    this.upsertReceipt(cell);
  }
  return live;
}

export function blockReplay(this: Pick<KernelHostPorts, 'finish' | 'upsertReceipt'>, live: Live, problem: string) {
  live.blocked = problem;
  live.record.problem = problem;
  if (live.current) { live.current.problem = problem; this.upsertReceipt(live.current); }
  for (const cell of live.queue.splice(0)) {
    Object.assign(cell, { state: 'not-run', endedAt: now(), problem });
    this.upsertReceipt(cell);
    this.finish(cell);
  }
}

export function clearCurrent(this: unknown, live: Live) {
  live.current = null;
  live.pendingDispatch = undefined;
  live.awaitingStart = undefined;
  live.attempted = undefined;
  live.resultQueued = undefined;
  if (live.unconfirmed) live.record.problem = null;
  live.unconfirmed = false;
}

export function retiredCompletion(this: Pick<KernelHostPorts, 'retiredRuns'>, sessionId: string, cellId: string) {
  for (const run of this.retiredRuns.values()) {
    if (run.sessionId === sessionId && run.cellId === cellId && ended(run.state)) return true;
  }
  return false;
}

export async function acceptAttachment(this: AcceptAttachmentPorts, live: Live, hello: Attachment, fromSeq: number) {
  const { record, current } = live;
  const decision = recoverDispatch(record, current?.cellId, hello, fromSeq, id =>
    this.receipts.some(r => r.sessionId === record.sessionId && r.cellId === id && ended(r.state)) ||
    this.cells.some(c => c.sessionId === record.sessionId && c.cellId === id && ended(c.state)) ||
    this.retiredCompletion(record.sessionId, id));
  if (decision.state === 'blocked') {
    this.blockReplay(live, decision.problem);
    return decision.consume;
  }
  live.scopedSignals = hello.scopedSignals;
  live.replayTo = hello.throughSeq && hello.throughSeq > fromSeq ? hello.throughSeq : undefined;
  live.unconfirmed = decision.state === 'unconfirmed';
  record.problem = live.unconfirmed ? 'The older supervisor cannot confirm dispatch. Wait for the original result or stop the session.' : null;
  if (decision.state === 'not-received' && current) {
    Object.assign(current, { state: 'unknown', endedAt: now(), problem: 'The supervisor did not confirm dispatch. The cell was not repeated.' });
    this.clearCurrent(live);
    record.state = 'idle';
    this.upsertReceipt(current);
    await this.save();
    this.finish(current);
  } else if (current) record.state = 'busy';
  else if (record.state === 'busy') record.state = 'idle';
  return true;
}

export async function reattachSupervised(this: ReattachSupervisedPorts, record: SessionRecord, cells: CellRecord[], root: string, lease: LeaseFile, leaseFile: string, fromSeq: number): Promise<{ ok: boolean; changed: boolean }> {
  const connected = await this.connectSupervisor(lease, fromSeq, 1500);
  if (!connected) return { ok: false, changed: false };
  const live = this.recoveredSession(record, cells, root, null);
  live.supervised = { socket: connected.socket, leaseFile, socketPath: lease.socketPath, supervisorPid: lease.supervisorPid, seq: fromSeq };
  this.live.set(slot(record.language, record.notebook), live);
  if (!await this.acceptAttachment(live, connected, fromSeq)) {
    connected.socket.destroy();
    live.supervised = undefined;
    this.live.delete(slot(record.language, record.notebook));
    this.unresolved.add(record.sessionId);
    return { ok: true, changed: true };
  }
  if (process.platform !== 'win32' && record.language === 'r' && this.limits.inspectForkShare > 0) {
    live.forks = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-kernel-forks-')).catch(() => null);
  }
  record.pid = connected.pid ?? record.pid;
  this.notifyProcess({
    action: 'register', sessionId: record.sessionId, language: record.language,
    ...(record.notebook ? { notebook: record.notebook } : {}),
    root, pid: record.pid, supervisorPid: lease.supervisorPid,
    leaseFile, socketPath: lease.socketPath, startedAt: lease.startedAt, detached: false,
  });
  this.wireSupervisorStreams(live, connected.socket, record.program ?? (record.language === 'r' ? 'Rscript' : 'python3'));
  for (const chunk of connected.initialLines) connected.socket.emit('data', chunk);
  connected.socket.resume();
  await live.order;
  return { ok: true, changed: true };
}

export function wireRemoteShimChild(this: WireRemoteShimChildPorts, live: Live, child: ChildProcess, programName: string, preloadedLines: string[] = [], alreadyAttached = false) {
  const raw = (kind: 'stdout' | 'stderr') => (text: string) => {
    if (!text) return;
    if (live.current) { this.append(live.current, kind, text); this.soon(); }
    else if (live.record.version === null && live.early.length < 2048) live.early += text;
  };
  const feedAnswers = (chunk: string) => this.feedAnswers(live, chunk);
  const finishExit = (code: number | null) => {
    if (live.processExited) return;
    live.processExited = true;
    delete this.supervisorSeqs[live.record.sessionId];
    if (live.remoteShim) void fs.rm(live.remoteShim.leaseFile, { force: true }).catch(() => {});
    live.answered = Number.MAX_SAFE_INTEGER; this.marked(live, Number.MAX_SAFE_INTEGER);
    live.order = live.order.then(() => this.resume(live)).then(() => this.end(live, code));
  };

  const shimMarker = '\x1eRHO\x1e\n';
  let markerSeen = alreadyAttached || preloadedLines.length > 0;
  let directFallback = false;
  let buf = '';

  const handleFrameLine = (line: string) => {
    let ev: any;
    try { ev = JSON.parse(line); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    if (typeof ev.stream === 'string') {
      if (ev.stream !== 'attached' && !this.beginFrame(live, ev.seq)) return;
      if (ev.stream === 'attached') {
        live.scopedSignals = ev.scopedSignals === true;
        if (ev.sessionId && ev.sessionId !== live.record.sessionId) {
          this.blockReplay(live, 'The supervisor returned another session. Verify the connection.'); return;
        }
        if (!live.record.place?.slurm && Number.isInteger(ev.pid) && ev.pid > 1) {
          live.remotePid = ev.pid;
          live.record.pid = ev.pid;
        }
        if (live.remoteShim) live.remoteShim.detached = false;
        live.record.problem = null;
        this.changed();
      } else if (ev.stream === 'stdout') {
        this.printed(live, String(ev.data ?? ''), raw('stdout'));
      } else if (ev.stream === 'stderr') {
        raw('stderr')(String(ev.data ?? ''));
      } else if (ev.stream === 'answers') {
        feedAnswers(String(ev.data ?? ''));
      } else if (ev.stream === 'error') {
        live.record.problem = ev.data?.code === 'ENOENT'
          ? `${live.record.place?.slurm ? 'srun' : programName} was not found on ${live.place?.label ?? 'the server'}.`
          : String(ev.data?.message ?? 'Remote session error.');
      } else if (ev.stream === 'exit') {
        finishExit(ev.data?.code ?? null);
      }
      if (Number.isInteger(ev.seq) && ev.seq > 0) this.rememberFrame(live, ev.seq);
    } else if (typeof ev.kind === 'string') {
      // Remote host lacked python3 and fell back to direct exec Rscript/python3.
      directFallback = true;
      if (live.remoteShim) {
        void fs.rm(live.remoteShim.leaseFile, { force: true }).catch(() => {});
        live.remoteShim = undefined;
      }
      if (Number.isInteger(ev.seq) && ev.seq > live.mark) this.hold(live, ev.seq, ev);
      else this.take(live, ev);
    }
  };

  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    if (live.child !== child || live.detaching) return;
    if (directFallback) {
      feedAnswers(chunk);
      return;
    }
    buf += chunk;
    if (!markerSeen) {
      const at = buf.indexOf(shimMarker);
      if (at >= 0) {
        buf = buf.slice(at + shimMarker.length);
        markerSeen = true;
      } else {
        // Check if direct fallback emitted a raw ready JSON line before any marker.
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          const first = buf.slice(0, nl);
          try {
            const probe = JSON.parse(first);
            if (probe && typeof probe === 'object' && typeof probe.kind === 'string') {
              buf = buf.slice(nl + 1);
              handleFrameLine(first);
              if (directFallback && buf) { feedAnswers(buf); buf = ''; }
              return;
            }
          } catch { /* ignore login banner lines before marker */ }
          if (buf.length > 8192) buf = buf.slice(-4096);
        }
        return;
      }
    }
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line) handleFrameLine(line);
    }
  });

  for (const chunk of preloadedLines) child.stdout!.emit('data', chunk);
  child.stdout!.resume();
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => {
    if (live.child !== child || live.detaching) return;
    if (directFallback) {
      this.printed(live, chunk, raw('stdout'));
    } else if (live.record.version === null && live.early.length < 2048) {
      live.early += chunk;
    }
  });
  child.stdin!.on('error', () => {});
  child.on('error', error => {
    if (live.child !== child) return;
    live.record.problem = (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? `${this.transport(live.place!).program} was not found.`
      : error.message;
  });
  child.on('close', code => {
    if (live.child !== child) return;
    if (live.detaching) return;
    if (live.remoteShim && !live.stopping && !live.processExited && live.record.version !== null && code !== 91) {
      // SSH transport dropped while remote shim kept the runner alive: detach cleanly instead of killing state!
      live.child = null;
      live.remoteShim.detached = true;
      clearTimeout(live.slurmTimer);
      live.record.problem = `The connection to ${live.place!.label} was lost. The remote session stays alive there and will reconnect automatically.`;
      this.changed();
      return;
    }
    finishExit(code);
  });
}

export async function connectRemoteAttach(this: Pick<KernelHostPorts, 'transport'>, place: Place, shimPath: string, sessionId: string, fromSeq: number, root: string, timeoutMs = 15000): Promise<RemoteAttachment> {
  const child = await this.transport(place).spawn(place, remoteShimAttachCommand(place, shimPath, sessionId, fromSeq), root);
  return new Promise(resolve => {
    let done = false;
    let buf = '';
    let markerSeen = false;
    const shimMarker = '\x1eRHO\x1e\n';
    const finish = (res: RemoteAttachment) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout!.removeListener('data', onData);
      child.removeListener('close', onClose);
      child.removeListener('error', onErr);
      if (!res.ok) {
        try { child.stdin?.end(); child.kill('SIGTERM'); } catch {}
      }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, gone: false }), timeoutMs);
    const onClose = (code: number | null) => finish({ ok: false, gone: code === 91 });
    const onErr = () => finish({ ok: false, gone: false });
    const onData = (chunk: string) => {
      buf += chunk;
      if (!markerSeen) {
        const at = buf.indexOf(shimMarker);
        if (at < 0) return;
        buf = buf.slice(at + shimMarker.length);
        markerSeen = true;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const first = buf.slice(0, nl);
      const rest = buf.slice(nl + 1);
      let msg: any;
      try { msg = JSON.parse(first); } catch { finish({ ok: false, gone: false }); return; }
      if (msg?.stream !== 'attached') { finish({ ok: false, gone: false }); return; }
      child.stdout!.pause();
      finish({ ...msg, ok: true, child, pid: Number.isInteger(msg.pid) && msg.pid > 1 ? msg.pid : null,
        initialLines: rest ? [rest] : [] });
    };
    child.stdout!.setEncoding('utf8');
    child.stdin!.on('error', () => {});
    child.stdout!.on('data', onData);
    child.once('close', onClose);
    child.once('error', onErr);
  });
}

export async function reattachRemoteLive(this: ReattachRemoteLivePorts, live: Live): Promise<boolean> {
  const rs = live.remoteShim;
  if (!rs) return false;
  if (!rs.detached && live.child && live.child.exitCode === null && live.child.signalCode === null) return true;
  if (rs.reconnecting) return rs.reconnecting;
  const job = (async () => {
    const resumeAt = this.durableSeqs[rs.sessionId] ?? 0;
    const res = await this.connectRemoteAttach(rs.place, rs.shimPath, rs.sessionId, resumeAt, live.root, Math.min(15000, this.limits.remoteStartTimeoutMs));
    if (!res.ok) {
      if (res.gone && !live.processExited) {
        live.processExited = true;
        delete this.supervisorSeqs[live.record.sessionId];
        void fs.rm(rs.leaseFile, { force: true }).catch(() => {});
        live.answered = Number.MAX_SAFE_INTEGER; this.marked(live, Number.MAX_SAFE_INTEGER);
        live.order = live.order.then(() => this.resume(live)).then(() => this.end(live, 255));
      }
      return false;
    }
    await live.order;
    if (live.detaching || live.stopping || live.processExited || this.live.get(slot(live.record.language, live.record.notebook)) !== live ||
        !await this.acceptAttachment(live, res, rs.seq) || live.detaching || live.stopping || live.processExited) {
      res.child.stdin?.end(); res.child.kill(); return false;
    }
    live.child = res.child;
    rs.detached = false;
    if (res.pid && !live.record.place?.slurm) { live.remotePid = res.pid; live.record.pid = res.pid; }
    this.wireRemoteShimChild(live, res.child, live.record.language === 'r' ? 'Rscript' : 'python3', res.initialLines, true);
    await live.order;
    this.armSlurmSave(live);
    await this.save();
    this.options.onChange?.();
    await this.pump(live);
    return !live.blocked;
  })();
  rs.reconnecting = job;
  try { return await job; }
  finally { if (rs.reconnecting === job) rs.reconnecting = undefined; }
}

export async function reattachRemoteFromLease(this: ReattachRemoteFromLeasePorts, record: SessionRecord, cells: CellRecord[], root: string, place: Place, lease: RemoteLeaseFile, leaseFile: string, fromSeq: number): Promise<{ ok: boolean; changed: boolean; gone: boolean }> {
  const res = await this.connectRemoteAttach(place, lease.shimPath, lease.sessionId, fromSeq, root, 10000);
  if (!res.ok && res.gone) return { ok: false, changed: false, gone: true };
  const live = this.recoveredSession(record, cells, root, place);
  live.remoteShim = { sessionId: lease.sessionId, place, shimPath: lease.shimPath, leaseFile, seq: fromSeq, detached: true };
  this.live.set(slot(record.language, record.notebook), live);
  if (!res.ok) {
    record.problem = unverifiedRemote;
    return { ok: false, changed: true, gone: false };
  }
  if (!await this.acceptAttachment(live, res, fromSeq)) {
    res.child.stdin?.end(); res.child.kill();
    this.live.delete(slot(record.language, record.notebook));
    this.unresolved.add(record.sessionId);
    return { ok: true, changed: true, gone: false };
  }
  live.child = res.child;
  live.remoteShim.detached = false;
  if (res.pid && !record.place?.slurm) live.remotePid = record.pid = res.pid;
  this.wireRemoteShimChild(live, res.child, record.language === 'r' ? 'Rscript' : 'python3', res.initialLines, true);
  await live.order;
  this.armSlurmSave(live);
  return { ok: true, changed: true, gone: false };
}
