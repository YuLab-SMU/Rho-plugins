import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as rootContracts from '@rho-workspace/plugin-contracts';
import {
  DEFAULT_MAX_EXPONENT_ABS,
  compareNumericValues,
  compareParsedNumeric,
  formatCanonicalNumeric,
  normalizeNumericToken,
  numericSignature,
  parseExactNumeric,
  roundParsedNumeric,
} from '@rho-workspace/plugin-contracts/numeric';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('zero normalization iron law collapses all negative, decimal, and scientific zero forms', () => {
  const zeroVariants = [
    '0', '-0', '+0', '0.0', '-0.0', '+0.0', '-0.000', '0.000000',
    '.0', '-.00', '0.', '-0.', '0e0', '0e-8', '-0.0e-12', '+0.00E+12',
    '-0.0e+500000', '-0e-9999999', '  -0.00  ', 0, -0,
  ];
  for (const variant of zeroVariants) {
    const parsed = parseExactNumeric(variant);
    assert.equal(parsed.kind, 'number', `expected number for ${String(variant)}`);
    assert.equal(parsed.sign, 0, `expected sign 0 for ${String(variant)}`);
    assert.equal(parsed.digits, '0', `expected digits '0' for ${String(variant)}`);
    assert.equal(parsed.scale, 0, `expected scale 0 for ${String(variant)}`);
    assert.equal(Object.is(parsed.scale, -0), false, `scale must not be -0 for ${String(variant)}`);
    assert.equal(formatCanonicalNumeric(parsed), '0');
    assert.equal(normalizeNumericToken(variant), '0');
    assert.equal(numericSignature(variant), '0');
    assert.equal(compareNumericValues('0', variant).status, 'exact');
    assert.equal(compareNumericValues(variant, '0').status, 'exact');
  }

  // PDAC 18-row pattern: reported '0' vs table '-0.0' produces zero false conflicts.
  const pdacRows = Array.from({ length: 18 }, (_, i) => ({
    row: i + 1,
    reported: i % 2 === 0 ? '0' : '0.0',
    actual: i % 3 === 0 ? '-0.0' : i % 3 === 1 ? '-0.000' : '-0.0e-12',
  }));
  for (const item of pdacRows) {
    const res = compareNumericValues(item.reported, item.actual);
    assert.equal(res.status, 'exact', `PDAC row ${item.row} should match exactly`);
    assert.equal(res.actualNormalized, '0');
    assert.equal(res.reportedNormalized, '0');
  }
});

test('scientific notation and decimal forms canonicalize identically without IEEE-754 drift', () => {
  const sciSmall = ['1.23e-08', '1.23e-8', '1.2300e-08', '+1.23E-08', '0.0000000123', '  1.23e-08  '];
  for (const token of sciSmall) {
    const parsed = parseExactNumeric(token);
    assert.equal(parsed.kind, 'number');
    assert.equal(parsed.sign, 1);
    assert.equal(parsed.digits, '123');
    assert.equal(parsed.scale, 10);
    assert.equal(formatCanonicalNumeric(parsed), '1.23e-8');
    assert.equal(normalizeNumericToken(token), '1.23e-8');
    assert.equal(numericSignature(token), '1.23e-8');
  }
  assert.equal(compareNumericValues('1.23e-08', '1.23e-8').status, 'exact');
  assert.equal(compareNumericValues('1.23e-08', '0.0000000123').status, 'exact');

  const sciLarge = ['1.5E+3', '1.5e3', '1500', '1500.00', '+15e2'];
  for (const token of sciLarge) {
    const parsed = parseExactNumeric(token);
    assert.equal(parsed.kind, 'number');
    assert.equal(parsed.sign, 1);
    assert.equal(parsed.digits, '15');
    assert.equal(parsed.scale, -2);
    assert.equal(formatCanonicalNumeric(parsed), '1500');
    assert.equal(compareNumericValues('1500', token).status, 'exact');
  }

  // Leading-dot and trailing-dot literals.
  assert.equal(compareNumericValues('.5', '0.50').status, 'exact');
  assert.equal(compareNumericValues('-.05', '-5e-2').status, 'exact');
  assert.equal(compareNumericValues('5.', '5').status, 'exact');

  // Precision beyond IEEE-754 float64 (53-bit mantissa and 1e±308 range).
  assert.equal(compareNumericValues('9007199254740993', '9007199254740992').status, 'conflict');
  assert.equal(normalizeNumericToken('9007199254740993'), '9007199254740993');
  assert.equal(compareNumericValues('1e-400', '1.00e-400').status, 'exact');
  assert.equal(normalizeNumericToken('1e-400'), '1e-400');
  assert.equal(compareNumericValues('1e400', '1.0e+400').status, 'exact');
  assert.equal(normalizeNumericToken('1e400'), '1e+400');

  // Formatting round-trip across decimal / scientific boundaries.
  const roundTripCases = [
    ['0.000001', '0.000001'],
    ['0.0000001', '1e-7'],
    ['100000000000000000000', '100000000000000000000'],
    ['1000000000000000000000', '1e+21'],
    ['-2.5e25', '-2.5e+25'],
    ['1e2048', '1e+2048'],
    ['1e-2048', '1e-2048'],
  ];
  for (const [input, expected] of roundTripCases) {
    const parsed = parseExactNumeric(input);
    assert.equal(parsed.kind, 'number');
    const formatted = formatCanonicalNumeric(parsed);
    assert.equal(formatted, expected);
    const reparsed = parseExactNumeric(formatted);
    assert.equal(reparsed.kind, 'number');
    assert.equal(reparsed.sign, parsed.sign);
    assert.equal(reparsed.digits, parsed.digits);
    assert.equal(reparsed.scale, parsed.scale);
  }
});

test('three-tier matching distinguishes exact, half-away-from-zero / half-to-even rounded, and conflict', () => {
  // High-precision table value rounded to reported 3 decimal places; raw actual preserved.
  const r1 = compareNumericValues('0.058', '0.0581428');
  assert.equal(r1.status, 'rounded');
  assert.equal(r1.actualRaw, '0.0581428');
  assert.equal(r1.actualNormalized, '0.0581428');
  assert.equal(r1.reportedRaw, '0.058');
  assert.equal(r1.reportedNormalized, '0.058');
  assert.equal(r1.reportedScale, 3);
  assert.equal(r1.roundingMode, 'half-away-from-zero');

  // Asymmetric: reporting extra digits not present in the table is a conflict.
  assert.equal(compareNumericValues('0.0581428', '0.058').status, 'conflict');

  // Exact half-tie boundaries (half-to-even vs half-away-from-zero).
  const evenTie = compareNumericValues('0.058', '0.0585');
  assert.equal(evenTie.status, 'rounded');
  assert.equal(evenTie.roundingMode, 'half-to-even');
  assert.equal(evenTie.actualRaw, '0.0585');

  const awayTie = compareNumericValues('0.059', '0.0585');
  assert.equal(awayTie.status, 'rounded');
  assert.equal(awayTie.roundingMode, 'half-away-from-zero');

  // Negative exact half-ties.
  const negEvenTie = compareNumericValues('-0.058', '-0.0585');
  assert.equal(negEvenTie.status, 'rounded');
  assert.equal(negEvenTie.roundingMode, 'half-to-even');
  const negAwayTie = compareNumericValues('-0.059', '-0.0585');
  assert.equal(negAwayTie.status, 'rounded');
  assert.equal(negAwayTie.roundingMode, 'half-away-from-zero');

  // Tie from below: 0.0575 rounds to 0.058 under both modes, never to 0.057.
  assert.equal(compareNumericValues('0.058', '0.0575').status, 'rounded');
  assert.equal(compareNumericValues('0.057', '0.0575').status, 'conflict');

  // Strictly past half is never a tie -> conflict; strictly below half stays rounded even past float64 precision.
  assert.equal(compareNumericValues('0.058', '0.05850001').status, 'conflict');
  assert.equal(compareNumericValues('0.058', '0.0586').status, 'conflict');
  assert.equal(compareNumericValues('0.058', '0.058499999999999999999999999').status, 'rounded');
  assert.equal(compareNumericValues('0.2', '0.250000000000000000001').status, 'conflict');

  // Pre-parsed ParsedNumeric inputs produce identical results to raw strings.
  assert.deepEqual(
    compareNumericValues(parseExactNumeric('0.058'), parseExactNumeric('0.0581428')),
    r1,
  );

  // Carry propagation across 9s and leading-digit threshold.
  assert.equal(compareNumericValues('0.10', '0.0996').status, 'rounded');
  assert.equal(compareNumericValues('1.00', '0.996').status, 'rounded');
  assert.equal(compareNumericValues('0.01', '0.005').status, 'rounded');
  assert.equal(compareNumericValues('0.01', '0.0049').status, 'conflict');

  // Trailing zeros in reported value tighten required precision.
  assert.equal(compareNumericValues('0.0580', '0.05804').status, 'rounded');
  assert.equal(compareNumericValues('0.0580', '0.0581428').status, 'conflict');

  // Scientific notation rounding at written precision scale.
  const sciRounded = compareNumericValues('1.23e-8', '1.234e-8');
  assert.equal(sciRounded.status, 'rounded');
  assert.equal(sciRounded.reportedScale, 10);
  assert.equal(sciRounded.actualRaw, '1.234e-8');
  assert.equal(compareNumericValues('1.23e-8', '1.236e-8').status, 'conflict');
  assert.equal(compareNumericValues('1.22e-8', '1.225e-8').roundingMode, 'half-to-even');
  assert.equal(compareNumericValues('1.20e-3', '0.001204').status, 'rounded');
  assert.equal(compareNumericValues('1.20e-3', '0.00124').status, 'conflict');
  assert.equal(compareNumericValues('1.5e+3', '1520').status, 'rounded');

  // Explicit allowRounding: false disables rounding.
  assert.equal(compareNumericValues('0.058', '0.0581428', { allowRounding: false }).status, 'conflict');
});

test('sign flips, zero collapse, and integer strictness report conflict', () => {
  // Sign flips.
  assert.equal(compareNumericValues('-0.058', '0.058').status, 'conflict');
  assert.equal(compareNumericValues('0.058', '-0.058').status, 'conflict');
  assert.equal(compareNumericValues('-0.0001', '0.0001').status, 'conflict');

  // Zero collapse (non-zero vs zero is always conflict, even within decimal scale).
  assert.equal(compareNumericValues('0', '0.0001').status, 'conflict');
  assert.equal(compareNumericValues('0.00', '0.001').status, 'conflict');
  assert.equal(compareNumericValues('0.00', '0.0001').status, 'conflict');
  assert.equal(compareNumericValues('0.001', '0').status, 'conflict');
  assert.equal(compareNumericValues('-0.0001', '0').status, 'conflict');

  // Integer strictness by default (counts such as 48 must not round from 48.2).
  assert.equal(compareNumericValues('48', '48.2').status, 'conflict');
  assert.equal(compareNumericValues('1500', '1520').status, 'conflict');
  assert.equal(compareNumericValues('48', '48.0').status, 'exact');

  // Explicit integerStrict: false allows rounding to integer precision.
  const relaxed = compareNumericValues('48', '48.2', { integerStrict: false });
  assert.equal(relaxed.status, 'rounded');
  assert.equal(relaxed.reportedScale, 0);

  // Explicit decimal point (48.0) allows 1-decimal rounding even with integerStrict: true.
  const explicitDecimal = compareNumericValues('48.0', '48.04');
  assert.equal(explicitDecimal.status, 'rounded');
  assert.equal(explicitDecimal.reportedScale, 1);
});

test('extreme exponents degrade safely in O(input.length) without memory blowup', () => {
  assert.equal(DEFAULT_MAX_EXPONENT_ABS, 2048);

  const started = performance.now();
  const posOver = parseExactNumeric('1e999999');
  const negOver = parseExactNumeric('-1e999999');
  const hugeExp = parseExactNumeric('1e9999999999999999999999999999');
  const under = parseExactNumeric('1e-999999');
  const negUnder = parseExactNumeric('-1e-999999');
  const longZerosSmall = parseExactNumeric('0.' + '0'.repeat(3000) + '1');
  const longZerosBig = parseExactNumeric('1' + '0'.repeat(3000));
  const zeroHuge = parseExactNumeric('-0e9999999');
  const elapsedMs = performance.now() - started;

  assert.ok(elapsedMs < 200, `extreme exponent parsing should be instantaneous (took ${elapsedMs}ms)`);
  assert.deepEqual(posOver, { kind: 'non-finite', value: 'Inf', raw: '1e999999', reason: 'exponent-overflow' });
  assert.deepEqual(negOver, { kind: 'non-finite', value: '-Inf', raw: '-1e999999', reason: 'exponent-overflow' });
  assert.deepEqual(hugeExp, { kind: 'non-finite', value: 'Inf', raw: '1e9999999999999999999999999999', reason: 'exponent-overflow' });
  assert.deepEqual(under, { kind: 'non-finite', value: 'NaN', raw: '1e-999999', reason: 'exponent-underflow' });
  assert.deepEqual(negUnder, { kind: 'non-finite', value: 'NaN', raw: '-1e-999999', reason: 'exponent-underflow' });
  assert.equal(longZerosSmall.kind, 'non-finite');
  assert.equal(longZerosSmall.reason, 'exponent-underflow');
  assert.equal(longZerosBig.kind, 'non-finite');
  assert.equal(longZerosBig.reason, 'exponent-overflow');
  assert.equal(zeroHuge.kind, 'number');
  assert.equal(zeroHuge.sign, 0);

  // Configurable maxExponentAbs boundary.
  assert.equal(parseExactNumeric('1e5', { maxExponentAbs: 5 }).kind, 'number');
  assert.equal(parseExactNumeric('1e6', { maxExponentAbs: 5 }).kind, 'non-finite');
  assert.equal(parseExactNumeric('1e-6', { maxExponentAbs: 5 }).kind, 'non-finite');
  assert.equal(parseExactNumeric('1e2049').kind, 'non-finite');
  assert.equal(parseExactNumeric('1e-2049').kind, 'non-finite');

  // Honest comparison semantics on out-of-budget literals.
  assert.equal(compareNumericValues('100', '1e999999').status, 'conflict');
  assert.equal(compareNumericValues('0', '1e-999999').status, 'conflict');
  assert.equal(compareNumericValues('1e999999', '-1e999999').status, 'conflict');
  assert.equal(compareNumericValues('1e999999', '1e888888').status, 'unknown');
  assert.equal(compareNumericValues('Inf', '1e999999').status, 'unknown');
  assert.equal(normalizeNumericToken('1e999999'), null);
  assert.notEqual(numericSignature('1e999999'), numericSignature('1e888888'));
});

test('missing, non-finite, and non-numeric tokens classify and compare honestly', () => {
  for (const m of ['', '   ', 'NA', 'na', 'N/A', 'n/a', 'null', 'NULL', null, undefined]) {
    const parsed = parseExactNumeric(m);
    assert.equal(parsed.kind, 'missing', `expected missing for ${String(m)}`);
    assert.equal(normalizeNumericToken(m), null);
    assert.equal(numericSignature(m), '');
    assert.equal(compareNumericValues('0.05', m).status, 'unknown');
    assert.equal(compareNumericValues(m, '0.05').status, 'unknown');
    assert.equal(compareNumericValues(m, 'NA').status, 'unknown');
  }

  for (const [token, expected] of [
    ['NaN', 'NaN'], ['nan', 'NaN'], ['-NaN', 'NaN'], [Number.NaN, 'NaN'],
    ['Inf', 'Inf'], ['+Inf', 'Inf'], ['Infinity', 'Inf'], ['+Infinity', 'Inf'], [Infinity, 'Inf'],
    ['-Inf', '-Inf'], ['-Infinity', '-Inf'], [-Infinity, '-Inf'],
  ]) {
    const parsed = parseExactNumeric(token);
    assert.equal(parsed.kind, 'non-finite', `expected non-finite for ${String(token)}`);
    assert.equal(parsed.value, expected);
    assert.equal(normalizeNumericToken(token), null);
    assert.equal(numericSignature(token), expected);
    assert.equal(compareNumericValues('1.0', token).status, 'conflict');
    assert.equal(compareNumericValues(token, '1.0').status, 'conflict');
  }

  assert.equal(compareNumericValues('Inf', '+Infinity').status, 'exact');
  assert.equal(compareNumericValues('-Inf', '-Infinity').status, 'exact');
  assert.equal(compareNumericValues('Inf', '-Inf').status, 'conflict');
  assert.equal(compareNumericValues('Inf', 'NaN').status, 'conflict');
  assert.equal(compareNumericValues('NaN', 'NaN').status, 'unknown');

  for (const bad of ['abc', '12,34', '12,345', 'None', '-', '.', '+.', '1e', '1e+', '0x10', '12%', '1.2.3']) {
    const parsed = parseExactNumeric(bad);
    assert.equal(parsed.kind, 'non-numeric', `expected non-numeric for ${bad}`);
    assert.equal(normalizeNumericToken(bad), null);
    assert.equal(numericSignature(bad), bad.trim());
    assert.equal(compareNumericValues('12', bad).status, 'unknown');
    assert.equal(compareNumericValues(bad, '12').status, 'unknown');
  }
});

test('exact decimal ordering and rounding avoid IEEE-754 precision loss', () => {
  const orderedStrings = [
    '-1e2000',
    '-9007199254740993',
    '-9007199254740992',
    '-10',
    '-2',
    '-0.0581',
    '-0.058',
    '-1e-2000',
    '-0.0',
    '1e-2000',
    '0.058',
    '0.0581',
    '0.1',
    '0.2',
    '0.3',
    '9.9999999999999999999',
    '10',
    '12',
    '12.00001',
    '120',
    '9007199254740992',
    '9007199254740993',
    '9007199254740994',
    '1e2000',
  ];
  const parsed = orderedStrings.map(s => {
    const p = parseExactNumeric(s);
    assert.equal(p.kind, 'number');
    return p;
  });

  for (let i = 0; i < parsed.length; i++) {
    assert.equal(compareParsedNumeric(parsed[i], parsed[i]), 0);
    for (let j = i + 1; j < parsed.length; j++) {
      assert.equal(compareParsedNumeric(parsed[i], parsed[j]), -1, `${orderedStrings[i]} < ${orderedStrings[j]}`);
      assert.equal(compareParsedNumeric(parsed[j], parsed[i]), 1, `${orderedStrings[j]} > ${orderedStrings[i]}`);
    }
  }

  // Non-canonical manual ParsedNumber still compares and rounds accurately.
  const manual = { kind: 'number', sign: 1, digits: '00580', scale: 4, raw: '0.0580' };
  const exact = parseExactNumeric('0.058');
  assert.equal(exact.kind, 'number');
  assert.equal(compareParsedNumeric(manual, exact), 0);
  assert.equal(formatCanonicalNumeric(manual), '0.058');

  // Direct roundParsedNumeric checks.
  const halfVal = parseExactNumeric('1.0005');
  assert.equal(halfVal.kind, 'number');
  assert.equal(formatCanonicalNumeric(roundParsedNumeric(halfVal, 3, 'half-to-even')), '1');
  assert.equal(formatCanonicalNumeric(roundParsedNumeric(halfVal, 3, 'half-away-from-zero')), '1.001');
  const negHalf = parseExactNumeric('-0.005');
  assert.equal(negHalf.kind, 'number');
  assert.equal(formatCanonicalNumeric(roundParsedNumeric(negHalf, 2, 'half-to-even')), '0');
  assert.equal(formatCanonicalNumeric(roundParsedNumeric(negHalf, 2, 'half-away-from-zero')), '-0.01');
});

test('subpath and root exports match and stay browser-safe without Node globals', () => {
  assert.equal(rootContracts.DEFAULT_MAX_EXPONENT_ABS, DEFAULT_MAX_EXPONENT_ABS);
  assert.equal(rootContracts.parseExactNumeric, parseExactNumeric);
  assert.equal(rootContracts.formatCanonicalNumeric, formatCanonicalNumeric);
  assert.equal(rootContracts.compareParsedNumeric, compareParsedNumeric);
  assert.equal(rootContracts.roundParsedNumeric, roundParsedNumeric);
  assert.equal(rootContracts.compareNumericValues, compareNumericValues);
  assert.equal(rootContracts.normalizeNumericToken, normalizeNumericToken);
  assert.equal(rootContracts.numericSignature, numericSignature);

  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    delete globalThis.process;
    const mod = await import('@rho-workspace/plugin-contracts/numeric');
    const r = mod.compareNumericValues('0.058', '0.0581428');
    if (r.status !== 'rounded' || mod.normalizeNumericToken('-0.0') !== '0') {
      throw new Error('Unexpected numeric behavior without process global');
    }
  `], { cwd: repoRoot, stdio: 'pipe' });
});
