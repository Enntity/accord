// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {serialDriver} from '../src/bounded-probe.mjs';
import {createTelemetry} from '../src/telemetry.mjs';
import {createCollectors} from '../src/telemetry-collectors.mjs';
import {createWorkloads} from '../src/workloads.mjs';
import {parseCounters} from '../src/windows-gpu.mjs';

const system={cpus:()=>[{model:'cpu',times:{idle:1,user:2}}],totalmem:()=>10000,freemem:()=>1000,loadavg:()=>[],uptime:()=>10,hostname:()=>'test',release:()=>'fixture'};
const files={readFile:async()=>'',readdir:async()=>[],statfs:async()=>({bsize:1,blocks:2,bavail:1,bfree:1})};
const fixture={platform:'linux',system,files,gpuTimeoutMs:15};
const row={id:'luid_0x00000000_0x0084a8ca_phys_0',name:'NVIDIA test',busy:23,used:2**31,total:2**33};
test('blocked GPU and workload probes do not suppress CPU, memory or subsequent recovery',async()=>{
  let gpuCalls=0,workCalls=0;
  const gpu=Promise.withResolvers(),work=Promise.withResolvers();
  const collectors=createCollectors({...fixture,windows:null,run:async()=>{
    if(++gpuCalls===1)return gpu.promise;
    return {stdout:'0, GPU, 12, 15, 20, 30, 40, P0, 100, 200'};
  }});
  const svc=createTelemetry({collectors,liveTtlMs:0,timeoutMs:60,workloads:()=>++workCalls===1?work.promise:{gpu:'available'}});
  for(let i=0;i<3;i++){
    const sample=await svc.telemetry();
    assert.equal(sample.stale,false);
    assert.equal(sample.host.cpu.logicalCpus,1);
    assert.equal(sample.host.memory.totalBytes,10000);
    assert.equal(sample.host.gpu,null);
    assert.equal(sample.workloads.reason,'collector-timeout');
  }
  assert.equal(gpuCalls,1);assert.equal(workCalls,1);
  gpu.resolve({stdout:''});work.reject(Error('late'));
  await new Promise(resolve=>setImmediate(resolve));
  const fresh=await svc.telemetry();
  assert.equal(fresh.host.gpu.utilization,12);assert.equal(fresh.workloads.gpu,'available');
});
test('hung compute process query preserves Docker and does not spawn more queries',async()=>{
  let calls=0;
  const w=createWorkloads({platform:'linux',processTimeoutMs:10,cacheMs:0,run:async cmd=>{
    if(cmd==='docker')return {stdout:''};
    calls++;return new Promise(()=>{});
  }});
  for(let i=0;i<3;i++){
    const sample=await w.read();
    assert.equal(sample.docker,'available');assert.equal(sample.gpu,'unavailable');
  }
  assert.equal(calls,1);
});
test('a slow container scan never hides reported runtimes, and its result serves the next read',async()=>{
  const docker=Promise.withResolvers();let scans=0;
  const w=createWorkloads({platform:'linux',sampleTimeoutMs:10,run:async cmd=>{
    if(cmd!=='docker')return {stdout:''};
    scans++;return docker.promise;
  }});
  w.report({role:'admin'},{source:'manager',ttlMs:60000,items:[{id:'model',state:'suspended'}]});
  const svc=createTelemetry({collectors:createCollectors({...fixture,windows:null,run:async()=>({stdout:''})}),timeoutMs:60,workloads:()=>w.read()});
  for(let i=0;i<2;i++){
    const {workloads}=await svc.telemetry();
    assert.equal(workloads.docker,'unavailable');assert.equal(workloads.reason,'collector-timeout');
    assert.equal(workloads.reports[0].items[0].id,'model');
  }
  assert.equal(scans,1);
  docker.resolve({stdout:''});await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await svc.telemetry()).workloads.docker,'available');assert.equal(scans,1);
});
test('NVIDIA is primary, Windows covers failures, and the next healthy poll switches back',async()=>{
  let state='ok',calls=0;
  const windows=async()=>{calls++;return parseCounters(JSON.stringify(row));};
  const run=async(cmd,args)=>{
    if(cmd==='docker'||args[0].startsWith('--query-compute'))return {stdout:''};
    if(args[0].includes('uuid'))return {stdout:'0,uuid,GPU,98304,12.1,621.47,bus'};
    if(state==='failed')throw Error('offline');
    if(state==='partial')return {stdout:'0,GPU,N/A,20,100,41,7,P0,2200,9000'};
    return {stdout:'0,GPU,0,20,100,41,7,P0,2200,9000'};
  };
  const c=createCollectors({...fixture,windows,run});
  assert.equal((await c.snapshot()).gpu.powerDrawW,7);
  assert.equal((await c.metadata()).devices[0].driverVersion,'621.47');
  assert.equal(calls,0);
  for(state of ['failed','partial']){
    const {gpu,collectors}=await c.snapshot();
    assert.equal(gpu.backend,'windows-pdh');assert.equal(gpu.memoryUsedMb,2048);
    assert.equal(gpu.memoryTotalMb,8192);assert.equal(gpu.utilization,23);
    assert.equal(collectors[2].fallbackFor,'nvidia-smi');
  }
  state='ok';
  assert.equal((await c.snapshot()).gpu.backend,'nvidia-smi');
  assert.equal(calls,2);
  const w=await createWorkloads({platform:'linux',run}).read();
  assert.equal(w.gpu,'available');assert.equal(w.docker,'available');
  state='partial';
  const failed=createCollectors({...fixture,run,windows:async()=>{throw Error('offline');}});
  assert.equal((await failed.snapshot()).gpu.temperatureC,41);
  assert.equal(parseCounters(JSON.stringify({...row,busy:null}))[0].utilization,null);
  assert.deepEqual(parseCounters(JSON.stringify({...row,used:-1})),[]);
});
test('a stuck primary has one outstanding probe across Windows fallbacks',async()=>{
  let n=0;
  const c=createCollectors({...fixture,gpuTimeoutMs:100,run:()=>{n++;return new Promise(()=>{});},windows:async()=>parseCounters(JSON.stringify(row))});
  for(let i=0;i<3;i++){
    const s=await c.snapshot();
    assert.equal(s.gpu.backend,'windows-pdh');assert.equal(s.collectors[2].reason,'timeout');
  }
  assert.equal(n,1);
});
test('shared driver does not launch overdue probes after an earlier hang',async()=>{
  const schedule=serialDriver(),gate=Promise.withResolvers(),order=[];
  const first=schedule(async()=>{order.push(1);await gate.promise;},500);
  const expired=schedule(()=>order.push(2),5);
  const third=schedule(()=>order.push(3),500);
  await new Promise(resolve=>setTimeout(resolve,15));
  assert.deepEqual(order,[1]);
  gate.resolve();await first;await assert.rejects(expired,/driver busy/);await third;
  assert.deepEqual(order,[1,3]);
});
test('slow primary wins without calling fallback and a double timeout stays bounded',async()=>{
  let calls=0;
  const c=createCollectors({...fixture,gpuTimeoutMs:800,windows:async()=>{calls++;return [];},run:async()=>{
    await new Promise(resolve=>setTimeout(resolve,280));
    return {stdout:'0,GPU,0,20,100,41,7,P0,2200,9000'};
  }});
  assert.equal((await c.snapshot()).gpu.backend,'nvidia-smi');
  assert.equal(calls,0);
  const stuck=()=>new Promise(()=>{});
  const slow=createCollectors({...fixture,gpuTimeoutMs:60,run:stuck,windows:stuck});
  const service=createTelemetry({collectors:slow,timeoutMs:150});
  const sample=await service.telemetry();
  assert.equal(sample.stale,false);assert.equal(sample.host.gpu,null);
});
test('standby counters overlap a slow driver but only replace a failed reading',async()=>{
  let calls=0;
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const windows=async()=>{calls++;await delay(140);return parseCounters(JSON.stringify(row));};
  const c=createCollectors({...fixture,gpuTimeoutMs:400,windows,run:()=>new Promise(()=>{})});
  assert.equal((await c.snapshot()).gpu.backend,'windows-pdh');
  assert.equal(calls,1);
  const slow=createCollectors({...fixture,gpuTimeoutMs:400,windows:async()=>parseCounters(JSON.stringify(row)),run:async()=>{
    await delay(250);return {stdout:'0,GPU,5,20,100,41,7,P0,2200,9000'};
  }});
  assert.equal((await slow.snapshot()).gpu.backend,'nvidia-smi');
});
