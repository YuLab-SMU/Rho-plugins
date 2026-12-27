import { canonical, confined, digest, fileMetadata, now, parseSkillFile, requireThat, stateDirectory } from '@rho-workspace/plugin-contracts';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mappedFigureWithMeta } from './figure-map.js';
import {
  computeFigureRevision,
  computeOccurrenceId,
  revisionPattern,
  selectionReceiptKey,
  type FigureRevisionDescriptor,
  type FigureSelectionReceipt,
} from './identity.js';
import {
  enrichFigureBinding,
  findFiguresByEntityCold,
  readFigureIndexCold,
  readFigureManifestCold,
  readFigureMediaCold,
  readFigureSceneCold,
  retainOffer,
  type EntityFigureHit,
  type EntityFigureQuery,
  type FigureAssetIndex,
  type FigureCaptureOffer,
  type FigureCaptureReceipt,
  type FigureEvidence,
  type FigureIndexEntry,
  type FigureManifestSummary,
  type FigureObservedInput,
  type FigureRevisionManifest,
  type FilesBlobPort,
} from './store.js';
import { glossBundleToOffer, type GlossCaptureBundle } from './gloss-import.js';
import { operationContracts } from './operations.js';
import { operationPresentation, presentation, skillPresentation } from './presentation.js';
import { figureSummary, findMarksForKeys, markName, markRow, marksEntityMembership, matchMarks, parseMark, parseRecord, type MarkRef, type Where } from './record.js';
import { auditFigureIntegrity, injectAgentFiducialOverlay } from './integrity.js';

const readSkillFile = (url: URL) => parseSkillFile(url.href, readFileSync(url, 'utf8'));

export { parseRecord, figureSummary, findMarksForKeys, markRow, marksEntityMembership, matchMarks, markName, parseMark, elementMarks, svgSource } from './record.js';
export { glossBundleToOffer } from './gloss-import.js';
export type { GlossBundleMark, GlossBundleSource, GlossCaptureBundle } from './gloss-import.js';
export { auditFigureIntegrity, injectAgentFiducialOverlay } from './integrity.js';
export {
  computeFigureRevision,
  computeOccurrenceId,
  occurrenceIdPattern,
  revisionPattern,
  selectionReceiptKey,
} from './identity.js';
export {
  enrichFigureBinding,
  findFiguresByEntityCold,
  readFigureIndexCold,
  readFigureManifestCold,
  readFigureMediaCold,
  readFigureSceneCold,
  retainOffer,
  stageBlob,
  readBlob,
  removeBlob,
} from './store.js';
export type { FigureOccurrenceKind, FigureRevisionDescriptor, FigureSelectionReceipt, OccurrenceSpec } from './identity.js';
export type {
  EntityFigureHit,
  EntityFigureQuery,
  FigureAssetIndex,
  FigureCaptureOffer,
  FigureCaptureReceipt,
  FigureEvidence,
  FigureIndexEntry,
  FigureManifestSummary,
  FigureObservedInput,
  FigureRevisionManifest,
  FilesBlobPort,
  GeometryBasis,
  MembershipBasis,
  ProvenanceBasis,
} from './store.js';
export type { FigureIntegrityIssue, FigureIntegrityKind, FigureIntegrityReport } from './integrity.js';
export type { FigureRecord, FigureLayer, FigureSource, MarkRef, MarkRow, Where } from './record.js';

// The R file a live R session sources to describe what its plots draw (see r/figures.R), and the
// Python file a live Python session runs to describe its matplotlib figures (py/figures.py). The
// Notebook's host hands them to each local session it starts.
export const rExtension = fileURLToPath(new URL('../r/figures.R', import.meta.url));
export const pythonExtension = fileURLToPath(new URL('../py/figures.py', import.meta.url));

// Where a figure record comes from: the Notebook cell that drew it, the plot's output and the
// record's bytes, as the kernel kept them.
export interface FigureCell { cellId: string; number: number; by: string; purpose: string | null; code: string; language: string; endedAt: string | null; sessionId: string }
type SavedRecord = { cell: FigureCell; output: unknown; bytes: Uint8Array };
export interface SavedFigureCandidate {
  cell: FigureCell;
  output: { number?: number; path?: string; page?: number; pages?: number; sha256?: string; origin?: string; expression?: string; figure?: unknown; figureProblem?: string };
  readBytes(): Promise<Uint8Array>;
}
// Optional fallback adapter for unmigrated Notebook cell records.
export interface FigureSourcePort {
  record?(cellId: string, plot: number): Promise<{ cell: FigureCell; output: unknown; bytes: Uint8Array }>;
  saved?(sha256: string, page?: number): Promise<SavedRecord | { byPath(path: string): Promise<SavedRecord> }>;
  savedMatches?(filter: { sha256?: string; path?: string; page?: number; cellId?: string; savedNumber?: number }): Promise<SavedFigureCandidate[]>;
  listPlotCandidates?(): Promise<Array<{ cellId: string; plot: number }>>;
}
export interface FiguresOptions {
  protectedRevisions?: () => Promise<ReadonlySet<string>>;
  filesBlob?: FilesBlobPort;
}
// A figure is named by its server-issued revision, by the cell and plot that drew it, or by the
// project file it was saved as: its path (the file as it is now) or the SHA-256 of the bytes shown.
export type FigureRef = { revision?: string; page?: number; cellId?: string; plot?: number; path?: string; sha256?: string };
const sha256Pattern = /^[a-f0-9]{64}$/;
async function fileDigest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

// Protected resources: project disk space for durable figure assets (maxRetainedFigureBytes,
// default 256 MiB) and project metadata state for selections/receipts. When maxRetainedFigureBytes
// is reached, unreferenced/unprotected blobs are reclaimed oldest-first while revisions referenced
// by selections, annotations or citations stay protected; if space still cannot be freed, new
// captures are refused without disrupting user execution.
export const figureLimits = {
  maxBytes: 16 * 1024 * 1024,
  maxRetainedFigureBytes: 256 * 1024 * 1024,
  mapBytes: 4 * 1024 * 1024,
  imageBytes: 8 * 1024 * 1024,
  mapMarks: 50000,
  mapColumns: 64,
  maxSelectionMarks: 5000,
  maxNoteChars: 500,
  keptSelections: 32,
  maxSelectionReceipts: 512,
  maxRows: 500,
  defaultRows: 50,
  matchMarks: 5000,
  maxHintCache: 256,
};
export type FigureLimits = typeof figureLimits;

export interface Selection {
  selectionId: string;
  revision?: string;
  occurrenceId?: string;
  page?: number;
  cellId?: string;
  plot?: number;
  path?: string;
  sha256?: string;
  digest: string;
  by: string;
  at: string;
  changeId: string;
  note: string;
  count: number;
  layers: Array<{ layer: number; geom: string; marks: number }>;
  marks: string[];
}

interface ResolvedFigure {
  cell: FigureCell | null;
  output: unknown;
  bytes: Uint8Array;
  sceneDigest: string;
  occurrenceId: string;
  revision: string;
  descriptor: FigureRevisionDescriptor;
  retained: boolean;
  evidence?: FigureEvidence;
  pendingOffer?: FigureCaptureOffer;
  id: { revision: string; occurrenceId: string; cellId?: string; plot?: number; path?: string; sha256?: string; page?: number };
  legacyKey: string;
  legacyParts: string[];
  occurrencesCount?: number;
}

export class Figures {
  private limits: FigureLimits;
  private revisionHints = new Map<string, FigureRevisionDescriptor>();

  constructor(
    private root: string,
    private port: FigureSourcePort = {},
    limits: Partial<FigureLimits> = {},
    private metadata = fileMetadata,
    private options: FiguresOptions = {},
  ) {
    this.limits = { ...figureLimits, ...limits };
  }

  private folder(key: string) { return stateDirectory(this.root, `.rho/plugins/figures/${key}`); }
  private revisionsFolder() { return stateDirectory(this.root, '.rho/plugins/figures/revisions'); }
  private receiptsFolder() { return stateDirectory(this.root, '.rho/plugins/figures/receipts'); }
  private selectionsFolder(revision: string) { return stateDirectory(this.root, `.rho/plugins/figures/selections/${revision}`); }

  private rememberHint(desc: FigureRevisionDescriptor) {
    this.revisionHints.delete(desc.revision);
    this.revisionHints.set(desc.revision, desc);
    while (this.revisionHints.size > this.limits.maxHintCache) {
      this.revisionHints.delete(this.revisionHints.keys().next().value!);
    }
  }

  // Public producer handoff: stage and verify blobs first, then publish the immutable manifest and
  // index. Duplicate deliveries of the same output are idempotent.
  async capture(offer: FigureCaptureOffer): Promise<FigureCaptureReceipt> {
    const receipt = await retainOffer(this.root, this.metadata, offer, this.limits, this.options);
    this.rememberHint(receipt.manifest);
    return receipt;
  }

  // Explicitly capture an external PNG + `.rho.json` sidecar figure into durable storage.
  async captureExternal(filePath: string): Promise<FigureCaptureReceipt> {
    const file = await confined(this.root, filePath);
    const stat = await fs.stat(file).catch(() => null);
    requireThat(stat?.isFile(), 'not_found', `${filePath} is not a file in the project.`);
    const sha256 = await fileDigest(file);
    const mapped = await mappedFigureWithMeta(this.root, filePath, sha256, this.limits);
    requireThat(mapped, 'not_found', `No valid figure map sidecar was found for ${filePath}.`);
    return this.capture({
      kind: 'external-map',
      path: filePath,
      sha256,
      page: 1,
      output: { path: filePath, sha256, origin: 'external' },
      mediaBytes: mapped.mediaBytes,
      recordBytes: mapped.bytes,
      bindingBytes: mapped.sidecarBytes,
      bindingDigest: mapped.sidecarDigest,
      provenance: 'declared',
      geometry: 'declared-boxes',
      geometryAligned: true,
      membership: 'declared-keys',
    });
  }

  // Cold-import an external gloss single-draw capture bundle into durable figure storage.
  async importGloss(bundle: GlossCaptureBundle): Promise<FigureCaptureReceipt> {
    const offer = glossBundleToOffer(bundle, { maxMarks: this.limits.mapMarks, maxColumns: this.limits.mapColumns });
    return this.capture(offer);
  }

  // Create a successor revision on an existing occurrence with verified resource/namespace binding.
  async enrichBinding(
    baseRevision: string,
    enrichment: { sourceId: string; resource: { id: string; version: string }; namespace?: string; keyColumn?: string; basis?: 'observed' | 'declared' | 'imported' },
  ): Promise<FigureCaptureReceipt> {
    const receipt = await enrichFigureBinding(this.root, this.metadata, baseRevision, enrichment, this.limits, this.options);
    this.rememberHint(receipt.manifest);
    return receipt;
  }

  private async readDescriptor(revision: string): Promise<FigureRevisionManifest | FigureRevisionDescriptor | null> {
    const persisted = await readFigureManifestCold(this.root, revision, this.metadata);
    if (persisted?.revision === revision) {
      this.rememberHint(persisted);
      return persisted;
    }
    return this.revisionHints.get(revision) ?? null;
  }

  private async resolveRetainedManifest(manifest: FigureRevisionManifest, occurrencesCount?: number): Promise<ResolvedFigure | null> {
    if (!manifest.retained) return null;
    const bytes = await readFigureSceneCold(this.root, manifest, this.limits.maxBytes);
    if (!bytes) return null;
    const sceneDigest = digest(bytes);
    if (manifest.sceneDigest && sceneDigest !== manifest.sceneDigest) return null;
    this.rememberHint(manifest);
    const isPlot = manifest.kind === 'cell-plot';
    const isExternal = manifest.kind === 'external-map' || manifest.kind === 'external-capture';
    const hasExplicitPage = Boolean(manifest.pages || (manifest.page && manifest.page > 1));
    const suffix = hasExplicitPage ? '-p' + manifest.page : '';
    const legacyKey = isPlot
      ? `${manifest.cellId}-${manifest.plot}`
      : isExternal && manifest.path && manifest.sha256
        ? 'map-' + digest(manifest.path + ':' + manifest.sha256).slice(0, 32)
        : `file-${(manifest.sha256 ?? manifest.sceneDigest ?? '').slice(0, 32)}${suffix}`;
    const legacyParts = isPlot
      ? [manifest.cellId!, String(manifest.plot)]
      : isExternal && manifest.path && manifest.sha256
        ? ['map', manifest.path, manifest.sha256]
        : ['file', (manifest.sha256 ?? manifest.sceneDigest ?? '') + suffix];
    const id = isPlot
      ? { revision: manifest.revision, occurrenceId: manifest.occurrenceId, cellId: manifest.cellId, plot: manifest.plot }
      : {
        revision: manifest.revision,
        occurrenceId: manifest.occurrenceId,
        ...(manifest.path !== undefined ? { path: manifest.path } : {}),
        ...(manifest.sha256 !== undefined ? { sha256: manifest.sha256 } : {}),
        ...(hasExplicitPage ? { page: manifest.page } : {}),
        ...(manifest.cellId !== undefined ? { cellId: manifest.cellId } : {}),
      };
    return {
      cell: manifest.cell ?? null,
      output: manifest.output ?? { path: manifest.path, sha256: manifest.sha256, ...(hasExplicitPage ? { page: manifest.page } : {}), ...(manifest.pages ? { pages: manifest.pages } : {}) },
      bytes,
      sceneDigest,
      occurrenceId: manifest.occurrenceId,
      revision: manifest.revision,
      descriptor: manifest,
      retained: true,
      evidence: manifest.evidence,
      id,
      legacyKey,
      legacyParts,
      ...(occurrencesCount !== undefined ? { occurrencesCount } : {}),
    };
  }

  private buildCellPlotResolved(cellId: string, plot: number, found: { cell: FigureCell; output: unknown; bytes: Uint8Array }): ResolvedFigure {
    const sceneDigest = digest(found.bytes);
    const occurrenceId = computeOccurrenceId({ kind: 'cell-plot', cellId, plot, page: 1 });
    const revision = computeFigureRevision({ occurrenceId, page: 1, mediaSha256: null, sceneDigest, bindingDigest: null });
    const descriptor: FigureRevisionDescriptor = {
      schema: 'rho.figure-revision/1',
      revision,
      occurrenceId,
      kind: 'cell-plot',
      cellId,
      plot,
      page: 1,
      mediaSha256: null,
      sceneDigest,
      bindingDigest: null,
      createdAt: found.cell.endedAt ?? now(),
    };
    this.rememberHint(descriptor);
    return {
      cell: found.cell,
      output: found.output,
      bytes: found.bytes,
      sceneDigest,
      occurrenceId,
      revision,
      descriptor,
      retained: false,
      id: { revision, occurrenceId, cellId, plot },
      legacyKey: `${cellId}-${plot}`,
      legacyParts: [cellId, String(plot)],
    };
  }

  private buildSavedResolved(
    found: { cell: FigureCell; output: unknown; bytes: Uint8Array },
    sha256: string,
    page: number,
    explicitPath?: string,
    occurrencesCount?: number,
  ): ResolvedFigure {
    const saved = (found.output ?? {}) as { number?: number; path?: string; page?: number; pages?: number; origin?: string; expression?: string };
    const savedPath = explicitPath ?? saved.path ?? '';
    const sceneDigest = digest(found.bytes);
    const isInspect = saved.origin === 'inspect' || (saved.number === undefined && savedPath.includes(' object '));
    const occurrenceId = isInspect
      ? computeOccurrenceId({ kind: 'kernel-inspect', sessionId: found.cell.sessionId, afterCell: found.cell.number, expression: saved.expression ?? savedPath, sha256 })
      : computeOccurrenceId({ kind: 'cell-saved', cellId: found.cell.cellId, savedNumber: saved.number ?? 0, path: saved.path ?? savedPath, page });
    const revision = computeFigureRevision({ occurrenceId, page, mediaSha256: sha256, sceneDigest, bindingDigest: null });
    const suffix = saved.page ? '-p' + page : '';
    const descriptor: FigureRevisionDescriptor = {
      schema: 'rho.figure-revision/1',
      revision,
      occurrenceId,
      kind: isInspect ? 'kernel-inspect' : 'cell-saved',
      cellId: found.cell.cellId,
      ...(saved.number !== undefined ? { savedNumber: saved.number } : {}),
      ...(saved.path ?? savedPath ? { path: saved.path ?? savedPath } : {}),
      sha256,
      page,
      ...(saved.pages !== undefined ? { pages: saved.pages } : {}),
      mediaSha256: sha256,
      sceneDigest,
      bindingDigest: null,
      createdAt: found.cell.endedAt ?? now(),
    };
    this.rememberHint(descriptor);
    return {
      cell: found.cell,
      output: found.output,
      bytes: found.bytes,
      sceneDigest,
      occurrenceId,
      revision,
      descriptor,
      retained: false,
      id: { revision, occurrenceId, path: savedPath, sha256, ...(saved.page ? { page } : {}), cellId: found.cell.cellId },
      legacyKey: `file-${sha256.slice(0, 32)}${suffix}`,
      legacyParts: ['file', sha256 + suffix],
      ...(occurrencesCount !== undefined ? { occurrencesCount } : {}),
    };
  }

  private buildExternalMapResolved(
    filePath: string,
    sha256: string,
    bytes: Uint8Array,
    sidecarDigest: string,
    mediaBytes?: Uint8Array,
    sidecarBytes?: Uint8Array,
  ): ResolvedFigure {
    const sceneDigest = digest(bytes);
    const occurrenceId = computeOccurrenceId({ kind: 'external-map', path: filePath, sha256, sidecarDigest, page: 1 });
    const revision = computeFigureRevision({ occurrenceId, page: 1, mediaSha256: sha256, sceneDigest, bindingDigest: sidecarDigest });
    const descriptor: FigureRevisionDescriptor = {
      schema: 'rho.figure-revision/1',
      revision,
      occurrenceId,
      kind: 'external-map',
      path: filePath,
      sha256,
      page: 1,
      mediaSha256: sha256,
      sceneDigest,
      bindingDigest: sidecarDigest,
      createdAt: now(),
    };
    this.rememberHint(descriptor);
    return {
      cell: null,
      output: { path: filePath, sha256, origin: 'external' },
      bytes,
      sceneDigest,
      occurrenceId,
      revision,
      descriptor,
      retained: false,
      pendingOffer: {
        kind: 'external-map',
        path: filePath,
        sha256,
        page: 1,
        output: { path: filePath, sha256, origin: 'external' },
        mediaBytes: mediaBytes ?? null,
        recordBytes: bytes,
        bindingBytes: sidecarBytes ?? null,
        bindingDigest: sidecarDigest,
        provenance: 'declared',
        geometry: 'declared-boxes',
        geometryAligned: true,
        membership: 'declared-keys',
      },
      id: { revision, occurrenceId, path: filePath, sha256, cellId: undefined },
      legacyKey: 'map-' + digest(filePath + ':' + sha256).slice(0, 32),
      legacyParts: ['map', filePath, sha256],
    };
  }

  private assertLocatorMatchesDescriptor(ref: FigureRef, desc: FigureRevisionDescriptor) {
    if (ref.cellId !== undefined && desc.cellId !== undefined && ref.cellId !== desc.cellId) {
      requireThat(false, 'conflict', 'The requested cell does not match the pinned figure revision.', { reason: 'figure_revision_mismatch', revision: desc.revision });
    }
    if (ref.plot !== undefined && desc.plot !== undefined && ref.plot !== desc.plot) {
      requireThat(false, 'conflict', 'The requested plot does not match the pinned figure revision.', { reason: 'figure_revision_mismatch', revision: desc.revision });
    }
    if (ref.path !== undefined && desc.path !== undefined && ref.path !== desc.path) {
      requireThat(false, 'conflict', 'The requested path does not match the pinned figure revision.', { reason: 'figure_revision_mismatch', revision: desc.revision });
    }
    if (ref.sha256 !== undefined && desc.sha256 !== undefined && ref.sha256 !== desc.sha256) {
      requireThat(false, 'conflict', 'The requested image digest does not match the pinned figure revision.', { reason: 'figure_revision_mismatch', revision: desc.revision });
    }
    if (ref.page !== undefined && ref.page !== desc.page) {
      requireThat(false, 'conflict', 'The requested page does not match the pinned figure revision.', { reason: 'figure_revision_mismatch', revision: desc.revision });
    }
  }

  private async resolveByDescriptor(desc: FigureRevisionManifest | FigureRevisionDescriptor): Promise<ResolvedFigure | null> {
    if ('retained' in desc) {
      if (desc.retained) {
        const retained = await this.resolveRetainedManifest(desc);
        if (retained) return retained;
        return null;
      }
      // Explicitly evicted by disk budget: preserve missing-part honesty without falling back to today's file.
      if (desc.evictedAt) return null;
    }
    if (desc.kind === 'cell-plot' && desc.cellId && desc.plot !== undefined && this.port.record) {
      const found = await this.port.record(desc.cellId, desc.plot).catch(() => null);
      if (!found) return null;
      const resolved = this.buildCellPlotResolved(desc.cellId, desc.plot, found);
      return resolved.revision === desc.revision ? resolved : null;
    }
    if ((desc.kind === 'cell-saved' || desc.kind === 'kernel-inspect') && desc.sha256) {
      if (this.port.savedMatches) {
        const matches = await this.port.savedMatches({
          sha256: desc.sha256,
          page: desc.page,
          ...(desc.cellId ? { cellId: desc.cellId } : {}),
          ...(desc.savedNumber !== undefined && desc.kind === 'cell-saved' ? { savedNumber: desc.savedNumber } : {}),
          ...(desc.path && desc.kind === 'cell-saved' ? { path: desc.path } : {}),
        }).catch(() => []);
        for (const candidate of matches) {
          const bytes = await candidate.readBytes().catch(() => null);
          if (!bytes) continue;
          const resolved = this.buildSavedResolved({ cell: candidate.cell, output: candidate.output, bytes }, desc.sha256, desc.page, desc.path);
          if (resolved.revision === desc.revision) return resolved;
        }
        return null;
      }
      if (this.port.saved) {
        const candidate = await this.port.saved(desc.sha256, desc.page).catch(() => null);
        if (!candidate) return null;
        const found = 'byPath' in candidate ? (desc.path ? await candidate.byPath(desc.path).catch(() => null) : null) : candidate;
        if (!found) return null;
        const resolved = this.buildSavedResolved(found, desc.sha256, desc.page, desc.path);
        return resolved.revision === desc.revision ? resolved : null;
      }
    }
    if (desc.kind === 'external-map' && desc.path && desc.sha256) {
      const mapped = await mappedFigureWithMeta(this.root, desc.path, desc.sha256, this.limits).catch(() => null);
      if (!mapped) return null;
      const resolved = this.buildExternalMapResolved(desc.path, desc.sha256, mapped.bytes, mapped.sidecarDigest, mapped.mediaBytes, mapped.sidecarBytes);
      return resolved.revision === desc.revision ? resolved : null;
    }
    return null;
  }

  private async resolveByRevision(ref: FigureRef): Promise<ResolvedFigure> {
    const rev = ref.revision!;
    requireThat(revisionPattern.test(rev), 'invalid', 'Invalid figure revision reference.');
    const desc = await this.readDescriptor(rev);
    if (desc) {
      this.assertLocatorMatchesDescriptor(ref, desc);
      const exact = await this.resolveByDescriptor(desc);
      requireThat(exact, 'conflict',
        'retained' in desc && desc.evictedAt
          ? 'This figure revision\'s retained scene was reclaimed under the figure retention budget. Reopen the current figure or increase maxRetainedFigureBytes.'
          : 'This figure revision is no longer available. Reopen the figure before continuing.',
        { reason: 'figure_revision_unavailable', revision: rev, ...('retained' in desc && desc.evictedAt ? { missing: ['scene'], evictedAt: desc.evictedAt } : {}) });
      return exact;
    }
    if (ref.cellId && ref.plot !== undefined && this.port.record) {
      const found = await this.port.record(ref.cellId, ref.plot).catch(() => null);
      if (found) {
        const resolved = this.buildCellPlotResolved(ref.cellId, ref.plot, found);
        if (resolved.revision === rev) return resolved;
      }
    }
    if (this.port.savedMatches) {
      const candidates = await this.port.savedMatches({
        ...(ref.sha256 ? { sha256: ref.sha256 } : {}),
        ...(ref.path ? { path: ref.path } : {}),
        ...(ref.page ? { page: ref.page } : {}),
        ...(ref.cellId ? { cellId: ref.cellId } : {}),
      }).catch(() => []);
      for (const candidate of candidates) {
        if (!candidate.output.sha256) continue;
        const bytes = await candidate.readBytes().catch(() => null);
        if (!bytes) continue;
        const resolved = this.buildSavedResolved(
          { cell: candidate.cell, output: candidate.output, bytes },
          candidate.output.sha256,
          candidate.output.page ?? 1,
          ref.path ?? candidate.output.path,
        );
        if (resolved.revision === rev) return resolved;
      }
    }
    if (this.port.listPlotCandidates && !ref.path && !ref.sha256 && this.port.record) {
      const plots = await this.port.listPlotCandidates().catch(() => []);
      for (const item of plots) {
        if (ref.cellId && item.cellId !== ref.cellId) continue;
        if (ref.plot !== undefined && item.plot !== ref.plot) continue;
        const found = await this.port.record(item.cellId, item.plot).catch(() => null);
        if (!found) continue;
        const resolved = this.buildCellPlotResolved(item.cellId, item.plot, found);
        if (resolved.revision === rev) return resolved;
      }
    }
    if (ref.path) {
      let sha = ref.sha256;
      if (!sha) {
        const file = await confined(this.root, ref.path).catch(() => null);
        if (file) sha = await fileDigest(file).catch(() => undefined);
      }
      if (sha && sha256Pattern.test(sha)) {
        const mapped = await mappedFigureWithMeta(this.root, ref.path, sha, this.limits).catch(() => null);
        if (mapped) {
          const resolved = this.buildExternalMapResolved(ref.path, sha, mapped.bytes, mapped.sidecarDigest, mapped.mediaBytes, mapped.sidecarBytes);
          if (resolved.revision === rev) return resolved;
        }
      }
    }
    requireThat(false, 'conflict', 'This figure revision is no longer available. Reopen the figure before continuing.', { reason: 'figure_revision_unavailable', revision: rev });
    throw new Error('unreachable');
  }

  private async resolveFromRetainedIndex(ref: FigureRef, sha256: string | undefined, page: number, forWrite: boolean): Promise<ResolvedFigure | null> {
    const index = await readFigureIndexCold(this.root, this.metadata);
    if (!index.entries.length) return null;

    if (ref.plot !== undefined && ref.cellId) {
      const hit = index.entries.find(e => e.retained && e.kind === 'cell-plot' && e.cellId === ref.cellId && e.plot === ref.plot);
      if (!hit) return null;
      const manifest = await readFigureManifestCold(this.root, hit.revision, this.metadata);
      return manifest ? this.resolveRetainedManifest(manifest) : null;
    }

    if (!sha256) return null;
    // Match retained Notebook/inspected figures for this sha256 and page (external maps must still
    // verify the live sidecar on disk when opened via moving path/sha256 locator).
    const retainedMatches = index.entries.filter(e =>
      e.retained
      && (e.kind === 'cell-saved' || e.kind === 'kernel-inspect')
      && e.sha256 === sha256
      && e.page === page
      && (ref.cellId === undefined || e.cellId === ref.cellId),
    );
    if (!retainedMatches.length) return null;

    const distinctPaths = new Set(retainedMatches.map(e => e.path ?? ''));
    requireThat(ref.path !== undefined || ref.cellId !== undefined || distinctPaths.size <= 1, 'conflict',
      'Several saved figures have these bytes. Name the original path to identify the data.');

    const narrowed = ref.path !== undefined ? retainedMatches.filter(e => e.path === ref.path) : retainedMatches;
    if (!narrowed.length) return null;

    const distinctOccurrences = new Set(narrowed.map(e => e.occurrenceId));
    if (forWrite && !ref.cellId && distinctOccurrences.size > 1) {
      requireThat(false, 'conflict',
        'Several figure occurrences share these bytes at this path. Read the figure again and pass its revision to select marks.',
        { reason: 'ambiguous_figure_occurrence', occurrences: distinctOccurrences.size });
    }
    for (const candidate of narrowed) {
      const manifest = await readFigureManifestCold(this.root, candidate.revision, this.metadata);
      if (!manifest) continue;
      const resolved = await this.resolveRetainedManifest(manifest, distinctOccurrences.size);
      if (resolved) return resolved;
    }
    return null;
  }

  // Retained assets are read first without waking Kernel; legacy cell records or live external maps
  // serve as cold fallbacks.
  private async resolve(ref: FigureRef, options: { forWrite?: boolean } = {}): Promise<ResolvedFigure> {
    if (ref.revision !== undefined) return this.resolveByRevision(ref);
    if (ref.plot !== undefined || (ref.cellId !== undefined && ref.path === undefined && ref.sha256 === undefined)) {
      requireThat(typeof ref.cellId === 'string' && Number.isInteger(ref.plot) && ref.page === undefined && ref.path === undefined && ref.sha256 === undefined, 'invalid', 'Name a figure by cellId and plot, or by path, sha256 or revision.');
      const retained = await this.resolveFromRetainedIndex(ref, undefined, 1, !!options.forWrite);
      if (retained) return retained;
      requireThat(this.port.record, 'not_found', 'This cell plot is not retained and no notebook source is connected.');
      const found = await this.port.record(ref.cellId!, ref.plot!);
      return this.buildCellPlotResolved(ref.cellId!, ref.plot!, found);
    }
    requireThat(ref.path !== undefined || ref.sha256 !== undefined, 'invalid', 'Name a figure by cellId and plot, or by path, sha256 or revision.');
    let sha256 = ref.sha256;
    if (sha256 === undefined) {
      const file = await confined(this.root, ref.path!);
      const stat = await fs.stat(file).catch(() => null);
      requireThat(stat?.isFile(), 'not_found', `${ref.path} is not a file in the project.`);
      sha256 = await fileDigest(file);
    }
    requireThat(sha256Pattern.test(sha256), 'invalid', 'sha256 is the hex SHA-256 of the file\'s bytes.');
    const page = ref.page ?? 1;
    requireThat(Number.isSafeInteger(page) && page > 0, 'invalid', 'Choose a positive page number.');

    // 1. Check retained durable figure assets first (survives Kernel eviction & needs no Kernel).
    const retained = await this.resolveFromRetainedIndex(ref, sha256, page, !!options.forWrite);
    if (retained) return retained;

    // 2. Fall back to Notebook adapter for legacy/unretained records.
    if (this.port.savedMatches) {
      const allMatches = await this.port.savedMatches({
        sha256,
        page,
        ...(ref.cellId ? { cellId: ref.cellId } : {}),
      });
      const distinctPaths = new Set(allMatches.map(m => m.output.path ?? ''));
      requireThat(ref.path !== undefined || ref.cellId !== undefined || distinctPaths.size <= 1, 'conflict',
        'Several saved figures have these bytes. Name the original path to identify the data.');
      const narrowed = ref.path !== undefined ? allMatches.filter(m => m.output.path === ref.path) : allMatches;
      if (narrowed.length > 0) {
        const distinctOccurrences = new Set(narrowed.map(m => `${m.cell.cellId}:${m.output.number ?? 0}:${m.output.path ?? ''}:${m.output.page ?? 1}`));
        if (options.forWrite && !ref.cellId && distinctOccurrences.size > 1) {
          requireThat(false, 'conflict',
            'Several figure occurrences share these bytes at this path. Read the figure again and pass its revision to select marks.',
            { reason: 'ambiguous_figure_occurrence', occurrences: distinctOccurrences.size });
        }
        const chosen = narrowed[0]!;
        const bytes = await chosen.readBytes();
        return this.buildSavedResolved({ cell: chosen.cell, output: chosen.output, bytes }, sha256, page, ref.path, distinctOccurrences.size);
      }
      if (ref.path && page === 1 && !ref.cellId) {
        const mapped = await mappedFigureWithMeta(this.root, ref.path, sha256, this.limits);
        if (mapped) return this.buildExternalMapResolved(ref.path, sha256, mapped.bytes, mapped.sidecarDigest, mapped.mediaBytes, mapped.sidecarBytes);
      }
      requireThat(false, 'not_found', page > 1 ? 'No figure record is kept for this page.' : 'No Notebook cell saved a figure as this file with these bytes: it is a picture only.');
    }

    if (this.port.saved) {
      let candidate;
      try {
        candidate = await this.port.saved(sha256, page);
      } catch (error: any) {
        if (error?.kind !== 'not_found' || !ref.path || page !== 1) throw error;
        const mapped = await mappedFigureWithMeta(this.root, ref.path, sha256, this.limits);
        if (!mapped) throw error;
        return this.buildExternalMapResolved(ref.path, sha256, mapped.bytes, mapped.sidecarDigest, mapped.mediaBytes, mapped.sidecarBytes);
      }
      requireThat(!('byPath' in candidate) || ref.path, 'conflict', 'Several saved figures have these bytes. Name the original path to identify the data.');
      const found = 'byPath' in candidate ? await candidate.byPath(ref.path!) : candidate;
      const saved = found.output as { path?: string; page?: number };
      requireThat((saved.page ?? 1) === page, 'not_found', 'No figure is kept for that page.');
      return this.buildSavedResolved(found, sha256, page, ref.path);
    }

    // 3. Standalone external PNG figure map without any Kernel port.
    if (ref.path && page === 1 && !ref.cellId) {
      const mapped = await mappedFigureWithMeta(this.root, ref.path, sha256, this.limits);
      if (mapped) return this.buildExternalMapResolved(ref.path, sha256, mapped.bytes, mapped.sidecarDigest, mapped.mediaBytes, mapped.sidecarBytes);
    }
    requireThat(false, 'not_found', 'No figure record is kept for these bytes: it is a picture only.');
    throw new Error('unreachable');
  }

  private async readSelectionDir(folder: string) {
    const names = (await this.metadata.names(folder).catch(() => [] as string[])).filter(n => /^f-[a-f0-9]{16}\.json$/.test(n));
    const all = await Promise.all(names.map(n => this.metadata.readJson<Selection>(path.join(folder, n)).catch(() => null)));
    return all.filter((s): s is Selection => !!s);
  }

  private async selectionsFor(resolved: ResolvedFigure) {
    const revFolder = await this.selectionsFolder(resolved.revision);
    const revItems = await this.readSelectionDir(revFolder);
    const legacyFolder = await this.folder(resolved.legacyKey);
    const legacyItems = await this.readSelectionDir(legacyFolder);
    const byId = new Map<string, Selection>();
    for (const s of [...revItems, ...legacyItems]) {
      const matchesRevision = s.revision ? s.revision === resolved.revision : (s.digest === resolved.sceneDigest && s.cellId === resolved.cell?.cellId);
      if (matchesRevision && !byId.has(s.selectionId)) byId.set(s.selectionId, s);
    }
    return {
      selections: [...byId.values()].sort((a, b) => b.at.localeCompare(a.at)),
      legacyKept: legacyItems,
    };
  }

  private async selectionExistsElsewhere(selectionId: string, currentRevision: string, legacyKept: Selection[]) {
    if (legacyKept.some(s => s.selectionId === selectionId)) return true;
    const receiptsDir = await this.receiptsFolder();
    const names = (await this.metadata.names(receiptsDir).catch(() => [] as string[])).filter(n => /^r-[a-f0-9]{32}\.json$/.test(n));
    for (const n of names) {
      const receipt = await this.metadata.readJson<FigureSelectionReceipt<Selection> | null>(path.join(receiptsDir, n), null).catch(() => null);
      if (receipt && receipt.selectionId === selectionId && receipt.targetRevision !== currentRevision) return true;
    }
    return false;
  }

  async read(input: FigureRef & { form?: 'summary' | 'view' | 'selections' | 'probe'; marks?: string[]; selection?: string; where?: Where[]; limit?: number }) {
    if (input.form === 'probe') {
      try {
        const resolved = await this.resolve(input, { forWrite: false });
        const pages = (resolved.output as { pages?: number } | null)?.pages;
        return {
          found: true,
          figure: {
            ...resolved.id,
            digest: resolved.sceneDigest,
            retained: resolved.retained,
            ...(resolved.evidence ? { evidence: resolved.evidence } : {}),
            ...(pages ? { pages } : {}),
            ...(resolved.occurrencesCount && resolved.occurrencesCount > 1 ? { occurrences: resolved.occurrencesCount } : {}),
          },
          selections: [],
        };
      } catch (error: any) {
        if (error?.kind === 'not_found') return { found: false, figure: {}, selections: [] };
        throw error;
      }
    }
    const resolved = await this.resolve(input, { forWrite: false });
    const { cell, output, bytes, id, sceneDigest } = resolved;
    const record = parseRecord(bytes);
    const { selections, legacyKept } = await this.selectionsFor(resolved);
    if (input.selection && !selections.some(s => s.selectionId === input.selection)) {
      if (await this.selectionExistsElsewhere(input.selection, resolved.revision, legacyKept)) {
        requireThat(false, 'conflict',
          'This selection belongs to a different figure record. Open the original source to inspect it.');
      }
    }
    const view = input.form === 'view';
    const pages = (output as { pages?: number } | null)?.pages;
    if (input.form === 'selections') {
      return {
        figure: {
          ...id,
          digest: sceneDigest,
          retained: resolved.retained,
          ...(resolved.evidence ? { evidence: resolved.evidence } : {}),
          ...(pages ? { pages } : {}),
          ...(resolved.occurrencesCount && resolved.occurrencesCount > 1 ? { occurrences: resolved.occurrencesCount } : {}),
        },
        selections,
      };
    }
    const integrity = auditFigureIntegrity(record);
    const result: Record<string, unknown> = {
      figure: {
        ...id,
        digest: sceneDigest,
        retained: resolved.retained,
        ...(resolved.evidence ? { evidence: resolved.evidence } : {}),
        ...(pages ? { pages } : {}),
        ...(resolved.occurrencesCount && resolved.occurrencesCount > 1 ? { occurrences: resolved.occurrencesCount } : {}),
        ...(cell ? { cell: { number: cell.number, by: cell.by, purpose: cell.purpose, language: cell.language, endedAt: cell.endedAt, code: view ? undefined : cell.code } } : {}),
        output,
      },
      selections: selections.map(s => view ? s : { ...s, marks: undefined }),
      ...(view ? { record } : { summary: figureSummary(record) }),
      ...(integrity.issues.length > 0 ? { integrity } : {}),
    };
    let refs: MarkRef[] | null = null;
    if (input.selection) {
      const chosen = selections.find(s => s.selectionId === input.selection);
      requireThat(chosen, 'not_found', 'This figure keeps no such selection; it may have been one of the oldest and removed.');
      refs = chosen.marks.map(m => parseMark(m)!).filter(Boolean);
    }
    if (input.marks) {
      const named = input.marks.map(m => parseMark(m));
      requireThat(named.every(r => r && r.layer < record.figure.layers.length && r.mark < record.figure.layers[r.layer]!.marks), 'invalid', 'A mark names no layer or row of this figure. Marks are "layer.row", both from 0, as figure.read names them.');
      refs = named as MarkRef[];
    }
    if (input.where) {
      const known = new Set([...record.sources.flatMap(s => s.columns.map(c => c.name)), ...record.marks.flatMap(m => m.columns.map(c => c.name))]);
      for (const w of input.where) requireThat(known.has(w.column), 'invalid', `No source or built column is named ${w.column}. The summary lists each source's columns and each layer's built columns.`);
      const matched = matchMarks(record, input.where, this.limits.matchMarks);
      result.matched = { total: matched.total, marks: matched.marks.map(markName), cut: matched.total > matched.marks.length };
      if (!refs) refs = matched.marks;
    }
    if (refs) {
      const limit = Math.min(input.limit ?? this.limits.defaultRows, this.limits.maxRows);
      result.rowsTotal = refs.length;
      result.rows = refs.slice(0, limit).map(r => markRow(record, r)).filter(Boolean);
    }
    return result;
  }

  // A selection never changes once kept. Receipts are checked by (principal, operation, changeId)
  // BEFORE resolving moving locators: identical retries return the retained receipt, and conflicting
  // reuse is refused without touching a newer occurrence.
  async select(input: FigureRef & { marks: string[]; note?: string; changeId: string }, by: string) {
    const marks = [...new Set(input.marks)];
    requireThat(marks.length > 0 && marks.length <= this.limits.maxSelectionMarks, 'limit', `A selection keeps at most ${this.limits.maxSelectionMarks} marks.`, { limit: 'maxSelectionMarks', maximum: this.limits.maxSelectionMarks });
    const note = (input.note ?? '').trim();
    requireThat(note.length <= this.limits.maxNoteChars, 'limit', `A note has at most ${this.limits.maxNoteChars} characters.`);

    const requestDigest = digest(canonical({
      revision: input.revision ?? null,
      cellId: input.cellId ?? null,
      plot: input.plot ?? null,
      path: input.path ?? null,
      sha256: input.sha256 ?? null,
      page: input.page ?? null,
      marks,
      note,
    }));
    const receiptKey = selectionReceiptKey(by, input.changeId);
    const receiptsDir = await this.receiptsFolder();
    const receiptFile = path.join(receiptsDir, receiptKey + '.json');
    const priorReceipt = await this.metadata.readJson<FigureSelectionReceipt<Selection> | null>(receiptFile, null);
    if (priorReceipt) {
      requireThat(priorReceipt.requestDigest === requestDigest, 'conflict', 'This change identity already names a different selection.', { reason: 'change_id_conflict', changeId: input.changeId });
      if (input.revision !== undefined) {
        requireThat(priorReceipt.targetRevision === input.revision, 'conflict', 'This change identity belongs to a different figure record.', { reason: 'change_id_conflict', changeId: input.changeId });
      }
      return { selection: priorReceipt.selection };
    }

    const resolved = await this.resolve(input, { forWrite: true });
    const record = parseRecord(resolved.bytes);
    const refs = marks.map(m => parseMark(m));
    requireThat(refs.every(r => r && r.layer < record.figure.layers.length && r.mark < record.figure.layers[r.layer]!.marks), 'invalid', 'A mark names no layer or row of this figure. Marks are "layer.row", both from 0, as figure.read names them.');

    // If an external figure map is being selected for the first time, retain its verified media and
    // scene blobs so subsequent sidecar changes cannot destroy the saved selection's target.
    if (!resolved.retained && resolved.pendingOffer) {
      await this.capture(resolved.pendingOffer).catch(() => {});
    }

    const legacySelectionId = 'f-' + digest([...resolved.legacyParts, by, input.changeId].join('\u0000')).slice(0, 16);
    const legacyFile = path.join(await this.folder(resolved.legacyKey), legacySelectionId + '.json');
    const legacyKnown = await this.metadata.readJson<Selection | null>(legacyFile, null);
    if (legacyKnown) {
      requireThat(legacyKnown.digest === resolved.sceneDigest && legacyKnown.cellId === resolved.id.cellId, 'conflict', 'This change identity belongs to a different figure record.');
      requireThat(legacyKnown.marks.length === marks.length && legacyKnown.marks.every((m, i) => m === marks[i]) && legacyKnown.note === note, 'conflict', 'This change identity already names a different selection.');
      return { selection: legacyKnown };
    }

    const selectionId = 'f-' + digest(canonical([resolved.revision, by, input.changeId])).slice(0, 16);
    const selFolder = await this.selectionsFolder(resolved.revision);
    const selFile = path.join(selFolder, selectionId + '.json');
    const known = await this.metadata.readJson<Selection | null>(selFile, null);
    if (known) {
      requireThat(known.digest === resolved.sceneDigest && known.cellId === resolved.id.cellId, 'conflict', 'This change identity belongs to a different figure record.');
      requireThat(known.marks.length === marks.length && known.marks.every((m, i) => m === marks[i]) && known.note === note, 'conflict', 'This change identity already names a different selection.');
      return { selection: known };
    }

    const byLayer = new Map<number, number>();
    for (const r of refs) byLayer.set(r!.layer, (byLayer.get(r!.layer) ?? 0) + 1);
    const timestamp = now();
    const selection: Selection = {
      selectionId,
      ...resolved.id,
      digest: resolved.sceneDigest,
      by,
      at: timestamp,
      changeId: input.changeId,
      note,
      count: marks.length,
      layers: [...byLayer].map(([layer, n]) => ({ layer, geom: record.figure.layers[layer]!.geom, marks: n })),
      marks,
    };
    const receipt: FigureSelectionReceipt<Selection> = {
      schema: 'rho.figure-receipt/1',
      operation: 'figure.select',
      by,
      changeId: input.changeId,
      requestDigest,
      targetRevision: resolved.revision,
      occurrenceId: resolved.occurrenceId,
      selectionId,
      at: timestamp,
      selection,
    };
    const revFile = path.join(await this.revisionsFolder(), resolved.revision + '.json');
    // Preserve an already-retained rich manifest rather than overwriting it with a bare descriptor.
    const existingManifest = await readFigureManifestCold(this.root, resolved.revision, this.metadata);
    const writes: Array<{ file: string; value: unknown }> = [
      ...(existingManifest?.retained ? [] : [{ file: revFile, value: resolved.descriptor }]),
      { file: selFile, value: selection },
      { file: receiptFile, value: receipt },
    ];
    if (writes.every(w => this.metadata.handles(w.file))) {
      await this.metadata.commit(writes);
    } else {
      for (const w of writes) await this.metadata.atomicJson(w.file, w.value);
    }

    const kept = (await this.readSelectionDir(selFolder)).sort((a, b) => b.at.localeCompare(a.at));
    for (const old of kept.slice(this.limits.keptSelections)) {
      await this.metadata.remove(path.join(selFolder, old.selectionId + '.json'));
    }
    const receiptNames = (await this.metadata.names(receiptsDir).catch(() => [] as string[])).filter(n => /^r-[a-f0-9]{32}\.json$/.test(n));
    if (receiptNames.length > this.limits.maxSelectionReceipts) {
      const items = await Promise.all(receiptNames.map(async n => ({
        name: n,
        at: (await this.metadata.readJson<FigureSelectionReceipt | null>(path.join(receiptsDir, n), null).catch(() => null))?.at ?? '',
      })));
      items.sort((a, b) => b.at.localeCompare(a.at));
      for (const old of items.slice(this.limits.maxSelectionReceipts)) {
        await this.metadata.remove(path.join(receiptsDir, old.name));
      }
    }
    return { selection };
  }

  // A short reading of one selection, for a message that carries it: what it is and its first rows.
  async brief(ref: FigureRef, selectionId: string, rows: number) {
    const read = await this.read({ ...ref, selection: selectionId, limit: rows });
    const selection = (read.selections as Selection[]).find(s => s.selectionId === selectionId)!;
    const figure = read.figure as { revision?: string; occurrenceId?: string; cellId?: string; page?: number; plot?: number; path?: string; sha256?: string; cell?: { number: number; purpose: string | null } };
    return {
      ...(figure.revision ? { revision: figure.revision } : {}),
      ...(figure.occurrenceId ? { occurrenceId: figure.occurrenceId } : {}),
      cellId: figure.cellId,
      ...(figure.plot !== undefined ? { plot: figure.plot } : { path: figure.path, sha256: figure.sha256, ...(figure.page !== undefined ? { page: figure.page } : {}) }),
      cell: figure.cell?.number,
      purpose: figure.cell?.purpose,
      selectionId,
      count: selection.count,
      note: selection.note,
      layers: selection.layers,
      rows: (read.rows as ReturnType<typeof markRow>[]).map(r => r && ({
        mark: r.mark,
        geom: r.geom,
        ...(Object.keys(r.facets).length ? { facets: r.facets } : {}),
        ...(r.values ? { values: r.values } : { built: r.built }),
        ...(r.memberCount !== undefined ? { memberCount: r.memberCount } : {}),
        ...(r.memberKeys ? { memberKeys: { column: r.memberKeys.column, values: r.memberKeys.values.slice(0, 24), ...(r.memberKeys.values.length > 24 || r.memberKeys.truncated ? { truncated: true } : {}) } } : {}),
      })),
    };
  }
}

const content = readSkillFile(new URL('../skills/figures-read/SKILL.md', import.meta.url)).body;
export const plugin = {
  entryVersion: '1.0' as const, id: 'figures', package: '@rho-workspace/plugin-figures', version: '0.5.2', requires: [] as string[], capabilities: ['figures'], presentation,
  operations: Object.entries(operationContracts).map(([method, contract]) => ({ method, presentation: operationPresentation[method as keyof typeof operationPresentation], version: '2.0' as const, ...structuredClone(contract), requires: [...contract.requires] })),
  skills: [{ id: 'figures.read', version: '1.0', content, digest: digest(content), presentation: skillPresentation,
    intent: 'Read what a plot drew and the rows behind its marks, and point the person at marks.', requires: ['figure.read', 'figure.select'],
    example: { method: 'figure.read', input: { cellId: 'k-0123456789abcdef', plot: 1, where: [{ column: 'padj', op: 'lt', value: 0.01 }], limit: 20 } },
    failureRecipes: [
      { kind: 'not_found', message: 'This plot is a picture only: nothing described what it draws.', next: 'Only ggplot2, base graphics and ComplexHeatmap pages, and matplotlib figures, drawn in a Notebook cell are described. Draw it with one of them to make its marks selectable, or read the picture with kernel.plot.' },
      { kind: 'not_found', message: 'No Notebook cell saved a figure as this file with these bytes: it is a picture only.', next: 'Save the plot in a Notebook cell (kernel.run): ggsave(), png() or pdf() and dev.off() in R, savefig() in Python. A file written by a script outside the live session is not described, nor a PDF of several pages.' },
      { kind: 'invalid', message: 'A mark names no layer or row of this figure.', next: 'Read the summary first; marks are "layer.row" counted from 0 within this figure.' },
    ],
    verify: { command: 'npm run test:figures', description: 'Describes real ggplot2, ggtree, Seurat-style and patchwork plots in R, and matplotlib and seaborn figures in Python, and reads, matches and selects their marks.' } }],
  components: [] as unknown[],
};
