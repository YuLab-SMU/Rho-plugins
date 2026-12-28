import { now, requireThat } from '@rho-workspace/plugin-contracts';
import type { KernelHostPorts } from './index.js';
import { requestKey, checkpointDigest, type CheckpointInput, type CheckpointRecord, type CheckpointReceipt,
  type PersistedKernelState, type SessionRecord, type Language, type Live, type Variable } from './kernel-types.js';
import { checkpointFailed } from './kernel-history.js';
import { notebookPattern } from './contract.js';
import type { Place } from './places.js';
import { checkpointRequest, type CheckpointRunner } from './checkpoint-runner.js';
import { checkpointDirectory, copyCheckpoint } from './checkpoint-store.js';
import { scopeKey, ended, slot, id, sessionName } from './runner-io.js';
import { slurmTiming } from './slurm-time.js';

type CheckpointPorts = CheckpointRunner & Pick<KernelHostPorts,
  | 'afterSave' | 'cells' | 'changed' | 'closingFiles' | 'exclusive'
  | 'folder' | 'live' | 'load' | 'options'
  | 'placeOf' | 'placeState' | 'root' | 'save' | 'sessions'
  | 'transport' | 'writing'
>;

function findCheckpoint(records: readonly CheckpointRecord[], language: Language, notebook?: string | null, placeId = 'local') {
  return records.find(c => c.language === language && (c.notebook ?? null) === (notebook ?? null)
    && (c.place?.placeId ?? 'local') === placeId);
}

// Selection is local to the notebook and place. An explicit fresh start also
// prevents a later implicit start from reviving the old workspace.
export function selectRestore(records: readonly CheckpointRecord[], language: Language, notebook: string | undefined,
  chosen: string, explicitPlace: boolean, restore?: boolean) {
  const existing = findCheckpoint(records, language, notebook, chosen);
  if (!existing && !explicitPlace && restore !== false) {
    const branch = records.find(c => c.forkedFrom && c.autoRestore && c.language === language && c.notebook === notebook);
    requireThat(!branch, 'conflict', 'Select ' + (branch?.place?.placeId ?? 'local') + ' before starting this fork.');
  }
  requireThat(restore !== true || existing, 'not_found', 'There is no checkpoint for this notebook at the selected place.');
  if (!existing) return null;
  if (restore !== undefined) existing.autoRestore = restore;
  return existing.autoRestore ? existing : null;
}

export class KernelCheckpoints {
  records: CheckpointRecord[] = [];
  private receipts = new Map<string, CheckpointReceipt>();

  constructor(private readonly host: CheckpointPorts) {}

  hydrate(state: PersistedKernelState) {
    this.records = state.checkpoints ?? [];
    this.receipts = new Map(Object.entries(state.checkpointReceipts ?? {}));
    // Import still-visible identities on upgrade before an automatic save can replace them.
    for (const c of this.records) if (c.changeId) {
      const key = requestKey(c.by, c.changeId);
      if (this.receipts.has(key)) continue;
      const legacyPlace = c.place?.placeId ?? 'local';
      const requestDigest = checkpointDigest({ language: c.language, purpose: c.purpose ?? undefined,
        notebook: c.forkedFrom ? c.forkedFrom.notebook ?? undefined : c.notebook,
        forkTo: c.forkedFrom ? c.notebook : undefined, fromCheckpointId: c.forkedFrom?.checkpointId }, legacyPlace);
      this.receipts.set(key, { requestDigest, checkpointId: c.checkpointId, legacyPlace });
    }
  }

  snapshot() {
    return { checkpoints: this.records, checkpointReceipts: Object.fromEntries(this.receipts) };
  }

  checkpointOf(language: Language, notebook?: string | null, placeId = 'local') {
    return findCheckpoint(this.records, language, notebook, placeId);
  }

  private async checkpointPath(c: Pick<CheckpointRecord, 'language' | 'notebook' | 'checkpointId' | 'place' | 'via'>,
    action: 'prepare' | 'read' | 'remove', place: Place | null) {
    requireThat(c.place ? place && c.place.placeId === place.placeId && c.place.destination === place.destination &&
      c.place.folder === place.folder && c.via === place.via : !place, 'conflict',
      'The checkpoint belongs to another place or the destination changed. Restore its original place before continuing.');
    return checkpointDirectory(this.host.root, await this.host.folder(), scopeKey(c.language, c.notebook), c.checkpointId,
      place ? { place, transport: this.host.transport(place) } : null, action, this.host.limits.remoteListTimeoutMs);
  }

  // One host timer for this exact allocation. It never starts/attaches a runner,
  // queries the scheduler or depends on a mounted Sessions view.
  armSlurmSave(live: Live, afterCell = false) {
    const record = live.record;
    if (!record.place?.slurm || !record.jobId || !live.remoteShim || live.remoteShim.detached ||
        live.detaching || live.stopping || live.processExited || record.state === 'starting' || this.host.closingFiles) return;
    clearTimeout(live.slurmTimer);
    // A lease written before the allocation clock was recorded has only a request time.
    const timing = record.slurmTime ??= { ...slurmTiming(Date.parse(record.startedAt), record.place.slurm.minutes, this.host.limits.slurmCheckpointLeadMs), status: 'scheduled' };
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
      void this.host.exclusive(async () => {
        if (live.slurmTimer !== timer || this.host.live.get(slot(record.language, record.notebook)) !== live ||
            live.detaching || live.stopping || live.processExited || live.remoteShim?.detached || this.host.closingFiles) return;
        if (Date.now() < Date.parse(timing.saveAt)) { this.armSlurmSave(live); return; }
        if (Date.now() >= Date.parse(timing.endAt)) timing.status = 'missed';
        else if (live.current || live.queue.length || record.state !== 'idle') timing.status = 'waiting';
        else if (this.hasCurrentCheckpoint(record)) timing.status = 'saved';
        else {
          timing.status = 'saving';
          this.host.changed();
          timing.status = await this.autoCheckpoint(live, 'system:slurm', 'Save before the Slurm time limit for job ' + record.jobId);
        }
        this.host.changed();
      }).catch(() => {
        timing.status = 'failed';
        this.host.options.onChange?.();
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

  async autoCheckpoint(live: Live, by: string, purpose: string | null = null): Promise<'saved' | 'failed' | 'empty'> {
    const record = live.record;
    if (record.variables.length || record.variablesOmitted) {
      const saving = live.lookups.then(() => this.captureCheckpoint(live, { by, purpose, changeId: null, auto: true }));
      live.lookups = saving.then(() => {}, () => {});
      if (await saving.catch(() => null)) return 'saved';
      record.problem = checkpointFailed;
    }
    // A failed save or an empty workspace must not resurrect old values.
    const prev = this.checkpointOf(record.language, record.notebook, record.place?.placeId);
    if (prev?.autoRestore) { prev.autoRestore = false; await this.host.save(); }
    if (record.variables.length || record.variablesOmitted) return 'failed';
    if (record.problem === checkpointFailed) record.problem = null;
    return 'empty';
  }

  private async captureCheckpoint(live: Live, opts: { by: string; purpose: string | null; changeId: string | null; auto: boolean; forkTo?: string; requestDigest?: string }): Promise<CheckpointRecord | null> {
    if (live.remoteShim?.detached || live.stopping || live.processExited || live.record.state !== 'idle' || live.current || live.queue.length) return null;
    const limits = this.host.limits;
    const maxBytes = opts.auto ? limits.checkpointAutoBytes : limits.checkpointManualBytes;
    const maxObjectBytes = opts.auto ? limits.checkpointAutoObjectBytes : limits.checkpointManualObjectBytes;
    const timeoutMs = opts.auto ? limits.checkpointAutoTimeoutMs : limits.checkpointManualTimeoutMs;
    const ckptId = id('ckpt-');
    // A running session reports an expanded working directory. Match future
    // starts against the configured folder (e.g. ~/work), independent of cwd.
    const place = live.place && { placeId: live.place.placeId, label: live.place.label,
      destination: live.place.destination, folder: live.place.folder };
    if (live.place) {
      const configured = await this.host.placeOf(live.place.placeId);
      requireThat(configured.destination === live.place.destination && configured.folder === live.place.folder &&
        configured.via === live.place.via, 'conflict', 'The place changed after this session started.');
    }
    const notebook = opts.forkTo ?? live.record.notebook;
    const target = { ...live.record, notebook, place, via: live.place?.via, checkpointId: ckptId };
    const targetDir = await this.checkpointPath(target, 'prepare', live.place);
    // The remote folder check can outlive a connection or the job itself.
    requireThat(!live.detaching && !live.remoteShim?.detached && !live.stopping && !live.processExited && !live.looking,
      'unavailable', 'The session became unavailable while preparing the checkpoint.');
    const msg = await checkpointRequest(this.host, live, targetDir, timeoutMs, { op: 'checkpoint', maxBytes, maxObjectBytes });
    if (!msg?.ok) {
      await this.checkpointPath(target, 'remove', live.place).catch(() => {});
      if (!opts.auto) throw Object.assign(new Error(String(msg?.problem ?? 'The checkpoint could not be saved.')), { kind: 'unavailable' });
      return null;
    }
    const lastCell = [...this.host.cells].reverse().find(c => c.sessionId === live.record.sessionId && ended(c.state));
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
    this.records = [...this.records.filter(c => c !== previous), ckpt];
    if (!opts.forkTo) {
      live.record.checkpointId = ckptId;
      if (live.record.problem === checkpointFailed) live.record.problem = null;
      const timing = live.record.slurmTime;
      if (timing && Date.now() >= Date.parse(timing.saveAt)) timing.status = 'saved';
    }
    if (opts.changeId && opts.requestDigest) {
      this.receipts.set(requestKey(opts.by, opts.changeId), { requestDigest: opts.requestDigest, checkpointId: ckptId });
    }
    await this.host.save();
    if (previous && previous.checkpointId !== ckptId) {
      await this.checkpointPath(previous, 'remove', live.place).catch(() => {});
    }
    this.host.afterSave();
    return ckpt;
  }

  async restoreInto(live: Live, ckpt: CheckpointRecord) {
    const targetDir = await this.checkpointPath(ckpt, 'read', live.place);
    const limits = this.host.limits, timeoutMs = limits.checkpointRestoreTimeoutMs;
    const msg = await checkpointRequest(this.host, live, targetDir, timeoutMs, {
      op: 'restore', packages: ckpt.packages, expectedNames: ckpt.variables.map(v => v.name),
      expectedCount: ckpt.variables.length + ckpt.variablesOmitted, expectedBytes: ckpt.bytes,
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
    await this.host.load();
    return this.host.exclusive(async () => {
      const active = this.records.filter(c => c.place && c.autoRestore);
      for (const c of active) c.autoRestore = false;
      if (active.length) await this.host.save();
      return active.length;
    });
  }

  async checkpoint(input: CheckpointInput, by: string) {
    await this.host.load();
    requireThat(input.notebook === undefined || new RegExp(notebookPattern).test(input.notebook), 'invalid', 'Name the notebook by the identity its cells carry.');
    return this.host.exclusive(async () => {
      const { forkTo, fromCheckpointId } = input;
      requireThat(fromCheckpointId === undefined || !!forkTo, 'invalid', 'Name the new notebook with forkTo.');
      if (forkTo !== undefined) {
        requireThat(new RegExp(notebookPattern).test(forkTo) && forkTo !== input.notebook &&
          !input.discard && !!input.changeId, 'invalid', 'A fork needs a different notebook identity and a changeId.');
      }
      const key = input.changeId ? requestKey(by, input.changeId) : undefined;
      const receipt = key ? this.receipts.get(key) : undefined;
      const requestDigest = checkpointDigest(input, receipt?.legacyPlace);
      if (receipt) {
        requireThat(receipt.requestDigest === requestDigest, 'conflict', 'This change identity already names a different checkpoint.');
        await this.host.writing.catch(() => this.host.save());
        if (receipt.checkpointId === null) return { checkpoint: null };
        const known = this.records.find(c => c.checkpointId === receipt.checkpointId);
        requireThat(known, 'not_found', 'Checkpoint ' + receipt.checkpointId + ' was replaced or discarded. No new checkpoint was saved.',
          { checkpointId: receipt.checkpointId });
        return { checkpoint: structuredClone(known) };
      }
      requireThat(!key || this.receipts.size < this.host.limits.maxCheckpointRequests, 'limit',
        'Checkpoint request history is full. Increase maxCheckpointRequests before submitting another identity.',
        { limit: 'maxCheckpointRequests', maximum: this.host.limits.maxCheckpointRequests });
      if (input.discard) {
        const chosen = input.place ?? (await this.host.placeState()).use[input.language] ?? 'local';
        const prev = this.checkpointOf(input.language, input.notebook, chosen);
        if (prev) {
          await this.checkpointPath(prev, 'remove', prev.place ? await this.host.placeOf(chosen) : null);
          this.records = this.records.filter(c => c !== prev);
        }
        if (key) this.receipts.set(key, { requestDigest, checkpointId: null });
        if (prev || key) await this.host.save();
        if (prev) this.host.afterSave();
        return { checkpoint: null };
      }
      if (forkTo) {
        const used = (c: { notebook?: string; language: Language }) => c.notebook === forkTo && c.language === input.language;
        requireThat(!this.host.live.has(slot(input.language, forkTo)) && !this.records.some(used) &&
          !this.host.sessions!.some(used) && !this.host.cells.some(used), 'conflict', 'Fork into an unused notebook. The destination already has work.');
        if (fromCheckpointId) {
          const source = this.records.find(c => c.checkpointId === fromCheckpointId);
          requireThat(source && source.language === input.language && source.notebook === input.notebook &&
            (!input.place || input.place === (source.place?.placeId ?? 'local')), 'conflict', 'The source checkpoint changed. Read it again.');
          const place = source.place ? await this.host.placeOf(source.place.placeId) : null;
          const copy: CheckpointRecord = { ...structuredClone(source), by, changeId: input.changeId!, notebook: forkTo,
            checkpointId: id('ckpt-'), createdAt: now(), purpose: input.purpose?.trim().slice(0, 200) || null,
            autoRestore: true, forkedFrom: { notebook: source.notebook ?? null, checkpointId: source.checkpointId } };
          const from = await this.checkpointPath(source, 'read', place);
          const to = await this.checkpointPath(copy, 'prepare', place);
          try {
            await copyCheckpoint(from, to, place ? { place, transport: this.host.transport(place) } : null,
              this.host.limits.checkpointManualTimeoutMs, this.host.limits.checkpointManualBytes);
          } catch (e) {
            await this.checkpointPath(copy, 'remove', place).catch(() => {});
            throw e;
          }
          this.records.push(copy);
          this.receipts.set(key!, { requestDigest, checkpointId: copy.checkpointId });
          await this.host.save();
          this.host.afterSave();
          return { checkpoint: structuredClone(copy) };
        }
      }
      const which = sessionName(input.language, input.notebook);
      const live = this.host.live.get(slot(input.language, input.notebook));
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
}
