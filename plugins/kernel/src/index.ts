import { KernelStateFile, exportInlineKernelState, readProjectState, upgradeProblem } from './output-store.js';
export { exportInlineKernelState };
export { KernelRecordIndex } from './record-index.js';
import type { ProjectRecords } from '@rho-workspace/plugin-contracts';
import { recoverDispatch, replayGap, type Attachment, type DispatchPhase } from './recovery.js';
import { transferDocument, type ServerFolder, type ServerWrite } from './remote-document.js';
import { slurmTiming } from './slurm-time.js';
import { sampleResources } from './session-resources.js';
import { FileConnection } from './file-connection.js';
import { windowsRscript } from './windows-rscript.js';
import { readFileSync } from 'node:fs';
import { parseSkillFile } from '@rho-workspace/plugin-contracts';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { atomicBytes, atomicJson, canonical, confined, digest, now, readJson, requireThat, stateDirectory, timelineLabel, type TimelineEvent } from '@rho-workspace/plugin-contracts';
import { ownGroup, signalGroup, type GroupSignal } from './process-group.js';
import { checkCommand, copyCommand, listCommand, readCheck, readCopy, readList, remoteShimAttachCommand, remoteShimStartCommand, remoteShimStopCommand, sessionCommand, signalCommand, Ssh, type Copy, type Place, type PlaceCheck, type Transport } from './places.js';
import { checkpointDirectory, copyCheckpoint } from './checkpoint-store.js';
import { Hoploom } from './servers.js';
import { operationContracts } from './operations.js';
import { operationPresentation, presentation, viewPresentations } from './presentation.js';
import type { cellStates, languages, sessionStates, slurmSaveStates } from './contract.js';
import { completionTypes, notebookPattern } from './contract.js';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));

export type Language = typeof languages[number];
export interface Variable { name: string; type: string; size: string; bytes: number; summary: string }
export interface SkippedVariable extends Variable {
  reason: 'exceeds-budget' | 'external-handle' | 'unserializable';
  problem: string;
}
export interface RestoredFrom {
  checkpointId: string;
  sessionId: string;
  afterCellId: string | null;
  afterCellNumber: number;
  restoredAt: string;
  count: number;
  skippedCount: number;
  missingPackages?: string[];
}
export interface CheckpointRecord {
  forkedFrom?: { notebook: string | null; checkpointId?: string };
  via?: Place['via'];
  checkpointId: string;
  sessionId: string;
  language: Language;
  notebook?: string;
  place: SessionPlace | null;
  createdAt: string;
  by: string;
  purpose: string | null;
  changeId: string | null;
  autoRestore: boolean;
  afterCellId: string | null;
  afterCellNumber: number;
  bytes: number;
  packages: string[];
  variables: Variable[];
  variablesOmitted: number;
  skipped: SkippedVariable[];
}
export interface SessionRecord {
  sessionId: string; language: Language; state: typeof sessionStates[number]; version: string | null; pid: number | null;
  startedAt: string; startedBy: string; endedAt: string | null;
  ending: 'stopped' | 'exited' | 'disconnected' | 'rho-closed' | 'not-started' | null; stop: Asked | null; problem: string | null;
  variables: Variable[]; variablesOmitted: number; variablesAt: string | null; cells: number;
  // Where it ran, as the place was named when it started (null: this machine), and the machine's
  // own name as the session reported it. Sessions recorded before have neither.
  place?: SessionPlace | null; host?: string | null; jobId?: string; loginHost?: string;
  slurmTime?: ReturnType<typeof slurmTiming> & { status: typeof slurmSaveStates[number] };
  // The program the session ran, as the session reported it (a Python's sys.executable, so a
  // virtual environment's own python), relative to the project when it is in it. Sessions
  // recorded before have none.
  program?: string | null;
  // The notebook whose session it is, by that notebook's identity; none for the project's own
  // notebook and every session recorded before notebooks had sessions of their own.
  notebook?: string;
  // The checkpoint saved from this session, and the checkpoint this session restored on start.
  checkpointId?: string | null;
  restoredFrom?: RestoredFrom | null;
}
export interface SessionPlace { slurm?: Place['slurm']; placeId: string; label: string; destination: string; folder: string }
export type { Copy, Place, PlaceCheck, RemoteEntry } from './places.js';
export type { Server, Servers, ServerSkill } from './servers.js';
export interface Places { places: Place[]; use: Record<Language, string>; copies: Copy[] }
export interface Asked { by: string; at: string }
// A plot an extension described (a ggplot drawn in R, with its marks bound to their rows) names
// what it drew; its record is kept beside the picture. figureProblem says why one was not kept.
export interface FigureSummary { describer: string; kind?: string; title?: string; layers: number; marks: number; bound: number; geoms: string[]; notes?: string[] }
export type Output = { kind: 'stdout' | 'stderr' | 'warning' | 'error'; text: string } | { kind: 'plot'; plot: number; width: number; height: number; figure?: FigureSummary; figureProblem?: string };
// A page the cell saved to a project file (ggsave) that an extension described. It names the file as
// the cell left it, its bytes and their SHA-256, so a figure follows those bytes, not the path:
// once the file is written again it is a picture until something saves it as a figure again.
export interface SavedFigure { number: number; page?: number; pages?: number; path: string; bytes: number; sha256: string; figure?: FigureSummary; figureProblem?: string }
export interface CellRecord {
  cellId: string; changeId: string; by: string; sessionId: string; language: Language; code: string; purpose: string | null;
  // Relative I/O belongs to this place and session, even after session eviction.
  placeId?: string;
  // The notebook it was run in; none for the project's own notebook.
  notebook?: string;
  queuedAt: string; startedAt: string | null; endedAt: string | null; state: typeof cellStates[number]; number: number;
  outputs: Output[]; bytes: number; kept: number; cut: boolean; interrupt: Asked | null; problem: string | null;
  defined?: string[]; removed?: string[];
  // The session's values the code read, the project files its strings name, and those runtime I/O observed.
  used?: string[]; files?: Array<{ path: string; how: 'read' | 'wrote' }>;
  observedFiles?: Array<{ path: string; how: 'read' | 'wrote' }>;
  // The program and version that ran it, kept with the cell because a cell outlasts its session's
  // record. Cells recorded before have neither.
  program?: string | null; version?: string | null;
  saved?: SavedFigure[];
  // The earlier cell it was run in place of.
  replaces?: string;
}
export interface KernelRunReceipt {
  by: string;
  changeId: string;
  requestDigest: string;
  cellId: string;
  sessionId: string;
  language: Language;
  notebook?: string;
  replaces?: string;
  purpose: string | null;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  state: typeof cellStates[number];
  number: number;
  bytes: number;
  interrupt: Asked | null;
  problem: string | null;
  program?: string | null;
  version?: string | null;
  session?: SessionRecord;
}
export type Completion = { label: string; type: typeof completionTypes[number] };
export type InspectInput = { language: Language; notebook?: string; name: string; path?: number[]; offset?: number; limit?: number; sort?: { column: number; descending: boolean }; picture?: boolean; snapshot?: boolean };
// The protected resources are this machine's processes and memory, and the project's state
// folder. Each notebook has at most one session per language, and at most maxSessions sessions
// run at once in a project: a cell or start that would begin another is refused, naming the live
// ones, until one is stopped. At most maxQueued cells wait in each session. A
// cell keeps its first maxOutputBytes of output (the rest is counted) and at most maxPlots
// plots of at most maxPlotBytes each, each with a figure record of at most maxFigureBytes; at
// most maxCells cells are kept, the oldest going first with their plots. The session lists at
// most maxVariables variables. A run waits at most maxWaitMs for its cell. What a session's own
// code allocates is not bounded here.
// Reading a value shows at most inspectColumns columns, a page of at most 200 rows, elements or
// parts (inspectRows unless asked), cells of inspectCellChars characters and a printed form of
// inspectTextBytes; a table sorts only up to inspectSortRows rows. A reading that takes longer
// than inspectTimeoutMs is interrupted, and the session waits for it no longer than
// inspectGiveUpMs more before the caller is told. A reading asked for the picture of what an R
// value draws when it is printed keeps a PNG of at most inspectPictureBytes; a larger one is
// left out with the reason, and the rest of the reading stays.
// While a cell runs, a local R session on Unix answers readings from a fork of itself made when
// the cell started. The fork shares the session's memory until either of them changes a page,
// so the cell may come to hold a second time what it changes of what the session held: a
// session whose values take more than inspectForkShare of this machine's memory, by R's own
// count, is not forked (0: none ever is), and a reading then answers busy until the cell ends,
// as it does for every other session. A fork that has not said within inspectForkStartMs
// whether it is there is not waited for.
// A cell names at most this many project files it read or wrote.
export const lineageLimits = { files: 32 };
// Places: at most maxPlaces are named. A session on a server that is not ready within
// remoteStartTimeoutMs is ended; checking a place, listing a folder there and sending a signal
// end after their times. A listing names at most remoteEntries entries from at most
// remoteListBytes; a file larger than remoteCopyBytes is not copied, and a copy ends after
// remoteCopyTimeoutMs. The newest maxCopies copies are recorded. Reading Hoploom's registry ends
// after serverctlReadMs; a session through Hoploom lasts at most serverctlSessionS, Hoploom's
// own limit for a command, after which Hoploom ends it; a server's skill is read up to
// serverSkillBytes.
// After maxReceipts detailed replies, keep compact identities in the project's
// kernel state. At maxRetiredRequests refuse new work rather than forget a retry.
// Flush large closed outputs together. Until the count or 4 MiB is
// reached they remain inline and durable under the same output/cell limits.
// Bound repeated inline output in the three durable snapshots per cell.
// Shorter batches cut write volume on Linux. More frequent page syncs
// raise tail latency on macOS. Retain the existing Windows default.
const outputBatchCells: number = process.platform === 'linux' ? 8 : process.platform === 'darwin' ? 16 : 32;
export const kernelLimits = { outputBatchCells, maxHistoryEvents: 16, maxCells: 500, maxReceipts: 4096, maxRetiredRequests: 65536, maxCheckpointRequests: 65536, maxSessions: 8, maxQueued: 16, maxCodeBytes: 65536, maxOutputBytes: 256 * 1024, maxPlots: 8, maxPlotBytes: 4 * 1024 * 1024, maxFigureBytes: 16 * 1024 * 1024, maxVariables: 200, maxWaitMs: 600000, startTimeoutMs: 30000, stopGraceMs: 3000, maxEndedSessions: 20,
  // Completing a line: a line of at most completeLineChars is asked of the session, which gives
  // at most completeItems names and counts the rest; one that has not answered within
  // completeTimeoutMs is interrupted and the answer is timeout.
  completeItems: 200, completeTimeoutMs: 2000, completeLineChars: 4096,
  // Per live session, evict the oldest inspected pages first. Plot previews reuse existing PNGs.
  inspectSnapshotBytes: 4 * 1024 * 1024, inspectRows: 50, inspectColumns: 50, inspectChildren: 200, inspectCellChars: 120, inspectTextBytes: 16 * 1024, inspectSortRows: 1000000, inspectTimeoutMs: 10000, inspectGiveUpMs: 5000, inspectForkShare: 0.25, inspectForkStartMs: 2000, inspectPictureBytes: 1024 * 1024, maxInspectedFigures: 24,
  maxPlaces: 16, remoteStartTimeoutMs: 90000, remoteCheckTimeoutMs: 60000, remoteListTimeoutMs: 30000, remoteSignalTimeoutMs: 15000, remoteEntries: 500, remoteListBytes: 1024 * 1024, remoteCopyBytes: 64 * 1024 * 1024, remoteCopyTimeoutMs: 600000, maxCopies: 500,
  // End a slow or oversized resource check without touching the runner.
  remoteResourceTimeoutMs: 18000, remoteResourceBytes: 16384,
  // Close unused file connections and refuse extra reads beyond the per-place queue.
  remoteBrowseIdleMs: 300000, remoteBrowseQueue: 16,
  serverctlReadMs: 15000, serverctlSessionS: 7 * 24 * 3600, serverSkillBytes: 256 * 1024,
  // Checkpoints and resident local supervision: automatic checkpoints on stop stay within
  // checkpointAutoBytes (and checkpointAutoObjectBytes per value) and checkpointAutoTimeoutMs so
  // stopping never stalls on a multi-gigabyte matrix; explicit kernel.checkpoint calls allow up to
  // checkpointManualBytes and checkpointManualTimeoutMs. Protected resource for detached local
  // supervisors: host processes, memory and local sockets; detached supervisors without an attached
  // host end after idleDetachMs (default 24 hours, configurable via limits) and clean up their
  // lease and socket files.
  // Reserve time for an idle checkpoint ahead of Slurm expiry, capped at half the allocation.
  slurmCheckpointLeadMs: 120000,
  checkpointAutoBytes: 512 * 1024 * 1024, checkpointAutoObjectBytes: 256 * 1024 * 1024, checkpointManualBytes: 4 * 1024 * 1024 * 1024, checkpointManualObjectBytes: 2 * 1024 * 1024 * 1024,
  checkpointAutoTimeoutMs: 10000, checkpointManualTimeoutMs: 60000, checkpointRestoreTimeoutMs: 30000, idleDetachMs: 24 * 3600 * 1000 };
export type KernelLimits = typeof kernelLimits;

interface LeaseFile {
  sessionId: string;
  supervisorPid: number;
  pid: number | null;
  socketPath: string;
  token: string;
  startedAt: string;
  language?: Language;
  notebook?: string;
  projectRoot?: string;
  ownerStateDir?: string;
  ephemeralOwnerState?: boolean;
  detachedAt?: string | null;
}

interface RemoteLeaseFile {
  sessionId: string;
  placeId: string;
  language: Language;
  notebook?: string;
  shimPath: string;
  startedAt: string;
}

export interface KernelLeaseSummary {
  sessionId: string;
  supervisorPid: number;
  pid: number | null;
  socketPath: string;
  startedAt: string;
  leaseFile: string;
  projectRoot: string;
  language?: Language;
  notebook?: string;
  ownerStateDir?: string;
  ephemeralOwnerState?: boolean;
  detachedAt?: string | null;
  supervisorAlive: boolean;
  runnerAlive: boolean;
}

export interface KernelProcessEvent {
  action: 'register' | 'unregister';
  sessionId: string;
  language: Language;
  notebook?: string;
  root: string;
  pid: number | null;
  supervisorPid?: number;
  leaseFile?: string;
  socketPath?: string;
  startedAt: string;
  detached?: boolean;
}

type LocalAttachment = Attachment & { socket: net.Socket; initialLines: string[] };
type RemoteAttachment = Attachment & { ok: true; child: ChildProcess; initialLines: string[] } | { ok: false; gone: boolean };
interface Frame { seq: number; last?: unknown; complete?: boolean }
interface Live {
  frame?: Frame;
  replayTo?: number;
  blocked?: string;
  unconfirmed?: boolean;
  scopedSignals?: boolean;
  attempted?: string;
  signalling?: Promise<unknown>;
  resultQueued?: string;
  pendingDispatch?: CellRecord;
  startNotice?: boolean;
  awaitingStart?: CellRecord;
  // The program a local session was started with when the project named one (null: the default),
  // and the project folder it runs in.
  started: string | null; root: string;
  // Settled once the session has ended and left the live sessions, and once ready/restore settles.
  ended: Promise<void>; settle: () => void;
  readySettled: Promise<void>; resolveReady: () => void;
  // A session on a server runs under ssh: its process there has the id it reported. A supervised
  // local session runs under supervisor.mjs and reaches this host over a private local socket.
  record: SessionRecord; child: ChildProcess | null;
  supervised?: { socket: net.Socket; leaseFile: string; socketPath: string; supervisorPid: number; seq: number };
  remoteShim?: { sessionId: string; place: Place; shimPath: string; leaseFile: string; seq: number; detached: boolean; reconnecting?: Promise<boolean> };
  detaching?: boolean; processExited: boolean;
  pendingRestore: CheckpointRecord | null;
  slurmTimer?: NodeJS.Timeout;
  place: Place | null; remotePid: number | null; answers: string; early: string; order: Promise<void>; queue: CellRecord[]; current: CellRecord | null; stopping: boolean; timer?: NodeJS.Timeout;
  // Printed text not yet placed, the highest mark seen on standard output, and answers waiting for theirs.
  printed: string; mark: number; held: Array<{ seq: number; msg: unknown }>; release?: NodeJS.Timeout;
  // The highest answer taken, and the mark whose answer the text after it waits for.
  answered: number; awaiting?: { seq: number; place: (text: string) => void; timer: NodeJS.Timeout };
  // The value being read now, and the readings waiting their turn.
  looking: { id: string; done: (msg: any) => void } | null; lookups: Promise<unknown>;
  // Where a local R session on Unix leaves a folder per running cell for readings of its fork
  // (runner.R, keep_fork), and the running cell whose fork is known not to answer, with why.
  forks: string | null; forkGone: { cell: CellRecord; problem: string } | null;
  // On Windows an R session answers on a named pipe of its own (answerPipe), closed once it has.
  pipe?: net.Server; answering?: net.Socket; answersClosed?: Promise<void>;
  // Cached figure descriptions of inspected plot variables for the current session state, keyed by
  // (sessionId, afterCell, name, path), so cursor ticks reuse the same immutable sha256 without
  // re-running svglite/matplotlib on every UI event.
  previews?: Map<string, Buffer>;
  drawings?: Map<string, { cellId: string; number: number; plot: number }>;
  inspectedFigures?: Map<string, { sha256: string; describer?: string; marks?: number; bound?: number } | { problem: string }>;
}
interface InspectedFigureEntry {
  sha256: string;
  expression: string;
  language: Language;
  sessionId: string;
  afterCell: number;
  describer?: string;
  marks?: number;
  bound?: number;
  at: string;
}
const markStart = '\x1eRHO:';
// The SHA-256 of a file's bytes, read in chunks.
async function fileDigest(file: string) {
  const hash = createHash('sha256'); let bytes = 0;
  for await (const chunk of createReadStream(file)) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
  return { sha256: hash.digest('hex'), bytes };
}
// What an extension said of a plot, cut to the summary a cell keeps.
function figureSummary(value: any): FigureSummary {
  const n = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0 ? x as number : 0;
  const t = (x: unknown) => typeof x === 'string' ? x.slice(0, 200) : undefined;
  const geoms = Array.isArray(value.geoms) ? value.geoms : typeof value.geoms === 'string' ? [value.geoms] : [];
  return { describer: t(value.describer) ?? 'unknown', ...(t(value.kind) ? { kind: t(value.kind) } : {}), ...(t(value.title) ? { title: t(value.title) } : {}),
    layers: n(value.layers), marks: n(value.marks), bound: n(value.bound), geoms: geoms.filter((g: unknown) => typeof g === 'string').slice(0, 32).map((g: string) => g.slice(0, 64)),
    // What the describer noticed about the figure (marks drawn elsewhere than their values, labels
    // naming other rows than the values they sit beside), so the Agent reads it with the cell.
    ...(Array.isArray(value.notes) && value.notes.length ? { notes: value.notes.filter((t: unknown) => typeof t === 'string').slice(0, 4).map((t: string) => t.slice(0, 300)) } : {}) };
}
// R on Windows sets these categories from the environment, and Windows has no C.UTF-8: given one,
// as an Agent's Git Bash gives LC_CTYPE, R warns at startup, runs in the C locale and prints
// "3 × 2" as "3 <U+00D7> 2". Without them a session takes the system's own locale, UTF-8 there.
const posixUtf8 = /^(C|POSIX)\.UTF-?8$/i, rLocale = /^LC_(ALL|CTYPE|COLLATE|TIME|MONETARY)$/;
const windowsEnvironment = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([name, value]) => !(rLocale.test(name.toUpperCase()) && posixUtf8.test(value ?? ''))));
// On Windows a session's descriptor 3 reaches a program built on Microsoft's C runtime (Python),
// but R has no way to name it. There R opens a named pipe served here, by the name it is given in
// RHO_KERNEL_ANSWERS; the first connection is the session's and no other is taken.
function answerPipe() {
  const name = `\\\\.\\pipe\\rho-kernel-${randomBytes(16).toString('hex')}`;
  const server = net.createServer();
  const connected = new Promise<net.Socket>(resolve => {
    server.on('connection', socket => { if (server.listening) { server.close(); resolve(socket); } else socket.destroy(); });
  });
  return new Promise<{ name: string; server: net.Server; connected: Promise<net.Socket> }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(name, () => resolve({ name, server, connected }));
  });
}
// R and Python on Windows end printed lines with \r\n; a cell keeps \n, as elsewhere. A \r that ends
// one piece waits for the next, which may begin with its \n.
function newlines() {
  let carry = '';
  return (chunk: string, end = false) => {
    const text = carry + chunk;
    carry = !end && text.endsWith('\r') ? '\r' : '';
    return (carry ? text.slice(0, -1) : text).replace(/\r\n/g, '\n');
  };
}
const runners: Record<Language, string> = {
  r: fileURLToPath(new URL('../runners/runner.R', import.meta.url)),
  python: fileURLToPath(new URL('../runners/runner.py', import.meta.url)),
};
const supervisorRunner = fileURLToPath(new URL('../runners/supervisor.mjs', import.meta.url));
const remoteShimRunner = fileURLToPath(new URL('../runners/remote-shim.py', import.meta.url));
const id = (prefix: string) => prefix + randomBytes(8).toString('hex');
const scopeKey = (language: Language, notebook?: string | null) => (notebook ? 'nb-' + Buffer.from(notebook, 'utf8').toString('hex') : 'project') + '-' + language;
// Short Unix socket path so macOS's 103-byte sun_path bound is never exceeded.
function supervisorSocketPath() {
  if (process.platform === 'win32') return `\\\\.\\pipe\\rho-ks-${randomBytes(12).toString('hex')}`;
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  return path.join(base.length > 60 ? '/tmp' : base, `rho-ks-${randomBytes(10).toString('hex')}.sock`);
}
const processExists = (pid: number | null | undefined) => {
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

function isKernelSupervisorSocket(socketPath: string): boolean {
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

type RetiredRun = Pick<KernelRunReceipt, 'requestDigest' | 'cellId' | 'sessionId' |
  'queuedAt' | 'startedAt' | 'endedAt' | 'state' | 'number' | 'bytes'> & { placeId?: string };
const requestKey = (by: string, changeId: string) => digest(canonical([by, changeId]));

interface CheckpointInput {
  language: Language; notebook?: string; place?: string; purpose?: string; changeId?: string;
  discard?: boolean; forkTo?: string; fromCheckpointId?: string;
}
interface CheckpointReceipt {
  requestDigest: string;
  checkpointId: string | null;
  // Older snapshots recorded only their resolved place.
  legacyPlace?: string;
}
const checkpointDigest = (input: CheckpointInput, legacyPlace?: string) => digest(canonical({
  language: input.language, notebook: input.notebook ?? null, place: input.place ?? legacyPlace ?? null,
  purpose: input.purpose?.trim().slice(0, 200) || null, discard: !!input.discard,
  forkTo: input.forkTo ?? null, fromCheckpointId: input.fromCheckpointId ?? null,
}));

export interface PersistedKernelState {
  checkpointReceipts?: Record<string, CheckpointReceipt>;
  retiredRuns?: Record<string, RetiredRun>;
  sessions: SessionRecord[];
  cells: CellRecord[];
  receipts?: KernelRunReceipt[];
  programs?: Partial<Record<Language, string>>;
  checkpoints?: CheckpointRecord[];
  supervisorSeqs?: Record<string, number>;
  dispatchPhases?: Record<string, DispatchPhase>;
}

const runRequestDigest = (input: {
  language: Language;
  code: string;
  notebook?: string;
  replaces?: string;
  place?: string;
  interpreter?: string;
  restore?: boolean;
}) => digest(canonical({
  ...(input.restore !== undefined ? { restore: input.restore } : {}),
  language: input.language,
  code: input.code,
  notebook: input.notebook ?? null,
  replaces: input.replaces ?? null,
  place: input.place ?? null,
  interpreter: input.interpreter ?? null,
}));

const sessionSummarySnapshot = (session: SessionRecord): SessionRecord => ({
  ...structuredClone(session),
  variables: [],
  variablesOmitted: 0,
});

const fallbackSessionRecord = (cell: Pick<CellRecord, 'sessionId' | 'language' | 'notebook' | 'by' | 'queuedAt' | 'endedAt' | 'number' | 'program' | 'version'>): SessionRecord => ({
  sessionId: cell.sessionId,
  language: cell.language,
  state: 'ended',
  version: cell.version ?? null,
  pid: null,
  startedAt: cell.queuedAt,
  startedBy: cell.by,
  endedAt: cell.endedAt ?? cell.queuedAt,
  ending: 'stopped',
  stop: null,
  problem: null,
  variables: [],
  variablesOmitted: 0,
  variablesAt: null,
  cells: cell.number,
  place: null,
  host: null,
  program: cell.program ?? null,
  ...(cell.notebook ? { notebook: cell.notebook } : {}),
});

// A remote lease is evidence of a session to reconcile, never proof that its PID is
// live on this machine. Enumerate identities only; cold observers do not contact SSH.
export async function remoteKernelLeaseIds(projectRoot: string): Promise<string[]> {
  const dir = path.join(projectRoot, '.rho', 'plugins', 'kernel', 'remote-leases');
  const names = await fs.readdir(dir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names.filter(name => /^s-[a-f0-9]{16}\.json$/.test(name)).map(name => name.slice(0, -5));
}
const checkpointFailed = 'The latest checkpoint could not be saved. An earlier checkpoint, if present, requires explicit restore.';
const unverifiedRemote = 'Remote status is unverified. Showing the last observed state until reconnection.';

// Older cells stored their place only on the session or its eviction receipt.
function inheritCellPlaces(state: PersistedKernelState) {
  const places = new Map((state.sessions ?? []).map(s => [s.sessionId, s.place?.placeId]));
  for (const r of state.receipts ?? []) if (r.session?.place) places.set(r.sessionId, r.session.place.placeId);
  for (const c of state.cells ?? []) {
    const place = places.get(c.sessionId);
    if (place && !c.placeId) c.placeId = place;
  }
}

// Cold, zero-wakeup, zero-mutation read of all retained Notebook history on disk.
// Never creates directories, connects to supervisor sockets, or dispatches queued cells.
export async function readKernelHistory(projectRoot: string, records?: ProjectRecords): Promise<{
  sessions: SessionRecord[];
  cells: CellRecord[];
  checkpoints: CheckpointRecord[];
  omitted: number;
}> {
  const resolvedRoot = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const state = await readProjectState(resolvedRoot, true, records);
  if (!state) return { sessions: [], cells: [], checkpoints: [], omitted: 0 };
  const problem = await upgradeProblem(path.join(resolvedRoot, '.rho/plugins/kernel'), state);
  inheritCellPlaces(state);
  const sessions = Array.isArray(state.sessions) ? state.sessions : [];
  const cells = Array.isArray(state.cells) ? state.cells : [];
  const checkpoints = Array.isArray(state.checkpoints) ? state.checkpoints : [];
  const receipts = Array.isArray(state.receipts) ? state.receipts : [];
  const leases = await inspectKernelLeases(resolvedRoot).catch(() => [] as KernelLeaseSummary[]);
  const liveLeaseIds = new Set(leases.filter(l => l.supervisorAlive || l.runnerAlive).map(l => l.sessionId));
  const remoteIds = new Set(await remoteKernelLeaseIds(resolvedRoot));
  const projectedSessions = sessions.map(s => {
    if (problem) return { ...structuredClone(s), problem };
    if (s.place && remoteIds.has(s.sessionId) && s.state !== 'ended') {
      return { ...structuredClone(s), problem: unverifiedRemote };
    }
    if (s.state === 'ended' || liveLeaseIds.has(s.sessionId)) return structuredClone(s);
    const saved = checkpoints.find(c => c.language === s.language && c.place?.placeId === s.place?.placeId && (c.notebook ?? null) === (s.notebook ?? null));
    return {
      ...structuredClone(s),
      state: 'ended' as const,
      endedAt: s.endedAt ?? now(),
      ending: 'rho-closed' as const,
      variables: [],
      variablesOmitted: 0,
      problem: saved && saved.autoRestore
        ? 'Rho closed while this session ran; its saved checkpoint can be restored.'
        : 'Rho closed while this session ran; its variables are gone.',
    };
  });
  const projectedCells = cells.map(c => {
    if (ended(c.state)) return structuredClone(c);
    if (problem) return { ...structuredClone(c), state: 'unknown' as const, endedAt: c.endedAt ?? now(), problem };
    if (c.state === 'queued') {
      return {
        ...structuredClone(c),
        state: 'not-run' as const,
        endedAt: c.endedAt ?? now(),
        problem: 'Rho closed before this cell ran.',
      };
    }
    if (remoteIds.has(c.sessionId)) return { ...structuredClone(c), problem: unverifiedRemote };
    if (liveLeaseIds.has(c.sessionId)) return structuredClone(c);
    return {
      ...structuredClone(c),
      state: 'unknown' as const,
      endedAt: c.endedAt ?? now(),
      problem: 'Rho closed while this cell ran; how it ended was not observed.',
    };
  });
  return {
    sessions: projectedSessions,
    cells: projectedCells,
    checkpoints: structuredClone(checkpoints),
    omitted: Math.max(0, receipts.length - cells.length),
  };
}

// Cold, schema-compatible kernel.read view when no live KernelHost or supervisor lease is active.
export async function readKernelSnapshotCold(projectRoot: string, limit = 200, cellId?: string) {
  const history = await readKernelHistory(projectRoot);
  const cells = cellId ? history.cells.filter(c => c.cellId === cellId) : history.cells.slice(-limit);
  return {
    sessions: [...history.sessions].reverse(),
    cells,
    omitted: cellId ? 0 : Math.max(0, history.cells.length - limit),
    checkpoints: history.checkpoints,
  };
}

// Each cell as a timeline event: who ran it, from when it started (or was queued) to when it
// ended, in which session and place, named by its purpose or its first line of code.
export function kernelEvents({ sessions, cells, omitted }: Pick<Awaited<ReturnType<typeof readKernelSnapshotCold>>, 'sessions' | 'cells' | 'omitted'>) {
  const places = new Map(sessions.map(s => [s.sessionId, s.place?.label ?? null]));
  const outcome: Record<CellRecord['state'], TimelineEvent['outcome']> = { queued: 'running', running: 'running', done: 'done', error: 'failed', interrupted: 'stopped', 'not-run': 'stopped', unknown: 'unknown' };
  const events = [...cells].reverse().map((c): TimelineEvent => {
    const place = places.get(c.sessionId);
    return { id: c.cellId, by: c.by, action: 'run', label: timelineLabel(c.purpose ?? c.code, 'A cell'), where: (c.language === 'r' ? 'R' : 'Python') + (place ? ' on ' + place : ''),
      startedAt: c.startedAt ?? c.queuedAt, endedAt: c.endedAt, outcome: outcome[c.state] };
  });
  return { events, omitted };
}

// Cold read-only view of configured remote compute places without allocating a KernelHost.
export async function readKernelPlacesCold(projectRoot: string): Promise<Places> {
  const folder = path.join(projectRoot, '.rho/plugins/kernel');
  const state = await readJson<Partial<Places>>(path.join(folder, 'places.json'), {});
  return {
    places: (state.places ?? []).map(p => ({ ...p, via: p.via ?? 'ssh' })),
    use: { r: state.use?.r ?? 'local', python: state.use?.python ?? 'local' },
    copies: state.copies ?? [],
  };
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
// A path within a place's folder: relative, without parent steps (an empty one is the folder).
const within = (relative: string, folder: boolean) => typeof relative === 'string' && relative.length <= 1024 && (folder || relative.length > 0) && !relative.startsWith('/') && !/[\0\n]/.test(relative) && !relative.split('/').includes('..');
const ended = (state: CellRecord['state']) => !['queued', 'running'].includes(state);
// A notebook's session of one language: the project's own notebook has no identity.
const slot = (language: Language, notebook?: string | null) => (notebook ?? '') + '|' + language;
const languageNames: Record<Language, string> = { r: 'R', python: 'Python' };
const sessionName = (language: Language, notebook?: string | null) => `${languageNames[language]} session${notebook ? ' of this notebook' : ''}`;

// The live R and Python sessions of one project's notebooks, each notebook's own, and the cells
// run in them. A notebook shown in several views is one notebook with one set of sessions. A cell keeps its
// identity: the same changeId from the same caller returns the same cell and never runs it
// twice. Cells run one at a time in their session, in the order they came. Reading never
// starts a session. When Rho closes, its sessions end with it: a later start records each as
// ended and a cell that was running as unknown, and runs nothing again.
export class KernelHost {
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
  private stateFile = new KernelStateFile();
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
  constructor(private root: string, private options: { records?: ProjectRecords; limits?: Partial<KernelLimits>; rscript?: string; python?: string; ssh?: string; hoploom?: string; serverctl?: string; keepSessions?: boolean; ownerStateDir?: string; ephemeralOwnerState?: boolean; onProcessChange?: (event: KernelProcessEvent) => void | Promise<void>; onChange?: () => void; extensions?: { r?: string[]; python?: string[] }; remoteExtensions?: { r?: string[]; python?: string[] } } = {}) {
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
    this.options.onChange?.();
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
      await this.stateFile.save(folder, {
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
  private changed() { void this.save().then(() => this.options.onChange?.(), () => {}); }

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
    if (!this.loading) return readKernelSnapshotCold(this.root, limit, cellId);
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

  async run(input: { language: Language; code: string; purpose?: string; notebook?: string; replaces?: string; changeId: string; by: string; waitMs?: number; place?: string; interpreter?: string; restore?: boolean }) {
    await this.load();
    const queued = await this.exclusive(() => this.queue(input));
    // Waiting for the cell holds nothing: other requests, an interrupt among them, go on.
    const wait = Math.min(input.waitMs ?? 0, this.limits.maxWaitMs);
    if (!queued.evicted && wait > 0 && !ended(queued.cell.state)) await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, wait);
      const list = this.waiters.get(queued.cell.cellId) ?? []; list.push(() => { clearTimeout(timer); resolve(); }); this.waiters.set(queued.cell.cellId, list);
    });
    const receipt = this.receipts.find(r => r.changeId === input.changeId && r.by === input.by);
    const liveCell = queued.evicted ? queued.cell : (this.cells.find(c => c.cellId === queued.cell.cellId) ?? queued.cell);
    const result = { cell: structuredClone(liveCell), session: this.sessionFor(liveCell, receipt) };
    // A timeout or a duplicate request can observe a terminal state before finish() wakes waiters.
    if (ended(result.cell.state)) await this.writing.catch(() => this.save());
    return result;
  }

  private async queue(input: { language: Language; code: string; purpose?: string; notebook?: string; replaces?: string; changeId: string; by: string; place?: string; interpreter?: string; restore?: boolean }): Promise<{ cell: CellRecord; evicted?: boolean }> {
    const reqDigest = runRequestDigest(input);
    const known = this.cells.find(c => c.changeId === input.changeId && c.by === input.by);
    const knownReceipt = this.receipts.find(r => r.changeId === input.changeId && r.by === input.by);
    if (known) {
      if (knownReceipt) {
        requireThat(knownReceipt.requestDigest === reqDigest, 'conflict', 'This change identity already names a different cell.');
      } else {
        requireThat(
          known.code === input.code
          && known.language === input.language
          && (known.notebook ?? null) === (input.notebook ?? null)
          && (known.replaces ?? null) === (input.replaces ?? null),
          'conflict',
          'This change identity already names a different cell.',
        );
      }
      return { cell: known };
    }
    if (knownReceipt) {
      requireThat(knownReceipt.requestDigest === reqDigest, 'conflict', 'This change identity already names a different cell.');
      const reconstructed: CellRecord = {
        cellId: knownReceipt.cellId,
        ...(knownReceipt.session?.place ? { placeId: knownReceipt.session.place.placeId } : {}),
        changeId: knownReceipt.changeId,
        by: knownReceipt.by,
        sessionId: knownReceipt.sessionId,
        language: knownReceipt.language,
        code: input.code,
        purpose: knownReceipt.purpose,
        ...(knownReceipt.notebook ? { notebook: knownReceipt.notebook } : {}),
        ...(knownReceipt.replaces ? { replaces: knownReceipt.replaces } : {}),
        queuedAt: knownReceipt.queuedAt,
        startedAt: knownReceipt.startedAt,
        endedAt: knownReceipt.endedAt,
        state: knownReceipt.state,
        number: knownReceipt.number,
        outputs: [],
        bytes: knownReceipt.bytes,
        kept: 0,
        cut: knownReceipt.bytes > 0,
        interrupt: knownReceipt.interrupt ? structuredClone(knownReceipt.interrupt) : null,
        problem: knownReceipt.problem,
        ...(knownReceipt.program !== undefined ? { program: knownReceipt.program } : {}),
        ...(knownReceipt.version !== undefined ? { version: knownReceipt.version } : {}),
      };
      return { cell: reconstructed, evicted: true };
    }
    const retired = this.retiredRuns.get(requestKey(input.by, input.changeId));
    if (retired) {
      requireThat(retired.requestDigest === reqDigest, 'conflict', 'This change identity already names a different cell.');
      const { requestDigest: _digest, ...identity } = retired;
      return { evicted: true, cell: {
        ...identity, by: input.by, changeId: input.changeId, language: input.language, code: input.code,
        ...(input.notebook ? { notebook: input.notebook } : {}), ...(input.replaces ? { replaces: input.replaces } : {}),
        purpose: null, outputs: [], kept: 0, cut: true, interrupt: null,
        problem: 'The original result is no longer retained. The cell was not repeated.',
      } };
    }
    requireThat(this.retiredRuns.size + this.receipts.length < this.limits.maxRetiredRequests +
      Math.max(this.limits.maxReceipts, this.limits.maxCells), 'limit',
      'Notebook request history is full. Increase maxRetiredRequests to retain more identities before submitting new cells.',
      { limit: 'maxRetiredRequests', maximum: this.limits.maxRetiredRequests });
    requireThat(input.code.trim().length > 0 && Buffer.byteLength(input.code) <= this.limits.maxCodeBytes, 'invalid', `Write code of at most ${this.limits.maxCodeBytes} bytes.`, { limit: 'maxCodeBytes' });
    requireThat(input.notebook === undefined || new RegExp(notebookPattern).test(input.notebook), 'invalid', 'Name the notebook by the identity its cells carry.');
    // A cell run in place of an earlier one: that one has ended and is of this notebook and language.
    const replaced = input.replaces === undefined ? undefined : this.cells.find(c => c.cellId === input.replaces);
    if (input.replaces !== undefined) {
      requireThat(replaced, 'not_found', 'The cell to run in place of is no longer in the record. Run the code as a new cell.');
      requireThat(replaced.language === input.language && (replaced.notebook ?? null) === (input.notebook ?? null), 'invalid', 'A cell is run in place of one of its own notebook and language.');
      requireThat(ended(replaced.state), 'conflict', 'That cell has not ended. Wait for it or interrupt it, then run it again.');
    }
    const live = await this.ensure(input.language, input.by, input.place, input.interpreter, input.notebook, input.restore);
    requireThat(live.queue.length < this.limits.maxQueued, 'limit', `At most ${this.limits.maxQueued} cells wait in a session. Wait for some to run or interrupt the one running.`, { limit: 'maxQueued', maximum: this.limits.maxQueued });
    // The oldest finished cells make room, with their plots; request identity receipts survive cell eviction.
    while (this.cells.length >= this.limits.maxCells) {
      const index = this.cells.findIndex(c => ended(c.state));
      requireThat(index >= 0, 'limit', 'The session record is full of cells that have not ended.', { limit: 'maxCells' });
      const [old] = this.cells.splice(index, 1);
      this.upsertReceipt(old!);
      for (const output of old!.outputs) if (output.kind === 'plot') for (const end of ['.png', '.figure.json']) await fs.rm(path.join(await this.plots(), `${old!.cellId}-${output.plot}${end}`), { force: true });
      for (const saved of old!.saved ?? []) await fs.rm(path.join(await this.plots(), `${old!.cellId}-s${saved.number}.figure.json`), { force: true });
    }
    live.record.cells++;
    const cell: CellRecord = { cellId: id('k-'), changeId: input.changeId, by: input.by, sessionId: live.record.sessionId, language: input.language, code: input.code, purpose: input.purpose?.trim().slice(0, 200) || null,
      ...(live.place ? { placeId: live.place.placeId } : {}),
      ...(input.notebook ? { notebook: input.notebook } : {}), ...(replaced ? { replaces: replaced.cellId } : {}),
      queuedAt: now(), startedAt: null, endedAt: null, state: 'queued', number: live.record.cells, outputs: [], bytes: 0, kept: 0, cut: false, interrupt: null, problem: null, defined: [], removed: [], used: [], files: [] };
    this.cells.push(cell);
    this.upsertReceipt(cell, reqDigest);
    // A ready or done callback can pump independently of the caller accepting this request.
    try { await this.save(); }
    catch (error) {
      Object.assign(cell, { state: 'not-run', endedAt: now(), problem: 'The request could not be saved. No code was sent.' });
      this.upsertReceipt(cell);
      throw error;
    }
    if (live.stopping || live.detaching || live.processExited || live.record.state === 'ended') {
      Object.assign(cell, { state: 'not-run', endedAt: now(), problem: live.record.problem ?? 'The session closed before this cell ran.' });
      this.upsertReceipt(cell);
      await this.save();
    } else {
      live.queue.push(cell);
      await this.pump(live);
    }
    this.options.onChange?.();
    return { cell };
  }

  private feedAnswers(live: Live, chunk: string) {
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

  private wireSupervisorStreams(live: Live, socket: net.Socket, programName: string) {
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

  private connectSupervisor(lease: LeaseFile, fromSeq: number, timeoutMs = 2000): Promise<LocalAttachment | null> {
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

  private recoveredSession(record: SessionRecord, cells: CellRecord[], root: string, place: Place | null) {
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

  private blockReplay(live: Live, problem: string) {
    live.blocked = problem;
    live.record.problem = problem;
    if (live.current) { live.current.problem = problem; this.upsertReceipt(live.current); }
    for (const cell of live.queue.splice(0)) {
      Object.assign(cell, { state: 'not-run', endedAt: now(), problem });
      this.upsertReceipt(cell);
      this.finish(cell);
    }
  }

  private clearCurrent(live: Live) {
    live.current = null;
    live.pendingDispatch = undefined;
    live.awaitingStart = undefined;
    live.attempted = undefined;
    live.resultQueued = undefined;
    if (live.unconfirmed) live.record.problem = null;
    live.unconfirmed = false;
  }

  private retiredCompletion(sessionId: string, cellId: string) {
    for (const run of this.retiredRuns.values()) {
      if (run.sessionId === sessionId && run.cellId === cellId && ended(run.state)) return true;
    }
    return false;
  }

  private async acceptAttachment(live: Live, hello: Attachment, fromSeq: number) {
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

  private async reattachSupervised(record: SessionRecord, cells: CellRecord[], root: string, lease: LeaseFile, leaseFile: string, fromSeq: number): Promise<{ ok: boolean; changed: boolean }> {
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

  private wireRemoteShimChild(live: Live, child: ChildProcess, programName: string, preloadedLines: string[] = [], alreadyAttached = false) {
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

  private async connectRemoteAttach(place: Place, shimPath: string, sessionId: string, fromSeq: number, root: string, timeoutMs = 15000): Promise<RemoteAttachment> {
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

  private async reattachRemoteLive(live: Live): Promise<boolean> {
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

  private async reattachRemoteFromLease(record: SessionRecord, cells: CellRecord[], root: string, place: Place, lease: RemoteLeaseFile, leaseFile: string, fromSeq: number): Promise<{ ok: boolean; changed: boolean; gone: boolean }> {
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

  // The notebook's live session of the language, started for this caller when there is none: where
  // the cell names, else where the project runs that language (this machine unless chosen). A cell
  // that names another place than where the live session runs is refused; its values stay there.
  private async ensure(language: Language, by: string, placeId?: string, interpreter?: string, notebook?: string, restore?: boolean) {
    const running = this.live.get(slot(language, notebook)), name = language === 'r' ? 'R' : 'Python', which = sessionName(language, notebook);
    const where = (live: Live) => live.place ? `on ${live.place.label}` : 'on this machine';
    requireThat(!interpreter || !placeId || placeId === 'local', 'invalid', 'An interpreter names a program in the project on this machine; a session on a server runs that server\'s.');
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
    const existingCkpt = this.checkpointOf(language, notebook, chosen);
    if (!existingCkpt && !placeId && restore !== false) {
      const branch = this.checkpoints.find(c => c.forkedFrom && c.autoRestore && c.language === language && c.notebook === notebook);
      requireThat(!branch, 'conflict', 'Select ' + (branch?.place?.placeId ?? 'local') + ' before starting this fork.');
    }
    requireThat(restore !== true || existingCkpt, 'not_found', 'There is no checkpoint for this notebook at the selected place.');
    let pendingRestore: CheckpointRecord | null = null;
    if (restore === false) {
      if (existingCkpt && existingCkpt.autoRestore) existingCkpt.autoRestore = false;
    } else if (existingCkpt && (restore === true || existingCkpt.autoRestore)) {
      existingCkpt.autoRestore = true;
      pendingRestore = existingCkpt;
    }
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
  private take(live: Live, msg: unknown) {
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
  private hold(live: Live, seq: number, msg: unknown) {
    live.held.push({ seq, msg });
    // A mark that never comes (the code redirected its output) lets the answers through after a second.
    live.release ??= setTimeout(() => { live.release = undefined; this.marked(live, Math.max(...live.held.map(h => h.seq))); }, 1000);
  }
  private marked(live: Live, mark: number) {
    live.mark = Math.max(live.mark, mark);
    const ready = live.held.filter(h => h.seq <= live.mark).sort((a, b) => a.seq - b.seq);
    live.held = live.held.filter(h => h.seq > live.mark);
    for (const h of ready) this.take(live, h.msg);
    if (!live.held.length) { clearTimeout(live.release); live.release = undefined; }
  }
  // Standard output in order: text before a mark belongs before the answer that mark names, and
  // text after it after that answer, which may come later on its own stream (a relay, ssh).
  private printed(live: Live, chunk: string, place: (text: string) => void) {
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
  private resume(live: Live) {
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
  private signal(live: Live, name: GroupSignal) {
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
  private async remoteRunner(language: Language) {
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

  private async pump(live: Live) {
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

  private cancelDispatch(live: Live, cell: CellRecord, problem: string) {
    if (live.current !== cell || ended(cell.state)) return;
    Object.assign(cell, { state: 'not-run', endedAt: now(), problem });
    this.clearCurrent(live); live.record.state = 'idle';
    this.upsertReceipt(cell);
    this.changed();
    this.finish(cell);
    void this.pump(live);
  }

  private append(cell: CellRecord, kind: 'stdout' | 'stderr' | 'warning' | 'error', text: string) {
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

  private async answer(live: Live, msg: any, frame?: Frame) {
    const record = live.record, cell = live.current;
    if (record.place?.slurm && msg.kind === 'allocation' && !record.jobId && record.state === 'starting' &&
        typeof msg.jobId === 'string' && /^\d{1,12}$/.test(msg.jobId) && typeof msg.host === 'string' &&
        typeof msg.loginHost === 'string' && msg.loginHost && msg.host && msg.host.split('.')[0] !== msg.loginHost) {
      record.jobId = msg.jobId; record.host = msg.host; record.loginHost = msg.loginHost;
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
      this.upsertReceipt(cell);
      try { await this.commitAnswer(live, msg, frame); }
      finally { this.finish(cell); }
      this.armSlurmSave(live, true);
      await this.pump(live);
    }
  }
  private finish(cell: CellRecord) { for (const resolve of this.waiters.get(cell.cellId) ?? []) resolve(); this.waiters.delete(cell.cellId); }

  private end(live: Live, code: number | null) {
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
      await this.save(); this.options.onChange?.(); this.finish(cell);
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
    this.options.onChange?.();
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
        if (prev) this.options.onChange?.();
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
          this.options.onChange?.();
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
      if (v && !input.path?.length && !input.offset && !input.sort) {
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
    return { name: input.name, path: input.path ?? [], offset: input.offset ?? 0, limit: Math.min(input.limit ?? limits.inspectRows, 200), sort: input.sort ?? null, picture: !!input.picture, ...(skipFigure ? { skipFigure: true } : {}),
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
        const prev = await readJson<InspectedFigureEntry[]>(indexPath, []);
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
        await atomicJson(indexPath, keep);
        for (const old of drop) await fs.rm(path.join(plotsDir, `inspected-${old.sha256.slice(0, 32)}.figure.json`), { force: true }).catch(() => {});
        object.figure = summary;
        live.inspectedFigures.set(cacheKey, summary);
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

  // The places a session can run in, where each language's next session starts (this machine
  // unless chosen), and the files copied from them.
  private placeState() {
    return this.placesRead ??= this.folder().then(async folder => {
      const state = await readJson<Partial<Places>>(path.join(folder, 'places.json'), {});
      // Places named before Hoploom was known are reached with ssh.
      return { places: (state.places ?? []).map(p => ({ ...p, via: p.via ?? 'ssh' })), use: { r: state.use?.r ?? 'local', python: state.use?.python ?? 'local' }, copies: state.copies ?? [] };
    });
  }
  private savePlaces(state: Places) {
    this.placesWriting = this.placesWriting.catch(() => {}).then(async () => atomicJson(path.join(await this.folder(), 'places.json'), state));
    return this.placesWriting.then(() => this.options.onChange?.());
  }
  private async placeOf(placeId: string) {
    const place = (await this.placeState()).places.find(p => p.placeId === placeId);
    requireThat(place, 'not_found', `No place is named ${placeId}. Read kernel.places for the places there are.`);
    return structuredClone(place);
  }
  // Observe the original live connection only. Never load a cold session or follow a changed place.
  private resourceReads = new Map<string, ReturnType<typeof sampleResources>>();
  async resources(sessionId: string) {
    const live = [...this.live.values()].find(l => l.record.sessionId === sessionId);
    requireThat(live?.place && live.record.state !== 'ended' && !live.stopping, 'condition', 'This session has no live remote process.');
    const { pid, host } = live.record;
    requireThat(pid && host && !live.remoteShim?.detached, 'condition', 'The remote runner is not connected yet.');
    const pending = this.resourceReads.get(sessionId);
    if (pending) return pending;
    const { remoteResourceTimeoutMs, remoteResourceBytes } = this.limits;
    const request = sampleResources(this.transport(live.place), live.place, sessionId, pid, host, live.remoteShim ? 'supervised' : 'direct', remoteResourceTimeoutMs, remoteResourceBytes, live.record.jobId)
      .then(sample => {
        requireThat(this.live.get(slot(live.record.language, live.record.notebook)) === live && live.record.pid === pid && !live.remoteShim?.detached && !live.stopping,
          'condition', 'The session changed during the resource check.');
        const timing = live.record.slurmTime, slurm = live.record.place?.slurm;
        if (timing && slurm && sample.slurm === 'job' && sample.jobState === 'RUNNING' &&
            sample.jobId === live.record.jobId && timing.status !== 'saving' && !this.closingFiles) {
          const next = slurmTiming(Date.parse(sample.at), slurm.minutes, this.limits.slurmCheckpointLeadMs, sample.elapsed, sample.timeLimit);
          // A scheduler adjustment changes the deadline. Ignore small transport jitter.
          if (next.source === 'scheduler' && (timing.source !== 'scheduler' || Math.abs(Date.parse(next.endAt) - Date.parse(timing.endAt)) > 5000)) {
            live.record.slurmTime = { ...next, status: 'scheduled' };
            this.armSlurmSave(live);
            this.changed();
          }
        }
        return sample;
      }).finally(() => this.resourceReads.delete(sessionId));
    this.resourceReads.set(sessionId, request);
    return request;
  }

  async places() { return structuredClone(await this.placeState()); }

  // Naming a place, removing one, and choosing where each language's next session starts. A
  // place a live session runs in is not removed; changing where it is leaves that session there.
  // A server Hoploom manages is reached through it unless ssh is named: Hoploom holds its
  // login and settings, which ssh alone does not have. A place on such a server stays with
  // Hoploom when it is changed on the same server, even while Hoploom cannot be asked.
  async setPlace(input: { place?: { placeId: string; label?: string; via?: Place['via']; destination: string; folder: string; setup?: string; slurm?: Place['slurm'] | null }; remove?: string; use?: Partial<Record<Language, string>> }, by: string) {
    await this.load();
    const was = input.place && input.place.via !== 'ssh' ? (await this.placeState()).places.find(x => x.placeId === input.place!.placeId) : undefined;
    const kept = was && was.via !== 'ssh' && was.destination.toLowerCase() === input.place!.destination.toLowerCase() ? was.destination : null;
    const managed = kept ?? (input.place && input.place.via !== 'ssh' ? await this.hoploom.named(input.place.destination) : null);
    requireThat(!input.place?.via || input.place.via === 'ssh' || managed, 'not_found', `Hoploom manages no server named ${input.place?.destination}. Read kernel.servers for the servers it manages.`);
    return this.exclusive(async () => {
      const state = await this.placeState();
      if (input.place) {
        const p = input.place, known = state.places.find(x => x.placeId === p.placeId), setup = (p.setup ?? '').replace(/\r\n?/g, '\n').trim();
        // Old places and their checkpoints keep the original transport identity.
        const via = !managed ? 'ssh' : kept ? was!.via : p.via ?? (this.hoploom.legacy ? 'serverctl' : 'hoploom');
        const destination = managed ?? p.destination;
        requireThat(known || state.places.length < this.limits.maxPlaces, 'limit', `At most ${this.limits.maxPlaces} places are named. Remove one first.`, { limit: 'maxPlaces', maximum: this.limits.maxPlaces });
        const bound = this.checkpoints.find(c => c.place?.placeId === p.placeId);
        requireThat(!bound || (bound.via === via && bound.place?.destination === destination && bound.place.folder === p.folder),
          'conflict', 'Discard the saved checkpoints at this place before changing its server or folder.');
        const same = known && known.via === via && known.destination === destination && known.folder === p.folder && known.setup === setup;
        const slurm = p.slurm === undefined ? known?.slurm : p.slurm;
        if (slurm) {
          const valid = (n: number, max: number) => Number.isInteger(n) && n > 0 && n <= max;
          requireThat(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(slurm.partition) && valid(slurm.cpus, 1024) &&
            valid(slurm.memoryMiB, 16777216) && valid(slurm.minutes, 525600), 'invalid', 'Choose a valid Slurm partition, CPU count, memory and time limit.');
          requireThat(known?.slurm || ![...this.live.values()].some(l => l.place?.placeId === p.placeId &&
            (l.record.state !== 'idle' || l.queue.length)), 'conflict', 'Wait for the direct session to finish its current cells before enabling Slurm.');
        }
        const next: Place = { ...(slurm ? { slurm } : {}), placeId: p.placeId, label: p.label?.trim() || p.placeId, via, destination, folder: p.folder, setup, by, at: now(), check: same ? known.check : null };
        if (known && (known.destination !== destination || known.folder !== p.folder || known.via !== via)) {
          // The local files stay, but they no longer describe this source.
          state.copies = state.copies.filter(c => c.placeId !== p.placeId);
        }
        this.disconnectFiles(p.placeId);
        state.places = known ? state.places.map(x => x === known ? next : x) : [...state.places, next];
      }
      if (input.remove) {
        requireThat(!this.checkpoints.some(c => c.place?.placeId === input.remove), 'conflict', 'Discard the saved checkpoints at this place before removing it.');
        requireThat(![...this.live.values()].some(l => l.place?.placeId === input.remove), 'conflict', 'A live session runs there. Stop it before removing the place.');
        this.disconnectFiles(input.remove);
        state.places = state.places.filter(p => p.placeId !== input.remove);
        state.copies = state.copies.filter(c => c.placeId !== input.remove);
        for (const language of Object.keys(state.use) as Language[]) if (state.use[language] === input.remove) state.use[language] = 'local';
      }
      for (const [language, placeId] of Object.entries(input.use ?? {}) as Array<[Language, string]>) {
        requireThat(placeId === 'local' || state.places.some(p => p.placeId === placeId), 'not_found', `No place is named ${placeId}.`);
        state.use[language] = placeId;
      }
      await this.savePlaces(state);
      return structuredClone(state);
    });
  }

  // Connecting to a place and looking: the system, the folder, R and Python. What it observed is
  // kept with the place while the place stays as it was checked.
  async check(placeId: string, by: string) {
    const place = await this.placeOf(placeId), started = Date.now();
    const run = await this.transport(place).run(place, checkCommand(place), { timeoutMs: this.limits.remoteCheckTimeoutMs, maxBytes: 65536 });
    const check: PlaceCheck = { at: now(), by, ms: Date.now() - started, ...readCheck(run) };
    const state = await this.placeState(), current = state.places.find(p => p.placeId === placeId);
    if (current && current.via === place.via && current.destination === place.destination && current.folder === place.folder && current.setup === place.setup) { current.check = check; await this.savePlaces(state); }
    return { placeId, check };
  }

  private disconnectFiles(id: string) {
    const lease = this.fileLinks.get(id);
    this.fileLinks.delete(id);
    lease?.link?.close();
  }
  private browse(place: Place) {
    const lease = this.fileLinks.get(place.placeId);
    if (!lease || this.closingFiles) return;
    requireThat(lease.at === place.at, 'scope', 'This server location changed. Reopen Files.');
    if (!lease.link && lease.until <= Date.now()) { this.fileLinks.delete(place.placeId); return; }
    // Only a new read can reconnect a lost channel. Never replay pending work.
    if (!lease.link) {
      const link = new FileConnection(this.hoploom, place, this.root, lease, this.limits, () => {
        if (lease.link === link) lease.link = undefined;
      });
      lease.link = link;
    }
    return lease.link;
  }
  async connectFiles(placeId: string, at: string, connected: boolean) {
    const place = (await this.placeState()).places.find(p => p.placeId === placeId);
    requireThat(place && place.at === at && place.via !== 'ssh', 'scope', 'Select the current Hoploom server in Files.');
    requireThat(!this.closingFiles, 'unavailable', 'The project is closing.');
    if (!connected) { this.disconnectFiles(placeId); return { connected: false }; }
    const previous = this.fileLinks.get(placeId);
    const nowMs = Date.now();
    const opening = !previous || (!previous.link && previous.until <= nowMs);
    const lease = opening ? { at, root: '-', until: 0 } : previous;
    lease.until = nowMs + this.limits.remoteBrowseIdleMs;
    this.fileLinks.set(placeId, lease);
    const link = this.browse(place)!;
    try { await link.ping(); }
    catch (error) {
      // An unavailable Python helper must not disable ordinary one-shot browsing.
      if (opening && this.fileLinks.get(placeId) === lease && lease.root === '-') this.disconnectFiles(placeId);
      throw error;
    }
    return { connected: true };
  }

  // A folder within a place's folder, as the server lists it now.
  async list(placeId: string, sub = '') {
    requireThat(within(sub, true), 'scope', 'Name a folder within the place\'s folder, without parent steps.');
    const place = await this.placeOf(placeId);
    const link = this.browse(place);
    if (link) {
      const listing = await link.list(sub);
      return { placeId, path: sub, readAt: now(), ...listing };
    }
    const run = await this.transport(place).run(place, listCommand(place, sub), { timeoutMs: this.limits.remoteListTimeoutMs, maxBytes: this.limits.remoteListBytes });
    return { placeId, path: sub, readAt: now(), ...readList(run, this.limits.remoteEntries) };
  }

  // A direct document is scoped to the exact location selected in Files. It never
  // creates a project file or starts a kernel. Changing a place cannot redirect a save.
  async serverDocument(server: ServerFolder, file: string, maxBytes: number, write?: ServerWrite) {
    requireThat(within(file, false) && !file.split('/').some(s => ['', '.', '.git', '.rho'].includes(s)), 'scope', 'Select a file inside the server folder.');
    requireThat(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'invalid', 'A positive document byte limit is required.');
    if (write) {
      requireThat(/^[a-f0-9]{64}$/.test(write.expected) && /^[a-f0-9]{64}$/.test(write.rootId), 'invalid', 'A server save needs the original root and file digest.');
      requireThat(Buffer.byteLength(write.content) <= maxBytes, 'limit', 'The draft exceeds the document byte limit.', { limit: 'maxBufferBytes', maximum: maxBytes });
    }
    const transfer = async () => {
      const place = await this.placeOf(server.placeId);
      requireThat(place.destination === server.destination && place.folder === server.folder && place.via === server.via,
        'scope', 'This server location changed. Reopen the file from Files.');
      const link = !write && this.browse(place);
      if (link) return link.read(file, maxBytes);
      return transferDocument(this.transport(place), place, file, maxBytes, this.limits.remoteListTimeoutMs, write);
    };
    return write ? this.exclusive(transfer) : transfer();
  }

  // A copy of one file of a place in the project, at remote/<place>/<path>, with the size, time
  // and digest it had. A copy changed here since it was made is not replaced.
  async copy(placeId: string, file: string, by: string, beforeWrite?: (path: string) => Promise<void>) {
    requireThat(within(file, false), 'scope', 'Name a file within the place\'s folder, without parent steps.');
    const place = await this.placeOf(placeId), to = `remote/${placeId}/${file}`, max = this.limits.remoteCopyBytes;
    const state = await this.placeState(), last = [...state.copies].reverse().find(c => c.to === to);
    const localDigest = async () => {
      const dest = await confined(this.root, to, true);
      const stat = await fs.lstat(dest).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (!stat) return null;
      requireThat(!stat.isDirectory(), 'not_found', `${to} is a directory. Choose a file to copy.`);
      requireThat(stat.isFile() && stat.size <= max && stat.size === last?.bytes, 'conflict', `${to} already exists or changed locally. Move it before copying.`, { path: to });
      return digest(await fs.readFile(dest));
    };
    const present = await localDigest();
    requireThat(present === null || present === last?.sha256, 'conflict', `${to} was changed here since it was copied. Move it or rename it to keep it, then copy again.`, { path: to });
    const run = await this.transport(place).run(place, copyCommand(place, file, max), { timeoutMs: this.limits.remoteCopyTimeoutMs, maxBytes: max + 4096 });
    const { data, modifiedAt } = readCopy(run, max);
    return this.exclusive(async () => {
      const current = await this.placeOf(placeId);
      requireThat(current.destination === place.destination && current.folder === place.folder && current.via === place.via,
        'conflict', 'The server or folder changed during the copy. Refresh Files.');
      await beforeWrite?.(to);
      requireThat(await localDigest() === present, 'conflict', `${to} changed locally during the copy. Refresh Files.`, { path: to });
      await fs.mkdir(path.dirname(await confined(this.root, to, true)), { recursive: true });
      await atomicBytes(await confined(this.root, to, true), data);
      const copy: Copy = { placeId, path: file, to, bytes: data.length, modifiedAt, sha256: digest(data), copiedAt: now(), by };
      state.copies = [...state.copies.filter(c => c.to !== to), copy].slice(-this.limits.maxCopies);
      await this.savePlaces(state);
      return { copy };
    });
  }

  // The servers the person manages with Hoploom and the skills bound to each; one skill's text.
  servers() { return this.hoploom.servers(); }
  serverSkill(server: string, name: string) { return this.hoploom.skill(server, name); }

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
    const inspectedList = await readJson<InspectedFigureEntry[]>(path.join(await this.folder(), 'inspected-figures.json'), []);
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
