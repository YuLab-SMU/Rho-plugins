import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Files } from '@rho-workspace/plugin-files';
import {
  DEFAULT_PROFILE_DIFF_LIMITS,
  Tables,
  declarationValidator,
  diffTableSnapshots,
  extractKeyedCellTransitions,
  profileTableColumns,
} from '@rho-workspace/plugin-tables';
import * as subpathProfileDiff from '@rho-workspace/plugin-tables/profile-diff';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

async function snapshotDirectoryTree(dir) {
  const entries = [];
  let totalBytes = 0;
  async function walk(current) {
    const items = (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(current, item.name);
      const rel = path.relative(dir, full);
      const st = await fs.lstat(full);
      if (st.isDirectory()) {
        entries.push(`dir:${rel}`);
        await walk(full);
      } else {
        totalBytes += st.size;
        entries.push(`file:${rel}:${st.size}:${st.mtimeMs}`);
      }
    }
  }
  await walk(dir);
  return { entries, totalBytes };
}

test('zero disk-write side effects: profiling and diffing never add or modify files in project or .rho/', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-profile-zero-io-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.rho', 'plugins'), { recursive: true });
  await fs.writeFile(path.join(root, '.rho', 'marker.json'), '{"v":1}\n');
  const v1 = 'sample_id,score,group\nS1,1.5,A\nS2,2.5,B\nS3,0,A\n';
  const v2 = 'sample_id,score,group\nS1,0,A\nS2,-2.5,B\nS3,-0.0,A\n';
  await fs.writeFile(path.join(root, 'v1.csv'), v1);
  await fs.writeFile(path.join(root, 'v2.csv'), v2);

  const beforeProject = await snapshotDirectoryTree(root);
  const beforeRho = await snapshotDirectoryTree(path.join(root, '.rho'));

  const bytes1 = await fs.readFile(path.join(root, 'v1.csv'));
  const bytes2 = await fs.readFile(path.join(root, 'v2.csv'));
  const p1 = profileTableColumns(bytes1);
  const p2 = profileTableColumns(v2);
  const diff = diffTableSnapshots(bytes1, bytes2);
  const capsules = extractKeyedCellTransitions(bytes1, bytes2, 'sample_id', ['S1', 'S2', 'S3'], ['score']);

  assert.equal(p1.exact, true);
  assert.equal(p2.exact, true);
  assert.equal(diff.keyBasis, 'inferred-unique');
  assert.equal(capsules.transitions.length, 3);

  const afterProject = await snapshotDirectoryTree(root);
  const afterRho = await snapshotDirectoryTree(path.join(root, '.rho'));

  assert.deepEqual(afterProject, beforeProject, 'project tree and total bytes must be strictly unchanged');
  assert.deepEqual(afterRho, beforeRho, '.rho/ tree and total bytes must be strictly unchanged');
});

test('browser-safe subpath export works without Node process or Buffer globals', () => {
  assert.equal(subpathProfileDiff.profileTableColumns, profileTableColumns);
  assert.equal(subpathProfileDiff.diffTableSnapshots, diffTableSnapshots);
  assert.equal(subpathProfileDiff.extractKeyedCellTransitions, extractKeyedCellTransitions);
  assert.deepEqual(subpathProfileDiff.DEFAULT_PROFILE_DIFF_LIMITS, DEFAULT_PROFILE_DIFF_LIMITS);

  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    delete globalThis.process;
    delete globalThis.Buffer;
    const { profileTableColumns, diffTableSnapshots } = await import('@rho-workspace/plugin-tables/profile-diff');
    const a = 'sample_id,val\\nS1,0\\nS2,1.23e-08\\n';
    const b = 'sample_id,val\\nS1,-0.0\\nS2,0.0000000123\\n';
    const prof = profileTableColumns(a);
    const diff = diffTableSnapshots(a, b);
    if (!prof.exact || diff.keyBasis !== 'inferred-unique' || diff.changedRows !== 0) {
      throw new Error('Unexpected browser-safe diff result: ' + JSON.stringify({ prof, diff }));
    }
  `], { cwd: repoRoot, stdio: 'pipe' });
});

test('PDAC pattern: 140 -> 48 rows, exocrine non-zero -> 0 collapse, 18 -0.0 rows produce 0 false conflicts, all-zero baseline produces 0 alerts', () => {
  const oldLines = ['sample_id,stage,exocrine,baseline_zero'];
  for (let i = 1; i <= 140; i++) {
    const id = `PDAC_${String(i).padStart(3, '0')}`;
    const stage = i % 3 === 0 ? 'III' : i % 2 === 0 ? 'II' : 'I';
    // First 18 retained rows start at 0; rows 19..48 start positive; rows 49..140 are dropped in v2.
    const exo = i <= 18 ? '0' : (0.1 + i * 0.01).toFixed(4);
    oldLines.push(`${id},${stage},${exo},0`);
  }
  const newLines = ['sample_id,stage,exocrine,baseline_zero'];
  for (let i = 1; i <= 48; i++) {
    const id = `PDAC_${String(i).padStart(3, '0')}`;
    const stage = i % 3 === 0 ? 'III' : i % 2 === 0 ? 'II' : 'I';
    // 18 rows written as -0.0 (exact zero -> 0 false conflicts); 30 positive rows collapse to 0 / -0.000.
    const exo = i <= 18 ? '-0.0' : (i % 2 === 0 ? '-0.000' : '0');
    const baseline = i % 2 === 0 ? '-0.0' : '0.0';
    newLines.push(`${id},${stage},${exo},${baseline}`);
  }

  const diff = diffTableSnapshots(oldLines.join('\n') + '\n', newLines.join('\n') + '\n');
  assert.equal(diff.exact, true);
  assert.equal(diff.keyBasis, 'inferred-unique');
  assert.equal(diff.keyColumn, 'sample_id');
  assert.equal(diff.rowsOld, 140);
  assert.equal(diff.rowsNew, 48);
  assert.equal(diff.retainedKeys, 48);
  assert.equal(diff.removedKeys, 92);
  assert.equal(diff.addedKeys, 0);
  assert.equal(diff.changedRows, 30, 'only the 30 collapsed rows changed; 18 0 -> -0.0 rows must have 0 false conflicts');

  const exo = diff.columnTransitions.find(c => c.column === 'exocrine');
  assert.ok(exo);
  assert.equal(exo.pairedCount, 48);
  assert.equal(exo.unchangedCount, 18);
  assert.equal(exo.changedCount, 30);
  assert.equal(exo.nonZeroToZero, 30);
  assert.equal(exo.zeroToNonZero, 0);
  assert.equal(exo.strictSignFlip, 0);
  assert.equal(exo.validToMissing, 0);
  assert.equal(exo.validToNonFinite, 0);
  assert.equal(exo.allNonZeroCollapsedToZero, true);
  assert.equal(exo.distribution.allNonZeroCollapsedToZero, true);
  assert.equal(exo.newStats.constantValue, '0');
  assert.equal(exo.newStats.zeroCount, 48);
  assert.equal(exo.newStats.posCount, 0);
  assert.equal(exo.newStats.min, '0');
  assert.equal(exo.newStats.max, '0');
  assert.equal(exo.newStats.medianApprox, '0');

  // Verify the 18 -0.0 rows are absent from rowChanges while collapsed rows are marked non-zero-to-zero.
  const changedSamples = diff.rowChanges.filter(r => r.status === 'changed');
  assert.equal(changedSamples.length, 30);
  assert.ok(changedSamples.every(r => Number(r.key.slice(5)) >= 19));
  assert.equal(changedSamples[0].cells.length, 1);
  assert.equal(changedSamples[0].cells[0].column, 'exocrine');
  assert.equal(changedSamples[0].cells[0].kind, 'non-zero-to-zero');
  assert.equal(changedSamples[0].cells[0].newNormalized, '0');

  // Legitimate all-zero baseline column must produce ZERO alerts.
  const baseline = diff.columnTransitions.find(c => c.column === 'baseline_zero');
  assert.ok(baseline);
  assert.equal(baseline.pairedCount, 48);
  assert.equal(baseline.unchangedCount, 48);
  assert.equal(baseline.changedCount, 0);
  assert.equal(baseline.nonZeroToZero, 0);
  assert.equal(baseline.allNonZeroCollapsedToZero, false);
  assert.equal(baseline.distribution.allNonZeroCollapsedToZero, false);
  assert.equal(baseline.distribution.allZeroExpandedToNonZero, false);
  assert.equal(baseline.distribution.missingnessIncreased, false);
  assert.equal(baseline.distribution.signDistributionShift, 'none');
  assert.equal(baseline.distribution.rangeChanged, false);
  assert.equal(baseline.distribution.medianChanged, false);
  assert.equal(baseline.oldStats.constantValue, '0');
  assert.equal(baseline.newStats.constantValue, '0');

  // Inline evidence capsule lookup via extractKeyedCellTransitions.
  const capsules = extractKeyedCellTransitions(
    oldLines.join('\n') + '\n',
    newLines.join('\n') + '\n',
    'sample_id',
    ['PDAC_001', 'PDAC_020', 'PDAC_100'],
    ['exocrine'],
  );
  assert.equal(capsules.keyBasis, 'registered');
  assert.deepEqual(capsules.transitions.map(x => [x.key, x.status, x.changeKind ?? null, x.oldNormalized, x.newNormalized]), [
    ['PDAC_001', 'unchanged', null, '0', '0'],
    ['PDAC_020', 'changed', 'non-zero-to-zero', '0.3', '0'],
    ['PDAC_100', 'removed-row', null, '1.1', null],
  ]);
});

test('strict sign-flip pattern counts strictly positive <-> negative and excludes zero', () => {
  const oldCsv = [
    'gene,log2fc,effect_all_flip',
    'G1,1.5,2.0',
    'G2,-2.25,3.0',
    'G3,3.0,4.0',
    'G4,0,5.0',
    'G5,-0.0,6.0',
    'G6,2.0,7.0',
  ].join('\n');
  const newCsv = [
    'gene,log2fc,effect_all_flip',
    'G1,-1.5,-2.0',
    'G2,0.75,-3.0',
    'G3,0,-4.0',
    'G4,-1.0,-5.0',
    'G5,0.00,-6.0',
    'G6,4.0,-7.0',
  ].join('\n');

  const diff = diffTableSnapshots(oldCsv, newCsv);
  assert.equal(diff.keyBasis, 'inferred-unique');
  const fc = diff.columnTransitions.find(c => c.column === 'log2fc');
  assert.ok(fc);
  assert.equal(fc.pairedCount, 6);
  assert.equal(fc.strictSignFlip, 2, 'only G1 (+ -> -) and G2 (- -> +) are strict sign flips');
  assert.equal(fc.nonZeroToZero, 1, 'G3 (+ -> 0) is nonZeroToZero, not a sign flip');
  assert.equal(fc.zeroToNonZero, 1, 'G4 (0 -> -) is zeroToNonZero, not a sign flip');
  assert.equal(fc.unchangedCount, 1, 'G5 (-0.0 -> 0.00) is unchanged');
  assert.equal(fc.changedCount, 5);

  const allFlip = diff.columnTransitions.find(c => c.column === 'effect_all_flip');
  assert.ok(allFlip);
  assert.equal(allFlip.strictSignFlip, 6);
  assert.equal(allFlip.distribution.signDistributionShift, 'all-pos-to-all-neg');
});

test('left-join missingness pattern captures validToMissing on numeric & categorical covariates, missingToValid, and validToNonFinite', () => {
  const oldLines = ['sample_id,age,subtype,ratio'];
  const newLines = ['sample_id,age,subtype,ratio'];
  for (let i = 1; i <= 20; i++) {
    const id = `S${String(i).padStart(2, '0')}`;
    const oldAge = i <= 18 ? String(40 + i) : 'NA';
    const oldSub = i <= 18 ? (i % 2 === 0 ? 'classical' : 'basal') : '';
    const oldRatio = String((i * 0.25).toFixed(2));
    // Half of rows (1..10) become NA after failed left-join; 19..20 recover from NA; 11..12 become NaN/Inf.
    const newAge = i <= 10 ? 'NA' : (i <= 18 ? String(40 + i) : '55');
    const newSub = i <= 10 ? 'NA' : (i <= 18 ? (i % 2 === 0 ? 'classical' : 'basal') : 'classical');
    const newRatio = i === 11 ? 'NaN' : (i === 12 ? 'Inf' : oldRatio);
    oldLines.push(`${id},${oldAge},${oldSub},${oldRatio}`);
    newLines.push(`${id},${newAge},${newSub},${newRatio}`);
  }

  const diff = diffTableSnapshots(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.keyBasis, 'inferred-unique');

  const age = diff.columnTransitions.find(c => c.column === 'age');
  const subtype = diff.columnTransitions.find(c => c.column === 'subtype');
  const ratio = diff.columnTransitions.find(c => c.column === 'ratio');
  assert.ok(age && subtype && ratio);

  assert.equal(age.validToMissing, 10);
  assert.equal(age.missingToValid, 2);
  assert.equal(age.distribution.missingDelta, 8);
  assert.equal(age.distribution.missingnessIncreased, true);

  assert.equal(subtype.validToMissing, 10);
  assert.equal(subtype.missingToValid, 2);
  assert.equal(subtype.distribution.missingnessIncreased, true);

  assert.equal(ratio.validToNonFinite, 2);
  assert.equal(ratio.newStats.nonFiniteCount, 2);
  assert.equal(ratio.distribution.nonFiniteDelta, 2);
});

test('multi-candidate unique keys strictly fall back to unkeyed-distribution and list all candidateKeys honestly', () => {
  const oldCsv = [
    'sample_id,patient_uuid,exocrine,baseline_zero',
    'S1,uuid-a,0.4,0',
    'S2,uuid-b,0.8,0',
    'S3,uuid-c,0.2,0',
  ].join('\n');
  const newCsv = [
    'sample_id,patient_uuid,exocrine,baseline_zero',
    'S1,uuid-a,0,0',
    'S2,uuid-b,-0.0,0',
    'S3,uuid-c,0,0',
  ].join('\n');

  const unkeyed = diffTableSnapshots(oldCsv, newCsv);
  assert.equal(unkeyed.exact, true);
  assert.equal(unkeyed.keyBasis, 'unkeyed-distribution');
  assert.equal(unkeyed.keyFallbackReason, 'multiple-candidates');
  assert.deepEqual(unkeyed.candidateKeys, ['sample_id', 'patient_uuid']);
  assert.equal(unkeyed.keyColumn, undefined);
  assert.equal(unkeyed.retainedKeys, null);
  assert.equal(unkeyed.removedKeys, null);
  assert.equal(unkeyed.addedKeys, null);
  assert.equal(unkeyed.changedRows, null);
  assert.deepEqual(unkeyed.rowChanges, []);

  // Even when unkeyed, distribution-level collapse detection works with 0 false alerts on baseline_zero.
  const exo = unkeyed.columnTransitions.find(c => c.column === 'exocrine');
  const base = unkeyed.columnTransitions.find(c => c.column === 'baseline_zero');
  assert.ok(exo && base);
  assert.equal(exo.pairedCount, null);
  assert.equal(exo.allNonZeroCollapsedToZero, true);
  assert.equal(base.allNonZeroCollapsedToZero, false);

  // Explicit registered entityKey upgrades cleanly to 'registered'.
  const registered = diffTableSnapshots(oldCsv, newCsv, { entityKey: 'sample_id' });
  assert.equal(registered.keyBasis, 'registered');
  assert.equal(registered.keyColumn, 'sample_id');
  assert.equal(registered.retainedKeys, 3);
  assert.equal(registered.columnTransitions.find(c => c.column === 'exocrine')?.nonZeroToZero, 3);
});

test('registered composite keys work, and duplicate/empty/disjoint keys honestly fall back to unkeyed-distribution', () => {
  const oldComp = 'patient,visit,val\nP1,V1,10\nP1,V2,20\nP2,V1,30\n';
  const newComp = 'patient,visit,val\nP1,V1,10\nP1,V2,0\nP2,V1,35\nP2,V2,40\n';

  // Without registered composite key -> neither single column is unique.
  const auto = diffTableSnapshots(oldComp, newComp);
  assert.equal(auto.keyBasis, 'unkeyed-distribution');
  assert.equal(auto.keyFallbackReason, 'no-unique-key');
  assert.deepEqual(auto.candidateKeys, []);

  // With registered composite key -> exact keyed diff.
  const keyed = diffTableSnapshots(oldComp, newComp, { entityKey: ['patient', 'visit'] });
  assert.equal(keyed.keyBasis, 'registered');
  assert.deepEqual(keyed.keyColumn, ['patient', 'visit']);
  assert.equal(keyed.retainedKeys, 3);
  assert.equal(keyed.addedKeys, 1);
  assert.equal(keyed.removedKeys, 0);
  assert.equal(keyed.columnTransitions.find(c => c.column === 'val')?.nonZeroToZero, 1);

  // Duplicate in registered key -> honest fallback.
  const dup = diffTableSnapshots('id,v\nA,1\nA,2\n', 'id,v\nA,1\nB,2\n', { entityKey: 'id' });
  assert.equal(dup.keyBasis, 'unkeyed-distribution');
  assert.equal(dup.keyFallbackReason, 'duplicate-key');

  // Empty/NA in registered key -> honest fallback.
  const empty = diffTableSnapshots('id,v\nA,1\nNA,2\n', 'id,v\nA,1\nB,2\n', { entityKey: 'id' });
  assert.equal(empty.keyBasis, 'unkeyed-distribution');
  assert.equal(empty.keyFallbackReason, 'empty-key');

  // Zero key overlap without registered key -> honest fallback.
  const disjoint = diffTableSnapshots('id,v\nA,1\nB,2\n', 'id,v\nC,1\nD,2\n');
  assert.equal(disjoint.keyBasis, 'unkeyed-distribution');
  assert.equal(disjoint.keyFallbackReason, 'no-key-overlap');
  assert.deepEqual(disjoint.candidateKeys, ['id']);
});

test('over-budget truncation (maxBytes, maxRows, maxColumns, caller truncated) forces exact:false and unkeyed-distribution', () => {
  const rows = ['sample_id,v1,v2,v3,v4'];
  for (let i = 1; i <= 50; i++) rows.push(`S${String(i).padStart(3, '0')},${i},${i * 2},${i * 3},${i * 4}`);
  const csvOld = rows.join('\n') + '\n';
  const csvNew = rows.slice(0, 41).join('\n') + '\n';

  // 1. Byte budget exceeded.
  const byteProf = profileTableColumns(csvOld, { limits: { maxBytes: 120 } });
  assert.equal(byteProf.exact, false);
  assert.equal(byteProf.truncatedReason, 'bytes');
  assert.ok(byteProf.scannedBytes <= 120);
  assert.deepEqual(byteProf.columns, ['sample_id', 'v1', 'v2', 'v3', 'v4']);
  assert.ok(byteProf.rowCount > 0 && byteProf.rowCount < 50, 'retains prefix statistics');
  assert.deepEqual(byteProf.candidateKeys, [], 'never infers candidate keys when byte-truncated');

  const byteDiff = diffTableSnapshots(csvOld, csvNew, { limits: { maxBytes: 120 } });
  assert.equal(byteDiff.exact, false);
  assert.equal(byteDiff.oldTruncated, true);
  assert.equal(byteDiff.oldTruncatedReason, 'bytes');
  assert.equal(byteDiff.keyBasis, 'unkeyed-distribution');
  assert.equal(byteDiff.keyFallbackReason, 'truncated');
  assert.deepEqual(byteDiff.candidateKeys, []);
  assert.equal(byteDiff.retainedKeys, null);

  // 2. Row budget exceeded.
  const rowDiff = diffTableSnapshots(csvOld, csvNew, { limits: { maxRows: 10 } });
  assert.equal(rowDiff.exact, false);
  assert.equal(rowDiff.oldTruncatedReason, 'rows');
  assert.equal(rowDiff.rowsOld, 10);
  assert.equal(rowDiff.rowsNew, 10);
  assert.equal(rowDiff.keyBasis, 'unkeyed-distribution');
  assert.equal(rowDiff.keyFallbackReason, 'truncated');
  assert.deepEqual(rowDiff.candidateKeys, []);

  // 3. Column budget exceeded.
  const colProf = profileTableColumns(csvOld, { limits: { maxColumns: 3 } });
  assert.equal(colProf.exact, false);
  assert.equal(colProf.truncatedReason, 'columns');
  assert.deepEqual(colProf.columns, ['sample_id', 'v1', 'v2']);
  assert.deepEqual(colProf.candidateKeys, []);
  const colDiff = diffTableSnapshots(csvOld, csvNew, { limits: { maxColumns: 3 } });
  assert.equal(colDiff.exact, false);
  assert.equal(colDiff.keyBasis, 'unkeyed-distribution');
  assert.equal(colDiff.keyFallbackReason, 'truncated');

  // 4. Caller-marked truncated parsed slice (e.g. 500-row UI preview with more:true) never guesses a key.
  const slicedDiff = diffTableSnapshots(
    { columns: ['sample_id', 'v1'], rows: [{ sample_id: 'S001', v1: '1' }], truncated: true, totalRows: 5000 },
    { columns: ['sample_id', 'v1'], rows: [{ sample_id: 'S001', v1: '2' }], truncated: false, totalRows: 1 },
  );
  assert.equal(slicedDiff.exact, false);
  assert.equal(slicedDiff.oldTruncated, true);
  assert.equal(slicedDiff.newTruncated, false);
  assert.equal(slicedDiff.keyBasis, 'unkeyed-distribution');
  assert.equal(slicedDiff.keyFallbackReason, 'truncated');

  // 5. Distinct numeric cap & sample row changes cap.
  const capProf = profileTableColumns(csvOld, { limits: { maxDistinctNumeric: 5 } });
  assert.equal(capProf.exact, true);
  assert.equal(capProf.columnStats.v1.distinctCapped, true);
  assert.equal(capProf.columnStats.v1.distinctNumericCount, 5);
  assert.equal(capProf.columnStats.v1.medianApprox, null);

  const sampleCapDiff = diffTableSnapshots(csvOld, csvNew, { limits: { maxSampleRowChanges: 3 } });
  assert.equal(sampleCapDiff.keyBasis, 'inferred-unique');
  assert.equal(sampleCapDiff.removedKeys, 10);
  assert.equal(sampleCapDiff.rowChanges.length, 3);
  assert.equal(sampleCapDiff.rowChangesTruncated, true);
});

test('exact decimal min/max/median, scientific notation, R row-name alignment, leading-zero IDs, schema changes, and data.compare integration', async t => {
  // Exact decimal median (0.1 & 0.2 -> 0.15, no float64 drift) + >53-bit integer precision + scientific equality.
  const p = profileTableColumns('id,tiny,big\n001,0.1,9007199254740992\n002,0.2,9007199254740993\n');
  assert.equal(p.exact, true);
  assert.deepEqual(p.candidateKeys, ['id'], 'leading-zero string IDs stay eligible candidate keys');
  assert.equal(p.columnStats.tiny.medianApprox, '0.15');
  assert.equal(p.columnStats.big.min, '9007199254740992');
  assert.equal(p.columnStats.big.max, '9007199254740993');

  const sciDiff = diffTableSnapshots(
    'id,pval,extra_old\n001,1.2300e-08,x\n002,9007199254740992,y\n',
    'id,pval,extra_new\n001,0.0000000123,z\n002,9007199254740993,w\n',
  );
  assert.equal(sciDiff.keyBasis, 'inferred-unique');
  assert.deepEqual(sciDiff.addedColumns, ['extra_new']);
  assert.deepEqual(sciDiff.removedColumns, ['extra_old']);
  assert.deepEqual(sciDiff.commonColumns, ['id', 'pval']);
  const pval = sciDiff.columnTransitions.find(c => c.column === 'pval');
  assert.equal(pval?.unchangedCount, 1, '1.2300e-08 === 0.0000000123 is unchanged');
  assert.equal(pval?.changedCount, 1, '9007199254740992 !== 9007199254740993 is detected beyond float64');

  // R row-name header alignment (\tKO1,KO2 over 3-field data rows).
  const rOld = '\tKO1,KO2\nENSMUSG1,10,20\nENSMUSG2,0,5\n';
  const rNew = '\tKO1,KO2\nENSMUSG1,0,20\nENSMUSG2,-0.0,5\n';
  const rDiff = diffTableSnapshots(rOld, rNew);
  assert.equal(rDiff.keyBasis, 'inferred-unique');
  assert.equal(rDiff.keyColumn, 'row');
  assert.equal(rDiff.columnTransitions.find(c => c.column === 'KO1')?.nonZeroToZero, 1);
  assert.equal(rDiff.columnTransitions.find(c => c.column === 'KO1')?.unchangedCount, 1);

  // data.compare retains .rho/plugins/comparisons/ persistence while using exact numeric equality (-0.0 === 0).
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'rho-compare-zero-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = new Files(root, 'p', {}, [declarationValidator]);
  const tables = new Tables(files);
  const decl = file => ({
    path: file, kind: 'table',
    format: {
      encoding: 'csv',
      columns: [
        { name: 'sample_id', type: 'string', nullValues: [] },
        { name: 'exocrine', type: 'number', nullValues: ['', 'NA'] },
      ],
      key: { column: 'sample_id', namespace: 'samples' },
    },
  });
  await fs.writeFile(path.join(root, 'a.csv'), 'sample_id,exocrine\nS1,0\nS2,0.5\n');
  await fs.writeFile(path.join(root, 'b.csv'), 'sample_id,exocrine\nS1,-0.0\nS2,0\n');
  const left = await files.register('a.csv', { operationId: 'a' }, 'available', {}, decl('a.csv'));
  const right = await files.register('b.csv', { operationId: 'b' }, 'available', {}, decl('b.csv'));
  const cmp = await tables.compare({ id: left.id, version: left.version }, { id: right.id, version: right.version }, {
    leftKey: 'sample_id', rightKey: 'sample_id', leftNamespace: 'samples', rightNamespace: 'samples',
    mapping: 'equal-string', join: 'full', fields: [{ leftField: 'exocrine', rightField: 'exocrine' }],
  });
  const page = await tables.page({ id: cmp.id, version: cmp.version }, 0, 10);
  assert.equal(page.rows.find(r => r.key === 'S1').changed, false, '0 vs -0.0 is unchanged in data.compare');
  assert.equal(page.rows.find(r => r.key === 'S2').changed, true);
  assert.equal(cmp.coverage.changed, 1);
  assert.ok(cmp.path.startsWith('.rho/plugins/comparisons/'));
});
