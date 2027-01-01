import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {append} from '../plugins/kernel/dist/runner-output.js';
import {KernelHost,kernelLimits} from '../plugins/kernel/dist/index.js';
import {formatKernelRunReply} from '../plugins/agent/dist/result-pages.js';

test('source retention preserves the real tail, stream types and the gap at 300012 bytes',async()=>{
  const cell={bytes:0,kept:0,cut:false,outputs:[]};
  const push=(kind,text)=>append.call({limits:kernelLimits},cell,kind,text);
  push('stdout','BEGIN\n'+'X'.repeat(150000));push('stderr','Y'.repeat(150000));push('stdout','\nDONE!');
  assert.equal(cell.bytes,300012);assert.equal(cell.kept,262144);
  assert.equal(cell.outputs.at(-1).text,'\nDONE!');
  assert.deepEqual(cell.outputRange,{headBytes:131072,tailStart:168940,tailBytes:131072});
  assert.equal(cell.outputs[1].kind,'stderr');
  assert.equal(cell.outputs[1].offset,168940);
  assert.equal(cell.outputs.at(-1).offset,300006);
  const reply=await formatKernelRunReply({ok:true,value:{cell}},{retainResult:async()=>null});
  const v=reply.structuredContent;
  assert.ok(v.output.startsWith('BEGIN')&&v.output.endsWith('DONE!'));
  assert.equal(v.outputRetention.tailStart,168940);
  assert.equal(v.outputRetention.referenceState,'capacity');
});

test('split Unicode and interleaved streams stay within the source budget',async()=>{
  const cell={bytes:0,kept:0,cut:false,outputs:[]},limits={...kernelLimits,maxOutputBytes:63};
  const raw=[];
  for(let i=0;i<300;i++){
    const value=['🔬','é','中','�','z'][i%5]; raw.push(value);
    append.call({limits},cell,i%2?'stdout':'stderr',value);
    assert.ok(cell.kept<=63);
  }
  const data=Buffer.from(raw.join(''));
  assert.equal(cell.bytes,data.length);
  assert.equal(cell.kept,cell.outputs.reduce((n,e)=>n+Buffer.byteLength(e.text),0));
  let start=0;
  for(const out of cell.outputs){
    start=out.offset??start;
    const b=Buffer.from(out.text);
    assert.deepEqual(b,data.subarray(start,start+b.length));start+=b.length;
  }
  assert.equal(start,data.length);
  const v=(await formatKernelRunReply({ok:true,value:{cell}},{retainResult:async()=>null})).structuredContent;
  assert.match(v.output,/omitted/i);
});

test('an opted-in cell keeps complete source output only within its project reserve and original identity',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'kernel-archive-'));
  const limits={maxOutputBytes:64,maxSavedOutputBytes:512,maxProjectSavedOutputBytes:512};
  const run={language:'python',by:'person',changeId:'keep',code:'print("一" * 100)',waitMs:30000,keepOutput:true};
  let host=new KernelHost(root,{limits});
  t.after(async()=>{try{await host.close({detach:false,save:false});}finally{await fs.rm(root,{recursive:true,force:true});}});
  const {cell}=await host.run(run);
  assert.equal(cell.cut,false);assert.equal(cell.kept,301);assert.equal(cell.outputRetention,'extended');
  const next=(await host.run({...run,changeId:'limited'})).cell;
  assert.equal(next.outputRetention,'capacity');assert.ok(next.cut&&next.kept<=64);
  await host.close({detach:false,save:false});host=new KernelHost(root,{limits});
  const replay=(await host.run(run)).cell;
  assert.equal(replay.cellId,cell.cellId);
  assert.deepEqual(replay.outputs,cell.outputs);
  await assert.rejects(host.run({...run,keepOutput:false}),{kind:'conflict'});
});

test('a large number of stream switches preserves plot order and both text ranges',()=>{
  const cell={bytes:0,kept:0,cut:false,outputs:[]};
  const limits={...kernelLimits,maxOutputSegments:6,maxOutputBytes:900};
  for(let i=0;i<200;i++){
    if(i===40)cell.outputs.push({kind:'plot',plot:1});
    append.call({limits},cell,i%2?'stderr':'stdout',String(i%10));
  }
  assert.equal(cell.outputs.map(o=>o.text??'plot').join(''),'012plot789');
  assert.deepEqual(cell.outputRange,{headBytes:3,tailBytes:3,tailStart:197});
});
