import { fileMetadata } from '@rho-workspace/plugin-contracts';
import { readFileSync } from 'node:fs';
import { parseSkillFile } from '@rho-workspace/plugin-contracts';
import { skillPresentation, presentation, operationPresentation } from './presentation.js';
import { operationContracts } from './operations.js';
import { verifyFile, snapshotFile, readRange, PageVerifier } from './byte-store.js';
export { PageVerifier };
import type { FilePaths } from './paths.js';
const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));
export { ProjectPaths, type FilePaths, type SourceFolder } from './paths.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { atomicBytes, canonical, confined, digest, Fault, now, requireThat, stateDirectory, type ResourceRef, objectSchema as obj, text } from '@rho-workspace/plugin-contracts';
import { validateDeclarationEnvelope, publicResource, type Resource, type ResourceStore, type Declaration } from '@rho-workspace/plugin-contracts';

const declaredSkill = (id: string, content: string, version = '1.0') => ({ id, version, content, digest: digest(content) });
export const fileLimits = { maxCsvSnapshotBytes: 16 * 1024 * 1024, maxFileBytes: 64 * 1024 * 1024, maxResources: 1024, maxArtifactBytes: 512 * 1024 * 1024, maxReadBytes: 65536, maxReadCacheBytes: 16 * 1024 * 1024, maxSnapshotReads: 8, snapshotReadMs: 30000 };

// Cold, zero-wakeup, zero-mutation UTF-8 reader for captured or snapshotted file resources.
// Encapsulates Files' internal storage layout under .rho/plugins/.
export async function readCapturedText(
  projectRoot: string,
  ref: { id: string; version: string },
  maxBytes = 512 * 1024,
): Promise<string | null> {
  if (!/^[a-f0-9]{64}$/.test(ref.id) || !/^[a-f0-9]{64}$/.test(ref.version)) return null;
  const resolved = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const pluginsDir = '.rho/plugins';
  const candidates = [
    path.join(pluginsDir, 'restored', ref.id, ref.version),
    path.join(pluginsDir, 'snapshots', ref.version),
    path.join(pluginsDir, 'snapshots', ref.id, ref.version),
    path.join(pluginsDir, 'files', 'blobs', ref.version),
  ];
  for (const candidate of candidates) {
    try {
      const file = await confined(resolved, candidate.split(path.sep).join('/'));
      const { data: bytes } = await readRange(file, maxBytes, ref.version, 0, maxBytes);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { /* try next candidate */ }
  }
  return null;
}
// Every project can have several short-lived Files instances under its application
// writer. Keep the read/modify/replace section common to restore, register and check.
const writes = new Map<string, Promise<void>>();
export type CatalogProjection = (ordinary: Resource[], issues?: string[]) => Promise<Resource[]>;
export interface VerifiedInventory {
  manifestDigest: string;
  outputs: Array<{ path: string; bytes: number; sha256: string }>;
}
export interface VerifiedBatch extends VerifiedInventory {
  resources: Resource[];
  integrity: { state: 'verified'; files: number; checkedAt: string; manifestDigest: string; completionDeclaration: 'present'; unavailable?: Array<{ path: string; kind: string; reason: string }> };
  domain: { state: 'unchecked'; scope: string };
}
export class Files {
  limits: typeof fileLimits;
  constructor(public root: string, public projectId: string, limits: Partial<typeof fileLimits> = {}, public validators: DeclarationValidator[] = [], private paths?: FilePaths, private projectCatalog?: CatalogProjection, private verifier = new PageVerifier(), private metadata = fileMetadata) { this.limits = { ...fileLimits, ...limits }; }
  async sourceFile(relative: string, missing = false) { return this.paths ? this.paths.resolve(relative, missing) : { file: await confined(this.root, relative, missing), relative }; }
  validateDeclaration(declaration: Declaration) {
    validateDeclarationEnvelope(declaration);
    if (declaration.kind === 'file') {
      requireThat(typeof (declaration.format as any).mimeType === 'string' && (declaration.format as any).mimeType.length > 0, 'invalid', 'Declare the original file media type.');
      return;
    }
    const validator = this.validators.find(v => v.kind === declaration.kind);
    requireThat(validator, 'unavailable', 'The resource type plugin is not selected.', { kind: declaration.kind });
    validator.validate(declaration);
  }
  private async registryFile() { this.root = await fs.realpath(this.root); return path.join(await stateDirectory(this.root, '.rho/plugins'), 'resources.json'); }
  private async ordinary() {
    return this.metadata.readJson<Resource[]>(await confined(this.root, '.rho/plugins/resources.json', true), []);
  }
  // Without a diagnostic sink the catalog must be complete. In particular,
  // partial observations cannot authorize allocation, publication or cleanup.
  async list(issues?: string[]) {
    const ordinary = await this.ordinary();
    return this.projectCatalog ? this.projectCatalog(ordinary, issues) : ordinary;
  }
  async observeCatalog(select: (row: Resource) => boolean = () => true, mode: 'content' | 'presence' = 'content') {
    const issues: string[] = [];
    const rows = (await this.list(issues)).filter(select);
    const resources: Resource[] = [];
    const observed = new Map<string, Resource['availability']>();
    let remaining = this.limits.maxArtifactBytes;
    for (const row of rows) {
      if (row.availability !== 'available') { resources.push(row); continue; }
      const key = JSON.stringify([row.storage, row.version, row.bytes]);
      let availability = observed.get(key);
      if (!availability) {
        try {
          const file = await confined(this.root, row.storage);
          const stat = await fs.lstat(file);
          if (!stat.isFile() || stat.size !== row.bytes) availability = 'unknown';
          else if (mode === 'presence') availability = 'available';
          else if (stat.size > remaining) availability = 'unknown';
          else {
            remaining -= stat.size;
            await verifyFile(file, Math.min(this.limits.maxFileBytes, stat.size), row.version);
            availability = 'available';
          }
        } catch (error: any) { availability = error.code === 'ENOENT' ? 'missing' : 'unknown'; }
        observed.set(key, availability);
      }
      resources.push({ ...row, availability });
      if (availability !== 'available') issues.push('Stored resource ' + row.id + ' is ' +
        (availability === 'missing' ? 'missing.' : 'unconfirmed. Check its bytes and storage limits.'));
    }
    return { resources, ...(issues.length ? { observationIssues: [...new Set(issues)] } : {}) };
  }
  private async writing<T>(job: () => Promise<T>): Promise<T> {
    const key = await fs.realpath(this.root);
    const result = (writes.get(key) ?? Promise.resolve()).then(async () => {
      await this.reclaimUnpublished();
      return job();
    });
    const tail = result.then(() => {}, () => {});
    writes.set(key, tail);
    try { return await result; } finally { if (writes.get(key) === tail) writes.delete(key); }
  }
  // Only new snapshots named by this owner's interrupted prepare can be removed.
  // The application's operation may already be durable even if publication threw.
  private async reclaimUnpublished() {
    const file = path.join(path.dirname(await this.registryFile()), 'pending-snapshots.json');
    const staged = await this.metadata.readJson<string[] | null>(file, null);
    if (!staged) return;
    requireThat(Array.isArray(staged) && staged.length <= 128 && staged.every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)), 'condition', 'Invalid snapshot cleanup record.');
    const referenced = new Set([...(await this.ordinary()), ...(await this.list())].map(r => r.version));
    const directory = await stateDirectory(this.root, '.rho/plugins/snapshots');
    for (const version of staged) if (!referenced.has(version)) await fs.rm(path.join(directory, version), { force: true });
    for (const name of await fs.readdir(directory)) {
      if (/^\.partial-[0-9a-f-]{36}$/.test(name)) await fs.rm(path.join(directory, name), { force: true });
    }
    await this.metadata.remove(file);
  }
  // An observation is independent of the original path. Registration deliberately
  // retains its live-file check; capture imports verified bytes under a new identity.
  async capture(relative: string, options: { expectedDigest?: string; declaration?: Declaration; maxBytes?: number; describe?: (data: Buffer, path: string) => Declaration } = {}) {
    requireThat(!path.isAbsolute(relative) && !relative.split(/[\\/]/).some(p => ['..', '.rho', '.git'].includes(p)), 'scope', 'Capture an ordinary project file outside internal state.');
    const source = await this.sourceFile(relative);
    requireThat(await fs.realpath(source.file) === source.file, 'scope', 'A capture cannot follow a symbolic link.');
    const maximum = Math.min(options.maxBytes ?? 8 * 1024 * 1024, this.limits.maxFileBytes);
    const checked = await verifyFile(source.file, maximum, options.expectedDigest);
    const { data } = await readRange(source.file, maximum, checked.digest, 0, checked.bytes);
    const declaration = options.declaration ?? options.describe?.(data, source.relative) ?? { path: source.relative, kind: 'file', format: { mimeType: /\.(R|r|py|md|txt|json|csv|tsv|qmd|Rmd|sh|sql)$/.test(relative) ? 'text/plain' : 'application/octet-stream' } };
    requireThat(declaration.path === source.relative || declaration.path === relative, 'invalid', 'The declaration must name the captured file.');
    return this.captureBytes(data, { ...declaration, path: source.relative }, { kind: 'disk', path: source.relative }, checked.digest);
  }
  async captureBytes(data: Uint8Array, declaration: Declaration, source: Record<string, unknown>, expectedDigest?: string) {
    this.validateDeclaration(declaration);
    const version = digest(data);
    requireThat(!expectedDigest || expectedDigest === version, 'stale', 'Captured bytes differ from the expected version.');
    const snapshotLimit = declaration.kind === 'table' && /\.(csv|tsv|tab)$/i.test(declaration.path) ? this.limits.maxCsvSnapshotBytes : 8 * 1024 * 1024;
    const maximum = Math.min(this.limits.maxFileBytes, snapshotLimit);
    requireThat(data.length <= maximum, 'limit', 'Capture exceeds the snapshot byte limit.', { maximum });
    const id = digest(canonical({ capture: 1, declaration, version, source }));
    const old = (await this.list()).find(r => r.id === id);
    if (old) return publicResource(await this.resolve({ id, version }));
    const observedAt = now();
    const imported = await this.restore({ id, version, projectId: this.projectId, owner: 'rho-plugins.' + declaration.kind, kind: declaration.kind,
      path: declaration.path, bytes: data.length, storage: '', format: declaration.format, availability: 'available',
      provenance: { source: 'captured-observation', originalPath: declaration.path, observation: source, producerConfirmed: false }, coverage: { observedAt } }, data);
    requireThat(imported.state === 'available', 'conflict', 'A captured resource conflicts with retained bytes.');
    return publicResource(await this.resolve({ id, version }));
  }
  private async storedBytes() {
    let bytes = 0, files = 0;
    const walk = async (dir: string) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        requireThat(!e.isSymbolicLink(), 'scope', 'Artifact storage contains a symbolic link.');
        if (e.isDirectory()) await walk(path.join(dir, e.name));
        else { files++; bytes += (await fs.stat(path.join(dir, e.name))).size; }
        requireThat(files <= this.limits.maxResources * 8, 'limit', 'Artifact snapshot retention is full.', { limit: 'maxResources', multiplier: 8 });
      }
    };
    for (const name of ['snapshots', 'restored']) await walk(await stateDirectory(this.root, '.rho/plugins/' + name));
    return bytes;
  }
  async preflightRestore(items: ReadonlyArray<{ id: string; version: string; bytes: number }>) {
    const registry = await this.list();
    const known = new Set(registry.map(r => r.id));
    let newCount = 0, newBytes = 0;
    for (const item of items) {
      requireThat(item.bytes <= this.limits.maxFileBytes, 'limit', 'Restored resource exceeds the file byte limit.', { limit: 'maxFileBytes' });
      if (known.has(item.id)) continue;
      known.add(item.id);
      newCount++;
      newBytes += item.bytes;
    }
    requireThat(registry.length + newCount <= this.limits.maxResources && await this.storedBytes() + newBytes <= this.limits.maxArtifactBytes, 'limit', 'Restored resources exhaust the artifact budget.', { limit: 'maxArtifactBytes' });
  }
  async restore(metadata: Resource, data: Uint8Array) {
    return this.writing(() => this.restoreLocked(metadata, data));
  }
  private async restoreLocked(metadata: Resource, data: Uint8Array) {
    requireThat(/^[a-f0-9]{64}$/.test(metadata.id) && digest(data) === metadata.version && metadata.bytes === data.length, 'condition', 'Restored resource identity or bytes failed verification.');
    requireThat(data.length <= this.limits.maxFileBytes, 'limit', 'Restored resource exceeds the file byte limit.', { limit: 'maxFileBytes' });
    const registry = await this.list();
    const existing = registry.find(r => r.id === metadata.id);
    if (existing) return { resource: { id: existing.id, version: existing.version }, state: existing.version === metadata.version ? 'available' : 'conflict' };
    const directory = await stateDirectory(this.root, '.rho/plugins/restored/' + metadata.id);
    const target = path.join(directory, metadata.version);
    const alreadyOnDisk = await fs.readFile(target).then(b => b.length === data.length && digest(b) === metadata.version, () => false);
    const deltaBytes = alreadyOnDisk ? 0 : data.length;
    requireThat(registry.length < this.limits.maxResources && await this.storedBytes() + deltaBytes <= this.limits.maxArtifactBytes, 'limit', 'Restored resources exhaust the artifact budget.', { limit: 'maxArtifactBytes' });
    if (!alreadyOnDisk) await atomicBytes(target, data);
    const relative = path.relative(this.root, target).split(path.sep).join('/');
    const r: Resource = { ...metadata, path: relative, storage: relative, projectId: this.projectId, provenance: { ...metadata.provenance, restoredFrom: { projectId: metadata.projectId, path: metadata.path } } };
    try {
      await this.metadata.atomicJson(await this.registryFile(), [...await this.ordinary(), r]);
    } catch (e) {
      // A failure after rename must not remove a now-published snapshot.
      const saved = await this.ordinary();
      if (!alreadyOnDisk && !saved.some(row => row.id === r.id && row.version === r.version)) {
        await fs.rm(target, { force: true }).catch(() => {});
      }
      throw e;
    }
    return { resource: { id: r.id, version: r.version }, state: 'available' };
  }
  private async lookup(ref: ResourceRef) {
    // An unrelated damaged operation cannot hide an independently registered
    // file. Original managed outputs still require their operation's binding.
    const ordinary = await this.ordinary();
    const independent = ordinary.find(x => x.id === ref.id && (!x.provenance.core || x.provenance.restoredFrom));
    const issues: string[] = [];
    const r = independent ?? (this.projectCatalog ? await this.projectCatalog(ordinary, issues) : ordinary).find(x => x.id === ref.id);
    requireThat(r || !issues.length, 'unavailable', 'The selected resource cannot be confirmed from the retained catalog.');
    requireThat(r, 'not_found', 'Resource is not registered in this project.', { resource: ref });
    requireThat(r.version === ref.version, 'stale', 'Resource version has changed.', { resource: ref, actualVersion: r.version });
    return r;
  }
  async resolve(ref: ResourceRef) {
    const r = await this.lookup(ref);
    const { file: original } = await this.sourceFile(r.path);
    await verifyFile(original, this.limits.maxFileBytes, r.version);
    return r;
  }
  async bytes(ref: ResourceRef) {
    const r = await this.resolve(ref);
    const stored = await confined(this.root, r.storage);
    requireThat((await fs.stat(stored)).size <= this.limits.maxFileBytes, 'limit', 'Stored artifact exceeds its file byte budget.', { limit: 'maxFileBytes' });
    const data = await fs.readFile(stored);
    requireThat(data.length <= this.limits.maxFileBytes && digest(data) === r.version, 'condition', 'Stored resource bytes failed integrity verification.');
    return { r, data };
  }
  async register(relative: string, provenance: Record<string, any>, availability: Resource['availability'], coverage: Record<string, any> = {}, declaration: Declaration = { path: relative, kind: 'file', format: { mimeType: 'application/octet-stream' } }, expectedDigest?: string) {
    return this.writing(() => this.registerLocked(relative, provenance, availability, coverage, declaration, expectedDigest));
  }
  private async registerLocked(relative: string, provenance: Record<string, any>, availability: Resource['availability'], coverage: Record<string, any>, declaration: Declaration, expectedDigest?: string) {
    this.validateDeclaration(declaration);
    const { file: source, relative: normalized } = await this.sourceFile(relative);
    relative = normalized;
    const checked = await verifyFile(source, this.limits.maxFileBytes, expectedDigest), sha = checked.digest;
    const registry = await this.list();
    // Declaration identity is immutable even when equal bytes have different schemas.
    const id = digest(canonical([provenance.operationId, relative, declaration]));
    const old = registry.find(r => r.id === id);
    if (old?.coverage.verifiedManifest) {
      requireThat(old.version === sha, 'condition', 'This identity is bound to an earlier verified output.');
      return old;
    }
    requireThat(old || registry.length < this.limits.maxResources, 'limit', 'Resource catalog is full; retained artifacts are preserved.', { limit: 'maxResources' });
    const snapshots = await stateDirectory(this.root, '.rho/plugins/snapshots');
    const storage = path.relative(this.root, path.join(snapshots, sha)).split(path.sep).join('/');
    try { await verifyFile(path.join(snapshots, sha), this.limits.maxFileBytes, sha); } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      const remaining = this.limits.maxArtifactBytes - await this.storedBytes();
      requireThat(checked.bytes <= remaining, 'limit', 'Registered artifact storage budget reached; earlier snapshots are retained.', { limit: 'maxArtifactBytes', maximum: this.limits.maxArtifactBytes });
      await snapshotFile(source, snapshots, Math.min(this.limits.maxFileBytes, remaining), sha);
    }
    const resource: Resource = { id, version: sha, projectId: this.projectId, owner: 'rho-plugins.' + declaration.kind, kind: declaration.kind, path: relative, bytes: checked.bytes, provenance, coverage, availability, storage, format: declaration.format };
    await this.metadata.atomicJson(await this.registryFile(), [...(await this.ordinary()).filter(r => r.id !== id), resource]);
    return resource;
  }
  // For an explicit migration the caller supplies the exact historical inventory.
  // Only retained, digest-checked snapshots qualify. A live file cannot fill a gap.
  async inspectRetained(run: any, inventory: VerifiedInventory) {
    requireThat(run.projectId === this.projectId && run.integrity?.state === 'verified' &&
      run.integrity.manifestDigest === inventory.manifestDigest, 'condition', 'No matching verified inventory.');
    return prepareVerified(this.root, run, this, async () => {}, inventory);
  }
  // The supplied publisher commits the complete binding in the original operation.
  // A standalone Files consumer instead makes one replacement of its own catalog.
  async verify(run: any, publish?: (batch: VerifiedBatch) => Promise<void>) {
    return this.writing(async () => {
      const pending = path.join(path.dirname(await this.registryFile()), 'pending-snapshots.json');
      const batch = await prepareVerified(this.root, run, this, async missing => {
        if (!missing.size) return;
        const total = [...missing.values()].reduce((sum, item) => sum + item.bytes, 0);
        requireThat(await this.storedBytes() + total <= this.limits.maxArtifactBytes, 'limit', 'The verified set exceeds the snapshot budget.', { limit: 'maxArtifactBytes', maximum: this.limits.maxArtifactBytes });
        await this.metadata.atomicJson(pending, [...missing.keys()]);
        const folder = await stateDirectory(this.root, '.rho/plugins/snapshots');
        for (const [sha, item] of missing) await snapshotFile(item.file, folder, this.limits.maxFileBytes, sha);
      });
      if (publish) await publish(batch);
      else {
        requireThat(!this.projectCatalog, 'condition', 'A project verification needs its operation publisher.');
        const entries = new Map((await this.ordinary()).map(r => [r.id, r]));
        for (const r of batch.resources) entries.set(r.id, r);
        await this.metadata.atomicJson(await this.registryFile(), [...entries.values()]);
      }
      // Cleanup failure is recoverable by the next writer, never a failed commit.
      await this.metadata.remove(pending).catch(() => {});
      return { resources: batch.resources.map(publicResource), integrity: batch.integrity, domain: batch.domain };
    });
  }
  async read(ref: ResourceRef, offset: number, maxBytes = this.limits.maxReadBytes, snapshotCursor?: string, caller = '') {
    requireThat(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= this.limits.maxReadBytes && Number.isSafeInteger(offset) && offset >= 0, 'limit', 'Resource read exceeds the configured byte page.', { limit: 'maxReadBytes', maximum: this.limits.maxReadBytes });
    const r = await this.lookup(ref);
    const [{ file }, snapshot] = await Promise.all([this.sourceFile(r.path), confined(this.root, r.storage)]);
    const view = snapshotCursor ? await this.verifier.snapshots.page(
      JSON.stringify([this.root, this.projectId, caller, ref.id, ref.version, file, snapshot]), snapshotCursor,
      file, snapshot, r.version, r.bytes, offset, maxBytes, this.limits) : undefined;
    const { data, total } = view ?? await this.verifier.page(file, snapshot, r.version, r.bytes,
      this.limits.maxFileBytes, this.limits.maxReadCacheBytes, offset, maxBytes);
    const nextOffset = offset + data.length;
    return { resource: publicResource(r), encoding: 'base64', data: data.toString('base64'), offset, nextOffset,
      more: nextOffset < total, maxReadBytes: this.limits.maxReadBytes, ...(view ? { nextSnapshotCursor: view.nextSnapshotCursor } : {}) };
  }
}

export { publicResource, type Resource } from '@rho-workspace/plugin-contracts';
export interface DeclarationValidator { kind: string; validate(declaration: Declaration): void }

async function completion(root: string, run: any, resources: ResourceStore) {
  if (!run.plan.completion) return null;
  const location = await confined(root, run.plan.completion, true);
  try {
    const maximum = resources.limits.maxReadBytes;
    let data: Buffer;
    try {
      const { digest: version } = await verifyFile(location, maximum);
      data = (await readRange(location, maximum, version, 0, maximum)).data;
    } catch (e) {
      if (e instanceof Fault && e.kind === 'limit') throw new Fault('limit', 'Completion manifest exceeds its byte budget.', { limit: 'maxReadBytes', maximum });
      throw e;
    }
    let manifest;
    try { manifest = JSON.parse(data.toString('utf8')); }
    catch { throw new Fault('condition', 'Completion manifest is invalid.'); }
    requireThat(manifest?.schemaVersion === 1 && manifest.complete === true && Array.isArray(manifest.artifacts) && manifest.artifacts.length <= 128, 'condition', 'Completion manifest is invalid.');
    requireThat(manifest.artifacts.every((x: any) => typeof x?.path === 'string' && typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256) && Number.isSafeInteger(x.bytes) && x.bytes >= 0) && new Set(manifest.artifacts.map((x: any) => x.path)).size === manifest.artifacts.length, 'condition', 'Completion inventory has invalid or duplicate entries.');
    return manifest;
  } catch (e: any) { if (e.code === 'ENOENT') return null; throw e; }
}
function belongsTo(r: Resource, run: any) {
  return r.provenance.operationId === run.operationId && (!run.core?.requestId || (!r.provenance.core && !Array.isArray(run.plan.source.artifacts)) || r.provenance.core?.requestId === run.core.requestId);
}
function provenanceOf(run: any) {
  return { operationId: run.operationId, core: run.core, action: run.action, actionVersion: run.actionVersion, codeDigest: digest(run.plan.code), source: run.plan.source, inputs: run.plan.source.inputs };
}
export async function collectArtifacts(root: string, projectId: string, run: any, resources: ResourceStore) {
  // Historical frozen operations remain observable without the removed recipe.
  if (!Array.isArray(run.plan.source.artifacts)) return { resources: (await resources.list()).filter(r => belongsTo(r, run)).map(publicResource), integrity: run.integrity, domain: run.domain };
  if (!run.plan.output) return { resources: [], integrity: { state: 'not-applicable' }, domain: { state: 'unchecked' } };
  const manifest = await completion(root, run, resources);
  const collected: Omit<Resource, 'storage'>[] = [], missing: string[] = [], unavailable: { path: string; kind: string; reason: string }[] = [];
  for (const d of run.plan.source.artifacts as Declaration[]) {
    const relative = path.posix.join(run.plan.output, d.path);
    try {
      await confined(path.join(root, run.plan.output), d.path);
      collected.push(publicResource(await resources.register(relative, provenanceOf(run), manifest ? 'available' : 'partial', { completionDeclaration: manifest ? 'present' : 'absent', observedAt: now() }, { ...d, path: relative })));
    } catch (e: any) {
      if (e instanceof Fault && e.kind === 'unavailable') { unavailable.push({ path: d.path, kind: d.kind, reason: e.message }); continue; }
      if (e.code !== 'ENOENT') throw e; missing.push(d.path);
    }
  }
  const retained = (await resources.list()).filter(r => belongsTo(r, run) && !collected.some(c => c.id === r.id)).map(publicResource);
  return { resources: [...collected, ...retained], integrity: { state: manifest && !unavailable.length ? 'declared' : 'incomplete', missing, ...(unavailable.length ? { unavailable } : {}), completionDeclaration: manifest ? 'present' : 'absent' }, domain: { state: 'unchecked', scope: 'Project check reports are separate declared resources; no domain judgment is inferred.' } };
}
async function prepareVerified(root: string, run: any, files: Files,
    snapshot: (missing: Map<string, { file: string; bytes: number }>) => Promise<void>,
    retained?: VerifiedInventory): Promise<VerifiedBatch> {
  requireThat(Array.isArray(run.plan.source.artifacts), 'unavailable', 'Historical checks remain recorded; install the explicit project consumer to run its checkers again.');
  const manifest = retained ? { artifacts: retained.outputs } : await completion(root, run, files);
  requireThat(manifest, 'condition', 'No complete artifact inventory has been declared.');
  const manifestDigest = retained?.manifestDigest ?? digest(JSON.stringify(manifest));
  if (run.integrity?.state === 'verified') {
    requireThat(run.integrity.manifestDigest === manifestDigest, 'condition', 'The inventory differs from the first verified check. Restore the original files or use a new operation.');
  }
  const declared = run.plan.source.artifacts as Declaration[];
  const outputs: VerifiedInventory['outputs'] = manifest.artifacts.map(({ path, bytes, sha256 }: VerifiedInventory['outputs'][number]) => ({ path, bytes, sha256 }));
  const byPath = new Map(outputs.map(item => [item.path, item]));
  requireThat(outputs.length === declared.length && new Set(declared.map(d => d.path)).size === declared.length &&
    declared.every(d => byPath.has(d.path)), 'condition', 'Completion inventory must cover exactly the selected artifact declarations.');

  const existing = new Map((retained ? [] : await files.list()).map(r => [r.id, r]));
  const missing = new Map<string, { file: string; bytes: number }>();
  const unavailable: NonNullable<VerifiedBatch['integrity']['unavailable']> = [];
  const resources: Resource[] = [];
  const output = retained || !outputs.length ? root : await confined(root, run.plan.output), provenance = provenanceOf(run);
  const checkedAt = run.integrity?.state === 'verified' ? run.integrity.checkedAt ?? now() : now();
  const live = async (item: VerifiedInventory['outputs'][number]) => {
    const file = await confined(output, item.path);
    const checked = await verifyFile(file, files.limits.maxFileBytes);
    requireThat(checked.bytes === item.bytes && checked.digest === item.sha256, 'condition', 'Manifest entry failed byte verification.', { artifact: item.path });
    return file;
  };
  for (const d of declared) {
    validateDeclarationEnvelope(d);
    const item = byPath.get(d.path)!;
    requireThat(/^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.bytes) && item.bytes >= 0, 'condition', 'Invalid output version.');
    const file = retained ? '' : await live(item);
    const relative = path.posix.join(run.plan.output, d.path), declaration = { ...d, path: relative };
    const id = digest(canonical([run.operationId, relative, declaration]));
    const prior = existing.get(id);
    requireThat(!prior?.coverage.verifiedManifest || (prior.version === item.sha256 && prior.coverage.verifiedManifest === manifestDigest),
      'condition', 'A verified resource cannot change under its original identity.');
    try { files.validateDeclaration(declaration); }
    catch (e) {
      if (!(e instanceof Fault && e.kind === 'unavailable')) throw e;
      unavailable.push({ path: d.path, kind: d.kind, reason: e.message });
    }
    const storage = '.rho/plugins/snapshots/' + item.sha256;
    const stored = await confined(root, storage, true);
    try {
      const saved = await verifyFile(stored, files.limits.maxFileBytes, item.sha256);
      requireThat(saved.bytes === item.bytes, 'condition', 'Retained output length differs from the inventory.');
    } catch (e: any) {
      if (retained || e.code !== 'ENOENT') throw e;
      requireThat(!prior?.coverage.verifiedManifest, 'condition', 'A previously verified snapshot is missing. Restore the retained copy before rechecking.');
      missing.set(item.sha256, { file, bytes: item.bytes });
    }
    const entry: Resource = {
      id, version: item.sha256, projectId: files.projectId, owner: 'rho-plugins.' + d.kind, kind: d.kind,
      path: relative, bytes: item.bytes, provenance, storage, format: d.format, availability: 'available',
      coverage: { completionDeclaration: 'present', verifiedManifest: manifestDigest, observedAt: checkedAt },
    };
    resources.push(entry);
    existing.set(id, entry);
  }
  requireThat(existing.size <= files.limits.maxResources, 'limit', 'The verified set exceeds the resource catalog budget.', { limit: 'maxResources', maximum: files.limits.maxResources });
  if (!retained) {
    await snapshot(missing);
    // A later observation can veto this commit, never substitute a different version.
    for (const item of outputs) await live(item);
    requireThat(digest(JSON.stringify(await completion(root, run, files))) === manifestDigest, 'condition', 'The completion inventory changed during verification.');
  }
  return { resources, outputs, manifestDigest,
    integrity: { state: 'verified', files: declared.length, checkedAt, manifestDigest, completionDeclaration: 'present', ...(unavailable.length ? { unavailable } : {}) },
    domain: { state: 'unchecked', scope: 'Byte verification makes no domain judgment.' } };
}

export async function verifyArtifacts(root: string, run: any, resources: Files, publish?: (batch: VerifiedBatch) => Promise<void>) {
  requireThat(await fs.realpath(root) === await fs.realpath(resources.root) && (!run.projectId || run.projectId === resources.projectId), 'scope', 'Verify outputs within their original project.');
  return resources.verify(run, publish);
}

const filesSkillContent = readSkillFile(new URL('../skills/files-workspace/SKILL.md', import.meta.url)).body;
const filesSkill = {
  ...declaredSkill('files.workspace', filesSkillContent, '1.1'),
  intent: 'Register existing bytes with explicit identity, read them bounded, and verify produced artifacts.',
  requires: ['resource.register', 'resource.read', 'resource.list', 'artifact.check'],
  example: {
    method: 'resource.register',
    input: {
      expectedDigest: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      declaration: { path: 'data/points.csv', kind: 'table', format: { encoding: 'csv', columns: [{ name: 'id', type: 'string', nullValues: [] }, { name: 'value', type: 'number', nullValues: ['', 'NA'] }], key: { column: 'id', namespace: 'samples' } } }
    }
  },
  failureRecipes: [
    { kind: 'stale', message: 'Registered bytes no longer match the declaration digest.', next: 'Re-read the file and register the current digest as a new version; keep the old one for what already cited it.' },
    { kind: 'scope', message: 'Register a project file outside internal state.', next: 'Register project files only; an artifact under .rho is checked with artifact.check.' },
    { kind: 'invalid', message: 'Declared columns do not match the file.', next: 'Declare every column with its type and the null values that mean missing.' },
    { kind: 'condition', message: 'No complete artifact inventory has been declared.', next: 'Have the producer write the completion inventory, then call artifact.check.' }
  ],
  verify: { command: 'npm run test:files', description: 'A completion sidecar verifies immutable producer bytes, escaping output declarations are refused, and declared output directories exist before the producer runs.' }
};
export const plugin = {
  entryVersion: '1.0',
  id: 'files', package: '@rho-workspace/plugin-files', version: '0.5.3', requires: [], capabilities: ['files'], presentation,
  operations: Object.entries(operationContracts).map(([method, contract]) => ({ method, presentation: operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, ...structuredClone(contract), requires: [...contract.requires] })),
  skills: [{ ...filesSkill, presentation: skillPresentation }]
};
