import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { digest } from '@rho-workspace/plugin-contracts';
import { planExecution } from '@rho-workspace/plugin-r';

const options = { publicSettings: ['RHO_PUBLIC_DIGITS'] };
async function fixture(t, limits) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-watch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project');
  await fs.mkdir(root);
  const save = (name, code) => fs.writeFile(path.join(root, name), code);
  async function plan(code, observeDependencies) {
    await save('run.R', code);
    return planExecution(root, {
      script: { kind: 'disk', path: 'run.R', digest: digest(code) }, args: [], artifacts: [],
      completion: null, requirements: [], observeDependencies,
    }, randomUUID(), { libraryPaths: [] }, {}, undefined, limits);
  }
  async function launch(code, enable = options) {
    const { code: actual } = await plan(code, enable);
    await save('run-assembled.R', actual);
    const key = 'PRIVATE_' + randomUUID().replaceAll('-', ''), value = randomUUID();
    const p = spawnSync('Rscript', ['--vanilla', 'run-assembled.R'], {
      cwd: root, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, LOCAL_NAME: key, [key]: value, RHO_PUBLIC_DIGITS: '6' },
    });
    for (const secret of [key, value, digest(key), digest(value)]) {
      assert.ok(!(p.stdout + p.stderr).includes(secret), 'private test marker escaped');
    }
    assert.equal(p.status, 0, p.error?.message ?? p.stderr);
    return p.stdout;
  }
  return { save, plan, launch, root };
}

test('observation is explicit and preserves source evaluation, namespace loading and child output', async t => {
  const { save, plan, launch } = await fixture(t);
  const code = [
    'stopifnot(nzchar(Sys.getenv(Sys.getenv("LOCAL_NAME"))))',
    'if (FALSE) {source("unused.R"); Sys.getenv("RHO_PUBLIC_UNUSED")}',
    'f <- function() { source(paste0("chosen", ".R"), local=TRUE); x }',
    'stopifnot(f() == 7, !exists("x"), as.integer(Sys.getenv("RHO_PUBLIC_DIGITS")) == 6)',
    'a <- system2("Rscript", c("--vanilla", "child.R"), stdout=TRUE)',
    'stopifnot(identical(a, "3"))',
    'stopifnot(requireNamespace("splines", quietly=TRUE))',
    'cat("kept")',
  ].join('\n');
  await save('chosen.R', 'x <- 7\n');
  await save('child.R', 'cat(3)\n');
  assert.equal((await plan(code)).code.split('\n').slice(1).join('\n'), code);
  const output = await launch(code);
  assert.ok(output.startsWith('kept\nRHO_OBSERVATION_V1\t'));
  for (const s of ['chosen.R', digest('x <- 7\n'), 'child.R', digest('cat(3)\n'), 'splines', 'RHO_PUBLIC_DIGITS', digest('6')]) {
    assert.ok(output.includes(s), s);
  }
  assert.doesNotMatch(output, /unused|LOCAL_NAME|RHO_PUBLIC_UNUSED|--vanilla/);
  assert.equal(output.trim().split('\n').at(-1).split('\t')[3], '0');
});


test('names are selected explicitly and rejected before they can enter the runner', async t => {
  const { plan } = await fixture(t);
  for (const name of ['HOME', 'RHO_PUBLIC_AUTH', 'RHO_PUBLIC_API_KEY', 'RHO_PUBLIC_TOKEN',
    'RHO_PUBLIC_DB_PASSWORD', 'RHO_PUBLIC_SECRET', 'RHO_PUBLIC_X\n', 'RHO_PUBLIC_A")']) {
    await assert.rejects(plan('invisible(1)', { publicSettings: [name] }), /public setting/);
  }
  for (const names of [['RHO_PUBLIC_A', 'RHO_PUBLIC_A'], Array.from({ length: 9 }, (_, i) => 'RHO_PUBLIC_A' + i)]) {
    await assert.rejects(plan('', { publicSettings: names }), /public setting/);
  }
});

test('relative reads after setwd keep their actual project path and ambiguous versions are withheld', async t => {
  const { save, launch, root } = await fixture(t);
  await fs.mkdir(path.join(root, 'analysis'));
  await save('chosen.R', 'stop("wrong version")\n');
  await save('analysis/chosen.R', 'x <- 1\n');
  await save('analysis/twice.R', 'y <- 3\n');
  const result = await launch([
    'setwd("analysis")', 'source("chosen.R")', 'source("twice.R")',
    'writeLines("y <- 4", "twice.R")', 'source("twice.R")', 'stopifnot(x==1,y==4)',
  ].join('\n'));
  assert.ok(result.includes('analysis/chosen.R\t' + digest('x <- 1\n')));
  assert.doesNotMatch(result, /twice\.R/);
  assert.equal(result.trim().split('\t')[3], '1');
});

test('a failed or off-scope call, an oversized file and a child argument are never attested', async t => {
  const { save, launch, root } = await fixture(t);
  await save('failed.R', 'stop("fail")\n');
  await save('badchild.R', 'quit(status=5)\n');
  await save('big.R', '#'+ 'x'.repeat(1024 * 1024) + '\nx <- 3\n');
  await save('../outside.R', 'y <- 4\n');
  const lines = [
    'try(source("failed.R"),silent=TRUE)',
    'source("big.R")', 'source("../outside.R")', 'stopifnot(x==3,y==4)',
    'suppressWarnings(system2("Rscript",c("--vanilla","badchild.R"),stdout=TRUE))',
    'invisible(system2("Rscript",c("--vanilla","-e",shQuote("invisible(42)")),stdout=TRUE))',
    'invisible(Sys.getenv())', 'invisible(Sys.getenv("RHO_PUBLIC_UNUSED"))',
  ];
  if (process.platform !== 'win32') {
    await fs.symlink('../outside.R', path.join(root, 'linked.R'));
    lines.push('source("linked.R")');
  }
  const output = await launch(lines.join('\n'));
  assert.doesNotMatch(output, /failed\.R|big\.R|outside\.R|linked\.R|badchild|invisible|RHO_PUBLIC_UNUSED/);
  assert.equal(output.trim().split('\t')[3], '1');
});

test('exhaustion preserves earlier observations and successful analysis output', async t => {
  const { launch, save } = await fixture(t);
  for (let i = 1; i <= 34; i++) await save(i + '.R', 'x <- ' + i + '\n');
  const line = await launch('for(i in 1:34) source(paste0(i,".R"))\nstopifnot(x==34)\ncat("done")');
  assert.ok(line.startsWith('done\n'));
  const parts = line.trim().split('\n').at(-1).split('\t');
  assert.equal(parts[3], '1');
  assert.equal(parts.length, 4 + 32 * 3);
  assert.ok(parts.includes('1.R') && !parts.includes('34.R'));
});


test('a reduced observation budget can withhold hashes without blocking the original script', async t => {
  const { launch, save } = await fixture(t, { maxObservationBytes: 2 });
  await save('helper.R', 'x <- 5\n');
  const result = await launch('source("helper.R")\nstopifnot(x == 5)\ncat("kept")');
  assert.ok(result.startsWith('kept\n'));
  assert.doesNotMatch(result, /helper\.R/);
  assert.equal(result.trim().split('\n').at(-1).split('\t')[3], '1');
});
