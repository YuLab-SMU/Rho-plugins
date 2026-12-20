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

const follow = { ...options, followRscript: true };
test('a qualified source and an unloaded namespace are attributed to their Rscript callers', async t => {
  const { save, launch } = await fixture(t);
  await save('leaf.R', 'amount <- 6\n');
  await save('third.R', [
    'stopifnot(nzchar(Sys.getenv(Sys.getenv("LOCAL_NAME"))))',
    'base::source(paste0("leaf", ".R"))',
    'if (FALSE) base::source("never.R")',
    'cat(amount)',
  ].join('\n'));
  await save('second.R', 'cat(base::system2("Rscript", c("--vanilla","third.R"),stdout=TRUE))\n');
  await save('first.R', [
    'stopifnot(requireNamespace("splines",quietly=TRUE))',
    'base::unloadNamespace("splines")',
    'stopifnot(!isNamespaceLoaded("splines"))',
    'cat(system2("Rscript", c("--vanilla","second.R"),stdout=TRUE))',
  ].join('\n'));
  const code = [
    'old <- Sys.getenv("R_PROFILE_USER",unset=NA_character_)',
    'n <- system2("Rscript",c("--vanilla","first.R"),stdout=TRUE)',
    'stopifnot(identical(n,"6"),identical(old,Sys.getenv("R_PROFILE_USER",unset=NA_character_)))',
    'cat(n)',
  ].join('\n');
  const ordinary = await launch(code);
  assert.doesNotMatch(ordinary, /leaf|splines|second\.R/);
  const text = await launch(code, follow);
  assert.ok(text.startsWith('6\nRHO_OBSERVATION_V1\t'));
  assert.ok(text.includes('file@first.R>second.R>third.R\tleaf.R\t' + digest('amount <- 6\n')));
  assert.ok(text.includes('package@first.R\tsplines\t'));
  assert.ok(text.includes('child@first.R\tsecond.R\t'));
  assert.ok(text.includes('child@first.R>second.R\tthird.R\t'));
  assert.doesNotMatch(text, /never|LOCAL_NAME|--vanilla/);
  assert.equal(text.trim().split('\t')[3], '0');
});

test('child receipts use a canonical path and cannot be redirected to a different file', async t => {
  const { save, launch } = await fixture(t);
  await save('leaf.R', 'x <- 9\n');
  const child = [
    'base::source("leaf.R")',
    'cat(x)',
    'f <- environment(.Last)$channel',
    'stopifnot(identical(f, file.path(normalizePath(dirname(f), winslash="/"), basename(f))))',
  ];
  await save('child.R', child.join('\n'));
  const call = 'cat(system2("Rscript", c("--vanilla","child.R"), stdout=TRUE))';
  const result = await launch(call, follow);
  assert.ok(result.startsWith('9\n'));
  assert.match(result, /file@child\.R\tleaf\.R/);
  assert.equal(result.trim().split('\t')[3], '0');
  if (process.platform === 'win32') return; // Creating links can require extra privileges.
  await save('child.R', [...child,
    'finish <- .Last',
    '.Last <- function() { finish(); stopifnot(file.rename(f,"other"),file.symlink(normalizePath("other"),f)) }',
  ].join('\n'));
  const redirected = await launch(call, follow);
  assert.ok(redirected.startsWith('9\n'));
  assert.doesNotMatch(redirected, /leaf\.R/);
  assert.equal(redirected.trim().split('\t')[3], '1');
});

test('two callers of one file retain separate routes, failed calls and private paths are withheld', async t => {
  const { save, launch } = await fixture(t);
  await save('.private.R', 'offset <- 1\n');
  await save('shared.R', 'x <- 2\n');
  await save('broken.R', 'stop("bad")\n');
  await save('err.R', 'base::source("shared.R"); quit(status=6)\n');
  const code = [
    'base::source("shared.R")',
    'try(base::source("broken.R"), silent=TRUE)',
    'base::source(".private.R")',
    'cat(offset+x)',
  ].join('\n');
  for (const f of ['a.R', 'b.R']) await save(f, code);
  const result = await launch([
    'for (s in c("a.R","b.R")) stopifnot(identical("3",base::system2("Rscript",c("--vanilla",s),stdout=TRUE)))',
    'suppressWarnings(invisible(system2("Rscript",c("--vanilla","err.R"),stdout=TRUE)))',
  ].join('\n'), follow);
  assert.match(result, /file@a\.R\tshared\.R/);
  assert.match(result, /file@b\.R\tshared\.R/);
  assert.doesNotMatch(result, /err\.R|broken\.R|private/);
  assert.equal(result.trim().split('\t')[3], '1');
});

test('child monitoring requires a boolean selection and respects the shared file budget', async t => {
  const { save, plan, launch } = await fixture(t, { maxObservationBytes: 104 });
  await assert.rejects(plan('1', { ...options, followRscript: 'yes' }), /followRscript/);
  await save('extra.R', 'x <- 5\n#' + 'y'.repeat(70) + '\n');
  await save('small.R', 'base::source("extra.R"); cat(x)\n');
  const text = await launch('cat(system2("Rscript", c("--vanilla","small.R"),stdout=TRUE))', follow);
  assert.ok(text.startsWith('5\n'));
  assert.doesNotMatch(text, /extra\.R/);
  assert.equal(text.trim().split('\t')[3], '1');
});

test('the depth limit and a custom startup selection leave the child running once without inspecting it', async t => {
  const { save, launch, root } = await fixture(t);
  const call = n => 'cat(base::system2("Rscript",c("--vanilla","' + n + '.R"),stdout=TRUE))';
  await save('edge.R', 'counter <- 3\n');
  await save('last.R', 'source("edge.R"); cat("x",file="runs",append=TRUE); cat(counter)\n');
  for (const [from, to] of [['a','b'],['b','c'],['c','last']]) await save(from + '.R', call(to));
  const capped = await launch(call('a'), follow);
  assert.ok(capped.startsWith('3\n'));
  assert.doesNotMatch(capped, /edge\.R/);
  assert.equal(capped.trim().split('\t')[3], '1');
  const custom = await launch('Sys.setenv(R_PROFILE_USER="kept")\n' + call('last') +
    '\nstopifnot(identical(Sys.getenv("R_PROFILE_USER"), "kept"))', follow);
  assert.ok(custom.startsWith('3\n'));
  assert.doesNotMatch(custom, /edge\.R|kept/);
  assert.equal(custom.trim().split('\t')[3], '1');
  assert.equal(await fs.readFile(path.join(root, 'runs'), 'utf8'), 'xx');
});

test('a replaced script cannot lend its old callers to a new version of the same child', async t => {
  const { save, launch } = await fixture(t);
  await save('stable.R', 'n <- 1\n');
  await save('leaf.R', 'm <- 2\n');
  await save('once.R', 'base::source("leaf.R"); cat(m)\n');
  const command = 'system2("Rscript",c("--vanilla","once.R"),stdout=TRUE)';
  const result = await launch([
    'base::source("stable.R")', 'stopifnot(' + command + ' == "2")',
    'writeLines("cat(3)", "once.R")', 'stopifnot(' + command + ' == "3")',
  ].join('\n'), follow);
  assert.equal(result.trim().split('\t')[3], '1');
  assert.match(result, /stable\.R/);
  assert.doesNotMatch(result, /leaf\.R|once\.R/);
});

test('missing child receipt cannot replace output, reveal arguments or trigger replay', async t => {
  const { save, launch, root } = await fixture(t);
  await save('noexit.R', 'cat("x",file="count",append=TRUE); cat("kept"); q("no",runLast=FALSE)\n');
  const result = await launch([
    'cat(system2("Rscript",c("--vanilla","noexit.R"),stdout=TRUE))',
    'invisible(system2("Rscript",c("--vanilla","-e",shQuote("invisible(42)")),stdout=TRUE))',
  ].join('\n'), follow);
  assert.ok(result.startsWith('kept\n'));
  assert.doesNotMatch(result, /invisible|--vanilla/);
  assert.equal(result.trim().split('\t')[3], '1');
  assert.equal(await fs.readFile(path.join(root, 'count'), 'utf8'), 'x');
});

const watchPkg = { name: 'rhoTrack', libraries: ['left','right'], functions: ['adjust','twice','unused'] };
const detailed = { ...follow, packages: [watchPkg] };
async function localPackage(t, limits) {
  const setup = await fixture(t, limits), { root, save } = setup;
  for (const dir of ['left','right','source/R']) await fs.mkdir(path.join(root,dir), { recursive: true });
  await save('source/DESCRIPTION', 'Package: rhoTrack\nVersion: 1.0.0\nTitle: A Test Package\nDescription: Controlled test inputs.\nAuthor: Test\nMaintainer: Test <test@example.invalid>\nLicense: GPL-3\n');
  await save('source/NAMESPACE', 'export(adjust,twice,unused)\n');
  const install = async (number = 1) => {
    await save('source/R/f.R', 'adjust <- function(x) twice(x)+' + number + '\ntwice <- function(x) 2*x\nunused <- function() 0\n');
    const p = spawnSync('R', ['CMD','INSTALL','--no-byte-compile','--no-test-load','--library=left','source'],
      { cwd: root, encoding: 'utf8', timeout: 30000 });
    assert.equal(p.status, 0, 'Install disposable test package');
  };
  await install();
  const code = '.libPaths(c(normalizePath("left"),normalizePath("right"),.libPaths()))\ncat(rhoTrack::adjust(3))\nunloadNamespace("rhoTrack")\n';
  return { ...setup, install, code };
}

test('selected R function entries distinguish implementation changes from a move at the same version', async t => {
  const { launch, code, install, root, save } = await localPackage(t);
  const legacy = await launch(code, follow);
  assert.doesNotMatch(legacy, /rhoTrack::|library\t/);
  const read = async n => {
    const text = await launch(code, detailed);
    assert.ok(text.startsWith(n + '\n'));
    assert.ok(!text.includes(root) && !text.includes('unused'));
    const cells = text.trim().split('\t');
    assert.equal(cells[3], '0');
    const entries = {};
    for (let i = 4; i < cells.length; i+=3) entries[cells[i]+' '+cells[i+1]] = cells[i+2];
    assert.equal(entries['package rhoTrack'], '1.0.0');
    assert.match(entries['function rhoTrack::adjust'], /^[a-f0-9]{64}$/);
    assert.match(entries['function rhoTrack::twice'], /^[a-f0-9]{64}$/);
    return entries;
  };
  const a = await read(7);
  await install(2);
  const b = await read(8);
  assert.equal(a['library rhoTrack'], 'left');
  assert.equal(a['function rhoTrack::twice'], b['function rhoTrack::twice']);
  assert.notEqual(a['function rhoTrack::adjust'], b['function rhoTrack::adjust']);
  await fs.rename(path.join(root,'left/rhoTrack'), path.join(root,'right/rhoTrack'));
  const c = await read(8);
  assert.deepEqual(c, { ...b, 'library rhoTrack':'right' });
  await save('nested.R', code);
  const nested = await launch('cat(system2("Rscript",c("--vanilla","nested.R"),stdout=TRUE))', detailed);
  assert.match(nested, /function@nested\.R\trhoTrack::adjust\t/);
  assert.ok(nested.includes('library@nested.R\trhoTrack\tright'));
  assert.ok(nested.includes(b['function rhoTrack::adjust']));
});

test('unselected libraries, uncalled functions and limited reads never gain implementation evidence', async t => {
  const { launch, code } = await localPackage(t);
  const wrong = await launch(code, { ...follow, packages: [{...watchPkg,libraries:['other']}] });
  assert.ok(wrong.startsWith('7\n'));
  assert.equal(wrong.trim().split('\t')[3], '1');
  assert.doesNotMatch(wrong, /rhoTrack::|left|right|library\t/);
  const loaded = await launch(code.replace('cat(rhoTrack::adjust(3))','invisible(loadNamespace("rhoTrack"))'), detailed);
  assert.doesNotMatch(loaded, /rhoTrack::|library\t/);
  const small = await localPackage(t,{maxObservationBytes:12});
  const text = await small.launch(code, detailed);
  assert.ok(text.startsWith('7\n'));
  assert.equal(text.trim().split('\t')[3], '1');
  assert.doesNotMatch(text, /rhoTrack::/);
});

test('package tracing requires explicit bounded declarations and child observation', async t => {
  const { plan } = await fixture(t);
  for (const patch of [{libraries:['../lib']},{libraries:['.rho']},{libraries:['lib/file']},
    {name:'foo"\n'},{functions:['x','x']},{functions:['x\n']},{functions:[]},{functions:['x()']},
    {libraries:['a','b','c','d','e']},{functions:['a','b','c','d','e']}]) {
    await assert.rejects(plan('1', { ...follow, packages:[{ ...watchPkg,...patch }] }), /package/i);
  }
  for (const opts of [{ ...options,packages:[watchPkg] },{ ...follow,packages:[watchPkg,watchPkg] }])
    await assert.rejects(plan('1',opts),/package/i);
});

test('two locations for one namespace in a single run cannot be assigned one library', async t => {
  const {launch,root,code} = await localPackage(t);
  await fs.cp(path.join(root,'left/rhoTrack'),path.join(root,'right/rhoTrack'),{recursive:true});
  const text=await launch(code + '\n' + code.replace('"left"','"right"'),detailed);
  assert.ok(text.startsWith('77\n'));
  assert.equal(text.trim().split('\t')[3], '1');
  assert.match(text,/package\trhoTrack\t1\.0\.0/);
  assert.doesNotMatch(text,/rhoTrack::|library\t/);
});

test('an external link cannot expand package scope or disclose its target', {skip:process.platform==='win32'}, async t => {
  const {launch,root,code}=await localPackage(t);
  await fs.rename(path.join(root,'left'),path.join(root,'../unselected'));
  await fs.symlink('../unselected',path.join(root,'left'));
  const text=await launch(code,detailed);
  assert.ok(text.startsWith('7\n'));
  assert.equal(text.trim().split('\t')[3], '1');
  assert.doesNotMatch(text,/unselected|rhoTrack::|library\t/);
});

test('a loaded native binary is checked independently of a called R wrapper', {timeout:60000}, async t=>{
  const {save,root,launch}=await localPackage(t);
  await fs.mkdir(path.join(root,'source/src'));
  const src=k=>'#include <Rinternals.h>\nSEXP plusK(SEXP x) {return Rf_ScalarReal(REAL(x)[0]+'+k+'.0);}\n';
  await save('source/src/plus.c',src(0));
  await save('source/R/f.R','adjust <- function(x) .Call("plusK",as.double(x),PACKAGE="rhoTrack")\n');
  await save('source/NAMESPACE','export(adjust)\nuseDynLib(rhoTrack)\n');
  const r=args=>spawnSync('R',['CMD',...args], {cwd:root,timeout:30000,encoding:'utf8'});
  const ext=process.platform==='win32'?'.dll':'.so';
  await save('plus.c',src(2));
  const compile=r(['SHLIB','-o','rhoTrack'+ext,'plus.c']);
  if (compile.status!==0) return t.skip('R CMD SHLIB requires a native build toolchain');
  assert.equal(r(['INSTALL','--library=left','--no-byte-compile','--no-multiarch','--no-test-load','source']).status,0);
  const dir=path.join(root,'left/rhoTrack/libs');
  const artifact=(await fs.readdir(dir,{recursive:true})).find(x=>path.basename(x)==='rhoTrack'+ext);
  assert.ok(artifact);
  const binary=path.join(dir,artifact);
  const enable={...follow,packages:[{...watchPkg,functions:['adjust']}]};
  const run=async value=>{
    const expected=digest(await fs.readFile(binary));
    const text=await launch('.libPaths(c(normalizePath("left"),.libPaths()))\ncat(rhoTrack::adjust(3))',enable);
    assert.ok(text.startsWith(value+'\n'));
    assert.ok(text.includes('native\trhoTrack\t'+expected));
    assert.doesNotMatch(text,/\.so|\.dll|\/libs\//);
    return text.match(/function\trhoTrack::adjust\t([a-f0-9]{64})/)[1];
  };
  const a=await run(3);
  await fs.unlink(binary);
  await fs.copyFile(path.join(root,'rhoTrack'+ext),binary);
  assert.equal(a,await run(5));
});
