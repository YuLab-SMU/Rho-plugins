import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { acpStream, localResponseLoss } from '../plugins/agent/dist/acp-stream.js';
const base={maxLineBytes:4096,connectTimeoutMs:200,stopGraceMs:50,maxPendingRequests:2,maxPendingBytes:4000,maxWriteBytes:65536};
const wire=(...records)=>Buffer.from(records.map(m=>JSON.stringify({jsonrpc:'2.0',...m})+'\n').join(''));
const hooks={count(){},omitted(){},failure(){}};
test('two blocked permissions leave the response path available and every slot can be released',async()=>{
  const input=new PassThrough(),output=new PassThrough();
  const sent=[];
  output.on('data',b=>sent.push(JSON.parse(b)));
  const stream=acpStream(input,output,base,hooks);
  const reader=stream.readable.getReader(),writer=stream.writable.getWriter();
  const request=id=>({id,method:'session/request_permission',params:{sessionId:'s'}});
  const local=id=>writer.write({jsonrpc:'2.0',id,method:'session/prompt',params:{}});
  try{
    await local(0);await local('0');
    input.write(wire(request(1),request(2),request(3),{id:4,method:'unknown',params:{}},
      {result:{x:'x'.repeat(10000)},id:'0'}, {id:0,error:{code:-32001,message:'peer',data:{}}}));
    for(const id of [1,2])assert.equal((await reader.read()).value.id,id);
    const first=(await reader.read()).value;
    assert.equal(first.id,'0'); assert.ok(localResponseLoss(first.error));
    const second=(await reader.read()).value;
    assert.equal(second.id,0); assert.ok(!localResponseLoss(second.error));
    assert.equal(sent.length,4);
    assert.equal(sent[2].id,3); assert.equal(sent[2].result.outcome.outcome,'cancelled');
    assert.equal(sent[3].id,4); assert.equal(sent[3].error.code,-32600);
    assert.equal(stream.stats().inbound,2);
    await writer.write({jsonrpc:'2.0',id:1,result:{}});
    assert.equal(stream.stats().inbound,1);
    assert.equal(stream.stats().outbound,0);
  }finally{await reader.cancel();}
  assert.deepEqual([stream.stats().inbound,stream.stats().bytes,stream.stats().timers],[0,0,0]);
});
test('slow writes release reservations on timeout and when the consumer cancels',async()=>{
  for(const timeout of [true,false]){
    const input=new PassThrough(),output=new Writable({write(){}});
    const stream=acpStream(input,output,{...base,connectTimeoutMs:timeout?70:60000},hooks);
    const reader=stream.readable.getReader(),writer=stream.writable.getWriter();
    const result=writer.write({id:1,jsonrpc:'2.0',method:'session/prompt',params:{}}).then(()=>true,()=>false);
    await sleep(timeout?120:20);
    await reader.cancel().catch(()=>{});
    assert.equal(await Promise.race([result,sleep(250).then(()=>null)]),false);
    const stat=stream.stats();
    assert.deepEqual([stat.inbound,stat.outbound,stat.writes,stat.timers,stat.queued],[0,0,0,0,0]);
    output.destroy();
  }
});
test('invalid envelopes fail once, with no request or timer left behind',async()=>{
  for(const body of ['{"jsonrpc":"2.0","id":null,"result":{}}','{"jsonrpc":"2.0","params":{"id":1},"result":{}}','{"jsonrpc":"2.0","id":1,"method":"test","result":{}}']){
    let failures=0;
    const input=new PassThrough(),output=new PassThrough();
    const stream=acpStream(input,output,base,{...hooks,failure(){failures++;}});
    const reader=stream.readable.getReader();
    input.end(body+'\n');
    await assert.rejects(reader.read());
    assert.equal(failures,1);assert.equal(stream.stats().timers,0);
  }
});

test('reservations reject before SDK submission and four connections release shared capacity',async()=>{
  const connections=[];
  let unblock;
  const hold=new Promise(r=>{unblock=r;});
  const pending=[];
  for(let i=0;i<4;i++){
    const input=new PassThrough(),output=new PassThrough();
    const stream=acpStream(input,output,{...base,maxTransportBytes:12000},hooks);
    const reader=stream.readable.getReader();
    connections.push({stream,reader});
    pending.push(stream.submit({text:'x'.repeat(1500)},async()=>hold));
  }
  try{
    let called=0;
    await assert.rejects(connections[0].stream.submit({text:'x'.repeat(5000)},async()=>{called++;}),/capacity/);
    assert.equal(called,0); assert.ok(connections[0].stream.stats().global<12000);
  }finally{unblock();await Promise.all(pending);for(const c of connections)await c.reader.cancel();}
  assert.equal(connections[0].stream.stats().global,0);
});
test('a burst of excess RPCs is refused with exact identities before the terminal reply',async()=>{
  const input=new PassThrough(),output=new PassThrough(),seen=[];
  output.on('data',b=>seen.push(JSON.parse(b)));
  const stream=acpStream(input,output,base,hooks);
  const reader=stream.readable.getReader(),writer=stream.writable.getWriter();
  await writer.write({jsonrpc:'2.0',id:888,method:'session/prompt',params:{}});
  const all=Array.from({length:202},(_,id)=>({id,method:'unknown',params:{}}));
  input.write(wire(...all,{id:888,result:{stopReason:'end_turn'}}));
  assert.equal((await reader.read()).value.id,0);
  assert.equal((await reader.read()).value.id,1);
  assert.equal((await reader.read()).value.id,888);
  assert.deepEqual(seen.slice(1).map(x=>x.id),all.slice(2).map(x=>x.id));
  const s=stream.stats();
  assert.equal(s.peakPending,2);
  assert.ok(s.peakWrites<=3 && s.peakWrite<=base.maxWriteBytes && s.peakBytes<=base.maxPendingBytes);
  await reader.cancel();
  assert.equal(stream.stats().global,0);
});
