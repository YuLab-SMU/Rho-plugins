import * as fs from 'node:fs/promises';
import path from 'node:path';
import { atomicBytes, confined, digest, requireThat, stateDirectory } from '@rho-workspace/plugin-contracts';
import type { ProjectRecords } from '@rho-workspace/plugin-contracts';
import { KernelRecordIndex } from './record-index.js';
import { HistoryTransaction } from './history-transaction.js';
import type { CellRecord, Output, PersistedKernelState } from './index.js';

type Ref = { sha256: string; length: number };
type RecordWithRef = Omit<CellRecord, 'outputs'> & { outputRef: Ref };
type StoredCell = CellRecord | RecordWithRef;
type Index = Omit<PersistedKernelState, 'cells'> & {
  // Older readers iterate .cells before recovery. An envelope stops them
  // before they can interpret an externalized output as empty or run a cell.
  cells: CellRecord[] | { format: 2; records: StoredCell[] };
};
const blobName = /^[0-9a-f]{64}$/;
const maxBlob = 4 * 1024 * 1024;
const directory = 'outputs';
const filename = (key: string) => directory + '/' + key + '.json';
const closed = (c: StoredCell) => ['done', 'error', 'interrupted'].includes(c.state);
const invalid = 'Notebook output is missing or damaged. Keep the index and restore its matching output files before resuming.';

type Page = Array<[id: string, outputs: Output[]]>;
const stamp = (stat: import('node:fs').Stats) => [stat.dev, stat.ino, stat.ctimeMs, stat.size].join(':');

async function loadOutput(folder: string, ref: Ref): Promise<{ page: Map<string, Output[]>; signature: string }> {
  requireThat(ref && typeof ref.sha256 === 'string' && blobName.test(ref.sha256) &&
    Number.isSafeInteger(ref.length) && ref.length > 0 && ref.length <= maxBlob, 'invalid', invalid);
  const file = await confined(folder, filename(ref.sha256));
  const stat = await fs.lstat(file);
  requireThat(stat.isFile() && stat.size === ref.length, 'invalid', invalid);
  const data = await fs.readFile(file);
  requireThat(data.length === ref.length && digest(data) === ref.sha256, 'invalid', invalid);
  const rows: Page = JSON.parse(data.toString('utf8'));
  requireThat(Array.isArray(rows) && rows.every(pair => Array.isArray(pair) &&
    typeof pair[0] === 'string' && Array.isArray(pair[1])), 'invalid', invalid);
  const page = new Map(rows);
  requireThat(page.size === rows.length, 'invalid', invalid);
  return { page, signature: stamp(stat) };
}

// Bound open descriptors. A failed write cannot outlive its batch and race the next cleanup.
async function each<T>(items: T[], visit: (item: T) => Promise<void>) {
  for (let start = 0; start < items.length; start += 8) {
    const done = await Promise.allSettled(items.slice(start, start + 8).map(visit));
    const error = done.find(r => r.status === 'rejected');
    if (error) throw error.reason;
  }
}

const unfinished = 'An older Notebook may have sent code without recording its request. Keep the project and its state files. Do not retry missing cells. Check original replies and outputs on a copy before switching versions.';
const missingIndex = 'Notebook session files remain without a saved index. Restore the matching project backup before running cells.';

async function hasEntry(folder: string, pattern: RegExp) {
  const dir = await fs.opendir(folder).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (dir) for await (const entry of dir) if (pattern.test(entry.name)) return true;
  return false;
}

// 0.5.24/25 saved the first request asynchronously, even after sending code.
// Their supervisors cannot identify a missing dispatch. The writer which
// introduced checkpointReceipts also made queue persistence mandatory.
// A pending replacement can veto takeover but can never supply a request.
export async function upgradeProblem(folder: string, state: PersistedKernelState | null): Promise<string | null> {
  if (!state) {
    if (await hasEntry(folder, /^history(?:\.pending)?\.json(?:\..*\.tmp)?$/)) return missingIndex;
    for (const name of [directory, 'checkpoints', 'plots']) {
      if (await hasEntry(await confined(folder, name, true), /./)) return missingIndex;
    }
  }
  if (state?.checkpointReceipts && typeof state.checkpointReceipts === 'object' && !Array.isArray(state.checkpointReceipts)) return null;
  if (state?.sessions.some(s => s.state !== 'ended') ||
    state?.cells.some(c => c.state === 'running' || c.state === 'queued')) return unfinished;
  if (await hasEntry(folder, /^state\.json\.[a-f0-9-]{36}\.tmp$/)) return state ? unfinished : missingIndex;
  for (const name of ['leases', 'remote-leases']) {
    if (await hasEntry(await confined(folder, name, true), /\.json$/)) return state ? unfinished : missingIndex;
  }
  return null;
}

export class KernelStateFile {
  private transaction = new HistoryTransaction();
  private index?: KernelRecordIndex;
  constructor(records?: ProjectRecords) {
    if (records) this.index = new KernelRecordIndex(records);
  }
  private sealed = new WeakMap<CellRecord, Ref>();
  private previous = new Set<string>();
  private sweep = true;
  private signatures = new Map<string, string>();

  async read(folder: string, retry = true, observation = false): Promise<PersistedKernelState | null> {
    const file = await confined(folder, 'state.json', true);
    let raw: string;
    try {
      if (this.index) {
        const value = this.index.read();
        if (!value) {
          const problem = await upgradeProblem(folder, null);
          requireThat(!problem, 'unavailable', problem ?? missingIndex);
          return null;
        }
        raw = JSON.stringify(value);
      } else raw = await fs.readFile(file, 'utf8');
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !retry) throw error;
      const problem = await upgradeProblem(folder, null);
      requireThat(!problem, 'unavailable', problem ?? missingIndex);
      return null;
    }
    const { notebookGeneration, ...parsed } = JSON.parse(raw);
    let state: Index = parsed;
    try { if (!this.index) await this.transaction.observe(folder, raw, notebookGeneration); }
    catch (error) {
      // The journal may already be one generation ahead of this cold read.
      if (retry) return this.read(folder, false, observation);
      throw error;
    }
    // External Notebook history predates the session index. Project its cells
    // without manufacturing a recoverable session or permitting a writer.
    if (observation && state?.sessions === undefined && Array.isArray(state?.cells)) state = { ...state, sessions: [] };
    requireThat(state && Array.isArray(state.sessions), 'invalid', 'Invalid Notebook session index.');
    if (Array.isArray(state.cells)) {
      requireThat(state.cells.every(c => Array.isArray(c.outputs)), 'invalid', invalid);
      return { ...state, cells: state.cells };
    }
    requireThat(state.cells?.format === 2 && Array.isArray(state.cells.records), 'invalid', 'Unsupported Notebook history format.');
    const cells: CellRecord[] = [];
    const reads = new Map<string, { ref: Ref; cells: CellRecord[] }>();
    for (const row of state.cells.records) {
      if (!('outputRef' in row)) {
        requireThat(Array.isArray(row.outputs), 'invalid', invalid);
        cells.push(row);
        continue;
      }
      const { outputRef: ref, ...rest } = row;
      requireThat(closed(row) && ref && !('outputs' in row), 'invalid', invalid);
      const cell = { ...rest, outputs: [] as Output[] };
      const group = reads.get(ref.sha256) ?? { ref, cells: [] };
      requireThat(group.ref.length === ref.length, 'invalid', invalid);
      group.cells.push(cell);
      reads.set(ref.sha256, group);
      cells.push(cell);
      this.sealed.set(cell, ref);
    }
    try {
      await each([...reads.values()], async group => {
        const { page, signature } = await loadOutput(folder, group.ref);
        this.signatures.set(group.ref.sha256, signature);
        for (const cell of group.cells) {
          const outputs = page.get(cell.cellId);
          requireThat(outputs, 'invalid', invalid);
          cell.outputs = outputs;
        }
      });
    } catch (error) {
      // A cold reader may have pinned a generation just before eviction.
      if (retry && (error as NodeJS.ErrnoException).code === 'ENOENT') return this.read(folder, false, observation);
      requireThat(false, 'invalid', invalid);
    }
    this.previous = new Set(reads.keys());
    return { ...state, cells };
  }

  async save(folder: string, state: PersistedKernelState, batch: number, historyEvents = 16) {
    // Freeze the complete index before yielding. Waiters arriving during I/O
    // belong to a later generation, even when their cell shares a session.
    requireThat(Number.isSafeInteger(batch) && batch > 0, 'limit', 'Choose at least one cell per output batch.');
    const candidates = state.cells.filter(c => closed(c) && c.kept >= 4096 && !this.sealed.has(c));
    const seal = candidates.length >= batch || candidates.reduce((n, c) => n + c.kept, 0) >= maxBlob;
    const fresh = new Map<string, string>();
    const bindings = new Map<CellRecord, Ref>();
    const references = new Map<string, Ref>();
    // Seal a bounded page in one file sync. Every entry carries the cell
    // identity, so an incorrect reference cannot substitute another result.
    if (seal) {
      let parts: string[] = [], members: CellRecord[] = [], size = 2;
      const flush = () => {
        if (!members.length) return;
        const text = '[' + parts.join(',') + ']';
        const ref = { sha256: digest(text), length: Buffer.byteLength(text) };
        fresh.set(ref.sha256, text);
        for (const cell of members) bindings.set(cell, ref);
        parts = []; members = []; size = 2;
      };
      for (const cell of candidates) {
        const part = JSON.stringify([cell.cellId, cell.outputs]);
        const length = Buffer.byteLength(part);
        if (length + 2 > maxBlob) continue;
        if (size + length + 1 > maxBlob || members.length >= batch) flush();
        parts.push(part); members.push(cell); size += length + 1;
      }
      flush();
    }
    const records = state.cells.map((cell): StoredCell => {
      const ref = this.sealed.get(cell) ?? bindings.get(cell);
      if (!ref) return cell;
      references.set(ref.sha256, ref);
      const { outputs: _outputs, ...rest } = cell;
      return { ...rest, outputRef: ref };
    });
    const keep = new Set(references.keys());
    const index: Index = { ...state, cells: keep.size ? { format: 2, records } : state.cells };
    // The host can receive frames during page I/O. Capture the index now.
    const snapshot = JSON.stringify(index);
    const counts = { cells: records.length, receipts: state.receipts?.length ?? 0,
      retired: Object.keys(state.retiredRuns ?? {}).length, pages: keep.size };
    if (fresh.size) {
      this.sweep = true;
      await stateDirectory(folder, directory);
      if (!this.previous.size && process.platform !== 'win32') {
        const parent = await fs.open(folder, 'r');
        try { await parent.sync(); } finally { await parent.close(); }
      }
      await each([...fresh], async ([key, data]) => {
        const file = await confined(folder, filename(key), true);
        await atomicBytes(file, data);
      });
    }
    const verifyPages = async () => {
      const dir = await confined(folder, directory);
      await each([...references], async ([key, ref]) => {
        const stat = await fs.lstat(path.join(dir, key + '.json'));
        requireThat(stat.isFile() && stat.size === ref.length, 'invalid', invalid);
        if (fresh.has(key)) this.signatures.set(key, stamp(stat));
        else if (this.signatures.get(key) !== stamp(stat)) {
          const { signature } = await loadOutput(folder, ref);
          this.signatures.set(key, signature);
        }
      });
    };
    if (this.index) {
      if (keep.size) await verifyPages();
      await this.index.save(JSON.parse(snapshot));
    } else await this.transaction.commit(folder, snapshot, counts, historyEvents, keep.size ? verifyPages : undefined);
    for (const key of this.signatures.keys()) if (!keep.has(key)) this.signatures.delete(key);
    for (const [cell, ref] of bindings) this.sealed.set(cell, ref);
    if ([...this.previous].some(key => !keep.has(key))) this.sweep = true;
    this.previous = keep;
    if (this.sweep && !this.index) {
      // A retained migration backup may still reference earlier output pages.
      // Only published references decide retention. A crash before the
      // index replacement leaves unreferenced bytes until a successful save.
      try {
        await this.collect(folder, keep);
        this.sweep = false;
      } catch { /* Retry collection on the next successful commit. */ }
    }
  }

  private async collect(folder: string, keep: Set<string>) {
    const dir = await confined(folder, directory, true);
    const names = await fs.readdir(dir).catch(e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    for (const name of names) {
      const match = /^([0-9a-f]{64})\.json(\.[0-9a-f-]{36}\.tmp)?$/.exec(name);
      if (match && (match[2] || !keep.has(match[1]!))) await fs.unlink(path.join(dir, name));
    }
  }
}

// A fully hydrated copy for offline backups and rollback on a separate
// project copy. Preserve exact identities and cursors, unlike a display read.
export function exportInlineKernelState(projectRoot: string) {
  return readProjectState(projectRoot, false);
}

export async function readProjectState(projectRoot: string, observation: boolean, records?: ProjectRecords) {
  const folder = await confined(projectRoot, '.rho/plugins/kernel', true);
  try { await fs.lstat(folder); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    requireThat(!records?.read('notebook', 'index'), 'unavailable', 'Notebook files are missing. Restore the matching project backup.');
    return null;
  }
  return new KernelStateFile(records).read(folder, true, observation);
}
