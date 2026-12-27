import { canonical, digest } from '@rho-workspace/plugin-contracts';

export const occurrenceIdPattern = /^fo-[a-f0-9]{24}$/;
export const revisionPattern = /^fr-[a-f0-9]{32}$/;

export type FigureOccurrenceKind =
  | 'cell-plot'
  | 'cell-saved'
  | 'kernel-inspect'
  | 'external-map'
  | 'external-capture';

export type OccurrenceSpec =
  | { kind: 'cell-plot'; cellId: string; plot: number; page?: number }
  | { kind: 'cell-saved'; cellId: string; savedNumber: number; path: string; page: number }
  | { kind: 'kernel-inspect'; sessionId: string; afterCell: number; expression: string; sha256: string }
  | { kind: 'external-map'; path: string; sha256: string; sidecarDigest: string; page: number }
  | { kind: 'external-capture'; captureId: string; page: number };

export function computeOccurrenceId(spec: OccurrenceSpec): string {
  switch (spec.kind) {
    case 'cell-plot':
      return 'fo-' + digest(canonical(['cell-plot', spec.cellId, spec.plot, spec.page ?? 1])).slice(0, 24);
    case 'cell-saved':
      return 'fo-' + digest(canonical(['cell-saved', spec.cellId, spec.savedNumber, spec.path, spec.page])).slice(0, 24);
    case 'kernel-inspect':
      return 'fo-' + digest(canonical(['kernel-inspect', spec.sessionId, spec.afterCell, spec.expression, spec.sha256])).slice(0, 24);
    case 'external-map':
      return 'fo-' + digest(canonical(['external-map', spec.path, spec.sha256, spec.sidecarDigest, spec.page])).slice(0, 24);
    case 'external-capture':
      return 'fo-' + digest(canonical(['external-capture', spec.captureId, spec.page])).slice(0, 24);
  }
}

export function computeFigureRevision(parts: {
  occurrenceId: string;
  page: number;
  mediaSha256: string | null;
  sceneDigest: string | null;
  bindingDigest: string | null;
}): string {
  return 'fr-' + digest(canonical([
    parts.occurrenceId,
    parts.page,
    parts.mediaSha256,
    parts.sceneDigest,
    parts.bindingDigest,
  ])).slice(0, 32);
}

export interface FigureRevisionDescriptor {
  schema: 'rho.figure-revision/1';
  revision: string;
  occurrenceId: string;
  kind: FigureOccurrenceKind;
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
  createdAt: string;
}

export interface FigureSelectionReceipt<TSelection = unknown> {
  schema: 'rho.figure-receipt/1';
  operation: 'figure.select';
  by: string;
  changeId: string;
  requestDigest: string;
  targetRevision: string;
  occurrenceId: string;
  selectionId: string;
  at: string;
  selection: TSelection;
}

export function selectionReceiptKey(by: string, changeId: string): string {
  return 'r-' + digest(canonical([by, 'figure.select', changeId])).slice(0, 32);
}
