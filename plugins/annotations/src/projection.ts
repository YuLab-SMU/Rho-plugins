// Pure sub-resource anchor helpers and cross-version projection for sticky notes.
// Shared between the headless Annotations owner and browser plugin views.

export type EpistemicStance = 'revise' | 'audit' | 'protect' | 'compare';
export const EPISTEMIC_STANCES: readonly EpistemicStance[] = ['revise', 'audit', 'protect', 'compare'] as const;

export interface StanceSuggestion {
  stance: EpistemicStance;
  reason: string;
}

const AUDIT_DEFER_RE = /(?:defer|暂缓|若缺|如果缺|缺少|缺乏|missing\s+\w|not\s+available|check\s+(?:whether|if)\b|核查是否|确认(?:是否|有没有)|待查|存疑|suspicious|前提(?:是否|不足))/i;
const REVISE_RE = /(?:\b(?:switch\s+to|recompute|re-?run|replace|recalibrate|propagate|filter\s+out|exclude|re-?cluster|re-?normalize|apply\s+(?:the\s+)?(?:new|revised|updated)|update\s+(?:the\s+)?(?:config|pipeline|analysis|model|table|figure))\b|改为|重算|重跑|替换|修订|重新(?:计算|运行|聚类|归一化|校正)|纠偏|校准|切换为|切换到|传播到|更新下游)/i;
const PROTECT_RE = /(?:\b(?:do\s+not\s+(?:touch|modify|change|overwrite|rerun)|keep\s+(?:untouched|intact|unchanged)|read-?only|preserve\s+as\s+baseline)\b|不要改|别动|零变动|保持原样|只读|锁定对照|保留基线|禁止覆写|严禁修改)/i;
const COMPARE_RE = /(?:\b(?:compare|comparison|discrepancy|why\s+do(?:es)?|diff(?:erence)?\s+between|side-?by-?side|versus)\b|对比|比较|差异|为什么不一致|对照解释)/i;
const AUDIT_QUESTION_RE = /(?:\b(?:audit|verify|double-?check|is\s+this|are\s+these|could\s+this\s+be)\b|核查|核验|怀疑|是否|[?？]\s*$)/i;

/**
 * Local, deterministic lexical stance suggestion for human sticky notes (UI pre-highlight & read-only advisory).
 * Never rewrites the author's text; explicit human `stance` always takes precedence over this suggestion.
 */
export function suggestEpistemicStance(text: string | null | undefined): StanceSuggestion | null {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  // Deferral / prerequisite-missing checks take top priority so Agents do not spin trying to force an edit.
  if (AUDIT_DEFER_RE.test(clean)) {
    return { stance: 'audit', reason: 'mentions missing prerequisites, uncertainty, or deferral check' };
  }
  if (REVISE_RE.test(clean)) {
    return { stance: 'revise', reason: 'requests a recalibration, rule change, or downstream recomputation' };
  }
  if (PROTECT_RE.test(clean)) {
    return { stance: 'protect', reason: 'marks this artifact or branch as read-only / untouched baseline' };
  }
  if (COMPARE_RE.test(clean)) {
    return { stance: 'compare', reason: 'asks to compare versions or explain a discrepancy without overwriting' };
  }
  if (AUDIT_QUESTION_RE.test(clean)) {
    return { stance: 'audit', reason: 'poses a verification question or suspicion to inspect first' };
  }
  return null;
}

export interface DocumentQuote {
  exact: string;
  prefix?: string;
  suffix?: string;
  sha256?: string;
}

export interface DocumentProjection {
  state: 'exact' | 'relocated' | 'outdated';
  from: number;
  to: number;
  lines: [number, number];
  originalLines: [number, number];
  anchoredVersion: number;
}

export interface TableValueDiff {
  rowLabel: string;
  column: string;
  before: unknown;
  after: unknown;
}

export interface TableProjection {
  applies: boolean;
  state: 'exact' | 'projected' | 'filtered-out' | 'missing';
  target: 'rows' | 'columns' | 'cells' | 'filter';
  matchedEntities: string[];
  matchedRowIndices: number[];
  matchedColumns: string[];
  valueDiffs: TableValueDiff[];
}

export interface FigureProjection {
  applies: boolean;
  state: 'exact' | 'projected' | 'outdated';
  marks: string[];
  matchedValues: string[];
}

export interface MediaProjection {
  applies: boolean;
  state: 'exact' | 'projected';
  region: { x: number; y: number; width: number; height: number };
}

/** Computes 1-based inclusive [startLine, endLine] for a UTF-16 character range. */
export function lineRangeOf(content: string, from: number, to: number): [number, number] {
  const safeFrom = Math.max(0, Math.min(from, content.length));
  const safeTo = Math.max(safeFrom, Math.min(to, content.length));
  const endOffset = safeTo > safeFrom && content.charCodeAt(safeTo - 1) === 10 ? safeTo - 1 : safeTo;
  let startLine = 1;
  for (let i = 0; i < safeFrom; i++) if (content.charCodeAt(i) === 10) startLine++;
  let endLine = startLine;
  for (let i = safeFrom; i < endOffset; i++) if (content.charCodeAt(i) === 10) endLine++;
  return [startLine, endLine];
}

/** Captures a bounded quote around [from, to] for resilient cross-version relocation. */
export function quoteOf(content: string, from: number, to: number): DocumentQuote {
  const safeFrom = Math.max(0, Math.min(from, content.length));
  const safeTo = Math.max(safeFrom, Math.min(to, content.length));
  const rawExact = content.slice(safeFrom, safeTo);
  const exact = rawExact.length <= 400 ? rawExact : rawExact.slice(0, 400);
  const prefix = content.slice(Math.max(0, safeFrom - 48), safeFrom);
  const suffix = content.slice(safeTo, Math.min(content.length, safeTo + 48));
  return { exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
}

/** Deterministic string fingerprint for a keyless CSV/TSV row. */
export function rowSignature(row: Record<string, unknown>, columns?: readonly string[]): string {
  const keys = columns?.length ? columns : Object.keys(row).sort();
  return keys.map(k => {
    const v = row[k];
    if (v === null || v === undefined) return '\u0000';
    if (typeof v === 'number') return String(Number(v.toPrecision(8)));
    return String(v);
  }).join('\u0001');
}

function sameCellValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  }
  return String(a ?? '') === String(b ?? '');
}

/**
 * Projects a document-anchored sticky note onto the live buffer content.
 * - Same version -> exact offsets/lines.
 * - Newer version -> relocates via exact quote (+ prefix/suffix tiebreak), else marks outdated
 *   while preserving the nearest valid line clamped inside the file.
 */
export function projectDocumentNote(
  thread: { anchor?: any; source?: any },
  currentContent: string,
  currentVersion: number,
): DocumentProjection | null {
  const anchor = thread.anchor;
  if (anchor?.kind !== 'document') return null;
  const anchoredVersion = Number(anchor.version ?? 1);
  const origLines: [number, number] = Array.isArray(anchor.lines) && anchor.lines.length === 2
    ? [Number(anchor.lines[0]), Number(anchor.lines[1])]
    : Array.isArray(thread.source?.lines) && thread.source.lines.length === 2
      ? [Number(thread.source.lines[0]), Number(thread.source.lines[1])]
      : lineRangeOf(currentContent, anchor.from ?? 0, anchor.to ?? 0);

  if (currentVersion === anchoredVersion) {
    const from = Math.max(0, Math.min(anchor.from ?? 0, currentContent.length));
    const to = Math.max(from, Math.min(anchor.to ?? from, currentContent.length));
    return {
      state: 'exact',
      from,
      to,
      lines: lineRangeOf(currentContent, from, to),
      originalLines: origLines,
      anchoredVersion,
    };
  }

  const exact: string = anchor.quote?.exact ?? thread.source?.quote?.exact ?? thread.source?.text ?? '';
  const prefix: string = anchor.quote?.prefix ?? thread.source?.quote?.prefix ?? '';
  const suffix: string = anchor.quote?.suffix ?? thread.source?.quote?.suffix ?? '';

  if (exact.length > 0) {
    // Gather all occurrences of exact text (up to 32) and pick the best match by prefix/suffix & proximity.
    const hits: Array<{ idx: number; score: number }> = [];
    let pos = 0;
    while (hits.length < 32) {
      const idx = currentContent.indexOf(exact, pos);
      if (idx < 0) break;
      let score = 0;
      if (prefix && currentContent.slice(Math.max(0, idx - prefix.length), idx) === prefix) score += 4;
      if (suffix && currentContent.slice(idx + exact.length, idx + exact.length + suffix.length) === suffix) score += 4;
      const distance = Math.abs(idx - (anchor.from ?? 0));
      score -= Math.min(2, distance / 10000);
      hits.push({ idx, score });
      pos = idx + Math.max(1, exact.length);
    }
    if (hits.length > 0) {
      hits.sort((a, b) => b.score - a.score);
      const best = hits[0]!;
      const to = Math.min(currentContent.length, best.idx + exact.length);
      return {
        state: 'relocated',
        from: best.idx,
        to,
        lines: lineRangeOf(currentContent, best.idx, to),
        originalLines: origLines,
        anchoredVersion,
      };
    }
  }

  // Fallback: text was rewritten; clamp to nearest line so user can inspect outdated note in context.
  const totalLines = Math.max(1, currentContent.split('\n').length);
  const clampedStart = Math.max(1, Math.min(origLines[0], totalLines));
  const clampedEnd = Math.max(clampedStart, Math.min(origLines[1], totalLines));
  const lineOffsets = currentContent.split('\n');
  let from = 0;
  for (let i = 0; i < clampedStart - 1; i++) from += lineOffsets[i]!.length + 1;
  let to = from;
  for (let i = clampedStart - 1; i < clampedEnd; i++) to += lineOffsets[i]!.length + (i < clampedEnd - 1 ? 1 : 0);
  return {
    state: 'outdated',
    from,
    to,
    lines: [clampedStart, clampedEnd],
    originalLines: origLines,
    anchoredVersion,
  };
}

/**
 * Projects a table-anchored sticky note onto the currently visible table resource.
 * Supports exact-version match AND cross-version projection by path + entity keys / columns /
 * keyless row snapshots, reporting honest value diffs when cells changed between versions.
 */
export function projectTableNote(
  thread: { anchor?: any; source?: any },
  current: {
    resource: { id: string; version: string };
    path?: string | null;
    columns: readonly string[];
    rows: readonly Record<string, unknown>[];
    entityKey: string | null;
  },
): TableProjection {
  const anchor = thread.anchor;
  const empty: TableProjection = {
    applies: false, state: 'missing', target: 'rows',
    matchedEntities: [], matchedRowIndices: [], matchedColumns: [], valueDiffs: [],
  };
  if (anchor?.kind !== 'table') return empty;

  const sameResourceId = anchor.resource?.id === current.resource.id;
  const sameVersion = sameResourceId && anchor.resource?.version === current.resource.version;
  const anchorPath = anchor.path ?? thread.source?.path ?? null;
  const samePath = !!(anchorPath && current.path && anchorPath === current.path);
  if (!sameResourceId && !samePath) return empty;

  const target: TableProjection['target'] = anchor.target
    ?? (anchor.columns?.length && !(anchor.entities?.length || anchor.rowSnapshots?.length)
      ? 'columns'
      : anchor.filter && !(anchor.entities?.length || anchor.rowSnapshots?.length)
        ? 'filter'
        : anchor.columns?.length && (anchor.entities?.length || anchor.rowSnapshots?.length)
          ? 'cells'
          : 'rows');

  const colSet = new Set(current.columns);
  const wantedCols: string[] = Array.isArray(anchor.columns) ? anchor.columns : anchor.filter?.column ? [anchor.filter.column] : [];
  const matchedColumns = wantedCols.filter(c => colSet.has(c));

  const matchedEntities: string[] = [];
  const matchedRowIndices: number[] = [];
  const valueDiffs: TableValueDiff[] = [];

  const sourceRows: Record<string, unknown>[] = Array.isArray(thread.source?.rows) ? thread.source.rows : [];
  const sourceEntityKey: string | null = thread.source?.entityKey ?? current.entityKey ?? null;

  if (target === 'columns' || target === 'filter') {
    const ok = matchedColumns.length > 0;
    return {
      applies: true,
      state: !ok ? 'missing' : sameVersion ? 'exact' : 'projected',
      target,
      matchedEntities: [],
      matchedRowIndices: [],
      matchedColumns,
      valueDiffs: [],
    };
  }

  // Row or cell target: match via stable entityKey first, else keyless rowSnapshots.
  const wantedEntities: string[] = Array.isArray(anchor.entities) ? anchor.entities : [];
  const keyCol = current.entityKey ?? (sourceEntityKey && colSet.has(sourceEntityKey) ? sourceEntityKey : null);

  if (wantedEntities.length > 0 && keyCol) {
    const currentByKey = new Map<string, { index: number; row: Record<string, unknown> }>();
    current.rows.forEach((row, index) => {
      const val = row[keyCol];
      if (val !== null && val !== undefined) currentByKey.set(String(val), { index, row });
    });
    const oldByKey = new Map<string, Record<string, unknown>>();
    for (const r of sourceRows) {
      const val = r[sourceEntityKey ?? keyCol];
      if (val !== null && val !== undefined) oldByKey.set(String(val), r);
    }

    for (const id of wantedEntities) {
      const hit = currentByKey.get(id);
      if (!hit) continue;
      matchedEntities.push(id);
      matchedRowIndices.push(hit.index);
      if (!sameVersion) {
        const oldRow = oldByKey.get(id);
        if (oldRow) {
          const checkCols = matchedColumns.length > 0 ? matchedColumns : current.columns;
          for (const col of checkCols) {
            if (col === keyCol || !(col in oldRow)) continue;
            if (!sameCellValue(oldRow[col], hit.row[col])) {
              valueDiffs.push({ rowLabel: id, column: col, before: oldRow[col], after: hit.row[col] });
              if (valueDiffs.length >= 6) break;
            }
          }
        }
      }
    }
  } else if (Array.isArray(anchor.rowSnapshots) && anchor.rowSnapshots.length > 0) {
    // Keyless CSV fallback: match by exact signature first, else first-column label + row index.
    const sigMap = new Map<string, number>();
    current.rows.forEach((row, idx) => {
      const sig = rowSignature(row, current.columns);
      if (!sigMap.has(sig)) sigMap.set(sig, idx);
    });
    const firstCol = current.columns[0];
    for (const snap of anchor.rowSnapshots) {
      let idx = typeof snap.signature === 'string' ? sigMap.get(snap.signature) : undefined;
      if (idx === undefined && firstCol && snap.values && snap.values[firstCol] !== undefined) {
        const targetVal = String(snap.values[firstCol]);
        const found = current.rows.findIndex(r => String(r[firstCol] ?? '') === targetVal);
        if (found >= 0) idx = found;
      }
      if (idx === undefined && sameVersion && Number.isInteger(snap.index) && snap.index >= 0 && snap.index < current.rows.length) {
        idx = snap.index;
      }
      if (idx === undefined) continue;
      matchedRowIndices.push(idx);
      const curRow = current.rows[idx]!;
      const label = snap.label ?? (firstCol ? String(curRow[firstCol] ?? `Row ${idx + 1}`) : `Row ${idx + 1}`);
      matchedEntities.push(label);
      if (!sameVersion && snap.values) {
        const checkCols = matchedColumns.length > 0 ? matchedColumns : current.columns;
        for (const col of checkCols) {
          if (!(col in snap.values) || !(col in curRow)) continue;
          if (!sameCellValue(snap.values[col], curRow[col])) {
            valueDiffs.push({ rowLabel: label, column: col, before: snap.values[col], after: curRow[col] });
            if (valueDiffs.length >= 6) break;
          }
        }
      }
    }
  }

  const hasRows = matchedRowIndices.length > 0;
  const colsOk = target !== 'cells' || matchedColumns.length > 0;
  return {
    applies: true,
    state: hasRows && colsOk ? (sameVersion ? 'exact' : 'projected') : 'filtered-out',
    target,
    matchedEntities,
    matchedRowIndices,
    matchedColumns,
    valueDiffs,
  };
}

/** Projects a figure-anchored sticky note onto the open plot (exact revision or sha256, or cross-render via entity keys). */
export function projectFigureNote(
  thread: { anchor?: any },
  current: {
    revision?: string;
    page?: number;
    sha256?: string;
    path?: string;
    cellId?: string;
    plot?: number;
    /** Optional map from entity value (string) -> mark ids on the current plot. */
    marksByEntity?: ReadonlyMap<string, readonly string[]>;
  },
): FigureProjection {
  const anchor = thread.anchor;
  if (anchor?.kind !== 'figure') return { applies: false, state: 'outdated', marks: [], matchedValues: [] };
  const fig = anchor.figure ?? {};
  const conflictingPath = fig.path && current.path && fig.path !== current.path;
  if ((fig.page !== undefined || current.page !== undefined) && (fig.page ?? 1) !== (current.page ?? 1)) {
    return { applies: false, state: 'outdated', marks: [], matchedValues: [] };
  }
  const hasBothRevisions = !!(fig.revision && current.revision);
  const exactRevision = !conflictingPath && hasBothRevisions && fig.revision === current.revision;
  const exactSha = !conflictingPath && !hasBothRevisions && !!(fig.sha256 && current.sha256 && fig.sha256 === current.sha256);
  const sameCell = !hasBothRevisions && !!(fig.cellId && current.cellId && fig.cellId === current.cellId && fig.plot === current.plot);
  const samePath = !!(fig.path && current.path && fig.path === current.path);
  const sameSha = !conflictingPath && !!(fig.sha256 && current.sha256 && fig.sha256 === current.sha256);
  if (!exactRevision && !exactSha && !sameCell && !samePath && !sameSha) return { applies: false, state: 'outdated', marks: [], matchedValues: [] };

  if (exactRevision || exactSha || (sameCell && !current.sha256)) {
    return {
      applies: true,
      state: 'exact',
      marks: Array.isArray(anchor.marks) ? anchor.marks : [],
      matchedValues: Array.isArray(anchor.entities?.values) ? anchor.entities.values : [],
    };
  }

  const values: string[] = Array.isArray(anchor.entities?.values) ? anchor.entities.values : [];
  if (values.length > 0 && current.marksByEntity) {
    const marks: string[] = [];
    const matchedValues: string[] = [];
    for (const v of values) {
      const hit = current.marksByEntity.get(v);
      if (hit?.length) {
        matchedValues.push(v);
        marks.push(...hit);
      }
    }
    if (marks.length > 0) {
      return { applies: true, state: 'projected', marks: [...new Set(marks)], matchedValues };
    }
  }
  return { applies: true, state: 'outdated', marks: [], matchedValues: [] };
}

/** Projects a normalized 2D media sticky note onto the open image resource. */
export function projectMediaNote(
  thread: { anchor?: any },
  current: { resource: { id: string; version: string }; path?: string | null },
): MediaProjection | null {
  const anchor = thread.anchor;
  if (anchor?.kind !== 'media' || !anchor.region) return null;
  const sameId = anchor.resource?.id === current.resource.id;
  const sameVersion = sameId && anchor.resource?.version === current.resource.version;
  const samePath = !!(anchor.path && current.path && anchor.path === current.path);
  if (!sameId && !samePath) return null;
  return {
    applies: true,
    state: sameVersion ? 'exact' : 'projected',
    region: anchor.region,
  };
}

/** Concise human/Agent description of where a sticky note is anchored. */
export function describeAnchor(thread: { anchor?: any; source?: any }): string {
  const a = thread.anchor;
  if (!a) return 'Project note';
  if (a.kind === 'document') {
    const lines = a.lines ?? thread.source?.lines;
    const file = (a.path ?? thread.source?.source?.path ?? '').split('/').at(-1);
    const lineLabel = Array.isArray(lines)
      ? (lines[0] === lines[1] ? `L${lines[0]}` : `L${lines[0]}–${lines[1]}`)
      : `chars ${a.from}–${a.to}`;
    return file ? `${file} · ${lineLabel}` : lineLabel;
  }
  if (a.kind === 'table') {
    const cols: string[] = Array.isArray(a.columns) ? a.columns : [];
    const ents: string[] = Array.isArray(a.entities)
      ? a.entities
      : Array.isArray(a.rowSnapshots)
        ? a.rowSnapshots.map((s: any) => s.label ?? `Row ${(s.index ?? 0) + 1}`)
        : [];
    if (a.filter) return `Filter ${a.filter.column} ${a.filter.op} ${a.filter.value ?? ''}`.trim();
    if (cols.length && ents.length) return `${ents.slice(0, 2).join(', ')} × ${cols.slice(0, 2).join(', ')}`;
    if (cols.length) return cols.length === 1 ? `Column ${cols[0]}` : `Columns ${cols.slice(0, 2).join(', ')}`;
    if (ents.length) return ents.length <= 2 ? ents.join(', ') : `${ents.slice(0, 2).join(', ')} +${ents.length - 2}`;
    return 'Table note';
  }
  if (a.kind === 'figure') {
    const vals: string[] = Array.isArray(a.entities?.values) ? a.entities.values : [];
    if (vals.length) return vals.length <= 2 ? `Plot · ${vals.join(', ')}` : `Plot · ${vals.slice(0, 2).join(', ')} +${vals.length - 2}`;
    const count = Array.isArray(a.marks) ? a.marks.length : 0;
    return a.label || (count ? `${count} plot ${count === 1 ? 'mark' : 'marks'}` : 'Plot note');
  }
  if (a.kind === 'media') {
    return a.label || 'Image region';
  }
  if (a.kind === 'resource') {
    const file = (a.path ?? thread.source?.metadata?.path ?? '').split('/').at(-1);
    return file || 'File note';
  }
  return 'Note';
}
