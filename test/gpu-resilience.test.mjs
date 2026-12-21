// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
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
  const w=createWorkloads({platform:'linux',windows:false,processTimeoutMs:10,cacheMs:0,run:async cmd=>{
    if(cmd==='docker')return {stdout:''};
    calls++;return new Promise(()=>{});
  }});
  for(let i=0;i<3;i++){
    const sample=await w.read();
    assert.equal(sample.docker,'available');assert.equal(sample.gpu,'unavailable');
  }
  assert.equal(calls,1);
});
test('Windows counter mode uses dedicated bytes, handles missing values and never falls back to NVML',async()=>{
  let calls=0;
  const run=async cmd=>{if(cmd==='nvidia-smi')calls++;return {stdout:''};};
  const windows=async()=>parseCounters(JSON.stringify(row));
  const c=createCollectors({...fixture,windows,run});
  const {gpu}=await c.snapshot();
  assert.equal(gpu.memoryUsedMb,2048);assert.equal(gpu.memoryTotalMb,8192);
  assert.equal(gpu.utilization,23);assert.equal(gpu.backend,'windows-pdh');
  assert.equal((await c.metadata()).devices[0].name,row.name);
  const w=await createWorkloads({platform:'linux',windows:true,run}).read();
  assert.equal(w.gpu,'unavailable');assert.equal(w.docker,'available');
  const failed=createCollectors({...fixture,run,windows:async()=>{throw Error('offline');}});
  assert.equal((await failed.snapshot()).gpu,null);
  assert.equal(calls,0);
  assert.equal(parseCounters(JSON.stringify({...row,busy:null}))[0].utilization,null);
  assert.deepEqual(parseCounters(JSON.stringify({...row,used:-1})),[]);
});
