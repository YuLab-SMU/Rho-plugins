import { fileMetadata } from '@rho-workspace/plugin-contracts';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import type { KernelHostPorts } from './index.js';
import { requireThat, now, confined, digest, atomicBytes } from '@rho-workspace/plugin-contracts';
import type { Places, Language } from './kernel-types.js';
import { sampleResources } from './session-resources.js';
import { sessionSummarySnapshot } from './kernel-history.js';
import { slot, within } from './runner-io.js';
import { slurmTiming } from './slurm-time.js';
import { type Place, checkCommand, type PlaceCheck, readCheck, listCommand, readList, copyCommand, readCopy, type Copy } from './places.js';
import { FileConnection } from './file-connection.js';
import { type ServerFolder, type ServerWrite, transferDocument } from './remote-document.js';

type ResourcesPorts = Pick<KernelHostPorts,
  | 'armSlurmSave' | 'changed' | 'closingFiles' | 'limits' | 'live'
  | 'resourceReads' | 'touchPlaceHeartbeat' | 'transport'
>;

type SetPlacePorts = Pick<KernelHostPorts,
  | 'afterSave' | 'checkpoints' | 'disconnectFiles' | 'endRunnerInput' | 'exclusive'
  | 'finish' | 'hoploom' | 'limits' | 'live' | 'load'
  | 'placeState' | 'receipts' | 'save' | 'savePlaces' | 'signal'
  | 'stopSupervisor' | 'upsertReceipt'
>;

type CheckPorts = Pick<KernelHostPorts,
  | 'limits' | 'placeOf' | 'placeState' | 'savePlaces' | 'transport'
>;

type BrowsePorts = Pick<KernelHostPorts,
  | 'closingFiles' | 'fileLinks' | 'hoploom' | 'limits' | 'root'
>;

type ConnectFilesPorts = Pick<KernelHostPorts,
  | 'browse' | 'closingFiles' | 'disconnectFiles' | 'fileLinks' | 'limits'
  | 'placeState'
>;

type ListPorts = Pick<KernelHostPorts,
  | 'browse' | 'limits' | 'placeOf' | 'touchPlaceHeartbeat' | 'transport'
>;

type ServerDocumentPorts = Pick<KernelHostPorts,
  | 'browse' | 'exclusive' | 'limits' | 'placeOf' | 'transport'
>;

type CopyPorts = Pick<KernelHostPorts,
  | 'exclusive' | 'limits' | 'placeOf' | 'placeState' | 'root'
  | 'savePlaces' | 'transport'
>;

// The places a session can run in, where each language's next session starts (this machine
// unless chosen), and the files copied from them.
export function placeState(this: Pick<KernelHostPorts, 'folder' | 'options' | 'placesRead'>) {
  return this.placesRead ??= this.folder().then(async folder => {
    const state = await (this.options.metadata ?? fileMetadata).readJson<Partial<Places>>(path.join(folder, 'places.json'), {});
    // Places named before Hoploom was known are reached with ssh.
    return {
      places: (state.places ?? []).map(p => ({
        ...p,
        via: p.via ?? 'ssh',
        lastHeartbeatAt: p.lastHeartbeatAt ?? (p.check?.ok ? p.check.at : null),
      })),
      use: { r: state.use?.r ?? 'local', python: state.use?.python ?? 'local' },
      copies: state.copies ?? [],
    };
  });
}
export function savePlaces(this: Pick<KernelHostPorts, 'folder' | 'options' | 'placesWriting'>, state: Places) {
  this.placesWriting = this.placesWriting.catch(() => {}).then(async () => (this.options.metadata ?? fileMetadata).atomicJson(path.join(await this.folder(), 'places.json'), state));
  return this.placesWriting.then(() => this.options.onChange?.());
}
export function touchPlaceHeartbeat(this: Pick<KernelHostPorts, 'placeState' | 'savePlaces'>, placeId: string, at = now(), immediate = false) {
  void this.placeState().then(state => {
    const current = state.places.find(p => p.placeId === placeId);
    if (!current) return;
    if (!immediate && current.lastHeartbeatAt && Date.parse(at) - Date.parse(current.lastHeartbeatAt) < 15_000) return;
    current.lastHeartbeatAt = at;
    return this.savePlaces(state);
  }).catch(() => {});
}
export async function placeOf(this: Pick<KernelHostPorts, 'placeState'>, placeId: string) {
  const place = (await this.placeState()).places.find(p => p.placeId === placeId);
  requireThat(place, 'not_found', `No place is named ${placeId}. Read kernel.places for the places there are.`);
  return structuredClone(place);
}
export async function resources(this: ResourcesPorts, sessionId: string) {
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
      live.record.lastHeartbeatAt = sample.at;
      if (live.place) this.touchPlaceHeartbeat(live.place.placeId, sample.at);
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

export async function places(this: Pick<KernelHostPorts, 'placeState'>) { return structuredClone(await this.placeState()); }

// Naming a place, removing one, and choosing where each language's next session starts. A
// place a live session runs in is not removed; changing where it is leaves that session there.
// A server Hoploom manages is reached through it unless ssh is named: Hoploom holds its
// login and settings, which ssh alone does not have. A place on such a server stays with
// Hoploom when it is changed on the same server, even while Hoploom cannot be asked.
export async function setPlace(this: SetPlacePorts, input: { place?: { placeId: string; label?: string; via?: Place['via']; destination: string; folder: string; setup?: string; slurm?: Place['slurm'] | null }; remove?: string; force?: boolean; use?: Partial<Record<Language, string>> }, by: string) {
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
      const next: Place = {
        ...(slurm ? { slurm } : {}),
        placeId: p.placeId,
        label: p.label?.trim() || p.placeId,
        via,
        destination,
        folder: p.folder,
        setup,
        by,
        at: now(),
        check: same ? known.check : null,
        lastHeartbeatAt: same ? (known.lastHeartbeatAt ?? (known.check?.ok ? known.check.at : null)) : null,
      };
      if (known && (known.destination !== destination || known.folder !== p.folder || known.via !== via)) {
        // The local files stay, but they no longer describe this source.
        state.copies = state.copies.filter(c => c.placeId !== p.placeId);
      }
      this.disconnectFiles(p.placeId);
      state.places = known ? state.places.map(x => x === known ? next : x) : [...state.places, next];
    }
    if (input.remove) {
      const boundCheckpoints = this.checkpoints.filter(c => c.place?.placeId === input.remove);
      const boundLive = [...this.live.entries()].filter(([, l]) => l.place?.placeId === input.remove);
      if (!input.force) {
        requireThat(boundCheckpoints.length === 0, 'conflict', 'Discard the saved checkpoints at this place before removing it.');
        requireThat(boundLive.length === 0, 'conflict', 'A live session runs there. Stop it before removing the place.');
      } else if (boundCheckpoints.length > 0 || boundLive.length > 0) {
        const stoppedAt = now();
        for (const [key, live] of boundLive) {
          live.stopping = true;
          clearTimeout(live.timer);
          clearTimeout(live.release);
          clearTimeout(live.slurmTimer);
          this.stopSupervisor(live);
          this.endRunnerInput(live);
          void this.signal(live, 'SIGTERM');
          if (live.child) {
            for (const stream of live.child.stdio) stream?.removeAllListeners('data');
            live.child.removeAllListeners('close');
          }
          if (live.remoteShim) void fs.rm(live.remoteShim.leaseFile, { force: true }).catch(() => {});
          Object.assign(live.record, {
            state: 'ended',
            endedAt: stoppedAt,
            ending: 'stopped',
            stop: { by, at: stoppedAt },
            problem: live.record.problem ?? 'Environment removed.',
          });
          if (live.current) {
            Object.assign(live.current, { state: 'unknown', endedAt: stoppedAt, problem: 'Environment removed while this cell ran.' });
            this.upsertReceipt(live.current);
            this.finish(live.current);
          }
          for (const cell of live.queue) {
            Object.assign(cell, { state: 'not-run', endedAt: stoppedAt, problem: 'Environment removed before this cell ran.' });
            this.upsertReceipt(cell);
            this.finish(cell);
          }
          live.queue.length = 0;
          live.current = null;
          const snap = sessionSummarySnapshot(live.record);
          for (const r of this.receipts) if (r.session && r.sessionId === live.record.sessionId) r.session = snap;
          live.resolveReady();
          live.settle();
          this.live.delete(key);
        }
        if (boundCheckpoints.length > 0) {
          this.checkpoints = this.checkpoints.filter(c => c.place?.placeId !== input.remove);
        }
        await this.save();
        this.afterSave();
      }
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
export async function check(this: CheckPorts, placeId: string, by: string) {
  const place = await this.placeOf(placeId), started = Date.now();
  const run = await this.transport(place).run(place, checkCommand(place), { timeoutMs: this.limits.remoteCheckTimeoutMs, maxBytes: 65536 });
  const check: PlaceCheck = { at: now(), by, ms: Date.now() - started, ...readCheck(run) };
  const state = await this.placeState(), current = state.places.find(p => p.placeId === placeId);
  if (current && current.via === place.via && current.destination === place.destination && current.folder === place.folder && current.setup === place.setup) {
    current.check = check;
    if (check.ok) current.lastHeartbeatAt = check.at;
    await this.savePlaces(state);
  }
  return { placeId, check };
}

export function disconnectFiles(this: Pick<KernelHostPorts, 'fileLinks'>, id: string) {
  const lease = this.fileLinks.get(id);
  this.fileLinks.delete(id);
  lease?.link?.close();
}
export function browse(this: BrowsePorts, place: Place) {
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
export async function connectFiles(this: ConnectFilesPorts, placeId: string, at: string, connected: boolean) {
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
export async function list(this: ListPorts, placeId: string, sub = '') {
  requireThat(within(sub, true), 'scope', 'Name a folder within the place\'s folder, without parent steps.');
  const place = await this.placeOf(placeId);
  const link = this.browse(place);
  if (link) {
    const listing = await link.list(sub);
    const readAt = now();
    this.touchPlaceHeartbeat(placeId, readAt);
    return { placeId, path: sub, readAt, ...listing };
  }
  const run = await this.transport(place).run(place, listCommand(place, sub), { timeoutMs: this.limits.remoteListTimeoutMs, maxBytes: this.limits.remoteListBytes });
  const parsed = readList(run, this.limits.remoteEntries);
  const readAt = now();
  this.touchPlaceHeartbeat(placeId, readAt);
  return { placeId, path: sub, readAt, ...parsed };
}

// A direct document is scoped to the exact location selected in Files. It never
// creates a project file or starts a kernel. Changing a place cannot redirect a save.
export async function serverDocument(this: ServerDocumentPorts, server: ServerFolder, file: string, maxBytes: number, write?: ServerWrite) {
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
export async function copy(this: CopyPorts, placeId: string, file: string, by: string, beforeWrite?: (path: string) => Promise<void>) {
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
    const copiedAt = now();
    const copy: Copy = { placeId, path: file, to, bytes: data.length, modifiedAt, sha256: digest(data), copiedAt, by };
    state.copies = [...state.copies.filter(c => c.to !== to), copy].slice(-this.limits.maxCopies);
    const targetPlace = state.places.find(p => p.placeId === placeId);
    if (targetPlace) targetPlace.lastHeartbeatAt = copiedAt;
    await this.savePlaces(state);
    return { copy };
  });
}

// The servers the person manages with Hoploom and the skills bound to each; one skill's text.
export function servers(this: Pick<KernelHostPorts, 'hoploom'>) { return this.hoploom.servers(); }
export function serverSkill(this: Pick<KernelHostPorts, 'hoploom'>, server: string, name: string) { return this.hoploom.skill(server, name); }
