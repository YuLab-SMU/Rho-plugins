import net from 'node:net';
import { type languages, type sessionStates, type slurmSaveStates, type cellStates, completionTypes } from './contract.js';
import type { Place, Copy } from './places.js';
import { slurmTiming } from './slurm-time.js';
import type { Attachment, DispatchPhase } from './recovery.js';
import type { ChildProcess } from 'node:child_process';
import { digest, canonical } from '@rho-workspace/plugin-contracts';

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
  lastHeartbeatAt?: string | null;
}
export interface SessionPlace { slurm?: Place['slurm']; placeId: string; label: string; destination: string; folder: string }
export type { Copy, Place, PlaceCheck, RemoteEntry } from './places.js';
export type { Server, Servers, ServerSkill } from './servers.js';
export interface Places { places: Place[]; use: Record<Language, string>; copies: Copy[] }
export interface Asked { by: string; at: string }
// A plot an extension described (a ggplot drawn in R, with its marks bound to their rows) names
// what it drew; its record is kept beside the picture. figureProblem says why one was not kept.
export interface FigureSummary { describer: string; kind?: string; title?: string; layers: number; marks: number; bound: number; geoms: string[]; notes?: string[] }
export type Output = { kind: 'stdout' | 'stderr' | 'warning' | 'error'; text: string; offset?: number } | { kind: 'plot'; plot: number; width: number; height: number; figure?: FigureSummary; figureProblem?: string };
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
  outputRetention?: 'extended' | 'capacity';
  outputRange?: { headBytes: number; tailStart: number; tailBytes: number };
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
export type InspectFilter = { column: number; op: 'eq' | 'contains' | 'lt' | 'gt' | 'isNull'; value?: string | number | boolean | null };
export type InspectInput = { language: Language; notebook?: string; name: string; path?: number[]; offset?: number; limit?: number; sort?: { column: number; descending: boolean }; filter?: InspectFilter; picture?: boolean; snapshot?: boolean };

export interface LeaseFile {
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

export interface RemoteLeaseFile {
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

export type LocalAttachment = Attachment & { socket: net.Socket; initialLines: string[] };
export type RemoteAttachment = Attachment & { ok: true; child: ChildProcess; initialLines: string[] } | { ok: false; gone: boolean };
export interface Frame { seq: number; last?: unknown; complete?: boolean }
export interface Live {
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
export interface InspectedFigureEntry {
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

export type RetiredRun = Pick<KernelRunReceipt, 'requestDigest' | 'cellId' | 'sessionId' |
  'queuedAt' | 'startedAt' | 'endedAt' | 'state' | 'number' | 'bytes'> & { placeId?: string };
export const requestKey = (by: string, changeId: string) => digest(canonical([by, changeId]));

export interface CheckpointInput {
  language: Language; notebook?: string; place?: string; purpose?: string; changeId?: string;
  discard?: boolean; forkTo?: string; fromCheckpointId?: string;
}
export interface CheckpointReceipt {
  requestDigest: string;
  checkpointId: string | null;
  // Older snapshots recorded only their resolved place.
  legacyPlace?: string;
}
export const checkpointDigest = (input: CheckpointInput, legacyPlace?: string) => digest(canonical({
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
