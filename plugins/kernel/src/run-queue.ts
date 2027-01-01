import * as fs from 'node:fs/promises';
import path from 'node:path';
import type { KernelHostPorts } from './index.js';
import { type Language, type CellRecord, requestKey } from './kernel-types.js';
import { ended, id } from './runner-io.js';
import { runRequestDigest } from './kernel-history.js';
import { requireThat, now } from '@rho-workspace/plugin-contracts';
import { notebookPattern } from './contract.js';

type RunPorts = Pick<KernelHostPorts,
  | 'cells' | 'exclusive' | 'limits' | 'load' | 'queue'
  | 'receipts' | 'save' | 'sessionFor' | 'waiters' | 'writing'
>;

type QueuePorts = Pick<KernelHostPorts,
  | 'cells' | 'ensure' | 'limits' | 'options' | 'plots'
  | 'pump' | 'receipts' | 'retiredRuns' | 'save' | 'upsertReceipt'
>;

export async function run(this: RunPorts, input: { keepOutput?: boolean; language: Language; code: string; purpose?: string; notebook?: string; replaces?: string; changeId: string; by: string; waitMs?: number; place?: string; expectedPlaceAt?: string; interpreter?: string; restore?: boolean }) {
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

export async function queue(this: QueuePorts, input: { keepOutput?: boolean; language: Language; code: string; purpose?: string; notebook?: string; replaces?: string; changeId: string; by: string; place?: string; expectedPlaceAt?: string; interpreter?: string; restore?: boolean }): Promise<{ cell: CellRecord; evicted?: boolean }> {
  const reqDigest = runRequestDigest(input);
  const known = this.cells.find(c => c.changeId === input.changeId && c.by === input.by);
  const knownReceipt = this.receipts.find(r => r.changeId === input.changeId && r.by === input.by);
  if (known) {
    if (knownReceipt) {
      requireThat(knownReceipt.requestDigest === reqDigest, 'conflict', 'This change identity already names a different cell.');
    } else {
      requireThat(
        !input.keepOutput && input.expectedPlaceAt === undefined
        && known.code === input.code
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
  const live = await this.ensure(input.language, input.by, input.place, input.interpreter, input.notebook, input.restore, input.expectedPlaceAt);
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
  // Reserve at queue time, before the first output arrives. The existing
  // project cell store owns these bytes and releases them with the cell.
  let outputRetention: CellRecord['outputRetention'];
  if (input.keepOutput) {
    const { maxOutputBytes, maxSavedOutputBytes, maxProjectSavedOutputBytes } = this.limits;
    const reserved = this.cells.reduce((n, c) => n + (c.outputRetention === 'extended'
      ? ended(c.state) ? c.kept : maxSavedOutputBytes : 0), 0);
    outputRetention = maxSavedOutputBytes >= maxOutputBytes && reserved + maxSavedOutputBytes <= maxProjectSavedOutputBytes
      ? 'extended' : 'capacity';
  }
  live.record.cells++;
  const cell: CellRecord = { cellId: id('k-'), changeId: input.changeId, by: input.by, sessionId: live.record.sessionId, language: input.language, code: input.code, purpose: input.purpose?.trim().slice(0, 200) || null,
    ...(outputRetention ? { outputRetention } : {}),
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
