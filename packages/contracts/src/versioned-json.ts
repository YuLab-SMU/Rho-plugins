import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { confined, digest, requireThat } from './common.js';
import { stageFile, syncDirectory } from './durable-file.js';

// Standalone file owners only. The index rename selects a generation. A
// bounded sidecar detects a lost index or a backup from another generation.
// The caller serializes writes and supplies its own generation field and
// non-negative counters. Never use this alongside a ProjectRecords writer.
type Event = { generation: number; sha256: string; previous: string | null } & Record<string, unknown>;
type Journal = { version: 1; committed: Event[] };
const name = 'history.json', pending = 'history.pending.json';
const isHash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const valid = (e: Event, counters: readonly string[]) => !!e && Number.isSafeInteger(e.generation) && e.generation > 0 &&
  isHash(e.sha256) && (e.previous === null || isHash(e.previous)) &&
  counters.every(key => Number.isSafeInteger(e[key]) && (e[key] as number) >= 0);

async function journal(folder: string, filename: string, counters: readonly string[], mismatch: string): Promise<Journal | undefined> {
  const file = await confined(folder, filename, true);
  const stat = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat) return;
  requireThat(stat.isFile() && stat.size <= 65536, 'unavailable', mismatch);
  const { body, checksum } = JSON.parse(await fs.readFile(file, 'utf8'));
  requireThat(body?.version === 1 && Array.isArray(body.committed) && body.committed.length > 0 &&
    body.committed.length <= 128 && digest(JSON.stringify(body)) === checksum, 'unavailable', mismatch);
  const events: Event[] = body.committed;
  requireThat(events.every((e, i) => valid(e, counters) && (!i || (events[i - 1]!.generation + 1 === e.generation &&
    e.previous === events[i - 1]!.sha256))), 'unavailable', mismatch);
  return body;
}

// On Darwin, libuv requests a device-wide flush for every sync(). Commit
// the journal with synchronized file-integrity writes first. Then flush the
// index on the same volume, before publishing either file. Keep the separate
// directory sync after all renames. Other systems retain both file syncs.
async function stageJournal(file: string, bytes: string, synchronous: boolean) {
  const { constants } = fs;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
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

export class VersionedJsonIndex<K extends string> {
  constructor(private field: string, private counters: readonly K[], private mismatch: string) {
    requireThat(/^[a-zA-Z][a-zA-Z0-9_]*$/.test(field) && counters.every(k => !['generation', 'sha256', 'previous'].includes(k)),
      'invalid', 'Invalid index history fields.');
  }
  private committed: Event[] = [];
  private previous: string | null = null;
  private uncertain?: Event;
  private needsPromotion = false;

  async read(folder: string, retry = true): Promise<Record<string, unknown> | null> {
    const file = await confined(folder, 'state.json', true);
    const bytes = await fs.readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT' || !retry) throw error;
      return null;
    });
    if (bytes === null) return null;
    const { [this.field]: generation, ...state } = JSON.parse(bytes);
    try { await this.observe(folder, bytes, generation); }
    catch (error) {
      // A concurrent replacement may have advanced the sidecar.
      if (retry) return this.read(folder, false);
      throw error;
    }
    return state;
  }

  // Passive reads only reconcile the index. A writer may finish a pending
  // rename under the project lease, without replaying any code.
  private async observe(folder: string, bytes: string, generation: unknown) {
    const { mismatch, counters } = this;
    const log = await journal(folder, name, counters, mismatch);
    const head = log?.committed.at(-1);
    const sha = digest(bytes);
    let events = log?.committed ?? [];
    let promote = false;
    if (!head || head.sha256 !== sha || head.generation !== generation) {
      const staged = await journal(folder, pending, counters, mismatch);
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

  async save(folder: string, snapshot: string, counts: Record<K, number>,
    keep: number, verifyPages?: () => Promise<void>) {
    const { mismatch } = this;
    requireThat(snapshot.startsWith('{') && snapshot.endsWith('}') && Object.keys(counts).length === this.counters.length &&
      this.counters.every(k => Number.isSafeInteger(counts[k]) && counts[k] >= 0), 'invalid', 'Invalid index snapshot.');
    requireThat(Number.isSafeInteger(keep) && keep >= 1 && keep <= 128, 'limit',
      'Choose 1 to 128 commit events.', { limit: 'maxHistoryEvents', maximum: 128 });
    const file = await confined(folder, 'state.json', true);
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
      const bytes = await fs.readFile(file, 'utf8').catch(e => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      const actual = bytes === null ? null : digest(bytes);
      requireThat(actual === this.previous || actual === this.uncertain.sha256, 'unavailable', mismatch);
      if (bytes !== null) await this.observe(folder, bytes, JSON.parse(bytes)[this.field]);
      else this.uncertain = undefined;
    }
    if (this.needsPromotion) {
      this.uncertain = this.committed.at(-1);
      await fs.rename(prepared, target);
      await syncDirectory(folder);
      this.needsPromotion = false;
      this.uncertain = undefined;
    }
    const generation = (this.committed.at(-1)?.generation ?? 0) + 1;
    const bytes = Buffer.from('{"' + this.field + '":' + generation + (snapshot === '{}' ? '}' : ',' + snapshot.slice(1)) + '\n');
    const event: Event = { generation, sha256: digest(bytes), previous: this.previous, ...counts };
    const body: Journal = { version: 1, committed: [...this.committed, event].slice(-keep) };
    const record = JSON.stringify({ body, checksum: digest(JSON.stringify(body)) }) + '\n';
    requireThat(Buffer.byteLength(record) <= 65536, 'limit', 'Index history exceeds 65536 bytes. Retain fewer events.');
    // The index rename selects the generation. Acknowledge only after
    // the final directory sync.
    const indexTmp = file + '.' + randomUUID() + '.tmp';
    const logTmp = target + '.' + randomUUID() + '.tmp';
    try {
      // Browser entries share schemas from this package. Access native
      // globals only when executing a standalone file write.
      const syncJournal = process.platform === 'darwin' && !!fs.constants.O_SYNC;
      const log = stageJournal(logTmp, record, syncJournal);
      // Only private staging overlaps the page checks. Drain all work on
      // error before cleanup or a later writer can reuse the directory.
      const writes = await Promise.allSettled([log, stageFile(indexTmp, bytes, syncJournal ? log : undefined), verifyPages?.()]);
      for (const w of writes) if (w.status === 'rejected') throw w.reason;
      this.uncertain = event;
      await fs.rename(logTmp, prepared);
      await fs.rename(indexTmp, file);
      await fs.rename(prepared, target);
      await syncDirectory(folder);
      this.uncertain = undefined;
      this.committed = body.committed;
      this.previous = event.sha256;
    } catch (error) {
      await Promise.allSettled([indexTmp, logTmp].map(f => fs.rm(f, { force: true })));
      throw error;
    }
  }
}
