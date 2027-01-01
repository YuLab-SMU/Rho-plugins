import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { JsonLines, lineDefaults } from '../plugins/agent/dist/json-lines.js';
import { SessionObserver } from '../plugins/agent/dist/session-observation.js';
import { observationTap } from '../plugins/agent/dist/acp-cli.js';
import { diagnosticTail } from '../plugins/agent/dist/acp-stream.js';

function decode(bytes, stride, limits = {}) {
  const lines = new JsonLines(limits);
  const result = [];
  for (let i = 0; i < bytes.length; i += stride) result.push(...lines.push(bytes.subarray(i, i + stride)));
  return [...result, ...lines.finish()];
}
test('NDJSON keeps order across split scalars, escapes, CRLF, interleaved large records and EOF', () => {
  const input = Buffer.from(String.raw`{"id":0}
{"params":{"id":2,"content":"🫖\u4e2d 文 / \t \"}]","more":[-12.1e+3,null,true,false]},"\u0069d":"0"}
{"result":{},"id":"终"}`.replaceAll('\n','\r\n'));
  for (const stride of [1, 2, 3, 5, 13, 81, 8192]) {
    const frames = decode(input, stride, { maxLineBytes: 32 });
    assert.deepEqual(frames.map(f => f.outline.id()), [0,'0','终']);
    assert.deepEqual(frames.map(f => f.value?.id), [0,undefined,'终']);
  }
  const lines = new JsonLines({ maxLineBytes: 12 });
  const [f] = lines.push(Buffer.from('{"params":{"id":3},"x":["\\"id\\":1"]}\n'));
  assert.equal(f.outline.has('id'), false);
  for (const bad of [String.raw`{"id":0,"\u0069d":1}`, '{"id":1,"id":1}', '{"id":1e2}', '{"id":1e}', '{"x":1,}',
    '{"x":true}{}', '{"x":bare}', '{"x":[' + '['.repeat(129) + '0'+']'.repeat(130)+'}', '{}x', '[{"id":0}]',
    '{"x":01}', '{"x":"\\uX000"}', '{"x":[1,]}','{"x":"abc', '{"x":{', '{"id":"a"\n']) {
    assert.throws(() => decode(Buffer.from(bad), 1), /Invalid/);
  }
  for (const id of [null, {}, true, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => decode(Buffer.from(JSON.stringify({id})), 1)[0].outline.id());
  assert.throws(() => decode(Buffer.from([123,34,255,34,58,48,125]),1));
  assert.deepEqual(decode(Buffer.from('\n \r\n'), 1), []);
});
test('the three production byte thresholds are inclusive with no missing range', () => {
  const { maxLineBytes, maxProjectionLineBytes, maxDrainBytes } = lineDefaults;
  const chunk = Buffer.alloc(65536, 97);
  function line(n) {
    const lines = new JsonLines({});
    const begin = Buffer.from('{"data":"'), end = Buffer.from('","id":"last"}\n');
    assert.deepEqual([...lines.push(begin)], []);
    for(let left = n - begin.length - end.length + 1; left > 0; left -= chunk.length)
      for (const frame of lines.push(chunk.subarray(0, Math.min(left,chunk.length)))) assert.fail(frame);
    return [...lines.push(end)][0];
  }
  for (const n of [maxLineBytes, maxProjectionLineBytes, maxDrainBytes]) for (const size of [n-1,n,n+1]) {
    if (size > maxDrainBytes) { assert.throws(() => line(size), /maxDrainBytes/); continue; }
    const f = line(size);
    assert.equal(f.bytes, size);
    assert.equal(f.outline.id(),'last');
    assert.equal(!!f.value, size <= maxLineBytes);
    assert.equal(f.envelopeOnly, size > maxProjectionLineBytes);
  }
});
test('both passive directions preserve wire bytes and resume after invalid or oversized records', async () => {
  for (const direction of ['client','agent']) {
    const received = [], wire = [], gaps = [];
    const tap = observationTap({ client:v=>received.push(v), agentMessage:v=>received.push(v), gap:d=>gaps.push(d) }, direction);
    tap.on('data', b => wire.push(b));
    const input = Buffer.from('{"id":0}\r\n{"x":"'+'x'.repeat(5*1024**2)+'"}\n!\n{"id":1}\n');
    const end = once(tap,'end');
    tap.write(input.subarray(0, 79)); tap.end(input.subarray(79)); await end;
    assert.ok(Buffer.concat(wire).equals(input));
    assert.deepEqual(received,[{id:0},{id:1}]); assert.deepEqual(gaps,[direction,direction]);
  }
  assert.equal(diagnosticTail(Buffer.from('abc'),Buffer.from('xyz'),4).toString(),'cxyz');
  assert.equal(diagnosticTail(Buffer.alloc(0),Buffer.alloc(8192)).length,4096);
});
test('observation can shrink and recover, repeated counters coalesce, identity remains exact', () => {
  const snapshots = [];
  const observer = new SessionObserver(o=>snapshots.push(o),undefined,{},8192);
  observer.attached('a');
  const option = (id, n, value = 'a') => ({id,name:id,currentValue:value,type:'select',options:
    Array.from({length:n},(_,i)=>({value:String(i),name:'试'.repeat(80)}))});
  observer.configured(Array.from({length:12},(_,i)=>option('opt'+i,256)),'history');
  observer.configured([option('large',1,'x'.repeat(50000))],'live');
  observer.configured([option('model',1)],'live');
  assert.equal(snapshots.at(-1).config.options[0].id,'model');
  const baseline = snapshots.length;
  for(let i=0;i<10000;i++) observer.update({sessionId:'a',update:{sessionUpdate:i%2?'agent_thought_chunk':'agent_message_chunk'}},'live');
  observer.flush();
  assert.equal(snapshots.length,baseline+1); assert.equal(snapshots.at(-1).updates,10000);
  assert.ok(snapshots.every(v=>Buffer.byteLength(JSON.stringify(v)) <= 8192));
  assert.throws(()=>observer.identity('b'),/another session/);
});

test('CLI compatibility keeps its own terminal record after a large echo, losing result is unknown', { skip: process.platform === 'win32' }, async () => {
  const { ClaudeCliConversation } = await import('../plugins/agent/dist/claude-cli.js');
  const fs=await import('node:fs/promises');
  const cwd=await fs.mkdtemp('/tmp/rho-cli-lines-'), binary=cwd+'/fixture';
  try {
    await fs.writeFile(binary,`#!/usr/bin/env node
let input='';
process.stdin.on('data',c=>{input+=c}).on('end',()=>{
 const out=r=>console.log(JSON.stringify({session_id:'s',...r}));
 out({type:'system',subtype:'init',model:'fixture'});
 out({type:'user',message:{content:[{type:'tool_result',tool_use_id:'a',is_error:true,content:'x'.repeat(8192)}]}});
 out({type:'assistant',message:{content:[{type:'text',text:'kept'}]}});
 out({type:'result',subtype:'success',is_error:false,result:'z'.repeat(input==='lost'?8192:1)});
});`,{mode:0o700});
    for (const text of ['echo','lost']) {
      const events=[];
      const driver=new ClaudeCliConversation({cwd,binary,sessionId:'s',projectName:'fixture',confirmed:false,mcpServers:[],limits:{maxLineBytes:512,stopGraceMs:100}});
      const result=await driver.run({text,event:e=>events.push(e),signal:new AbortController().signal,async session(){}});
      assert.equal(result.state,text==='lost'?'unknown':'completed');
      assert.ok(events.some(e=>e.kind==='tool'));
      assert.ok(events.some(e=>e.step?.id==='a'&&e.step.outcome==='rejected'));
      assert.ok(events.some(e=>e.step?.text==='kept'));
    }
  } finally {await fs.rm(cwd,{recursive:true,force:true});}
});

test('only confirmed oversized text gets a bounded preview and envelope mode drops it',()=>{
  const message = (sessionUpdate,content) => Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{
    sessionId:'a', update:{sessionUpdate,content:{type:'text',text:content}}}})+'\n');
  const body = '开头🪄\t' + '文\\\n'.repeat(5000) + '结尾\\"';
  for(const stride of [1,316,65536]){
    const get=(type,extra)=>decode(message(type,body),stride,{maxLineBytes:4096,...extra})[0].outline.answer();
    const answer=get('agent_message_chunk');
    assert.ok(answer.cut && answer.text.isWellFormed() && answer.text.startsWith('开头🪄\t') && answer.text.endsWith('结尾\\"'));
    assert.equal(get('agent_thought_chunk'),undefined);
    assert.equal(get('agent_message_chunk',{maxProjectionLineBytes:5000}),undefined);
  }
});
