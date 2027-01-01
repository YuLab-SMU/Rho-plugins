import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ResultPages } from '../plugins/agent/dist/result-pages.js';

test('large replies retain exact values while JSON pointers and Unicode text pages stay within budget', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-results-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  let executed = 0, allowed = true;
  const authorize = async method => { assert.equal(method, 'document.read'); if (!allowed) throw Object.assign(new Error('revoked'), { kind: 'scope' }); };
  const pages = new ResultPages(root, 'one', authorize);
  const content = '中文 🧬 <>&\\n'.repeat(6000), original = { apiVersion: '2.0', ok: true, value: { 'a/b~c': content, rows: Array.from({ length: 100 }, (_, i) => ({ i, text: 'x'.repeat(600) })) } };
  const response = await pages.deliver('document.read', async () => { executed++; return original; }, 1024);
  assert.equal(response.complete, false); assert.ok(Buffer.byteLength(JSON.stringify(response)) < 1024);
  const ref = response.result.ref;
  const top = await pages.read({ ref }); assert.deepEqual(top.entries.map(e => e.key), ['apiVersion', 'ok', 'value']);
  let offset = 0, text = '';
  for (;;) {
    const page = await pages.read({ ref, path: '/value/a~1b~0c', offset, maxBytes: 1024 });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) + 64 <= 1024); text += page.value;
    assert.equal(page.value.includes('\ufffd'), false);
    if (page.complete) break; assert.ok(page.next > offset); offset = page.next;
  }
  assert.equal(text, content); assert.equal(executed, 1);
  const rows = await pages.read({ ref, path: '/value/rows', offset: 20, limit: 2, maxBytes: 1024 });
  assert.deepEqual(rows.entries.map(e => e.key), ['20', '21']); assert.equal(rows.entries[0].type, 'object'); assert.equal('value' in rows.entries[0], false);
  const restarted = new ResultPages(root, 'one', authorize); assert.equal((await restarted.read({ ref, path: '/ok' })).value, true);
  allowed = false; await assert.rejects(restarted.read({ ref }), { kind: 'scope' }); allowed = true;
  await assert.rejects(new ResultPages(root, 'other', authorize).read({ ref }), { kind: 'not_found' });
  allowed = false; await restarted.read({ ref, release: true }); await assert.rejects(pages.read({ ref }), { kind: 'not_found' }); assert.equal(executed, 1);
});

test('result retention exhaustion refuses the next operation before it is invoked', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-results-full-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pages = new ResultPages(root, 'one', async () => {}, { maxResultBytes: 4096, maxRetainedBytes: 8192, maxResults: 1 });
  let executed = 0;
  const first = await pages.deliver('document.read', async () => { executed++; return { ok: true, value: 'x'.repeat(2000) }; }, 1024);
  await assert.rejects(pages.deliver('action.submit', async () => { executed++; return { ok: true }; }), { kind: 'limit' }); assert.equal(executed, 1);
  assert.equal((await pages.read({ ref: first.result.ref, path: '/value', maxBytes: 4096 })).value.length, 2000);
});

test('oversized kernel.run replies attach bounded inline preview and missing pointers report availableKeys', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rho-results-preview-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pages = new ResultPages(root, 'preview', async () => {});
  const bigPlot = 'iVBORw0KGgo=' + 'A'.repeat(24000);
  const reply = {
    apiVersion: '2.0',
    ok: true,
    value: {
      cell: {
        cellId: 'k-0123456789abcdef',
        state: 'done',
        language: 'r',
        defined: ['fit', 'summary_df'],
        files: [{ path: 'results/summary.csv', how: 'wrote' }],
        outputs: [
          { kind: 'stdout', text: 'slope = 1.672\np_value = 0.00042\n' },
          { kind: 'plot', data: bigPlot },
        ],
      },
      session: { sessionId: 's1', language: 'r' },
    },
  };
  const delivered = await pages.deliver('kernel.run', async () => reply, 16384);
  assert.equal(delivered.complete, false);
  assert.ok(Buffer.byteLength(JSON.stringify(delivered)) < 2500, 'paged envelope + preview stays compact');
  assert.equal(delivered.result.preview.kind, 'kernel-cell');
  assert.equal(delivered.result.preview.state, 'done');
  assert.equal(delivered.result.preview.plotCount, 1);
  assert.match(delivered.result.preview.textTail, /p_value = 0\.00042/);
  assert.deepEqual(delivered.result.preview.defined, ['fit', 'summary_df']);

  // Missing JSON pointer reports availableKeys (for objects) and arrayLength (for arrays).
  await assert.rejects(
    pages.read({ ref: delivered.result.ref, path: '/value/cell/nonexistent' }),
    err => err.kind === 'not_found'
      && err.details?.missingKey === 'nonexistent'
      && Array.isArray(err.details?.availableKeys)
      && err.details.availableKeys.includes('outputs'),
  );
  await assert.rejects(
    pages.read({ ref: delivered.result.ref, path: '/value/cell/outputs/99' }),
    err => err.kind === 'not_found'
      && err.details?.type === 'array'
      && err.details?.arrayLength === 2,
  );

  // Top-level pointer omitting `/value` (e.g. `/cell/state`) transparently resolves into `result.value`.
  const directCellState = await pages.read({ ref: delivered.result.ref, path: '/cell/state' });
  assert.equal(directCellState.value, 'done');
  assert.equal(directCellState.path, '/value/cell/state');
});

test('a kernel preview only offers a real reference and reports source loss independently', async () => {
  const { formatKernelRunReply } = await import('../plugins/agent/dist/result-pages.js');
  const cell = { cellId: "k-check", language: "r", state: "done", bytes: 300012, kept: 262144, cut: true, outputs: [{kind: 'stdout', text:'🧬'.repeat(65536)}] };
  for (const retained of [null, {ref:'f'.repeat(64), bytes: 300001}]) {
    const reply = await formatKernelRunReply({ok:true,value:{cell}}, {retainResult:async()=>retained});
    const value=JSON.parse(reply.content[0].text).value;
    assert.deepEqual(value, reply.structuredContent);
    assert.equal(value.outputRetention.source,'partial');
    assert.equal(value.outputRetention.keptBytes,262144);
    assert.equal(value.output.includes('rho_read'),!!retained);
    assert.equal(value.resultRef,retained?.ref);
    assert.ok(value.output.length<=6144 && value.output.isWellFormed());
  }
});

test('all 64 private refs remain releasable after restart and a refused call sends nothing', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'full-refs-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const open=scope=>new ResultPages(root,scope,async()=>{});
  const owner=open('owner'), other=open('other');
  const foreign=await other.retainResult('test',{secret:'other connection'});
  const refs=[];
  for(let i=0;i<64;i++)refs.push((await owner.retainResult('one',{ok:true,value:'mine'+i})).ref);
  const again=open('owner');
  let sends=0;
  const send=()=>again.deliver('write',async()=>{sends++;return {ok:true};});
  await assert.rejects(send(),e=>{
    assert.equal(e.details.reason,'count');
    assert.equal(e.details.sent,false);
    assert.equal(e.details.limit,'agent.results');
    assert.equal(e.details.remainingCount,0);
    assert.deepEqual(e.details.references.map(v=>v.ref),refs.sort());
    assert.equal(e.details.references.reduce((a,v)=>a+v.bytes,0),e.details.retained);
    assert.ok(!JSON.stringify(e.details).includes(foreign.ref));
    assert.match(e.details.release,/rho_read/);
    return true;
  });
  assert.equal(sends,0);
  await assert.rejects(other.read({ref:refs[0],release:true}),{kind:'not_found'});
  assert.equal((await again.read({ref:refs[0],path:'/ok'})).value,true);
  await again.read({ref:refs[0],release:true}); await send(); assert.equal(sends,1);
});

test('insufficient reserved space differs from an oversized reply after execution',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'full-byte-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const p=new ResultPages(root,'user',async()=>{},{maxResults:64,maxResultBytes:3000,maxRetainedBytes:4100});
  let sends=0;
  const big=async()=>{sends++;return {ok:true,value:{cell:{cellId:'k-original',state:'done',cut:false,outputs:[{kind:'stdout',text:'z'.repeat(4096)}]}}};};
  const r=await p.retainResult('run',{ok:true,value:'x'.repeat(1200)});
  await assert.rejects(p.deliver('run',big),e=>e.details.reason==='bytes' && e.details.remainingBytes===4100-r.bytes && e.details.references.length===1);
  assert.equal(sends,0);
  await p.read({ref:r.ref,release:true});
  await assert.rejects(p.deliver('run',big,1024),e=>{
    assert.equal(e.details.observedReply,true);
    assert.equal(e.details.preview.cellId,'k-original');
    assert.equal(e.details.preview.outputRetention.referenceState,'capacity');
    assert.ok(!e.details.ref);return true;
  });
  assert.equal(sends,1);
});

test('a failed atomic result write retains the original observed reply and gives no read hint',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'result-save-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const p=new ResultPages(root,'mine',async()=>{});
  let sent=0;
  const invoke=async()=>{
    sent++;
    const dir=await p.directory();
    await fs.rename(dir,dir+'-old');
    await fs.writeFile(dir,'injected failure');
    return {ok:true,value:{cell:{cellId:'k-saved',state:'done',bytes:5000,kept:5000,cut:false,outputs:[{kind:'stdout',text:'a'.repeat(5000)}]}}};
  };
  await assert.rejects(p.deliver('kernel.run',invoke,2048),e=>{
    assert.equal(e.kind,'storage');assert.equal(e.details.observedReply,true);
    assert.equal(e.details.preview.outputRetention.referenceState,'unavailable');
    assert.equal(e.details.preview.cellId,'k-saved');
    assert.ok(!JSON.stringify(e.details).includes(root));
    return true;
  });
  assert.equal(sent,1);
});
