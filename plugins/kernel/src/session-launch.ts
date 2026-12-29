import path from 'node:path';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import type { KernelHostPorts } from './index.js';
import { selectRestore } from './checkpoints.js';
import type { Language, Live, SessionRecord, LeaseFile, RemoteLeaseFile } from './kernel-types.js';
import { slot, sessionName, languageNames, id, windowsEnvironment, runners, supervisorRunner, remoteShimRunner, answerPipe, newlines } from './runner-io.js';
import { requireThat, now, atomicJson, readJson, digest } from '@rho-workspace/plugin-contracts';
import { sessionSummarySnapshot } from './kernel-history.js';
import { windowsRscript } from './windows-rscript.js';
import { supervisorSocketPath } from './kernel-leases.js';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { remoteShimStartCommand, sessionCommand } from './places.js';
import { ownGroup } from './process-group.js';

type EnsurePorts = Pick<KernelHostPorts,
  | 'append' | 'cells' | 'changed' | 'checkpoints'
  | 'connectSupervisor' | 'end' | 'hold' | 'leases' | 'limits'
  | 'live' | 'marked' | 'notifyProcess' | 'options' | 'placeOf'
  | 'placeState' | 'printed' | 'program' | 'programs' | 'reattachRemoteLive'
  | 'receipts' | 'remoteLeases' | 'remoteRunner' | 'resume' | 'root'
  | 'sessions' | 'signal' | 'soon' | 'stopSupervisor' | 'stopping'
  | 'take' | 'transport' | 'unresolved' | 'wireRemoteShimChild' | 'wireSupervisorStreams'
>;

// The notebook's live session of the language, started for this caller when there is none: where
// the cell names, else where the project runs that language (this machine unless chosen). A cell
// that names another place than where the live session runs is refused; its values stay there.
export async function ensure(this: EnsurePorts, language: Language, by: string, placeId?: string, interpreter?: string, notebook?: string, restore?: boolean, expectedPlaceAt?: string) {
  const running = this.live.get(slot(language, notebook)), name = language === 'r' ? 'R' : 'Python', which = sessionName(language, notebook);
  const where = (live: Live) => live.place ? `on ${live.place.label}` : 'on this machine';
  requireThat(!interpreter || !placeId || placeId === 'local', 'invalid', 'An interpreter names a program in the project on this machine; a session on a server runs that server\'s.');
  // Under the same exclusive lock as place changes, after duplicate receipt lookup.
  // A saved place can be edited while an older session at that ID is still alive.
  if (expectedPlaceAt !== undefined) {
    requireThat(placeId && placeId !== 'local', 'invalid', 'A server revision requires a server location.');
    const current = await this.placeOf(placeId);
    const active = running?.place;
    requireThat(current.at === expectedPlaceAt && (!active || active.placeId !== placeId ||
      (active.via === current.via && active.destination === current.destination && active.folder === current.folder)),
      'conflict', 'This server location changed. Reopen the file and check the session before running.');
  }
  const named = interpreter ? await this.program(interpreter) : null;
  const unresolved = this.sessions?.find(s => this.unresolved.has(s.sessionId) && slot(s.language, s.notebook) === slot(language, notebook));
  requireThat(!unresolved, 'unavailable', unresolved?.problem ?? 'Verify the original session before continuing.');
  if (running && !running.stopping) {
    requireThat(!running.blocked && !running.unconfirmed, 'unavailable', running.record.problem ?? 'Verify the original session before continuing.');
    requireThat(!placeId || placeId === (running.place?.placeId ?? 'local'), 'conflict', `The ${which} runs ${where(running)}. Run the cell there, or stop that session first; its values stay until then.`, { place: running.place?.placeId ?? 'local' });
    if (running.place && !running.record.place?.slurm) {
      const current = await this.placeOf(running.place.placeId);
      requireThat(!current.slurm && !current.check?.hasSlurm, 'conflict',
        'This session is on the login host without a Slurm allocation. No code ran. Stop it in Sessions, then start a Slurm session.');
    }
    if (running.remoteShim?.detached) {
      const reconnected = await this.reattachRemoteLive(running);
      if (reconnected) return running;
      // If remote session genuinely exited, `reattachRemoteLive` ended and removed it; fall through to start a new session.
      if (this.live.get(slot(language, notebook)) === running) {
        requireThat(false, 'unavailable', `Could not reconnect to ${running.place?.label ?? 'the remote server'}. Check your network/SSH connection and try again.`);
      }
    } else if (!named || !running.place && running.started === named) return running;
    // A session in which only this caller ran cells, none of them now, is its own to start
    // again with the program it names. Once anyone else ran a cell there, the values are shared
    // and only the person stops it.
    if (this.live.get(slot(language, notebook)) === running) {
      const own = !running.place && !running.current && !running.queue.length && this.cells.filter(c => c.sessionId === running.record.sessionId).every(c => c.by === by);
      requireThat(own, 'conflict', `The ${which} runs ${running.record.program ?? 'another program'}${running.current || running.queue.length ? ' and has a cell running' : ', and others ran cells in it'}. Ask the person to stop it in Sessions, then run this cell again to start one with ${interpreter}; its values stay until then.`, { program: running.started ?? running.record.program ?? null });
      await this.stopping(this.sessions!, running.record.sessionId, by, { save: true });
      await running.ended;
    }
  }
  requireThat(!this.live.get(slot(language, notebook)), 'conflict', 'The session is stopping. Run the cell again when it has ended.');
  const open = [...this.live.values()];
  requireThat(open.length < this.limits.maxSessions, 'limit', `At most ${this.limits.maxSessions} sessions run at once in this project, and ${open.length} do: ${open.map(l => languageNames[l.record.language] + (l.record.notebook ? ' of notebook ' + l.record.notebook : ' of the project\'s notebook')).join(', ')}. Stop one in Sessions, then run again.`, { limit: 'maxSessions', maximum: this.limits.maxSessions });
  const chosen = placeId ?? (await this.placeState()).use[language] ?? 'local';
  const place = chosen === 'local' ? null : (await this.placeState()).places.find(p => p.placeId === chosen) ?? null;
  requireThat(chosen === 'local' || place, 'not_found', `No place is named ${chosen}. Read kernel.places for the places there are.`);
  requireThat(!place?.check?.hasSlurm || place.slurm, 'condition', 'Slurm detected. Choose a compute partition in Servers → Edit before starting a session.');
  const pendingRestore = selectRestore(this.checkpoints, language, notebook, chosen, !!placeId, restore);
  const record: SessionRecord = { sessionId: id('s-'), language, state: 'starting', version: null, pid: null, startedAt: now(), startedBy: by, endedAt: null, ending: null, stop: null, problem: null, variables: [], variablesOmitted: 0, variablesAt: null, cells: 0,
    place: place ? { placeId: place.placeId, label: place.label, destination: place.destination, folder: place.folder, ...(place.slurm ? { slurm: place.slurm } : {}) } : null, host: null, ...(notebook ? { notebook } : {}) };
  this.sessions!.push(record);
  const old = this.sessions!.filter(s => s.state === 'ended');
  if (old.length > this.limits.maxEndedSessions) {
    const evictedSession = old[0]!;
    const snap = sessionSummarySnapshot(evictedSession);
    for (const r of this.receipts) if (r.sessionId === evictedSession.sessionId) r.session = snap;
    this.sessions!.splice(this.sessions!.indexOf(evictedSession), 1);
  }
  const windows = !place && process.platform === 'win32';
  // A program the cell named, else the one the project named last while it is still there.
  requireThat(!named || !place, 'invalid', `${name} runs on ${place?.label} in this project; an interpreter names a program in the project on this machine.`);
  const kept = !named && !place && this.programs[language] ? await this.program(this.programs[language]!).catch(() => null) : null;
  if (named) this.programs[language] = path.relative(await fs.realpath(this.root), named);
  else if (!kept && this.programs[language]) delete this.programs[language];
  const selected = named ?? kept;
  const program = place ? 'ssh' : selected ?? (language === 'r'
    ? await windowsRscript(this.options.rscript ?? 'Rscript')
    : this.options.python ?? (windows ? 'python' : 'python3'));
  const root = await fs.realpath(this.root);
  let settle = () => {}, resolveReady = () => {};
  const ended = new Promise<void>(resolve => { settle = resolve; });
  const readySettled = new Promise<void>(resolve => { resolveReady = resolve; });
  const forks = !place && !windows && language === 'r' && this.limits.inspectForkShare > 0 ? await fs.mkdtemp(path.join(os.tmpdir(), 'rho-kernel-forks-')).catch(() => null) : null;
  const childEnv = { ...(windows ? windowsEnvironment(process.env) : process.env), MPLBACKEND: 'Agg', PYTHONUNBUFFERED: '1', ...(this.options.extensions?.[language]?.length ? { RHO_KERNEL_EXTENSIONS: this.options.extensions[language]!.join(path.delimiter) } : {}) };

  if (!place && this.options.keepSessions) {
    const leasesDir = await this.leases();
    const leaseFile = path.join(leasesDir, `${record.sessionId}.json`);
    const socketPath = supervisorSocketPath();
    const token = randomBytes(24).toString('hex');
    const cfgFile = path.join(leasesDir, `${record.sessionId}.cfg.json`);
    await atomicJson(cfgFile, {
      sessionId: record.sessionId, token, socketPath, leaseFile, program, args: [runners[language], root], cwd: root, env: childEnv,
      windowsR: windows && language === 'r', language, ...(notebook ? { notebook } : {}), projectRoot: root,
      ...(this.options.ownerStateDir ? { ownerStateDir: this.options.ownerStateDir } : {}),
      ...(this.options.ephemeralOwnerState ? { ephemeralOwnerState: true } : {}),
      idleDetachMs: this.limits.idleDetachMs, stopGraceMs: this.limits.stopGraceMs,
    });
    const sup = spawn(process.execPath, [supervisorRunner, cfgFile], { cwd: root, detached: true, windowsHide: true, stdio: 'ignore' });
    sup.unref();
    let lease: LeaseFile | null = null;
    for (let i = 0; i < 200 && !lease; i++) {
      lease = await readJson<LeaseFile | null>(leaseFile, null);
      if (!lease) await new Promise(r => setTimeout(r, 20));
    }
    const connected = lease ? await this.connectSupervisor(lease, 0, 3000) : null;
    const live: Live = { started: selected, root, ended, settle, readySettled, resolveReady, record, child: null, ...(connected && lease ? { supervised: { socket: connected.socket, leaseFile, socketPath: lease.socketPath, supervisorPid: lease.supervisorPid, seq: 0 } } : {}), processExited: !connected, pendingRestore, place: null, remotePid: null, answers: '', early: '', order: Promise.resolve(), queue: [], current: null, stopping: false, printed: '', mark: 0, held: [], answered: 0, looking: null, lookups: Promise.resolve(), forks, forkGone: null };
    this.live.set(slot(language, notebook), live);
    if (!connected) {
      await fs.rm(cfgFile, { force: true }).catch(() => {});
      await fs.rm(leaseFile, { force: true }).catch(() => {});
      record.problem = 'The local session wrapper did not start.';
      resolveReady();
      this.end(live, 1);
      return live;
    }
    record.pid = connected.pid ?? lease!.pid ?? null;
    this.notifyProcess({
      action: 'register', sessionId: record.sessionId, language,
      ...(notebook ? { notebook } : {}),
      root, pid: record.pid, supervisorPid: lease!.supervisorPid,
      leaseFile, socketPath: lease!.socketPath, startedAt: lease!.startedAt, detached: false,
    });
    live.timer = setTimeout(() => { if (record.state === 'starting') { record.problem = `The session did not start within ${Math.round(this.limits.startTimeoutMs / 1000)} s.`; this.stopSupervisor(live); this.signal(live, 'SIGKILL'); } }, this.limits.startTimeoutMs);
    this.wireSupervisorStreams(live, connected.socket, program);
    for (const chunk of connected.initialLines) connected.socket.emit('data', chunk);
    connected.socket.resume();
    this.changed();
    return live;
  }

  // On a server with keepSessions enabled, launch under the zero-Node POSIX Python 3 stdlib shim
  // so SSH disconnects / laptop sleep never kill the remote R/Python process or lose its memory.
  if (place && (this.options.keepSessions || place.slurm)) {
    const source = await this.remoteRunner(language);
    const shimSource = await fs.readFile(remoteShimRunner);
    const runner = `.cache/rho/kernel/runner-${digest(source).slice(0, 16)}${language === 'r' ? '.R' : '.py'}`;
    const shimPath = `.cache/rho/remote-sessions/shim-${digest(shimSource).slice(0, 16)}.py`;
    const remoteLeasesDir = await this.remoteLeases();
    const leaseFile = path.join(remoteLeasesDir, `${record.sessionId}.json`);
    const remoteProgram = language === 'r' ? 'Rscript' : 'python3';
    const child = await this.transport(place).spawn(
      place,
      remoteShimStartCommand(place, remoteProgram, runner, source.length, shimPath, shimSource.length, record.sessionId, Math.round(this.limits.idleDetachMs / 1000)),
      root,
    );
    const live: Live = {
      started: selected, root, ended, settle, readySettled, resolveReady, record, child,
      remoteShim: { sessionId: record.sessionId, place, shimPath, leaseFile, seq: 0, detached: false },
      processExited: false, pendingRestore, place, remotePid: null, answers: '', early: '', order: Promise.resolve(),
      queue: [], current: null, stopping: false, printed: '', mark: 0, held: [], answered: 0, looking: null,
      lookups: Promise.resolve(), forks: null, forkGone: null,
    };
    this.live.set(slot(language, notebook), live);
    record.pid = null;
    await atomicJson(leaseFile, {
      sessionId: record.sessionId,
      placeId: place.placeId,
      language,
      ...(notebook ? { notebook } : {}),
      shimPath,
      startedAt: record.startedAt,
    } satisfies RemoteLeaseFile);
    live.timer = setTimeout(() => {
      if (record.state === 'starting') {
        record.problem = `${place.slurm ? 'The Slurm session' : 'The session'} did not start within ${Math.round(this.limits.remoteStartTimeoutMs / 1000)} s.`;
        this.stopSupervisor(live);
        this.signal(live, 'SIGKILL');
      }
    }, this.limits.remoteStartTimeoutMs);
    this.wireRemoteShimChild(live, child, remoteProgram);
    child.stdin!.write(Buffer.concat([source, shimSource]));
    this.changed();
    return live;
  }

  // On a server the runner is sent first on the session's own input, named by its digest, so
  // the session needs nothing installed there but R or Python.
  const source = place ? await this.remoteRunner(language) : null;
  const runner = source && `.cache/rho/kernel/runner-${digest(source).slice(0, 16)}${language === 'r' ? '.R' : '.py'}`;
  const pipe = windows && language === 'r' ? await answerPipe() : null;
  const child = place ? await this.transport(place).spawn(place, sessionCommand(place, language === 'r' ? 'Rscript' : 'python3', runner!, source!.length, record.sessionId), root)
    : spawn(program, [runners[language], root], { cwd: root, ...ownGroup, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: { ...childEnv, ...(pipe ? { RHO_KERNEL_ANSWERS: pipe.name } : {}) } });
  const live: Live = { started: selected, root, ended, settle, readySettled, resolveReady, record, child, processExited: false, pendingRestore, place, remotePid: null, answers: '', early: '', order: Promise.resolve(), queue: [], current: null, stopping: false, printed: '', mark: 0, held: [], answered: 0, looking: null, lookups: Promise.resolve(), forks, forkGone: null, pipe: pipe?.server };
  this.live.set(slot(language, notebook), live);
  record.pid = place ? null : child.pid ?? null;
  const startMs = place ? this.limits.remoteStartTimeoutMs : this.limits.startTimeoutMs;
  live.timer = setTimeout(() => { if (record.state === 'starting') { record.problem = `The session did not start within ${Math.round(startMs / 1000)} s.`; this.signal(live, 'SIGKILL'); } }, startMs);
  const listen = (answers: NodeJS.ReadableStream) => {
    answers.setEncoding('utf8');
    answers.on('data', (chunk: string) => {
      live.answers += chunk;
      for (let at = live.answers.indexOf('\n'); at >= 0; at = live.answers.indexOf('\n')) {
        const line = live.answers.slice(0, at); live.answers = live.answers.slice(at + 1);
        // Answers are taken in the order they came: a cell ends only after its plots are kept.
        // What a server's login shell printed first is not an answer.
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!msg || typeof msg !== 'object') continue;
        // An answer that follows printed text waits for its mark, so it lands after that text.
        if (Number.isInteger(msg?.seq) && msg.seq > live.mark) this.hold(live, msg.seq, msg);
        else this.take(live, msg);
      }
    });
  };
  // ssh carries two streams: the answers come on its standard output and what the session
  // prints on its standard error, standard output and error together.
  const printed = (place ? child.stderr : child.stdout) as NodeJS.ReadableStream;
  if (pipe) void pipe.connected.then(socket => { live.answering = socket; live.answersClosed = new Promise(resolve => socket.once('close', () => resolve())); listen(socket); });
  else listen((place ? child.stdout : child.stdio[3]) as NodeJS.ReadableStream);
  // What the session's process writes itself, past the code's own output (a program it ran,
  // a library's C code), belongs to the cell running then.
  // Before the session is ready, what it writes says why it could not start.
  const raw = (kind: 'stdout' | 'stderr') => (text: string) => {
    if (!text) return;
    if (live.current) { this.append(live.current, kind, text); this.soon(); }
    else if (record.version === null && live.early.length < 2048) live.early += text;
  };
  const out = windows ? newlines() : (text: string) => text, err = windows ? newlines() : (text: string) => text;
  printed.setEncoding('utf8'); printed.on('data', (chunk: string) => this.printed(live, out(chunk), raw('stdout')));
  printed.on('end', () => { const rest = out('', true); if (rest) this.printed(live, rest, raw('stdout')); });
  if (!place) { child.stderr!.setEncoding('utf8'); child.stderr!.on('data', (chunk: string) => raw('stderr')(err(chunk))); child.stderr!.on('end', () => raw('stderr')(err('', true))); }
  child.stdin!.on('error', () => {});
  if (source) child.stdin!.write(source);
  child.on('error', error => {
    record.problem = (error as NodeJS.ErrnoException).code === 'ENOENT' ? `${place ? this.transport(place).program : program} was not found. Install ${place ? place.via === 'ssh' ? 'OpenSSH' : 'Hoploom' : language === 'r' ? 'R' : 'Python'}, or name the program where the application is started.` : error.message;
  });
  // All it printed has been read by now, and on a pipe of its own once that has closed too;
  // answers still waiting go first.
  child.on('close', code => {
    live.processExited = true;
    live.pipe?.close();
    void (live.answersClosed ?? Promise.resolve()).then(() => { live.answered = Number.MAX_SAFE_INTEGER; this.marked(live, Number.MAX_SAFE_INTEGER); live.order = live.order.then(() => this.resume(live)).then(() => this.end(live, code)); });
  });
  this.changed();
  return live;
}
