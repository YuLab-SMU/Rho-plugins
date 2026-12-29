// Isomorphic exact decimal, scientific-notation, and three-tier numeric matching
// primitives shared across browser views, Node services, and plugins.
// Zero Node.js imports, zero I/O, and zero IEEE-754 floating-point rounding.

/**
 * Default absolute decimal exponent limit protecting memory and CPU against
 * adversarial exponent expansion. Applies to both the written exponent and the
 * effective scientific exponent of non-zero numbers.
 */
export const DEFAULT_MAX_EXPONENT_ABS = 2048;

export type NumericRoundingMode = 'half-away-from-zero' | 'half-to-even';

export type NumericMatchKind = 'exact' | 'rounded' | 'conflict' | 'unknown';

export type NumericNonFiniteValue = 'NaN' | 'Inf' | '-Inf';

export type NumericNonFiniteReason = 'exponent-overflow' | 'exponent-underflow';

export interface ParsedNumber {
  kind: 'number';
  sign: -1 | 0 | 1;
  /** Canonical significant integer digits with no leading or trailing zeros (or '0' when sign === 0). */
  digits: string;
  /** Decimal scale such that value = sign * BigInt(digits) * 10^(-scale). Always 0 when sign === 0. */
  scale: number;
  raw: string;
  /** Written decimal-place precision of the literal (e.g. '0.058' -> 3, '1.23e-8' -> 10, '48' -> 0). */
  reportedScale?: number;
}

export type ParsedNumeric =
  | ParsedNumber
  | { kind: 'missing'; raw: string }
  | { kind: 'non-finite'; value: NumericNonFiniteValue; raw: string; reason?: NumericNonFiniteReason }
  | { kind: 'non-numeric'; raw: string };

export type NumericInput = string | number | ParsedNumeric | null | undefined;

export interface ParseNumericOptions {
  /**
   * Maximum allowed absolute decimal exponent for non-zero numbers.
   * Defaults to {@link DEFAULT_MAX_EXPONENT_ABS} (2048).
   * Exceeding values degrade safely to `{ kind: 'non-finite', value, raw, reason }`
   * without expanding digits in memory.
   */
  maxExponentAbs?: number;
}

export interface NumericComparisonOptions extends ParseNumericOptions {
  /**
   * Whether standard rounding of `actual` to `reported`'s written precision is permitted.
   * Defaults to `true`.
   */
  allowRounding?: boolean;
  /**
   * When `true` (default), pure integer literals without a decimal point or scientific
   * exponent (such as row counts like `48`) require an exact match and do not match
   * rounded decimals (such as `48.2`).
   */
  integerStrict?: boolean;
}

export interface NumericComparisonResult {
  status: NumericMatchKind;
  actualNormalized?: string;
  reportedNormalized?: string;
  actualRaw?: string;
  reportedRaw?: string;
  reportedScale?: number;
  roundingMode?: NumericRoundingMode;
}

const MISSING_RE = /^(?:na|n\/a|null)$/i;
const NAN_RE = /^[+-]?nan$/i;
const POS_INF_RE = /^\+?inf(?:inity)?$/i;
const NEG_INF_RE = /^-inf(?:inity)?$/i;
// Linear-time decimal/scientific grammar (no catastrophic backtracking):
// accepts integer, decimal, leading-dot (.5), trailing-dot (5.), and optional exponent.
const NUMERIC_LITERAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-])?(\d+))?$/;

const normalizeZero = (n: number): number => (n === 0 ? 0 : n);

function resolveMaxExponentAbs(options?: ParseNumericOptions): number {
  const limit = options?.maxExponentAbs;
  if (limit === undefined) return DEFAULT_MAX_EXPONENT_ABS;
  if (!Number.isFinite(limit) || limit < 0) return DEFAULT_MAX_EXPONENT_ABS;
  return Math.floor(limit);
}

function parseBoundedExponent(expDigits: string | undefined, expSignChar: string | undefined, maxExponentAbs: number):
  | { ok: true; value: number }
  | { ok: false; positive: boolean } {
  if (!expDigits) return { ok: true, value: 0 };
  const sign = expSignChar === '-' ? -1 : 1;
  let start = 0;
  while (start < expDigits.length && expDigits.charCodeAt(start) === 48) start++;
  if (start === expDigits.length) return { ok: true, value: 0 };
  const significant = expDigits.slice(start);
  if (significant.length > 15) return { ok: false, positive: sign > 0 };
  const abs = Number(significant);
  if (abs > maxExponentAbs) return { ok: false, positive: sign > 0 };
  return { ok: true, value: normalizeZero(sign * abs) };
}

function canonicalizeParsedNumber(value: ParsedNumber): ParsedNumber {
  if (value.sign === 0 || value.digits === '0') {
    if (value.sign === 0 && value.digits === '0' && value.scale === 0) return value;
    return { ...value, sign: 0, digits: '0', scale: 0 };
  }
  const d = value.digits;
  if (d.length > 0 && d.charCodeAt(0) !== 48 && d.charCodeAt(d.length - 1) !== 48) {
    return Object.is(value.scale, -0) ? { ...value, scale: 0 } : value;
  }
  let start = 0;
  while (start < d.length && d.charCodeAt(start) === 48) start++;
  if (start === d.length) return { ...value, sign: 0, digits: '0', scale: 0 };
  let end = d.length - 1;
  while (end > start && d.charCodeAt(end) === 48) end--;
  const trimmedTrailing = d.length - 1 - end;
  return {
    ...value,
    digits: d.slice(start, end + 1),
    scale: normalizeZero(value.scale - trimmedTrailing),
  };
}

function incrementDecimalDigits(digits: string): string {
  const chars = digits.split('');
  for (let i = chars.length - 1; i >= 0; i--) {
    const code = chars[i]!.charCodeAt(0);
    if (code < 57) {
      chars[i] = String.fromCharCode(code + 1);
      return chars.join('');
    }
    chars[i] = '0';
  }
  return '1' + chars.join('');
}

/**
 * Parse a decimal or scientific-notation value into an exact, IEEE-754-free
 * canonical representation.
 *
 * - Missing tokens (`null`, `undefined`, `''`, whitespace, `NA`, `N/A`, `null`) -> `kind: 'missing'`.
 * - Non-finite tokens (`NaN`, `Inf`, `+Inf`, `Infinity`, `-Inf`, `-Infinity`) -> `kind: 'non-finite'`.
 * - Zero normalization: every all-zero mantissa (`0`, `-0`, `+0`, `-0.0`, `-0.000`,
 *   `0.00e-12`, `-0.0e+500000`) normalizes to `{ kind: 'number', sign: 0, digits: '0', scale: 0 }`.
 * - Exponents beyond `maxExponentAbs` (default 2048) degrade safely in O(input.length)
 *   to `kind: 'non-finite'` without allocating expanded zeros.
 */
export function parseExactNumeric(
  input: string | number | null | undefined,
  options?: ParseNumericOptions,
): ParsedNumeric {
  if (input === null || input === undefined) {
    return { kind: 'missing', raw: '' };
  }
  if (typeof input === 'number') {
    if (Number.isNaN(input)) return { kind: 'non-finite', value: 'NaN', raw: 'NaN' };
    if (input === Infinity) return { kind: 'non-finite', value: 'Inf', raw: 'Infinity' };
    if (input === -Infinity) return { kind: 'non-finite', value: '-Inf', raw: '-Infinity' };
    if (Object.is(input, -0)) {
      return { kind: 'number', sign: 0, digits: '0', scale: 0, raw: '-0', reportedScale: 0 };
    }
    return parseExactNumeric(String(input), options);
  }
  if (typeof input !== 'string') {
    return { kind: 'non-numeric', raw: String(input) };
  }

  const raw = input;
  const trimmed = raw.trim();
  if (trimmed === '' || MISSING_RE.test(trimmed)) {
    return { kind: 'missing', raw };
  }
  if (NAN_RE.test(trimmed)) {
    return { kind: 'non-finite', value: 'NaN', raw };
  }
  if (POS_INF_RE.test(trimmed)) {
    return { kind: 'non-finite', value: 'Inf', raw };
  }
  if (NEG_INF_RE.test(trimmed)) {
    return { kind: 'non-finite', value: '-Inf', raw };
  }

  const match = NUMERIC_LITERAL_RE.exec(trimmed);
  if (!match) {
    return { kind: 'non-numeric', raw };
  }

  const maxExponentAbs = resolveMaxExponentAbs(options);
  const sign: -1 | 1 = match[1] === '-' ? -1 : 1;
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const expSignChar = match[5];
  const expDigits = match[6];

  // Locate first non-zero digit before checking exponent bounds so all-zero
  // mantissas like `-0.0e+500000` always normalize to canonical zero.
  let firstInInt = -1;
  for (let i = 0; i < intPart.length; i++) {
    if (intPart.charCodeAt(i) !== 48) {
      firstInInt = i;
      break;
    }
  }
  let firstInFrac = -1;
  if (firstInInt === -1) {
    for (let i = 0; i < fracPart.length; i++) {
      if (fracPart.charCodeAt(i) !== 48) {
        firstInFrac = i;
        break;
      }
    }
  }

  const expResult = parseBoundedExponent(expDigits, expSignChar, maxExponentAbs);

  if (firstInInt === -1 && firstInFrac === -1) {
    const reportedScale = expResult.ok
      ? normalizeZero(fracPart.length - expResult.value)
      : 0;
    return { kind: 'number', sign: 0, digits: '0', scale: 0, raw, reportedScale };
  }

  if (!expResult.ok) {
    return expResult.positive
      ? { kind: 'non-finite', value: sign < 0 ? '-Inf' : 'Inf', raw, reason: 'exponent-overflow' }
      : { kind: 'non-finite', value: 'NaN', raw, reason: 'exponent-underflow' };
  }

  const exp = expResult.value;
  const sciExp = firstInInt !== -1
    ? (intPart.length - 1 - firstInInt) + exp
    : -(firstInFrac + 1) + exp;

  if (sciExp > maxExponentAbs) {
    return { kind: 'non-finite', value: sign < 0 ? '-Inf' : 'Inf', raw, reason: 'exponent-overflow' };
  }
  if (sciExp < -maxExponentAbs) {
    return { kind: 'non-finite', value: 'NaN', raw, reason: 'exponent-underflow' };
  }

  // Locate last non-zero digit from right to left to extract canonical significant digits.
  let lastInFrac = -1;
  for (let i = fracPart.length - 1; i >= 0; i--) {
    if (fracPart.charCodeAt(i) !== 48) {
      lastInFrac = i;
      break;
    }
  }

  let digits: string;
  let scale: number;
  if (lastInFrac !== -1) {
    digits = firstInInt !== -1
      ? intPart.slice(firstInInt) + fracPart.slice(0, lastInFrac + 1)
      : fracPart.slice(firstInFrac, lastInFrac + 1);
    scale = normalizeZero((lastInFrac + 1) - exp);
  } else {
    let lastInInt = intPart.length - 1;
    while (lastInInt > firstInInt && intPart.charCodeAt(lastInInt) === 48) lastInInt--;
    digits = intPart.slice(firstInInt, lastInInt + 1);
    scale = normalizeZero(-(intPart.length - 1 - lastInInt) - exp);
  }

  const reportedScale = normalizeZero(fracPart.length - exp);
  return { kind: 'number', sign, digits, scale, raw, reportedScale };
}

/**
 * Format a finite {@link ParsedNumber} into a unique, bounded canonical string.
 * Equivalent representations (`-0.0`, `0`, `0.00` -> `'0'`; `1.2300e-08`, `0.0000000123` -> `'1.23e-8'`;
 * `1.5E+3`, `1500.0` -> `'1500'`) always produce the exact same string without expanding
 * large exponents in memory.
 */
export function formatCanonicalNumeric(parsed: ParsedNumber): string {
  const num = canonicalizeParsedNumber(parsed);
  if (num.sign === 0) return '0';

  const prefix = num.sign < 0 ? '-' : '';
  const d = num.digits;
  const s = num.scale;
  const sciExp = d.length - 1 - s;

  // Use scientific notation outside [-6, 20] (aligned with ECMAScript canonical formatting)
  // so plain decimal padding is strictly bounded (<= 20 trailing or <= 5 leading zeros).
  if (sciExp < -6 || sciExp >= 21) {
    const mantissa = d.length === 1 ? d : d[0]! + '.' + d.slice(1);
    const expStr = sciExp >= 0 ? 'e+' + sciExp : 'e' + sciExp;
    return prefix + mantissa + expStr;
  }

  if (s <= 0) {
    return prefix + d + '0'.repeat(-s);
  }
  if (s < d.length) {
    const intLen = d.length - s;
    return prefix + d.slice(0, intLen) + '.' + d.slice(intLen);
  }
  return prefix + '0.' + '0'.repeat(s - d.length) + d;
}

/**
 * Exact total ordering on finite {@link ParsedNumber} values without IEEE-754 precision loss.
 * Runs in O(min(|a.digits|, |b.digits|)) time with zero exponent expansion.
 */
export function compareParsedNumeric(a: ParsedNumber, b: ParsedNumber): -1 | 0 | 1 {
  const left = canonicalizeParsedNumber(a);
  const right = canonicalizeParsedNumber(b);
  if (left.sign !== right.sign) return left.sign < right.sign ? -1 : 1;
  if (left.sign === 0) return 0;

  const leftExp = left.digits.length - 1 - left.scale;
  const rightExp = right.digits.length - 1 - right.scale;
  let mag: -1 | 0 | 1;
  if (leftExp !== rightExp) {
    mag = leftExp < rightExp ? -1 : 1;
  } else if (left.digits === right.digits) {
    mag = 0;
  } else {
    mag = left.digits < right.digits ? -1 : 1;
  }
  return left.sign > 0 ? mag : (mag === 0 ? 0 : (mag === -1 ? 1 : -1));
}

/**
 * Exact base-10 rounding of a finite {@link ParsedNumber} to decimal place `targetScale`
 * (positive = fractional digits after decimal point; 0 = integer; negative = powers of 10).
 * Supports both `half-away-from-zero` and `half-to-even` (banker's rounding) using pure
 * digit arithmetic with zero float rounding and zero exponent expansion.
 */
export function roundParsedNumeric(
  value: ParsedNumber,
  targetScale: number,
  mode: NumericRoundingMode = 'half-away-from-zero',
): ParsedNumber {
  const num = canonicalizeParsedNumber(value);
  if (num.sign === 0 || !Number.isInteger(targetScale)) return num;

  const scale = normalizeZero(targetScale);
  const dropCount = num.scale - scale;
  if (dropCount <= 0) return num;

  if (dropCount > num.digits.length) {
    return { kind: 'number', sign: 0, digits: '0', scale: 0, raw: num.raw, reportedScale: scale };
  }

  if (dropCount === num.digits.length) {
    const firstDropped = num.digits.charCodeAt(0);
    const hasRemainder = num.digits.length > 1;
    let roundUp = false;
    if (firstDropped > 53) {
      roundUp = true;
    } else if (firstDropped === 53) {
      // Tie between 0 (even) and 1 (odd).
      roundUp = hasRemainder || mode === 'half-away-from-zero';
    }
    if (!roundUp) {
      return { kind: 'number', sign: 0, digits: '0', scale: 0, raw: num.raw, reportedScale: scale };
    }
    return { kind: 'number', sign: num.sign, digits: '1', scale, raw: num.raw, reportedScale: scale };
  }

  const keepLen = num.digits.length - dropCount;
  const kept = num.digits.slice(0, keepLen);
  const firstDropped = num.digits.charCodeAt(keepLen);
  // Canonical digits have no trailing zeros, so any dropped digit beyond `firstDropped` is non-zero.
  const hasRemainder = dropCount > 1;
  let roundUp = false;
  if (firstDropped > 53) {
    roundUp = true;
  } else if (firstDropped === 53) {
    if (hasRemainder || mode === 'half-away-from-zero') {
      roundUp = true;
    } else {
      const lastKeptDigit = kept.charCodeAt(keepLen - 1) - 48;
      roundUp = (lastKeptDigit & 1) === 1;
    }
  }

  const nextDigits = roundUp ? incrementDecimalDigits(kept) : kept;
  return canonicalizeParsedNumber({
    kind: 'number',
    sign: num.sign,
    digits: nextDigits,
    scale,
    raw: num.raw,
    reportedScale: scale,
  });
}

function resolveNumeric(input: NumericInput, options?: ParseNumericOptions): ParsedNumeric {
  if (input !== null && typeof input === 'object' && 'kind' in input) {
    return input;
  }
  return parseExactNumeric(input, options);
}

function normalizedValue(parsed: ParsedNumeric): string | undefined {
  if (parsed.kind === 'number') return formatCanonicalNumeric(parsed);
  if (parsed.kind === 'non-finite') return parsed.value;
  return undefined;
}

function numbersEqual(a: ParsedNumber, b: ParsedNumber): boolean {
  return a.sign === b.sign && a.digits === b.digits && a.scale === b.scale;
}

/**
 * Compare a `reported` value (e.g. from Project notes or a finding check) against an
 * authoritative `actual` value (e.g. from a table cell) using three-tier numeric semantics:
 *
 * - `exact`: identical canonical numeric value (including `-0.0` === `0`, `1.23e-08` === `0.0000000123`)
 *   or identical explicit `Inf` / `-Inf` non-finite literals.
 * - `rounded`: `actual` rounds to `reported` at `reported`'s written precision under either
 *   `half-away-from-zero` or `half-to-even`, without flipping sign or collapsing non-zero to zero.
 *   Both `actualRaw` and `actualNormalized` retain the high-precision table value for display.
 * - `conflict`: value disagrees beyond rounding tolerance, flips sign (including non-zero vs zero),
 *   violates integer strictness, or turns a finite number into a non-finite value.
 * - `unknown`: either side is `missing` or `non-numeric`, or both sides are `NaN` / out-of-budget
 *   overflows whose equality cannot be established.
 *
 * Parameter order is asymmetric: `(reported, actual, options?)`.
 */
export function compareNumericValues(
  reported: NumericInput,
  actual: NumericInput,
  options?: NumericComparisonOptions,
): NumericComparisonResult {
  const rep = resolveNumeric(reported, options);
  const act = resolveNumeric(actual, options);
  const base: Omit<NumericComparisonResult, 'status'> = {
    reportedRaw: rep.raw,
    actualRaw: act.raw,
    ...(normalizedValue(rep) !== undefined ? { reportedNormalized: normalizedValue(rep) } : {}),
    ...(normalizedValue(act) !== undefined ? { actualNormalized: normalizedValue(act) } : {}),
    ...(rep.kind === 'number' && rep.reportedScale !== undefined ? { reportedScale: rep.reportedScale } : {}),
  };

  if (rep.kind === 'missing' || rep.kind === 'non-numeric' || act.kind === 'missing' || act.kind === 'non-numeric') {
    return { status: 'unknown', ...base };
  }

  if (rep.kind === 'non-finite' || act.kind === 'non-finite') {
    if (rep.kind !== 'non-finite' || act.kind !== 'non-finite') {
      return { status: 'conflict', ...base };
    }
    if (rep.value === 'NaN' && act.value === 'NaN') {
      return { status: 'unknown', ...base };
    }
    if (rep.value !== act.value) {
      return { status: 'conflict', ...base };
    }
    // Same sign of Inf: only literal Inf === Inf is exact; out-of-budget overflows cannot prove equality.
    if (rep.reason || act.reason) {
      return { status: 'unknown', ...base };
    }
    return { status: 'exact', ...base };
  }

  const repNum = canonicalizeParsedNumber(rep);
  const actNum = canonicalizeParsedNumber(act);
  if (numbersEqual(repNum, actNum)) {
    return { status: 'exact', ...base };
  }

  // Sign flip or non-zero <-> zero collapse is always a conflict, never a rounding match.
  if (repNum.sign !== actNum.sign) {
    return { status: 'conflict', ...base };
  }

  const allowRounding = options?.allowRounding ?? true;
  const integerStrict = options?.integerStrict ?? true;
  const reportedScale = repNum.reportedScale ?? repNum.scale;
  const isPureIntegerLiteral = reportedScale === 0 && !/[.eE]/.test(repNum.raw);

  if (allowRounding && (!integerStrict || !isPureIntegerLiteral) && actNum.scale > reportedScale) {
    const halfUp = roundParsedNumeric(actNum, reportedScale, 'half-away-from-zero');
    if (numbersEqual(repNum, halfUp)) {
      return { status: 'rounded', ...base, reportedScale, roundingMode: 'half-away-from-zero' };
    }
    const halfEven = roundParsedNumeric(actNum, reportedScale, 'half-to-even');
    if (numbersEqual(repNum, halfEven)) {
      return { status: 'rounded', ...base, reportedScale, roundingMode: 'half-to-even' };
    }
  }

  return { status: 'conflict', ...base };
}

/**
 * Normalize a finite numeric token to its canonical string, or `null` if the input is
 * missing, non-finite, out-of-budget, or non-numeric.
 * Drop-in replacement for ad-hoc decimal normalizers in note updates and table keys.
 */
export function normalizeNumericToken(
  input: string | number | null | undefined,
  options?: ParseNumericOptions,
): string | null {
  const parsed = parseExactNumeric(input, options);
  return parsed.kind === 'number' ? formatCanonicalNumeric(parsed) : null;
}

/**
 * Compute a stable, browser-safe signature token for substantive-change hashing.
 * - Finite numbers -> canonical string (`-0.0`, `0`, `0.00` -> `'0'`; `1.23e-08`, `0.0000000123` -> `'1.23e-8'`).
 * - Explicit non-finite literals -> `'NaN' | 'Inf' | '-Inf'`.
 * - Out-of-budget exponent literals -> trimmed raw token (distinct values do not collide).
 * - Missing tokens (`''`, `'NA'`, `'N/A'`, `'null'`) -> `''`.
 * - Non-numeric tokens -> trimmed raw token.
 */
export function numericSignature(
  input: string | number | null | undefined,
  options?: ParseNumericOptions,
): string {
  const parsed = parseExactNumeric(input, options);
  if (parsed.kind === 'number') return formatCanonicalNumeric(parsed);
  if (parsed.kind === 'non-finite') return parsed.reason ? parsed.raw.trim() : parsed.value;
  if (parsed.kind === 'missing') return '';
  return parsed.raw.trim();
}
