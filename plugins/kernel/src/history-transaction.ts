import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { confined, digest, requireThat } from '@rho-workspace/plugin-contracts';

// One application writer under the project lease. This is the Notebook's
// commit history, never an instruction to send a request to a runner.
type Event = {
  generation: number; sha256: string; previous: string | null;
  cells: number; receipts: number; retired: number; pages: number;
};
type Journal = { version: 1; committed: Event[] };
const name = 'history.json', pending = 'history.pending.json';
const mismatch = 'Notebook history does not match its commit record. Preserve the files and restore the matching backup before continuing.';
const isHash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const valid = (e: Event) => !!e && Number.isSafeInteger(e.generation) && e.generation > 0 &&
  isHash(e.sha256) && (e.previous === null || isHash(e.previous)) &&
  [e.cells, e.receipts, e.retired, e.pages].every(n => Number.isSafeInteger(n) && n >= 0);

async function journal(folder: string, filename: string): Promise<Journal | undefined> {
  const file = await confined(folder, filename, true);
  const stat = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat) return;
  requireThat(stat.isFile() && stat.size <= 65536, 'unavailable', mismatch);
  const { body, checksum } = JSON.parse(await fs.readFile(file, 'utf8'));
  requireThat(body?.version === 1 && Array.isArray(body.committed) && body.committed.length > 0 &&
    body.committed.length <= 128 && digest(JSON.stringify(body)) === checksum, 'unavailable', mismatch);
  const events: Event[] = body.committed;
  requireThat(events.every((e, i) => valid(e) && (!i || (events[i - 1]!.generation + 1 === e.generation &&
    e.previous === events[i - 1]!.sha256))), 'unavailable', mismatch);
  return body;
}

// On Darwin, libuv requests a device-wide flush for every sync(). Commit
// the journal with synchronized file-integrity writes first. Then flush the
// index on the same volume, before publishing either file. Keep the separate
// directory sync after all renames. Other systems retain both file syncs.
const syncJournal = process.platform === 'darwin' && !!constants.O_SYNC;
async function stageJournal(file: string, bytes: string) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  let synchronous = syncJournal;
  let handle;
  try { handle = await fs.open(file, synchronous ? flags | constants.O_SYNC : flags, 0o600); }
  catch (error: any) {
    if (!synchronous || !['ENOTSUP', 'EINVAL', 'EOPNOTSUPP'].includes(error.code)) throw error;
    synchronous = false;
    handle = await fs.open(file, flags, 0o600);
  }
  try {
    await handle.writeFile(bytes);
    if (!synchronous) await handle.sync();
  } finally { await handle.close(); }
}

async function stageIndex(file: string, bytes: Buffer, journal: Promise<void>) {
  const h = await fs.open(file, 'wx', 0o600);
  try {
    await h.writeFile(bytes);
    if (syncJournal) await journal;
    await h.sync();
  } finally { await h.close(); }
}

async function syncFolder(folder: string) {
  if (process.platform === 'win32') return;
  const d = await fs.open(folder, 'r');
  try { await d.sync(); } finally { await d.close(); }
}

export class HistoryTransaction {
  private committed: Event[] = [];
  private previous: string | null = null;
  private uncertain?: Event;
  private needsPromotion = false;

  // Passive reads only reconcile the index. A writer may finish a pending
  // rename under the project lease, without replaying any code.
  async observe(folder: string, bytes: string, generation: unknown) {
    const log = await journal(folder, name);
    const head = log?.committed.at(-1);
    const sha = digest(bytes);
    let events = log?.committed ?? [];
    let promote = false;
    if (!head || head.sha256 !== sha || head.generation !== generation) {
      const staged = await journal(folder, pending);
      const next = staged?.committed.at(-1);
      if (!head && generation === undefined) {
        requireThat(!next || (next.generation === 1 && next.previous === sha), 'unavailable', mismatch);
      } else {
        requireThat(next && next.sha256 === sha && next.generation === generation &&
          next.generation === (head?.generation ?? 0) + 1 && (!head || next.previous === head.sha256),
          'unavailable', mismatch);
        events = staged!.committed;
        promote = true;
      }
    }
    this.committed = events;
    this.needsPromotion = promote;
    this.previous = sha;
    this.uncertain = undefined;
  }

  async commit(folder: string, snapshot: string, counts: Pick<Event, 'cells'|'receipts'|'retired'|'pages'>,
    keep: number, verifyPages?: () => Promise<void>) {
    requireThat(Number.isSafeInteger(keep) && keep >= 1 && keep <= 128, 'limit',
      'Choose 1 to 128 Notebook commit events.', { limit: 'maxHistoryEvents', maximum: 128 });
    const file = path.join(folder, 'state.json');
    const [target, prepared] = await Promise.all([
      confined(folder, name, true), confined(folder, pending, true),
    ]);
    // Recovery can publish a previous pending history. Keep its preflight
    // ahead of reconciliation, just as for an ordinary index replacement.
    if (verifyPages && (this.uncertain || this.needsPromotion)) {
      await verifyPages();
      verifyPages = undefined;
    }
    if (this.uncertain) {
      const bytes = await fs.readFile(await confined(folder, 'state.json', true), 'utf8').catch(e => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      const actual = bytes === null ? null : digest(bytes);
      requireThat(actual === this.previous || actual === this.uncertain.sha256, 'unavailable', mismatch);
      if (bytes !== null) await this.observe(folder, bytes, JSON.parse(bytes).notebookGeneration);
      else this.uncertain = undefined;
    }
    if (this.needsPromotion) {
      this.uncertain = this.committed.at(-1);
      await fs.rename(prepared, target);
      await syncFolder(folder);
      this.needsPromotion = false;
      this.uncertain = undefined;
    }
    const generation = (this.committed.at(-1)?.generation ?? 0) + 1;
    const bytes = Buffer.from('{"notebookGeneration":' + generation + ',' + snapshot.slice(1) + '\n');
    const event: Event = { generation, sha256: digest(bytes), previous: this.previous, ...counts };
    const body: Journal = { version: 1, committed: [...this.committed, event].slice(-keep) };
    const record = JSON.stringify({ body, checksum: digest(JSON.stringify(body)) }) + '\n';
    // The index rename selects the generation. Acknowledge only after
    // the final directory sync.
    const indexTmp = file + '.' + randomUUID() + '.tmp';
    const logTmp = target + '.' + randomUUID() + '.tmp';
    try {
      const log = stageJournal(logTmp, record);
      // Only private staging overlaps the page checks. Drain all work on
      // error before cleanup or a later writer can reuse the directory.
      const writes = await Promise.allSettled([log, stageIndex(indexTmp, bytes, log), verifyPages?.()]);
      for (const w of writes) if (w.status === 'rejected') throw w.reason;
      this.uncertain = event;
      await fs.rename(logTmp, prepared);
      await fs.rename(indexTmp, file);
      await fs.rename(prepared, target);
      await syncFolder(folder);
      this.uncertain = undefined;
      this.committed = body.committed;
      this.previous = event.sha256;
    } catch (error) {
      await Promise.allSettled([indexTmp, logTmp].map(f => fs.rm(f, { force: true })));
      throw error;
    }
  }
}
