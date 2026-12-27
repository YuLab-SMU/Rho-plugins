import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { confined, digest, fileMetadata, now, requireThat, stateDirectory, type MetadataFiles } from '@rho-workspace/plugin-contracts';
import {
  computeFigureRevision,
  computeOccurrenceId,
  type FigureOccurrenceKind,
  type FigureRevisionDescriptor,
} from './identity.js';
import { findMarksForKeys, parseRecord, type FigureRecord } from './record.js';

export type GeometryBasis = 'single-draw' | 'rebuilt' | 'declared-boxes' | 'none';
export type MembershipBasis = 'verified-keys' | 'declared-keys' | 'embedded-rows' | 'built-only' | 'none';
export type ProvenanceBasis = 'observed' | 'declared' | 'imported' | 'unknown';

export interface FigureEvidence {
  geometry: GeometryBasis;
  geometryAligned: boolean;
  membership: MembershipBasis;
  provenance: ProvenanceBasis;
}

export interface FigureSourceBindingSummary {
  id: string;
  rows: number;
  key: string | null;
  resource?: { id: string; version: string };
  namespace?: string;
  keyColumn?: string;
}

export interface FigureManifestSummary {
  describer: string;
  kind: string;
  title: string | null;
  layers: number;
  marks: number;
  bound: number;
  sources: FigureSourceBindingSummary[];
}

export interface FigureCellSnapshot {
  cellId: string;
  number: number;
  by: string;
  purpose: string | null;
  code: string;
  language: string;
  endedAt: string | null;
  sessionId: string;
}

export interface FigureObservedInput {
  path: string;
  how: 'read' | 'wrote';
  basis: 'observed' | 'declared';
  resource?: { id: string; version: string };
}

export interface FigureRevisionManifest extends FigureRevisionDescriptor {
  retained: boolean;
  evictedAt?: string;
  enrichedAt?: string;
  mediaStorage?: 'figures-blob' | 'files-blob' | 'none';
  mediaBytes?: number;
  sceneBytes?: number;
  bindingBytes?: number;
  cell?: FigureCellSnapshot;
  output?: Record<string, unknown>;
  observedInputs?: FigureObservedInput[];
  evidence?: FigureEvidence;
  summary?: FigureManifestSummary;
}

export interface FigureIndexEntry {
  revision: string;
  occurrenceId: string;
  kind: FigureOccurrenceKind;
  retained: boolean;
  cellId?: string;
  plot?: number;
  savedNumber?: number;
  path?: string;
  sha256?: string;
  page: number;
  pages?: number;
  mediaSha256: string | null;
  sceneDigest: string | null;
  bindingDigest: string | null;
  mediaStorage?: 'figures-blob' | 'files-blob' | 'none';
  mediaBytes?: number;
  sceneBytes?: number;
  bindingBytes?: number;
  createdAt: string;
  enrichedAt?: string;
  evictedAt?: string;
  observedInputs?: FigureObservedInput[];
  evidence?: FigureEvidence;
  summary?: FigureManifestSummary;
}

export interface FigureAssetIndex {
  schema: 'rho.figure-index/1';
  changeMarker: number;
  entries: FigureIndexEntry[];
}

export interface FigureCaptureOffer {
  kind: FigureOccurrenceKind;
  cell?: FigureCellSnapshot | null;
  plot?: number;
  savedNumber?: number;
  path?: string;
  sha256?: string;
  page?: number;
  pages?: number;
  output?: Record<string, unknown>;
  mediaBytes?: Uint8Array | null;
  recordBytes: Uint8Array;
  bindingBytes?: Uint8Array | null;
  bindingDigest?: string | null;
  observedInputs?: FigureObservedInput[];
  captureId?: string;
  provenance?: ProvenanceBasis;
  geometry?: GeometryBasis;
  geometryAligned?: boolean;
  membership?: MembershipBasis;
}

export interface FigureCaptureReceipt {
  revision: string;
  occurrenceId: string;
  retained: boolean;
  deduplicated: boolean;
  evictedRevisions: string[];
  manifest: FigureRevisionManifest;
}

export interface FilesBlobPort {
  has(sha256: string): Promise<boolean>;
  read(sha256: string): Promise<Uint8Array | null>;
}

const sha256Pattern = /^[a-f0-9]{64}$/;
const MAX_STORED_CODE_CHARS = 8192;
const MAX_INDEXED_REVISIONS = 2000;

async function blobsRoot(root: string) {
  return stateDirectory(root, '.rho/plugins/figures/blobs');
}

function blobPath(blobsDir: string, sha256: string) {
  requireThat(sha256Pattern.test(sha256), 'invalid', 'Expected a SHA-256 blob digest.');
  return path.join(blobsDir, sha256.slice(0, 2), sha256);
}

export async function stageBlob(root: string, bytes: Uint8Array): Promise<{ sha256: string; size: number; created: boolean }> {
  const sha = digest(bytes);
  const dir = await blobsRoot(root);
  const shard = path.join(dir, sha.slice(0, 2));
  const target = blobPath(dir, sha);
  const existing = await fs.stat(target).catch(() => null);
  if (existing?.isFile() && existing.size === bytes.length) {
    const check = await fs.readFile(target).catch(() => null);
    if (check && digest(check) === sha) return { sha256: sha, size: bytes.length, created: false };
  }
  await fs.mkdir(shard, { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await fs.open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const verify = await fs.readFile(tmp);
  if (digest(verify) !== sha) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    requireThat(false, 'storage', 'Staged figure blob failed digest verification.');
  }
  await fs.rename(tmp, target);
  return { sha256: sha, size: bytes.length, created: true };
}

export async function readBlob(root: string, sha256: string, maxBytes: number): Promise<Uint8Array | null> {
  if (!sha256Pattern.test(sha256)) return null;
  const rel = `.rho/plugins/figures/blobs/${sha256.slice(0, 2)}/${sha256}`;
  let target: string;
  try { target = await confined(root, rel, true); } catch { return null; }
  const stat = await fs.stat(target).catch(() => null);
  if (!stat?.isFile() || stat.size > maxBytes) return null;
  const bytes = await fs.readFile(target).catch(() => null);
  if (!bytes || digest(bytes) !== sha256) return null;
  return bytes;
}

export async function removeBlob(root: string, sha256: string): Promise<void> {
  if (!sha256Pattern.test(sha256)) return;
  const rel = `.rho/plugins/figures/blobs/${sha256.slice(0, 2)}/${sha256}`;
  const target = await confined(root, rel, true).catch(() => null);
  if (target) await fs.rm(target, { force: true }).catch(() => {});
}

export async function readFigureIndexCold(root: string, metadata: MetadataFiles = fileMetadata): Promise<FigureAssetIndex> {
  const dir = await confined(root, '.rho/plugins/figures', true).catch(() => path.join(root, '.rho/plugins/figures'));
  const file = path.join(dir, 'index.json');
  const raw = await metadata.readJson<FigureAssetIndex | null>(file, null).catch(() => null);
  if (raw?.schema === 'rho.figure-index/1' && Array.isArray(raw.entries)) return raw;
  return { schema: 'rho.figure-index/1', changeMarker: 0, entries: [] };
}

export async function readFigureManifestCold(root: string, revision: string, metadata: MetadataFiles = fileMetadata): Promise<FigureRevisionManifest | null> {
  const dir = await confined(root, '.rho/plugins/figures/revisions', true).catch(() => path.join(root, '.rho/plugins/figures/revisions'));
  const file = path.join(dir, `${revision}.json`);
  const raw = await metadata.readJson<FigureRevisionManifest | null>(file, null).catch(() => null);
  return raw?.revision === revision ? raw : null;
}

export async function readFigureSceneCold(root: string, manifest: FigureRevisionManifest, maxBytes: number): Promise<Uint8Array | null> {
  if (!manifest.retained || !manifest.sceneDigest) return null;
  return readBlob(root, manifest.sceneDigest, maxBytes);
}

export async function readFigureMediaCold(
  root: string,
  manifest: FigureRevisionManifest,
  maxBytes: number,
  filesBlob?: FilesBlobPort,
): Promise<Uint8Array | null> {
  if (!manifest.retained || !manifest.mediaSha256) return null;
  if (manifest.mediaStorage === 'files-blob' && filesBlob) {
    const bytes = await filesBlob.read(manifest.mediaSha256).catch(() => null);
    if (bytes && bytes.length <= maxBytes && digest(bytes) === manifest.mediaSha256) return bytes;
  }
  return readBlob(root, manifest.mediaSha256, maxBytes);
}

function deriveSummaryAndEvidence(
  record: FigureRecord,
  offer: FigureCaptureOffer,
): { summary: FigureManifestSummary; evidence: FigureEvidence } {
  const bound = new Set<string>();
  for (const unit of record.units) {
    for (const ms of unit.marks) {
      for (const m of ms) bound.add(`${unit.layer}.${m}`);
    }
  }
  const hasKeyedSources = record.sources.some(s => !!s.key && s.index.length > 0);
  const hasAnySources = record.sources.length > 0;
  const hasResourceBinding = record.sources.some(s => Boolean((s as { resource?: { id: string; version: string } }).resource));
  const summary: FigureManifestSummary = {
    describer: record.describer,
    kind: record.figure.kind,
    title: record.figure.title ?? null,
    layers: record.figure.layers.length,
    marks: record.figure.layers.reduce((sum, l) => sum + l.marks, 0),
    bound: bound.size,
    sources: record.sources.map(s => {
      const ext = s as typeof s & { resource?: { id: string; version: string }; namespace?: string };
      return {
        id: s.id,
        rows: s.rows,
        key: s.key,
        ...(ext.resource ? { resource: ext.resource } : {}),
        ...(ext.namespace ? { namespace: ext.namespace } : {}),
        ...(s.key ? { keyColumn: s.key } : {}),
      };
    }),
  };
  const geometry: GeometryBasis = offer.geometry
    ?? (record.describer === 'rho.figure-map/1' ? 'declared-boxes'
      : record.describer === 'matplotlib' ? 'single-draw'
      : (record as { geometryBasis?: GeometryBasis }).geometryBasis ?? 'rebuilt');
  const geometryAligned = offer.geometryAligned
    ?? ((record as { geometryAligned?: boolean }).geometryAligned ?? (geometry !== 'none'));
  const membership: MembershipBasis = offer.membership
    ?? (hasResourceBinding && hasKeyedSources ? 'verified-keys'
      : record.describer === 'rho.figure-map/1' ? 'declared-keys'
      : hasAnySources ? 'embedded-rows'
      : summary.marks > 0 ? 'built-only'
      : 'none');
  const provenance: ProvenanceBasis = offer.provenance
    ?? (offer.kind === 'external-capture' ? 'imported'
      : offer.kind === 'external-map' ? 'declared'
      : offer.cell ? 'observed'
      : 'unknown');
  return { summary, evidence: { geometry, geometryAligned, membership, provenance } };
}

function ownedBlobsOf(entry: Pick<FigureIndexEntry, 'retained' | 'mediaStorage' | 'mediaSha256' | 'mediaBytes' | 'sceneDigest' | 'sceneBytes' | 'bindingDigest' | 'bindingBytes'>): Array<[string, number]> {
  if (!entry.retained) return [];
  const out: Array<[string, number]> = [];
  if (entry.sceneDigest && entry.sceneBytes) out.push([entry.sceneDigest, entry.sceneBytes]);
  if (entry.mediaStorage === 'figures-blob' && entry.mediaSha256 && entry.mediaBytes) out.push([entry.mediaSha256, entry.mediaBytes]);
  if (entry.bindingDigest && entry.bindingBytes) out.push([entry.bindingDigest, entry.bindingBytes]);
  return out;
}

function totalUniqueBlobBytes(entries: readonly FigureIndexEntry[], extra: ReadonlyArray<[string, number]> = []): number {
  const sizes = new Map<string, number>();
  for (const entry of entries) {
    for (const [sha, size] of ownedBlobsOf(entry)) sizes.set(sha, size);
  }
  for (const [sha, size] of extra) sizes.set(sha, size);
  let total = 0;
  for (const size of sizes.values()) total += size;
  return total;
}

function trimCell(cell: FigureCellSnapshot | null | undefined): FigureCellSnapshot | undefined {
  if (!cell) return undefined;
  return {
    ...cell,
    code: cell.code.length > MAX_STORED_CODE_CHARS ? cell.code.slice(0, MAX_STORED_CODE_CHARS) : cell.code,
  };
}

export async function retainOffer(
  root: string,
  metadata: MetadataFiles,
  offer: FigureCaptureOffer,
  limits: { maxRetainedFigureBytes: number; maxBytes?: number },
  options: {
    protectedRevisions?: () => Promise<ReadonlySet<string>>;
    filesBlob?: FilesBlobPort;
  } = {},
): Promise<FigureCaptureReceipt> {
  const maxSceneBytes = limits.maxBytes ?? 16 * 1024 * 1024;
  requireThat(offer.recordBytes.length <= maxSceneBytes, 'limit', `The figure record exceeds ${maxSceneBytes} bytes.`, { limit: 'maxBytes', maximum: maxSceneBytes });
  const parsed = parseRecord(offer.recordBytes);
  const sceneDigest = digest(offer.recordBytes);
  const page = offer.page ?? 1;
  const mediaSha256 = offer.mediaBytes ? digest(offer.mediaBytes) : (offer.sha256 ?? null);
  const bindingDigest = offer.bindingBytes ? digest(offer.bindingBytes) : (offer.bindingDigest ?? null);

  let occurrenceId: string;
  if (offer.kind === 'cell-plot') {
    requireThat(!!offer.cell?.cellId && Number.isInteger(offer.plot), 'invalid', 'Cell plot capture requires cellId and plot.');
    occurrenceId = computeOccurrenceId({ kind: 'cell-plot', cellId: offer.cell!.cellId, plot: offer.plot!, page });
  } else if (offer.kind === 'cell-saved') {
    requireThat(!!offer.cell?.cellId && typeof offer.path === 'string', 'invalid', 'Saved figure capture requires cellId and path.');
    occurrenceId = computeOccurrenceId({ kind: 'cell-saved', cellId: offer.cell!.cellId, savedNumber: offer.savedNumber ?? 0, path: offer.path!, page });
  } else if (offer.kind === 'kernel-inspect') {
    requireThat(!!offer.cell && !!mediaSha256, 'invalid', 'Inspected figure capture requires cell and digest.');
    const expr = String((offer.output as { expression?: string } | undefined)?.expression ?? offer.path ?? '');
    occurrenceId = computeOccurrenceId({ kind: 'kernel-inspect', sessionId: offer.cell!.sessionId, afterCell: offer.cell!.number, expression: expr, sha256: mediaSha256! });
  } else if (offer.kind === 'external-map') {
    requireThat(typeof offer.path === 'string' && !!mediaSha256 && !!bindingDigest, 'invalid', 'External map capture requires path, sha256 and sidecar digest.');
    occurrenceId = computeOccurrenceId({ kind: 'external-map', path: offer.path!, sha256: mediaSha256!, sidecarDigest: bindingDigest!, page });
  } else {
    occurrenceId = computeOccurrenceId({ kind: 'external-capture', captureId: offer.captureId ?? digest(offer.recordBytes).slice(0, 24), page });
  }

  const revision = computeFigureRevision({ occurrenceId, page, mediaSha256, sceneDigest, bindingDigest });
  const existing = await readFigureManifestCold(root, revision, metadata);
  if (existing?.retained) {
    const okScene = await readFigureSceneCold(root, existing, maxSceneBytes);
    if (okScene) {
      return { revision, occurrenceId, retained: true, deduplicated: true, evictedRevisions: [], manifest: existing };
    }
  }

  // Decide whether media reuses an existing verified Files snapshot or needs a Figures blob.
  let mediaStorage: 'figures-blob' | 'files-blob' | 'none' = 'none';
  if (mediaSha256) {
    if (options.filesBlob && await options.filesBlob.has(mediaSha256).catch(() => false)) {
      mediaStorage = 'files-blob';
    } else if (offer.mediaBytes) {
      mediaStorage = 'figures-blob';
    }
  }

  const incomingBlobs: Array<[string, number]> = [[sceneDigest, offer.recordBytes.length]];
  if (mediaStorage === 'figures-blob' && mediaSha256 && offer.mediaBytes) incomingBlobs.push([mediaSha256, offer.mediaBytes.length]);
  if (bindingDigest && offer.bindingBytes) incomingBlobs.push([bindingDigest, offer.bindingBytes.length]);

  const index = await readFigureIndexCold(root, metadata);
  const workingEntries = index.entries.map(e => ({ ...e }));
  const evictedRevisions: string[] = [];
  const manifestUpdates: Array<{ file: string; value: unknown }> = [];
  const blobsToRemove = new Set<string>();

  const currentPlusIncoming = () => totalUniqueBlobBytes(workingEntries, incomingBlobs);
  if (currentPlusIncoming() > limits.maxRetainedFigureBytes) {
    const protectedSet = new Set<string>(await options.protectedRevisions?.().catch(() => new Set<string>()) ?? []);
    // Protect any revision that owns saved selections.
    const selRoot = await stateDirectory(root, '.rho/plugins/figures/selections');
    for (const entry of workingEntries) {
      if (!entry.retained || protectedSet.has(entry.revision)) continue;
      const names = await metadata.names(path.join(selRoot, entry.revision)).catch(() => [] as string[]);
      if (names.some(n => /^f-[a-f0-9]{16}\.json$/.test(n))) protectedSet.add(entry.revision);
    }

    // Reclaim oldest unprotected revisions first.
    const candidates = workingEntries
      .filter(e => e.retained && !protectedSet.has(e.revision) && e.revision !== revision)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const revDir = await stateDirectory(root, '.rho/plugins/figures/revisions');
    for (const victim of candidates) {
      if (currentPlusIncoming() <= limits.maxRetainedFigureBytes) break;
      const oldBlobs = ownedBlobsOf(victim);
      victim.retained = false;
      victim.evictedAt = now();
      evictedRevisions.push(victim.revision);
      const oldManifest = await readFigureManifestCold(root, victim.revision, metadata);
      if (oldManifest) {
        manifestUpdates.push({
          file: path.join(revDir, `${victim.revision}.json`),
          value: { ...oldManifest, retained: false, evictedAt: victim.evictedAt },
        });
      }
      for (const [sha] of oldBlobs) blobsToRemove.add(sha);
    }

    const finalBytes = currentPlusIncoming();
    if (finalBytes > limits.maxRetainedFigureBytes) {
      requireThat(false, 'limit',
        `Figure asset retention budget (${limits.maxRetainedFigureBytes} bytes) reached; protected revisions cannot be reclaimed.`,
        { limit: 'maxRetainedFigureBytes', maximum: limits.maxRetainedFigureBytes, usedBytes: totalUniqueBlobBytes(workingEntries), incomingBytes: totalUniqueBlobBytes([], incomingBlobs) });
    }
  }

  // Stage and verify all blobs BEFORE publishing the immutable manifest and index.
  await stageBlob(root, offer.recordBytes);
  if (mediaStorage === 'figures-blob' && offer.mediaBytes) await stageBlob(root, offer.mediaBytes);
  if (offer.bindingBytes) await stageBlob(root, offer.bindingBytes);

  const { summary, evidence } = deriveSummaryAndEvidence(parsed, offer);
  const createdAt = existing?.createdAt ?? offer.cell?.endedAt ?? now();
  const manifest: FigureRevisionManifest = {
    schema: 'rho.figure-revision/1',
    revision,
    occurrenceId,
    kind: offer.kind,
    ...(offer.cell?.cellId ? { cellId: offer.cell.cellId } : {}),
    ...(offer.plot !== undefined ? { plot: offer.plot } : {}),
    ...(offer.savedNumber !== undefined ? { savedNumber: offer.savedNumber } : {}),
    ...(offer.path ? { path: offer.path } : {}),
    ...(mediaSha256 ? { sha256: mediaSha256 } : {}),
    page,
    ...(offer.pages !== undefined ? { pages: offer.pages } : {}),
    mediaSha256,
    sceneDigest,
    bindingDigest,
    createdAt,
    retained: true,
    mediaStorage,
    ...(offer.mediaBytes ? { mediaBytes: offer.mediaBytes.length } : {}),
    sceneBytes: offer.recordBytes.length,
    ...(offer.bindingBytes ? { bindingBytes: offer.bindingBytes.length } : {}),
    ...(offer.cell ? { cell: trimCell(offer.cell) } : {}),
    ...(offer.output ? { output: offer.output } : {}),
    ...(offer.observedInputs?.length ? { observedInputs: offer.observedInputs } : {}),
    evidence,
    summary,
  };

  const entry: FigureIndexEntry = {
    revision,
    occurrenceId,
    kind: offer.kind,
    retained: true,
    ...(manifest.cellId ? { cellId: manifest.cellId } : {}),
    ...(manifest.plot !== undefined ? { plot: manifest.plot } : {}),
    ...(manifest.savedNumber !== undefined ? { savedNumber: manifest.savedNumber } : {}),
    ...(manifest.path ? { path: manifest.path } : {}),
    ...(manifest.sha256 ? { sha256: manifest.sha256 } : {}),
    page,
    ...(manifest.pages !== undefined ? { pages: manifest.pages } : {}),
    mediaSha256,
    sceneDigest,
    bindingDigest,
    mediaStorage,
    ...(manifest.mediaBytes !== undefined ? { mediaBytes: manifest.mediaBytes } : {}),
    sceneBytes: manifest.sceneBytes,
    ...(manifest.bindingBytes !== undefined ? { bindingBytes: manifest.bindingBytes } : {}),
    createdAt,
    ...(manifest.observedInputs?.length ? { observedInputs: manifest.observedInputs } : {}),
    evidence,
    summary,
  };

  const nextEntries = [entry, ...workingEntries.filter(e => e.revision !== revision)].slice(0, MAX_INDEXED_REVISIONS);
  const nextIndex: FigureAssetIndex = {
    schema: 'rho.figure-index/1',
    changeMarker: index.changeMarker + 1,
    entries: nextEntries,
  };

  const figDir = await stateDirectory(root, '.rho/plugins/figures');
  const revDir = await stateDirectory(root, '.rho/plugins/figures/revisions');
  const writes = [
    ...manifestUpdates,
    { file: path.join(revDir, `${revision}.json`), value: manifest },
    { file: path.join(figDir, 'index.json'), value: nextIndex },
  ];
  if (writes.every(w => metadata.handles(w.file))) {
    await metadata.commit(writes);
  } else {
    for (const w of writes) await metadata.atomicJson(w.file, w.value);
  }

  // Delete evicted blobs that are no longer referenced by ANY retained revision.
  if (blobsToRemove.size > 0) {
    const stillUsed = new Set<string>();
    for (const e of nextEntries) {
      for (const [sha] of ownedBlobsOf(e)) stillUsed.add(sha);
    }
    for (const sha of blobsToRemove) {
      if (!stillUsed.has(sha)) await removeBlob(root, sha);
    }
  }

  return { revision, occurrenceId, retained: true, deduplicated: false, evictedRevisions, manifest };
}

export interface EntityFigureQuery {
  keys: readonly string[];
  keyColumn?: string;
  resource?: { id: string; version: string };
  namespace?: string;
  beforeMs?: number;
  maxRevisions?: number;
  maxBytes?: number;
}

export interface EntityFigureHit {
  revision: string;
  occurrenceId: string;
  kind: FigureOccurrenceKind;
  path?: string;
  cellId?: string;
  plot?: number;
  page: number;
  createdAt: string;
  enrichedAt?: string;
  evidence?: FigureEvidence;
  marks: Array<{
    mark: string;
    layer: number;
    geom: string;
    source: string;
    keyColumn: string;
    matchedKeys: string[];
    totalMembers: number;
    overlap: string;
    partial: boolean;
  }>;
}

// Cold read-only reverse lookup: given entity keys (optionally scoped to an exact resource version
// and namespace) and a historical cutoff timestamp, find every retained figure mark containing them.
export async function findFiguresByEntityCold(
  root: string,
  metadata: MetadataFiles,
  query: EntityFigureQuery,
): Promise<EntityFigureHit[]> {
  if (!query.keys.length) return [];
  const index = await readFigureIndexCold(root, metadata);
  const cutoff = query.beforeMs ?? Infinity;
  const maxRevisions = Math.min(query.maxRevisions ?? 64, 200);
  const maxBytes = query.maxBytes ?? 16 * 1024 * 1024;
  const hits: EntityFigureHit[] = [];

  for (const entry of index.entries) {
    if (hits.length >= maxRevisions) break;
    if (!entry.retained) continue;
    const createdMs = Date.parse(entry.createdAt);
    if (Number.isFinite(createdMs) && createdMs > cutoff) continue;
    // Apply the time cutoff to later binding enrichments as well.
    if (entry.enrichedAt) {
      const enrichedMs = Date.parse(entry.enrichedAt);
      if (Number.isFinite(enrichedMs) && enrichedMs > cutoff) continue;
    }
    const sources = entry.summary?.sources ?? [];
    if (!sources.length) continue;
    const candidateSource = sources.some(s => {
      if (!s.key) return false;
      if (query.keyColumn && s.key !== query.keyColumn) return false;
      if (query.resource) {
        if (!s.resource) return false;
        if (s.resource.id !== query.resource.id || s.resource.version !== query.resource.version) return false;
      }
      if (query.namespace && s.namespace !== query.namespace) return false;
      return true;
    });
    if (!candidateSource) continue;

    const manifest = await readFigureManifestCold(root, entry.revision, metadata);
    if (!manifest?.retained) continue;
    const sceneBytes = await readFigureSceneCold(root, manifest, maxBytes);
    if (!sceneBytes) continue;
    let record: FigureRecord;
    try { record = parseRecord(sceneBytes); } catch { continue; }
    const matched = findMarksForKeys(record, {
      keys: query.keys,
      keyColumn: query.keyColumn,
      resource: query.resource,
      namespace: query.namespace,
    });
    if (!matched.length) continue;
    hits.push({
      revision: entry.revision,
      occurrenceId: entry.occurrenceId,
      kind: entry.kind,
      ...(entry.path ? { path: entry.path } : {}),
      ...(entry.cellId ? { cellId: entry.cellId } : {}),
      ...(entry.plot !== undefined ? { plot: entry.plot } : {}),
      page: entry.page,
      createdAt: entry.createdAt,
      ...(entry.enrichedAt ? { enrichedAt: entry.enrichedAt } : {}),
      ...(entry.evidence ? { evidence: entry.evidence } : {}),
      marks: matched.map(m => ({
        ...m,
        overlap: `${m.matchedKeys.length}/${m.totalMembers}`,
      })),
    });
  }
  return hits;
}

// Create a successor revision on an existing occurrence with enriched/verified source resource bindings
// (e.g. attaching { resource: { id, version }, namespace } after verifying keys against a table),
// preserving the original revision untouched and bumping index.changeMarker.
export async function enrichFigureBinding(
  root: string,
  metadata: MetadataFiles,
  baseRevision: string,
  enrichment: {
    sourceId: string;
    resource: { id: string; version: string };
    namespace?: string;
    keyColumn?: string;
    basis?: 'observed' | 'declared' | 'imported';
  },
  limits: { maxRetainedFigureBytes: number; maxBytes?: number },
  options: { protectedRevisions?: () => Promise<ReadonlySet<string>>; filesBlob?: FilesBlobPort } = {},
): Promise<FigureCaptureReceipt> {
  const maxBytes = limits.maxBytes ?? 16 * 1024 * 1024;
  const base = await readFigureManifestCold(root, baseRevision, metadata);
  requireThat(base?.retained, 'conflict', 'Cannot enrich a figure revision whose retained scene is unavailable.', { revision: baseRevision });
  const sceneBytes = await readFigureSceneCold(root, base!, maxBytes);
  requireThat(sceneBytes, 'conflict', 'Cannot enrich a figure revision whose retained scene blob is missing.', { revision: baseRevision });
  const record = parseRecord(sceneBytes!);
  const targetSource = record.sources.find(s => s.id === enrichment.sourceId);
  requireThat(targetSource, 'invalid', `Source "${enrichment.sourceId}" was not found in this figure revision.`);
  targetSource.resource = enrichment.resource;
  if (enrichment.namespace) targetSource.namespace = enrichment.namespace;
  if (enrichment.keyColumn) targetSource.key = enrichment.keyColumn;
  if (enrichment.basis) targetSource.basis = enrichment.basis;

  const updatedBytes = Buffer.from(JSON.stringify(record));
  const bindingPayload = Buffer.from(JSON.stringify({ schema: 'rho.figure-binding/1', baseRevision, enrichment }));
  const mediaBytes = await readFigureMediaCold(root, base!, maxBytes, options.filesBlob);
  const receipt = await retainOffer(root, metadata, {
    kind: base!.kind,
    cell: base!.cell,
    plot: base!.plot,
    savedNumber: base!.savedNumber,
    path: base!.path,
    sha256: base!.sha256,
    page: base!.page,
    pages: base!.pages,
    output: base!.output,
    mediaBytes,
    recordBytes: updatedBytes,
    bindingBytes: bindingPayload,
    observedInputs: base!.observedInputs,
    provenance: base!.evidence?.provenance,
    geometry: base!.evidence?.geometry,
    geometryAligned: base!.evidence?.geometryAligned,
    membership: 'verified-keys',
  }, limits, options);

  // Stamp enrichedAt so historical graph cutoffs before this enrichment do not see the later binding.
  const enrichedAt = now();
  const stampedManifest: FigureRevisionManifest = { ...receipt.manifest, enrichedAt };
  const index = await readFigureIndexCold(root, metadata);
  const nextEntries = index.entries.map(e => e.revision === receipt.revision ? { ...e, enrichedAt } : e);
  const nextIndex: FigureAssetIndex = { ...index, changeMarker: index.changeMarker + 1, entries: nextEntries };
  const figDir = await stateDirectory(root, '.rho/plugins/figures');
  const revDir = await stateDirectory(root, '.rho/plugins/figures/revisions');
  const writes = [
    { file: path.join(revDir, `${receipt.revision}.json`), value: stampedManifest },
    { file: path.join(figDir, 'index.json'), value: nextIndex },
  ];
  if (writes.every(w => metadata.handles(w.file))) await metadata.commit(writes);
  else for (const w of writes) await metadata.atomicJson(w.file, w.value);
  return { ...receipt, manifest: stampedManifest };
}
