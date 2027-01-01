import { fileMetadata } from '@rho-workspace/plugin-contracts';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import type { Language, SessionRecord, CellRecord, PersistedKernelState, CheckpointRecord, KernelLeaseSummary, Places } from './kernel-types.js';
import { digest, canonical, type ProjectRecords, now, type TimelineEvent, timelineLabel } from '@rho-workspace/plugin-contracts';
import { readProjectState, upgradeProblem } from './output-store.js';
import { inspectKernelLeases } from './kernel-leases.js';
import { ended } from './runner-io.js';

export const runRequestDigest = (input: {
  language: Language;
  code: string;
  notebook?: string;
  replaces?: string;
  place?: string;
  expectedPlaceAt?: string;
  interpreter?: string;
  restore?: boolean;
  keepOutput?: boolean;
}) => digest(canonical({
  ...(input.keepOutput ? { keepOutput: true } : {}),
  ...(input.restore !== undefined ? { restore: input.restore } : {}),
  language: input.language,
  code: input.code,
  notebook: input.notebook ?? null,
  replaces: input.replaces ?? null,
  place: input.place ?? null,
  ...(input.expectedPlaceAt !== undefined ? { expectedPlaceAt: input.expectedPlaceAt } : {}),
  interpreter: input.interpreter ?? null,
}));

export const sessionSummarySnapshot = (session: SessionRecord): SessionRecord => ({
  ...structuredClone(session),
  variables: [],
  variablesOmitted: 0,
});

export const fallbackSessionRecord = (cell: Pick<CellRecord, 'sessionId' | 'language' | 'notebook' | 'by' | 'queuedAt' | 'endedAt' | 'number' | 'program' | 'version'>): SessionRecord => ({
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
export const checkpointFailed = 'The latest checkpoint could not be saved. An earlier checkpoint, if present, requires explicit restore.';
export const unverifiedRemote = 'Remote status is unverified. Showing the last observed state until reconnection.';

// Older cells stored their place only on the session or its eviction receipt.
export function inheritCellPlaces(state: PersistedKernelState) {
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
export async function readKernelSnapshotCold(projectRoot: string, limit = 200, cellId?: string, records?: ProjectRecords) {
  const history = await readKernelHistory(projectRoot, records);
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
export async function readKernelPlacesCold(projectRoot: string, metadata = fileMetadata): Promise<Places> {
  const folder = path.join(projectRoot, '.rho/plugins/kernel');
  const state = await metadata.readJson<Partial<Places>>(path.join(folder, 'places.json'), {});
  return {
    places: (state.places ?? []).map(p => ({ ...p, via: p.via ?? 'ssh', lastHeartbeatAt: p.lastHeartbeatAt ?? (p.check?.ok ? p.check.at : null) })),
    use: { r: state.use?.r ?? 'local', python: state.use?.python ?? 'local' },
    copies: state.copies ?? [],
  };
}
