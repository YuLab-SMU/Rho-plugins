// Pure, zero-I/O, browser-safe bounded table column profiler and two-snapshot
// transition kernel built on exact decimal semantics from plugin-contracts/numeric.
// Never imports Node.js builtins, never touches disk, and never guesses an entity
// key from truncated previews or ambiguous multi-candidate schemas.
import {
  compareParsedNumeric,
  formatCanonicalNumeric,
  parseExactNumeric,
  type ParsedNumber,
  type ParsedNumeric,
} from '@rho-workspace/plugin-contracts/numeric';
import { parse as parseCsvSync } from 'csv-parse/browser/esm/sync';

/**
 * Protected resource: cold-read heap memory and CPU scan time.
 * Exceeded-limit behavior: stop scanning cleanly, retain headers and prefix
 * statistics already gathered, set `exact: false`, record `truncatedReason`,
 * and prohibit implicit unique-key inference.
 */
export interface ProfileDiffLimits { maxBytes: number; maxRows: number; maxColumns: number; maxDistinctNumeric: number; maxSampleRowChanges: number }
export const DEFAULT_PROFILE_DIFF_LIMITS: Readonly<ProfileDiffLimits> = Object.freeze({
  maxBytes: 4 * 1024 * 1024, maxRows: 50_000, maxColumns: 256, maxDistinctNumeric: 1024, maxSampleRowChanges: 200,
});
export type TruncatedReason = 'bytes' | 'rows' | 'columns';
export type KeyBasis = 'registered' | 'inferred-unique' | 'unkeyed-distribution';
export type KeyFallbackReason = 'truncated' | 'missing-key-column' | 'duplicate-key' | 'empty-key' | 'multiple-candidates' | 'no-unique-key' | 'no-key-overlap';
export type ParsedTableColumnSpec = string | { name: string; type?: string; nullValues?: readonly string[] };
export interface ParsedTableInput {
  columns: readonly ParsedTableColumnSpec[]; rows: readonly Record<string, unknown>[];
  truncated?: boolean; truncatedReason?: TruncatedReason; totalRows?: number; scannedBytes?: number;
}
export type TableSnapshotInput = string | Uint8Array | ParsedTableInput;
export interface ProfileTableOptions { delimiter?: ',' | '\t' | ';'; encoding?: 'csv' | 'tsv'; limits?: Partial<ProfileDiffLimits>; maxExponentAbs?: number }
export interface ColumnDistributionSummary {
  name: string; validCount: number; missingCount: number; nonFiniteCount: number; numericCount: number;
  distinctNumericCount: number; distinctCapped: boolean; constantValue: string | null;
  zeroCount: number; posCount: number; negCount: number;
  min: string | null; max: string | null; medianApprox: string | null; exact: boolean;
}
export interface TableColumnProfile {
  columns: string[]; rowCount: number; totalRows?: number; scannedBytes: number; exact: boolean;
  truncatedReason?: TruncatedReason; candidateKeys: string[];
  columnStats: Record<string, ColumnDistributionSummary>; columnStatsList: ColumnDistributionSummary[];
}
export type SignDistributionShift = 'none' | 'all-pos-to-all-neg' | 'all-neg-to-all-pos' | 'pos-neg-shift';
export interface ColumnDistributionDelta {
  allNonZeroCollapsedToZero: boolean; allZeroExpandedToNonZero: boolean;
  missingDelta: number; missingRateDelta: number; missingnessIncreased: boolean; nonFiniteDelta: number;
  signDistributionShift: SignDistributionShift; rangeChanged: boolean; medianChanged: boolean;
  minOld: string | null; minNew: string | null; maxOld: string | null; maxNew: string | null;
  medianOld: string | null; medianNew: string | null;
}
export interface ColumnTransitionSummary {
  column: string; oldStats: ColumnDistributionSummary; newStats: ColumnDistributionSummary;
  pairedCount: number | null; unchangedCount: number | null; changedCount: number | null;
  nonZeroToZero: number | null; zeroToNonZero: number | null; validToMissing: number | null;
  missingToValid: number | null; strictSignFlip: number | null; validToNonFinite: number | null;
  distribution: ColumnDistributionDelta; allNonZeroCollapsedToZero: boolean;
}
export type CellChangeKind = 'changed' | 'non-zero-to-zero' | 'zero-to-non-zero' | 'valid-to-missing' | 'missing-to-valid' | 'strict-sign-flip' | 'valid-to-non-finite';
export interface CellChangeDetail {
  column: string; oldRaw: string | null; newRaw: string | null;
  oldNormalized: string | null; newNormalized: string | null; numericDelta: number | null; kind: CellChangeKind;
}
export interface RowChangeSample { key: string; keyParts?: string[]; status: 'added' | 'removed' | 'changed'; cells: CellChangeDetail[] }
export interface DiffTableSnapshotsOptions {
  entityKey?: string | readonly string[]; newEntityKey?: string | readonly string[];
  delimiter?: ',' | '\t' | ';'; oldDelimiter?: ',' | '\t' | ';'; newDelimiter?: ',' | '\t' | ';';
  encoding?: 'csv' | 'tsv'; oldEncoding?: 'csv' | 'tsv'; newEncoding?: 'csv' | 'tsv';
  limits?: Partial<ProfileDiffLimits>; columns?: readonly string[]; includeRowChanges?: boolean; maxExponentAbs?: number;
}
export interface TableSnapshotDiff {
  keyBasis: KeyBasis; keyColumn?: string | string[]; newKeyColumn?: string | string[];
  candidateKeys: string[]; keyFallbackReason?: KeyFallbackReason;
  exact: boolean; oldTruncated: boolean; newTruncated: boolean;
  oldTruncatedReason?: TruncatedReason; newTruncatedReason?: TruncatedReason;
  rowsOld: number; rowsNew: number;
  retainedKeys: number | null; removedKeys: number | null; addedKeys: number | null; changedRows: number | null;
  addedColumns: string[]; removedColumns: string[]; commonColumns: string[];
  columnTransitions: ColumnTransitionSummary[]; oldProfile: TableColumnProfile; newProfile: TableColumnProfile;
  rowChanges: RowChangeSample[]; rowChangesTruncated: boolean;
}
export interface KeyedCellTransition {
  key: string; column: string;
  status: 'unchanged' | 'changed' | 'added-row' | 'removed-row' | 'missing-both' | 'column-added' | 'column-removed';
  oldRaw: string | null; newRaw: string | null; oldNormalized: string | null; newNormalized: string | null; changeKind?: CellChangeKind;
}
export interface KeyedCellTransitionsResult {
  exact: boolean; oldTruncated: boolean; newTruncated: boolean;
  keyBasis: KeyBasis; keyFallbackReason?: KeyFallbackReason; transitions: KeyedCellTransition[];
}
export interface KeyedFieldComparisonPair { leftField: string; rightField: string }
export interface KeyedFieldComparisonInput {
  left: { columns: readonly ParsedTableColumnSpec[]; rows: readonly Record<string, unknown>[]; entityKey: string };
  right: { columns: readonly ParsedTableColumnSpec[]; rows: readonly Record<string, unknown>[]; entityKey: string };
  fields: readonly KeyedFieldComparisonPair[]; legacySingleField: boolean; join: 'left' | 'inner' | 'full'; maxRows: number;
}
export type KeyedFieldComparisonResult =
  | { ok: true; rows: Record<string, unknown>[]; coverage: { total: number; missingX: number; missingY: number; changed?: number; added?: number; removed?: number }; diff: TableSnapshotDiff }
  | { ok: false; error: 'limit' }
  | { ok: false; error: 'non-finite-delta'; key: string; field: string };

const LEADING_ZERO_ID_RE = /^0\d+$/;
const BOOL_LITERAL_RE = /^(?:true|false)$/i;
const MISSING_KEY_RE = /^(?:na|n\/a|null)$/i;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });
const normalizeZeroNum = (n: number): number => (n === 0 ? 0 : n);

/** Name unnamed CSV/TSV columns like R's write.csv() / pandas' to_csv(). */
export function csvColumnNames(header: string[]): string[] {
  const taken = new Set(header.filter(Boolean));
  return header.map((name, i) => {
    if (name) return name;
    const base = i === 0 ? 'row' : `column ${i + 1}`;
    let named = base;
    for (let k = 2; taken.has(named); k++) named = `${base} ${k}`;
    taken.add(named);
    return named;
  });
}

/** Align R's write.table() row-name header (N headers above N+1 data fields). */
export function withLeadingRowname(header: string[], delimiter: string): string[] {
  const first = header[0] ?? '';
  const cleaned = delimiter === ',' && /^\t+\S/.test(first) ? first.replace(/^\t+/, '') : first;
  return ['', cleaned, ...header.slice(1)];
}

function resolveLimits(partial?: Partial<ProfileDiffLimits>): ProfileDiffLimits {
  const pick = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
  return {
    maxBytes: pick(partial?.maxBytes, DEFAULT_PROFILE_DIFF_LIMITS.maxBytes),
    maxRows: pick(partial?.maxRows, DEFAULT_PROFILE_DIFF_LIMITS.maxRows),
    maxColumns: pick(partial?.maxColumns, DEFAULT_PROFILE_DIFF_LIMITS.maxColumns),
    maxDistinctNumeric: pick(partial?.maxDistinctNumeric, DEFAULT_PROFILE_DIFF_LIMITS.maxDistinctNumeric),
    maxSampleRowChanges: pick(partial?.maxSampleRowChanges, DEFAULT_PROFILE_DIFF_LIMITS.maxSampleRowChanges),
  };
}

function isParsedTableInput(input: TableSnapshotInput): input is ParsedTableInput {
  return typeof input === 'object' && input !== null && !(input instanceof Uint8Array)
    && Array.isArray(input.columns) && Array.isArray(input.rows);
}

function parseCell(raw: unknown, nullValues: ReadonlySet<string> | undefined, maxExponentAbs?: number): ParsedNumeric {
  if (raw === null || raw === undefined) return { kind: 'missing', raw: '' };
  if (typeof raw === 'boolean') return { kind: 'non-numeric', raw: raw ? 'true' : 'false' };
  const opts = maxExponentAbs !== undefined ? { maxExponentAbs } : undefined;
  if (typeof raw === 'number') return parseExactNumeric(raw, opts);
  const str = String(raw);
  if (nullValues?.has(str)) return { kind: 'missing', raw: str };
  return parseExactNumeric(str, opts);
}

function rawCellString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Object.is(raw, -0) ? '-0' : String(raw);
  return String(raw);
}

function normalizedCellString(parsed: ParsedNumeric): string | null {
  if (parsed.kind === 'number') return formatCanonicalNumeric(parsed);
  if (parsed.kind === 'non-finite') return parsed.reason ? parsed.raw.trim() : parsed.value;
  return parsed.kind === 'non-numeric' ? parsed.raw : null;
}

function cellsEqual(a: ParsedNumeric, b: ParsedNumeric): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'missing') return true;
  if (a.kind === 'number' && b.kind === 'number') return compareParsedNumeric(a, b) === 0;
  if (a.kind === 'non-finite' && b.kind === 'non-finite') {
    return a.reason || b.reason ? a.raw.trim() === b.raw.trim() : a.value === b.value;
  }
  return a.kind === 'non-numeric' && b.kind === 'non-numeric' && a.raw === b.raw;
}

function classifyCellTransition(oldParsed: ParsedNumeric, newParsed: ParsedNumeric): CellChangeKind | null {
  if (cellsEqual(oldParsed, newParsed)) return null;
  const oldValid = oldParsed.kind === 'number' || oldParsed.kind === 'non-numeric';
  const newValid = newParsed.kind === 'number' || newParsed.kind === 'non-numeric';
  if (oldValid && newParsed.kind === 'missing') return 'valid-to-missing';
  if (oldParsed.kind === 'missing' && newValid) return 'missing-to-valid';
  if (oldValid && newParsed.kind === 'non-finite') return 'valid-to-non-finite';
  if (oldParsed.kind === 'number' && newParsed.kind === 'number') {
    if (oldParsed.sign !== 0 && newParsed.sign === 0) return 'non-zero-to-zero';
    if (oldParsed.sign === 0 && newParsed.sign !== 0) return 'zero-to-non-zero';
    if (oldParsed.sign !== 0 && newParsed.sign !== 0 && oldParsed.sign !== newParsed.sign) return 'strict-sign-flip';
  }
  return 'changed';
}

function safeNumericDelta(oldParsed: ParsedNumeric, newParsed: ParsedNumeric): number | null {
  if (oldParsed.kind !== 'number' || newParsed.kind !== 'number') return null;
  if (compareParsedNumeric(oldParsed, newParsed) === 0) return 0;
  const a = Number(formatCanonicalNumeric(oldParsed));
  const b = Number(formatCanonicalNumeric(newParsed));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const delta = b - a;
  return Number.isFinite(delta) && delta !== 0 ? normalizeZeroNum(delta) : null;
}

function exactMidpoint(a: ParsedNumber, b: ParsedNumber): string {
  if (compareParsedNumeric(a, b) === 0) return formatCanonicalNumeric(a);
  if (Math.abs(a.scale - b.scale) > 64 || a.digits.length + b.digits.length > 256) return formatCanonicalNumeric(a);
  const targetScale = Math.max(a.scale, b.scale) + 1;
  const valA = BigInt(a.sign) * BigInt(a.digits) * (10n ** BigInt(targetScale - a.scale));
  const valB = BigInt(b.sign) * BigInt(b.digits) * (10n ** BigInt(targetScale - b.scale));
  const mid = (valA + valB) / 2n;
  if (mid === 0n) return '0';
  return formatCanonicalNumeric({
    kind: 'number', sign: mid < 0n ? -1 : 1, digits: (mid < 0n ? -mid : mid).toString(), scale: targetScale, raw: '',
  });
}

function computeMedianFromDistinct(
  distinct: Map<string, { parsed: ParsedNumber; count: number }>,
  numericCount: number,
  distinctCapped: boolean,
): string | null {
  if (numericCount === 0 || distinctCapped || distinct.size === 0) return null;
  const sorted = [...distinct.values()].sort((x, y) => compareParsedNumeric(x.parsed, y.parsed));
  const loIdx = Math.floor((numericCount - 1) / 2), hiIdx = Math.floor(numericCount / 2);
  let cumulative = 0, lo: ParsedNumber | null = null, hi: ParsedNumber | null = null;
  for (const entry of sorted) {
    cumulative += entry.count;
    if (lo === null && cumulative > loIdx) lo = entry.parsed;
    if (hi === null && cumulative > hiIdx) { hi = entry.parsed; break; }
  }
  return lo && hi ? exactMidpoint(lo, hi) : null;
}

interface ColumnAccumulator {
  name: string;
  duplicateHeaderName: boolean;
  nullValues?: ReadonlySet<string>;
  validCount: number;
  missingCount: number;
  nonFiniteCount: number;
  numericCount: number;
  nonNumericValidCount: number;
  zeroCount: number;
  posCount: number;
  negCount: number;
  minParsed: ParsedNumber | null;
  maxParsed: ParsedNumber | null;
  distinctNumeric: Map<string, { parsed: ParsedNumber; count: number }>;
  distinctCapped: boolean;
  constantState: 'unset' | 'single' | 'mixed';
  constantCandidate: string | null;
  keyEligible: boolean;
  keySet: Set<string> | null;
  hasLeadingZeroId: boolean;
  allBoolean: boolean;
}

function createColumnAccumulators(
  names: string[],
  types: (string | undefined)[],
  nullSets: (ReadonlySet<string> | undefined)[],
  trackKeys: boolean,
): ColumnAccumulator[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return names.map((name, i) => {
    const duplicateHeaderName = (counts.get(name) ?? 0) > 1;
    const keyEligible = trackKeys && !duplicateHeaderName && types[i] !== 'number' && types[i] !== 'boolean';
    return {
      name, duplicateHeaderName, nullValues: nullSets[i],
      validCount: 0, missingCount: 0, nonFiniteCount: 0, numericCount: 0, nonNumericValidCount: 0,
      zeroCount: 0, posCount: 0, negCount: 0, minParsed: null, maxParsed: null,
      distinctNumeric: new Map(), distinctCapped: false,
      constantState: 'unset', constantCandidate: null,
      keyEligible, keySet: keyEligible ? new Set<string>() : null, hasLeadingZeroId: false, allBoolean: true,
    };
  });
}

function dropKeyTracking(accs: ColumnAccumulator[]) {
  for (const acc of accs) { acc.keyEligible = false; acc.keySet = null; }
}

function updateConstant(acc: ColumnAccumulator, value: string | null) {
  if (value === null) { acc.constantState = 'mixed'; acc.constantCandidate = null; return; }
  if (acc.constantState === 'unset') { acc.constantState = 'single'; acc.constantCandidate = value; }
  else if (acc.constantState === 'single' && acc.constantCandidate !== value) {
    acc.constantState = 'mixed'; acc.constantCandidate = null;
  }
}

function feedColumnCell(acc: ColumnAccumulator, raw: unknown, limits: ProfileDiffLimits, maxExponentAbs?: number) {
  const parsed = parseCell(raw, acc.nullValues, maxExponentAbs);
  if (parsed.kind === 'missing' || parsed.kind === 'non-finite') {
    if (parsed.kind === 'missing') acc.missingCount++;
    else acc.nonFiniteCount++;
    updateConstant(acc, null);
    acc.keyEligible = false; acc.keySet = null;
    return;
  }

  acc.validCount++;
  const rawStr = typeof raw === 'boolean' ? (raw ? 'true' : 'false') : String(raw ?? '');
  const trimmed = rawStr.trim();

  if (parsed.kind === 'number') {
    acc.numericCount++;
    acc.allBoolean = false;
    if (parsed.sign === 0) acc.zeroCount++;
    else if (parsed.sign > 0) acc.posCount++;
    else acc.negCount++;
    if (!acc.minParsed || compareParsedNumeric(parsed, acc.minParsed) < 0) acc.minParsed = parsed;
    if (!acc.maxParsed || compareParsedNumeric(parsed, acc.maxParsed) > 0) acc.maxParsed = parsed;

    const canonical = formatCanonicalNumeric(parsed);
    const existing = acc.distinctNumeric.get(canonical);
    if (existing) existing.count++;
    else if (!acc.distinctCapped) {
      if (acc.distinctNumeric.size < limits.maxDistinctNumeric) acc.distinctNumeric.set(canonical, { parsed, count: 1 });
      else acc.distinctCapped = true;
    }
    updateConstant(acc, canonical);

    if (acc.keyEligible && acc.keySet) {
      if (LEADING_ZERO_ID_RE.test(trimmed)) acc.hasLeadingZeroId = true;
      else if (parsed.sign < 0 || /[.eE]/.test(trimmed)) { acc.keyEligible = false; acc.keySet = null; return; }
      if (!trimmed || acc.keySet.has(rawStr)) { acc.keyEligible = false; acc.keySet = null; }
      else acc.keySet.add(rawStr);
    }
    return;
  }

  acc.nonNumericValidCount++;
  if (acc.allBoolean && !BOOL_LITERAL_RE.test(trimmed)) acc.allBoolean = false;
  updateConstant(acc, rawStr);
  if (acc.keyEligible && acc.keySet) {
    if (!trimmed || acc.keySet.has(rawStr)) { acc.keyEligible = false; acc.keySet = null; }
    else acc.keySet.add(rawStr);
  }
}

interface ScannedTable {
  profile: TableColumnProfile;
  nullSets: (ReadonlySet<string> | undefined)[];
  typedSource: boolean;
  rows: unknown[][];
}

function finalizeProfile(
  accs: ColumnAccumulator[],
  rowCount: number,
  scannedBytes: number,
  exact: boolean,
  truncatedReason: TruncatedReason | undefined,
  totalRows?: number,
): TableColumnProfile {
  const columns = accs.map(a => a.name);
  const candidateKeys: string[] = [];
  const columnStats: Record<string, ColumnDistributionSummary> = {};
  const columnStatsList: ColumnDistributionSummary[] = [];

  for (const acc of accs) {
    if (
      exact && rowCount > 0 && acc.keyEligible && !acc.duplicateHeaderName
      && acc.keySet !== null && acc.keySet.size === rowCount
      && !acc.allBoolean && (acc.nonNumericValidCount > 0 || acc.hasLeadingZeroId)
    ) {
      candidateKeys.push(acc.name);
    }
    const constantValue =
      acc.constantState === 'single' && acc.validCount > 0 && acc.missingCount === 0 && acc.nonFiniteCount === 0
        ? acc.constantCandidate
        : null;
    const summary: ColumnDistributionSummary = {
      name: acc.name,
      validCount: acc.validCount, missingCount: acc.missingCount, nonFiniteCount: acc.nonFiniteCount,
      numericCount: acc.numericCount, distinctNumericCount: acc.distinctNumeric.size, distinctCapped: acc.distinctCapped,
      constantValue, zeroCount: acc.zeroCount, posCount: acc.posCount, negCount: acc.negCount,
      min: acc.minParsed ? formatCanonicalNumeric(acc.minParsed) : null,
      max: acc.maxParsed ? formatCanonicalNumeric(acc.maxParsed) : null,
      medianApprox: computeMedianFromDistinct(acc.distinctNumeric, acc.numericCount, acc.distinctCapped),
      exact,
    };
    columnStatsList.push(summary);
    if (!Object.prototype.hasOwnProperty.call(columnStats, acc.name)) columnStats[acc.name] = summary;
  }

  return {
    columns, rowCount, ...(totalRows !== undefined ? { totalRows } : {}), scannedBytes, exact,
    ...(truncatedReason ? { truncatedReason } : {}), candidateKeys, columnStats, columnStatsList,
  };
}

function scanParsedInput(
  input: ParsedTableInput,
  limits: ProfileDiffLimits,
  maxExponentAbs: number | undefined,
  retainRows: boolean,
): ScannedTable {
  let exact = !input.truncated;
  let truncatedReason: TruncatedReason | undefined = input.truncated ? (input.truncatedReason ?? 'rows') : undefined;
  let colSpecs = input.columns;
  if (colSpecs.length > limits.maxColumns) {
    exact = false; truncatedReason ??= 'columns'; colSpecs = colSpecs.slice(0, limits.maxColumns);
  }
  const names = colSpecs.map(c => (typeof c === 'string' ? c : c.name));
  const types = colSpecs.map(c => (typeof c === 'string' ? undefined : c.type));
  const nullSets = colSpecs.map(c =>
    typeof c !== 'string' && c.nullValues?.length ? new Set(c.nullValues) : undefined,
  );
  const accs = createColumnAccumulators(names, types, nullSets, exact);
  const typedSource = colSpecs.some(c => typeof c !== 'string' && c.type !== undefined);
  const trackBytes = input.scannedBytes === undefined;
  let scannedBytes = input.scannedBytes ?? names.reduce((sum, n) => sum + textEncoder.encode(n).byteLength + 1, 0);
  if (trackBytes && scannedBytes > limits.maxBytes) {
    dropKeyTracking(accs);
    return {
      profile: finalizeProfile(accs, 0, Math.min(scannedBytes, limits.maxBytes), false, truncatedReason ?? 'bytes', input.totalRows),
      nullSets, typedSource, rows: [],
    };
  }

  const rows: unknown[][] = [];
  let rowCount = 0;
  for (let r = 0; r < input.rows.length; r++) {
    if (rowCount >= limits.maxRows) {
      exact = false; truncatedReason ??= 'rows'; dropKeyTracking(accs); rows.length = 0; break;
    }
    const rowObj = input.rows[r]!;
    if (trackBytes) {
      let rowBytes = 1;
      for (let c = 0; c < names.length; c++) {
        const val = rowObj[names[c]!];
        rowBytes += (val === null || val === undefined ? 0 : String(val).length) + 1;
      }
      if (scannedBytes + rowBytes > limits.maxBytes) {
        exact = false; truncatedReason ??= 'bytes'; dropKeyTracking(accs); rows.length = 0; break;
      }
      scannedBytes += rowBytes;
    }
    const tuple = retainRows && exact ? new Array<unknown>(names.length) : null;
    for (let c = 0; c < names.length; c++) {
      const val = rowObj[names[c]!];
      if (tuple) tuple[c] = val;
      feedColumnCell(accs[c]!, val, limits, maxExponentAbs);
    }
    if (tuple) rows.push(tuple);
    rowCount++;
  }
  return {
    profile: finalizeProfile(accs, rowCount, scannedBytes, exact, truncatedReason, input.totalRows),
    nullSets, typedSource, rows: exact && retainRows ? rows : [],
  };
}

function sliceDelimitedBytes(input: string | Uint8Array, maxBytes: number): { bytes: Uint8Array; truncated: boolean } {
  if (typeof input === 'string') {
    if (input.length > maxBytes) {
      const encoded = textEncoder.encode(input.slice(0, maxBytes));
      return { bytes: encoded.byteLength > maxBytes ? encoded.subarray(0, maxBytes) : encoded, truncated: true };
    }
    const encoded = textEncoder.encode(input);
    return encoded.byteLength > maxBytes
      ? { bytes: encoded.subarray(0, maxBytes), truncated: true }
      : { bytes: encoded, truncated: false };
  }
  return input.byteLength > maxBytes
    ? { bytes: input.subarray(0, maxBytes), truncated: true }
    : { bytes: input, truncated: false };
}

function trimToLastLineBreak(bytes: Uint8Array): Uint8Array {
  let cut = bytes.lastIndexOf(10);
  if (cut < 0) cut = bytes.lastIndexOf(13);
  return cut >= 0 ? bytes.subarray(0, cut + 1) : new Uint8Array(0);
}

function detectDelimiter(text: string, options?: ProfileTableOptions): ',' | '\t' | ';' {
  if (options?.delimiter) return options.delimiter;
  if (options?.encoding === 'tsv') return '\t';
  const stripped = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const nl = stripped.search(/\r|\n/);
  const firstLine = nl >= 0 ? stripped.slice(0, nl) : stripped;
  if (!firstLine.includes(',')) {
    if (firstLine.includes('\t')) return '\t';
    if (firstLine.includes(';')) return ';';
  }
  return ',';
}

function parseRecordsIntoAccumulators(
  text: string,
  delimiter: ',' | '\t' | ';',
  limits: ProfileDiffLimits,
  initialExact: boolean,
  initialReason: TruncatedReason | undefined,
  maxExponentAbs: number | undefined,
  retainRows: boolean,
  relaxQuotes: boolean,
) {
  let exact = initialExact, truncatedReason = initialReason, pendingHeader: string[] | null = null;
  let accs: ColumnAccumulator[] = [], rowCount = 0;
  const rows: unknown[][] = [];

  const initHeader = (rawHeader: string[]) => {
    let named = csvColumnNames(rawHeader);
    if (named.length > limits.maxColumns) {
      exact = false; truncatedReason ??= 'columns'; named = named.slice(0, limits.maxColumns);
    }
    accs = createColumnAccumulators(named, named.map(() => undefined), named.map(() => undefined), exact);
  };

  const consumeRow = (record: string[]) => {
    if (rowCount >= limits.maxRows) {
      exact = false; truncatedReason ??= 'rows'; dropKeyTracking(accs); rows.length = 0; return;
    }
    const tuple = retainRows && exact ? new Array<unknown>(accs.length) : null;
    for (let c = 0; c < accs.length; c++) {
      const val = record[c] ?? '';
      if (tuple) tuple[c] = val;
      feedColumnCell(accs[c]!, val, limits, maxExponentAbs);
    }
    if (tuple) rows.push(tuple);
    rowCount++;
  };

  parseCsvSync(text, {
    bom: true, delimiter, skip_empty_lines: true, relax_column_count: true, relax_quotes: relaxQuotes,
    max_record_size: Math.min(1024 * 1024, Math.max(64 * 1024, limits.maxBytes)),
    to: limits.maxRows + 2,
    on_record: (record: string[]) => {
      if (pendingHeader === null && accs.length === 0) { pendingHeader = record; return null; }
      if (pendingHeader !== null) {
        const header = pendingHeader;
        pendingHeader = null;
        initHeader(header.length > 0 && record.length === header.length + 1 ? withLeadingRowname(header, delimiter) : header);
      }
      consumeRow(record);
      return null;
    },
  });
  if (pendingHeader !== null) initHeader(pendingHeader);
  return { accs, rowCount, exact, truncatedReason, rows: exact && retainRows ? rows : [] };
}

function scanDelimitedInput(
  input: string | Uint8Array,
  limits: ProfileDiffLimits,
  options: ProfileTableOptions | undefined,
  retainRows: boolean,
): ScannedTable {
  const { bytes: rawPrefix, truncated: bytesTruncated } = sliceDelimitedBytes(input, limits.maxBytes);
  const bytes = bytesTruncated ? trimToLastLineBreak(rawPrefix) : rawPrefix;
  const scannedBytes = bytes.byteLength;
  if (scannedBytes === 0) {
    return { profile: finalizeProfile([], 0, 0, !bytesTruncated, bytesTruncated ? 'bytes' : undefined), nullSets: [], typedSource: false, rows: [] };
  }

  const text = textDecoder.decode(bytes);
  const delimiter = detectDelimiter(text, options);
  let result: ReturnType<typeof parseRecordsIntoAccumulators>;
  try {
    result = parseRecordsIntoAccumulators(
      text, delimiter, limits, !bytesTruncated, bytesTruncated ? 'bytes' : undefined, options?.maxExponentAbs, retainRows, false,
    );
  } catch (err) {
    if (!bytesTruncated) throw err;
    try {
      result = parseRecordsIntoAccumulators(text, delimiter, limits, false, 'bytes', options?.maxExponentAbs, false, true);
    } catch {
      const firstBreak = bytes.indexOf(10);
      const headSlice = firstBreak > 0 ? textDecoder.decode(bytes.subarray(0, firstBreak)) : '';
      const header = headSlice
        ? (parseCsvSync(headSlice, { bom: true, delimiter, relax_quotes: true, relax_column_count: true }) as string[][])[0] ?? []
        : [];
      const named = csvColumnNames(header).slice(0, limits.maxColumns);
      result = {
        accs: createColumnAccumulators(named, named.map(() => undefined), named.map(() => undefined), false),
        rowCount: 0, exact: false, truncatedReason: 'bytes', rows: [],
      };
    }
  }
  return {
    profile: finalizeProfile(result.accs, result.rowCount, scannedBytes, result.exact, result.truncatedReason),
    nullSets: result.accs.map(() => undefined),
    typedSource: false,
    rows: result.rows,
  };
}

function scanTableInput(input: TableSnapshotInput, limits: ProfileDiffLimits, options: ProfileTableOptions | undefined, retainRows: boolean): ScannedTable {
  return isParsedTableInput(input)
    ? scanParsedInput(input, limits, options?.maxExponentAbs, retainRows)
    : scanDelimitedInput(input, limits, options, retainRows);
}

/** Pure, side-effect-free bounded single-table column profiler. */
export function profileTableColumns(input: TableSnapshotInput, options?: ProfileTableOptions): TableColumnProfile {
  return scanTableInput(input, resolveLimits(options?.limits), options, false).profile;
}

const normalizeKeyColumns = (key?: string | readonly string[]): string[] | null =>
  key === undefined ? null : typeof key === 'string' ? (key.length > 0 ? [key] : []) : [...key];

const encodeRowKey = (parts: string[]): string => (parts.length === 1 ? parts[0]! : JSON.stringify(parts));

function buildKeyIndex(
  scanned: ScannedTable,
  keyCols: string[],
): { ok: true; map: Map<string, number>; order: string[] } | { ok: false; reason: KeyFallbackReason } {
  const indices: number[] = [];
  for (const col of keyCols) {
    const idx = scanned.profile.columns.indexOf(col);
    if (idx < 0 || idx !== scanned.profile.columns.lastIndexOf(col)) return { ok: false, reason: 'missing-key-column' };
    indices.push(idx);
  }
  const map = new Map<string, number>(), order: string[] = [];
  for (let r = 0; r < scanned.rows.length; r++) {
    const tuple = scanned.rows[r]!, parts: string[] = [];
    for (let k = 0; k < indices.length; k++) {
      const colIdx = indices[k]!, raw = tuple[colIdx];
      if (raw === null || raw === undefined) return { ok: false, reason: 'empty-key' };
      const str = typeof raw === 'number' && Object.is(raw, -0) ? '0' : String(raw);
      const trimmed = str.trim();
      if (!trimmed || scanned.nullSets[colIdx]?.has(str) || (!scanned.typedSource && MISSING_KEY_RE.test(trimmed))) {
        return { ok: false, reason: 'empty-key' };
      }
      parts.push(str);
    }
    const key = encodeRowKey(parts);
    if (map.has(key)) return { ok: false, reason: 'duplicate-key' };
    map.set(key, r);
    order.push(key);
  }
  return { ok: true, map, order };
}

function computeDistributionDelta(
  oldStats: ColumnDistributionSummary,
  newStats: ColumnDistributionSummary,
  rowsOld: number,
  rowsNew: number,
): ColumnDistributionDelta {
  const oldNonZero = oldStats.posCount + oldStats.negCount;
  const newNonZero = newStats.posCount + newStats.negCount;
  const allNonZeroCollapsedToZero = oldNonZero > 0 && newStats.numericCount > 0 && newStats.zeroCount === newStats.numericCount;
  const allZeroExpandedToNonZero = oldStats.numericCount > 0 && oldStats.zeroCount === oldStats.numericCount && newNonZero > 0;
  const missingDelta = newStats.missingCount - oldStats.missingCount;
  const missingRateDelta = (rowsNew > 0 ? newStats.missingCount / rowsNew : 0) - (rowsOld > 0 ? oldStats.missingCount / rowsOld : 0);
  const missingnessIncreased = newStats.missingCount > oldStats.missingCount
    && ((oldStats.missingCount === 0 && newStats.missingCount > 0) || missingRateDelta >= 0.05);

  let signDistributionShift: SignDistributionShift = 'none';
  const oldPos = oldStats.posCount > 0, oldNeg = oldStats.negCount > 0;
  const newPos = newStats.posCount > 0, newNeg = newStats.negCount > 0;
  if (oldPos && !oldNeg && !newPos && newNeg) signDistributionShift = 'all-pos-to-all-neg';
  else if (!oldPos && oldNeg && newPos && !newNeg) signDistributionShift = 'all-neg-to-all-pos';
  else if ((oldPos !== newPos || oldNeg !== newNeg) && oldNonZero > 0 && newNonZero > 0) signDistributionShift = 'pos-neg-shift';

  return {
    allNonZeroCollapsedToZero, allZeroExpandedToNonZero, missingDelta, missingRateDelta, missingnessIncreased,
    nonFiniteDelta: newStats.nonFiniteCount - oldStats.nonFiniteCount, signDistributionShift,
    rangeChanged: oldStats.min !== newStats.min || oldStats.max !== newStats.max,
    medianChanged: oldStats.medianApprox !== null && newStats.medianApprox !== null && oldStats.medianApprox !== newStats.medianApprox,
    minOld: oldStats.min, minNew: newStats.min, maxOld: oldStats.max, maxNew: newStats.max,
    medianOld: oldStats.medianApprox, medianNew: newStats.medianApprox,
  };
}

interface KeyResolution {
  keyBasis: KeyBasis;
  keyColumn?: string | string[];
  newKeyColumn?: string | string[];
  candidateKeys: string[];
  keyFallbackReason?: KeyFallbackReason;
  oldIndex?: { map: Map<string, number>; order: string[] };
  newIndex?: { map: Map<string, number>; order: string[] };
  leftKeyCols?: string[];
}

function resolveKeyPolicy(
  oldScanned: ScannedTable,
  newScanned: ScannedTable,
  entityKey?: string | readonly string[],
  newEntityKey?: string | readonly string[],
): KeyResolution {
  if (!oldScanned.profile.exact || !newScanned.profile.exact) {
    return { keyBasis: 'unkeyed-distribution', candidateKeys: [], keyFallbackReason: 'truncated' };
  }
  const newCandSet = new Set(newScanned.profile.candidateKeys);
  const sharedCandidates = oldScanned.profile.candidateKeys.filter(c => newCandSet.has(c));

  const regLeft = normalizeKeyColumns(entityKey);
  if (regLeft !== null) {
    const regRight = normalizeKeyColumns(newEntityKey) ?? regLeft;
    if (regLeft.length === 0 || regLeft.length !== regRight.length) {
      return { keyBasis: 'unkeyed-distribution', candidateKeys: sharedCandidates, keyFallbackReason: 'missing-key-column' };
    }
    const oldIdx = buildKeyIndex(oldScanned, regLeft);
    if (!oldIdx.ok) return { keyBasis: 'unkeyed-distribution', candidateKeys: sharedCandidates, keyFallbackReason: oldIdx.reason };
    const newIdx = buildKeyIndex(newScanned, regRight);
    if (!newIdx.ok) return { keyBasis: 'unkeyed-distribution', candidateKeys: sharedCandidates, keyFallbackReason: newIdx.reason };
    const leftKeyProp = regLeft.length === 1 ? regLeft[0]! : [...regLeft];
    const rightKeyProp = regRight.length === 1 ? regRight[0]! : [...regRight];
    return {
      keyBasis: 'registered', keyColumn: leftKeyProp,
      ...(JSON.stringify(regLeft) === JSON.stringify(regRight) ? {} : { newKeyColumn: rightKeyProp }),
      candidateKeys: sharedCandidates, oldIndex: oldIdx, newIndex: newIdx, leftKeyCols: regLeft,
    };
  }

  if (sharedCandidates.length === 0) return { keyBasis: 'unkeyed-distribution', candidateKeys: [], keyFallbackReason: 'no-unique-key' };
  if (sharedCandidates.length > 1) return { keyBasis: 'unkeyed-distribution', candidateKeys: sharedCandidates, keyFallbackReason: 'multiple-candidates' };

  const sole = sharedCandidates[0]!;
  const oldIdx = buildKeyIndex(oldScanned, [sole]);
  const newIdx = buildKeyIndex(newScanned, [sole]);
  if (!oldIdx.ok || !newIdx.ok) {
    return { keyBasis: 'unkeyed-distribution', candidateKeys: sharedCandidates, keyFallbackReason: !oldIdx.ok ? oldIdx.reason : (!newIdx.ok ? newIdx.reason : 'no-unique-key') };
  }
  if (!oldIdx.order.some(key => newIdx.map.has(key))) {
    return { keyBasis: 'unkeyed-distribution', candidateKeys: sharedCandidates, keyFallbackReason: 'no-key-overlap' };
  }
  return { keyBasis: 'inferred-unique', keyColumn: sole, candidateKeys: sharedCandidates, oldIndex: oldIdx, newIndex: newIdx, leftKeyCols: [sole] };
}

/** Pure, side-effect-free two-snapshot table diff kernel. */
export function diffTableSnapshots(
  oldInput: TableSnapshotInput,
  newInput: TableSnapshotInput,
  options?: DiffTableSnapshotsOptions,
): TableSnapshotDiff {
  const limits = resolveLimits(options?.limits);
  const oldScanned = scanTableInput(oldInput, limits, {
    delimiter: options?.oldDelimiter ?? options?.delimiter, encoding: options?.oldEncoding ?? options?.encoding,
    limits, maxExponentAbs: options?.maxExponentAbs,
  }, true);
  const newScanned = scanTableInput(newInput, limits, {
    delimiter: options?.newDelimiter ?? options?.delimiter, encoding: options?.newEncoding ?? options?.encoding,
    limits, maxExponentAbs: options?.maxExponentAbs,
  }, true);
  const oldProfile = oldScanned.profile, newProfile = newScanned.profile;
  const oldColSet = new Set(oldProfile.columns), newColSet = new Set(newProfile.columns);
  const commonColumns = oldProfile.columns.filter(c => newColSet.has(c));
  const addedColumns = newProfile.columns.filter(c => !oldColSet.has(c));
  const removedColumns = oldProfile.columns.filter(c => !newColSet.has(c));
  const resolved = resolveKeyPolicy(oldScanned, newScanned, options?.entityKey, options?.newEntityKey);
  const exact = oldProfile.exact && newProfile.exact, keyed = resolved.keyBasis !== 'unkeyed-distribution';

  const transitions: ColumnTransitionSummary[] = commonColumns.map(col => {
    const oldStats = oldProfile.columnStats[col]!, newStats = newProfile.columnStats[col]!;
    const distribution = computeDistributionDelta(oldStats, newStats, oldProfile.rowCount, newProfile.rowCount);
    return {
      column: col, oldStats, newStats,
      pairedCount: keyed ? 0 : null, unchangedCount: keyed ? 0 : null, changedCount: keyed ? 0 : null,
      nonZeroToZero: keyed ? 0 : null, zeroToNonZero: keyed ? 0 : null,
      validToMissing: keyed ? 0 : null, missingToValid: keyed ? 0 : null,
      strictSignFlip: keyed ? 0 : null, validToNonFinite: keyed ? 0 : null,
      distribution, allNonZeroCollapsedToZero: distribution.allNonZeroCollapsedToZero,
    };
  });

  if (!keyed || !resolved.oldIndex || !resolved.newIndex) {
    return {
      keyBasis: 'unkeyed-distribution', candidateKeys: resolved.candidateKeys,
      ...(resolved.keyFallbackReason ? { keyFallbackReason: resolved.keyFallbackReason } : {}),
      exact, oldTruncated: !oldProfile.exact, newTruncated: !newProfile.exact,
      ...(oldProfile.truncatedReason ? { oldTruncatedReason: oldProfile.truncatedReason } : {}),
      ...(newProfile.truncatedReason ? { newTruncatedReason: newProfile.truncatedReason } : {}),
      rowsOld: oldProfile.rowCount, rowsNew: newProfile.rowCount,
      retainedKeys: null, removedKeys: null, addedKeys: null, changedRows: null,
      addedColumns, removedColumns, commonColumns, columnTransitions: transitions,
      oldProfile, newProfile, rowChanges: [], rowChangesTruncated: false,
    };
  }

  const oldColIdx = commonColumns.map(c => oldProfile.columns.indexOf(c));
  const newColIdx = commonColumns.map(c => newProfile.columns.indexOf(c));
  const rowChangeFilter = options?.columns ? new Set(options.columns) : null;
  const includeRowChanges = options?.includeRowChanges ?? true;
  const isComposite = (resolved.leftKeyCols?.length ?? 1) > 1;
  let retainedKeys = 0, removedKeys = 0, addedKeys = 0, changedRows = 0, rowChangesTruncated = false;
  const rowChanges: RowChangeSample[] = [];
  const pushSample = (sample: RowChangeSample) => {
    if (!includeRowChanges) return;
    if (rowChanges.length < limits.maxSampleRowChanges) rowChanges.push(sample);
    else rowChangesTruncated = true;
  };

  for (const key of resolved.oldIndex.order) {
    const oldRowIndex = resolved.oldIndex.map.get(key)!, newRowIndex = resolved.newIndex.map.get(key);
    if (newRowIndex === undefined) {
      removedKeys++;
      pushSample({ key, ...(isComposite ? { keyParts: JSON.parse(key) as string[] } : {}), status: 'removed', cells: [] });
      continue;
    }
    retainedKeys++;
    const oldRow = oldScanned.rows[oldRowIndex]!, newRow = newScanned.rows[newRowIndex]!;
    let rowAnyChanged = false;
    const sampleCells: CellChangeDetail[] = [];

    for (let i = 0; i < commonColumns.length; i++) {
      const colName = commonColumns[i]!, oIdx = oldColIdx[i]!, nIdx = newColIdx[i]!;
      const oldRawVal = oldRow[oIdx], newRawVal = newRow[nIdx];
      const oldParsed = parseCell(oldRawVal, oldScanned.nullSets[oIdx], options?.maxExponentAbs);
      const newParsed = parseCell(newRawVal, newScanned.nullSets[nIdx], options?.maxExponentAbs);
      const t = transitions[i]!;
      t.pairedCount!++;
      const changeKind = classifyCellTransition(oldParsed, newParsed);
      if (changeKind === null) { t.unchangedCount!++; continue; }
      rowAnyChanged = true;
      t.changedCount!++;
      if (changeKind === 'non-zero-to-zero') t.nonZeroToZero!++;
      else if (changeKind === 'zero-to-non-zero') t.zeroToNonZero!++;
      else if (changeKind === 'valid-to-missing') t.validToMissing!++;
      else if (changeKind === 'missing-to-valid') t.missingToValid!++;
      else if (changeKind === 'strict-sign-flip') t.strictSignFlip!++;
      else if (changeKind === 'valid-to-non-finite') t.validToNonFinite!++;

      if (includeRowChanges && (!rowChangeFilter || rowChangeFilter.has(colName))) {
        sampleCells.push({
          column: colName, oldRaw: rawCellString(oldRawVal), newRaw: rawCellString(newRawVal),
          oldNormalized: normalizedCellString(oldParsed), newNormalized: normalizedCellString(newParsed),
          numericDelta: safeNumericDelta(oldParsed, newParsed), kind: changeKind,
        });
      }
    }
    if (rowAnyChanged) {
      changedRows++;
      if (!rowChangeFilter || sampleCells.length > 0) {
        pushSample({ key, ...(isComposite ? { keyParts: JSON.parse(key) as string[] } : {}), status: 'changed', cells: sampleCells });
      }
    }
  }

  for (const key of resolved.newIndex.order) {
    if (!resolved.oldIndex.map.has(key)) {
      addedKeys++;
      pushSample({ key, ...(isComposite ? { keyParts: JSON.parse(key) as string[] } : {}), status: 'added', cells: [] });
    }
  }

  return {
    keyBasis: resolved.keyBasis,
    ...(resolved.keyColumn !== undefined ? { keyColumn: resolved.keyColumn } : {}),
    ...(resolved.newKeyColumn !== undefined ? { newKeyColumn: resolved.newKeyColumn } : {}),
    candidateKeys: resolved.candidateKeys, exact, oldTruncated: false, newTruncated: false,
    rowsOld: oldProfile.rowCount, rowsNew: newProfile.rowCount,
    retainedKeys, removedKeys, addedKeys, changedRows,
    addedColumns, removedColumns, commonColumns, columnTransitions: transitions,
    oldProfile, newProfile, rowChanges, rowChangesTruncated,
  };
}

/** Targeted pure lookup for inline `oldValue -> newValue` evidence capsules. */
export function extractKeyedCellTransitions(
  oldInput: TableSnapshotInput,
  newInput: TableSnapshotInput,
  keyColumn: string | readonly string[],
  rowKeys: readonly (string | readonly string[])[],
  columns?: readonly string[],
  options?: Omit<DiffTableSnapshotsOptions, 'entityKey' | 'columns' | 'includeRowChanges'>,
): KeyedCellTransitionsResult {
  const limits = resolveLimits(options?.limits);
  const oldScanned = scanTableInput(oldInput, limits, {
    delimiter: options?.oldDelimiter ?? options?.delimiter, encoding: options?.oldEncoding ?? options?.encoding,
    limits, maxExponentAbs: options?.maxExponentAbs,
  }, true);
  const newScanned = scanTableInput(newInput, limits, {
    delimiter: options?.newDelimiter ?? options?.delimiter, encoding: options?.newEncoding ?? options?.encoding,
    limits, maxExponentAbs: options?.maxExponentAbs,
  }, true);
  const oldTruncated = !oldScanned.profile.exact, newTruncated = !newScanned.profile.exact;
  const exact = oldScanned.profile.exact && newScanned.profile.exact;
  const resolved = resolveKeyPolicy(oldScanned, newScanned, keyColumn, options?.newEntityKey);

  if (resolved.keyBasis !== 'registered' || !resolved.oldIndex || !resolved.newIndex) {
    return {
      exact, oldTruncated, newTruncated, keyBasis: 'unkeyed-distribution',
      ...(resolved.keyFallbackReason ? { keyFallbackReason: resolved.keyFallbackReason } : {}),
      transitions: [],
    };
  }

  const keyColSet = new Set(resolved.leftKeyCols ?? []);
  const targetCols = columns
    ? [...columns]
    : [...new Set([...oldScanned.profile.columns, ...newScanned.profile.columns])].filter(c => !keyColSet.has(c));
  const transitions: KeyedCellTransition[] = [];
  const maxKeys = Math.min(rowKeys.length, limits.maxSampleRowChanges);

  for (let k = 0; k < maxKeys; k++) {
    const rawKey = rowKeys[k]!;
    const key = typeof rawKey === 'string' ? rawKey : encodeRowKey([...rawKey]);
    const oldRowIdx = resolved.oldIndex.map.get(key), newRowIdx = resolved.newIndex.map.get(key);
    for (const col of targetCols) {
      const oColIdx = oldScanned.profile.columns.indexOf(col), nColIdx = newScanned.profile.columns.indexOf(col);
      const oldVal = oldRowIdx !== undefined && oColIdx >= 0 ? oldScanned.rows[oldRowIdx]![oColIdx] : undefined;
      const newVal = newRowIdx !== undefined && nColIdx >= 0 ? newScanned.rows[newRowIdx]![nColIdx] : undefined;
      const oldParsed = oldVal !== undefined ? parseCell(oldVal, oldScanned.nullSets[oColIdx], options?.maxExponentAbs) : null;
      const newParsed = newVal !== undefined ? parseCell(newVal, newScanned.nullSets[nColIdx], options?.maxExponentAbs) : null;

      if (oldRowIdx === undefined && newRowIdx === undefined) {
        transitions.push({ key, column: col, status: 'missing-both', oldRaw: null, newRaw: null, oldNormalized: null, newNormalized: null });
      } else if (oldRowIdx === undefined) {
        transitions.push({ key, column: col, status: 'added-row', oldRaw: null, newRaw: nColIdx >= 0 ? rawCellString(newVal) : null, oldNormalized: null, newNormalized: newParsed ? normalizedCellString(newParsed) : null });
      } else if (newRowIdx === undefined) {
        transitions.push({ key, column: col, status: 'removed-row', oldRaw: oColIdx >= 0 ? rawCellString(oldVal) : null, newRaw: null, oldNormalized: oldParsed ? normalizedCellString(oldParsed) : null, newNormalized: null });
      } else if (oColIdx < 0 && nColIdx >= 0) {
        transitions.push({ key, column: col, status: 'column-added', oldRaw: null, newRaw: rawCellString(newVal), oldNormalized: null, newNormalized: newParsed ? normalizedCellString(newParsed) : null });
      } else if (oColIdx >= 0 && nColIdx < 0) {
        transitions.push({ key, column: col, status: 'column-removed', oldRaw: rawCellString(oldVal), newRaw: null, oldNormalized: oldParsed ? normalizedCellString(oldParsed) : null, newNormalized: null });
      } else if (oColIdx < 0 && nColIdx < 0) {
        transitions.push({ key, column: col, status: 'missing-both', oldRaw: null, newRaw: null, oldNormalized: null, newNormalized: null });
      } else if (oldParsed && newParsed) {
        const changeKind = classifyCellTransition(oldParsed, newParsed);
        transitions.push({
          key, column: col, status: changeKind ? 'changed' : 'unchanged',
          oldRaw: rawCellString(oldVal), newRaw: rawCellString(newVal),
          oldNormalized: normalizedCellString(oldParsed), newNormalized: normalizedCellString(newParsed),
          ...(changeKind ? { changeKind } : {}),
        });
      }
    }
  }
  return { exact, oldTruncated, newTruncated, keyBasis: 'registered', transitions };
}

/** Pure row-join and exact-decimal delta builder shared by `data.compare`. */
export function buildKeyedFieldComparison(input: KeyedFieldComparisonInput): KeyedFieldComparisonResult {
  const { left, right, fields, legacySingleField, join, maxRows } = input;
  const diff = diffTableSnapshots(
    { columns: left.columns, rows: left.rows, scannedBytes: 0 },
    { columns: right.columns, rows: right.rows, scannedBytes: 0 },
    {
      entityKey: left.entityKey, newEntityKey: right.entityKey, includeRowChanges: false,
      limits: {
        maxRows: Math.max(left.rows.length, right.rows.length, DEFAULT_PROFILE_DIFF_LIMITS.maxRows),
        maxColumns: Math.max(left.columns.length, right.columns.length, DEFAULT_PROFILE_DIFF_LIMITS.maxColumns),
      },
    },
  );
  const ar = new Map<string, Record<string, unknown>>(left.rows.map(r => [String(r[left.entityKey]), r]));
  const br = new Map<string, Record<string, unknown>>(right.rows.map(r => [String(r[right.entityKey]), r]));
  const keys = join === 'full' ? [...new Set([...ar.keys(), ...br.keys()])] : [...ar.keys()].filter(k => join !== 'inner' || br.has(k));
  if (keys.length > maxRows) return { ok: false, error: 'limit' };

  const rows: Record<string, unknown>[] = [];
  let missingX = 0, missingY = 0, changed = 0, added = 0, removed = 0;
  for (const key of keys) {
    const lRow = ar.get(key), rRow = br.get(key);
    if (!lRow) added++;
    if (!rRow) removed++;
    if (legacySingleField) {
      const f = fields[0]!, rawX = lRow?.[f.leftField] ?? null, rawY = rRow?.[f.rightField] ?? null;
      const x = typeof rawX === 'number' ? normalizeZeroNum(rawX) : rawX;
      const y = typeof rawY === 'number' ? normalizeZeroNum(rawY) : rawY;
      if (x === null) missingX++;
      if (y === null) missingY++;
      rows.push({ key, x, y });
      continue;
    }
    const row: Record<string, unknown> = { key, left_present: Boolean(lRow), right_present: Boolean(rRow), changed: Boolean(lRow) !== Boolean(rRow) };
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!, rawX = lRow?.[f.leftField] ?? null, rawY = rRow?.[f.rightField] ?? null;
      const x = typeof rawX === 'number' ? normalizeZeroNum(rawX) : (rawX as number | null);
      const y = typeof rawY === 'number' ? normalizeZeroNum(rawY) : (rawY as number | null);
      row['before_' + i] = x;
      row['after_' + i] = y;
      const delta = x !== null && y !== null ? normalizeZeroNum(y - x) : null;
      if (delta !== null && !Number.isFinite(delta)) return { ok: false, error: 'non-finite-delta', key, field: f.leftField };
      row['delta_' + i] = delta;
      if (!cellsEqual(parseExactNumeric(x), parseExactNumeric(y))) row.changed = true;
    }
    if (row.changed) changed++;
    rows.push(row);
  }
  return {
    ok: true, rows,
    coverage: { total: rows.length, missingX, missingY, ...(legacySingleField ? {} : { changed, added, removed }) },
    diff,
  };
}
