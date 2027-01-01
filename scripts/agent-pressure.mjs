// Opt-in local soak. Four independent SDK clients with no credentials, files or models.
// node --expose-gc scripts/agent-pressure.mjs [MiB per connection] [rounds]
import assert from 'node:assert/strict';
import os from 'node:os';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { PassThrough, Writable } from 'node:stream';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import * as acp from '@agentclientprotocol/sdk';
import { acpStream } from '../plugins/agent/dist/acp-stream.js';
import { SessionObserver } from '../plugins/agent/dist/session-observation.js';

const streams = 4, MiB = 1024**2, rounds=Number(process.argv[3] ?? 3);
const sizes = process.argv[2] ? [Number(process.argv[2])] : [512,1024];
const memory = () => {
  const {rss,heapUsed,external,arrayBuffers} = process.memoryUsage();
  return {rss,heapUsed,external,arrayBuffers};
};
const settle = async () => {
  for(let i=0;i<4;i++){await tick(); global.gc?.();}
  return memory();
};
const limits={maxLineBytes:4*MiB,connectTimeoutMs:5000,stopGraceMs:300};
const record = text => Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{
  sessionId:'s',update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text}}}})+'\n');
const unit=256*1024, frame=record('t'.repeat(unit-record('').length));
const slab=frame.subarray(0,65536);
assert.equal(frame.length,unit);
async function run(size){
  let count=0, clones=0, serialized=0;
  const observer=new SessionObserver(value=>{clones++;serialized+=JSON.stringify(value).length;});
  observer.attached('s');
  const input=new PassThrough({highWaterMark:slab.length});
  const output=new Writable({write(_data,_encoding,next){next();}});
  const stream=acpStream(input,output,limits,{count(){},omitted(){assert.fail('lost notification');},failure:assert.fail});
  const peer=acp.client({name:'soak'}).onNotification(acp.methods.client.session.update,({params})=>{
    observer.update(params,'live');count++;
  }).connect(stream);
  const n=size*MiB/unit;
  for(let i=0;i<n;i++){
    for(let offset=0;offset<frame.length;offset+=slab.length){
      if(!input.write(frame.subarray(offset,offset+slab.length))) await once(input,'drain');
    }
    if(i%16===0) await tick();
  }
  const done=new Promise(r=>peer.signal.addEventListener('abort',r,{once:true}));
  input.end();await done; observer.disconnected();
  assert.equal(count,n);
  const stats=stream.stats();
  assert.equal(stats.received,size*MiB);
  assert.equal(stats.inbound+stats.outbound+stats.writes+stats.queued+stats.timers+stats.bytes,0);
  output.destroy();
  return {count,clones,serialized,...stats};
}
async function cancellation(){
  const input=new PassThrough(), output=new Writable({write(){}});
  const stream=acpStream(input,output,limits,{count(){},omitted(){},failure:assert.fail});
  const reader=stream.readable.getReader(),writer=stream.writable.getWriter();
  const pending=writer.write({jsonrpc:'2.0',id:1,method:'session/prompt',params:{}}).catch(()=>{});
  await tick();
  const start=performance.now();
  await reader.cancel();await pending;
  const elapsed=performance.now()-start;
  assert.equal(stream.stats().global,0);
  output.destroy();return elapsed;
}
console.log(JSON.stringify({machine:os.cpus()[0].model,platform:process.platform,node:process.version,unit,streams,sizes,rounds}));
await Promise.all(Array.from({length:streams},()=>run(8)));
console.log(JSON.stringify({baseline:await settle()}));
for(const size of sizes) for(let round=1;round<=rounds;round++){
  const h=monitorEventLoopDelay({resolution:10}); h.enable();
  const start=performance.now(),peak=memory();
  const timer=setInterval(()=>{for(const [k,v] of Object.entries(memory())) peak[k]=Math.max(peak[k],v);},50);
  let results;
  try{results=await Promise.all(Array.from({length:streams},()=>run(size)));}
  finally{clearInterval(timer);h.disable();}
  const cancelMs=await cancellation();
  const idle=await settle();
  console.log(JSON.stringify({size,round,ms:Math.round(performance.now()-start),delayP99Ms:h.percentile(99)/1e6,delayMaxMs:h.max/1e6,cancelMs,peak,idle,first:results[0]}));
}
