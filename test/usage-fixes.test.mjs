// SPDX-License-Identifier: MIT
// Regressions for failures seen in real use: retry storms, holds lost by the
// conversation that owned them, windows that ended mid-job, and unread mail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { SessionAwareness } from '../src/session-awareness.mjs';
import { Collaboration } from '../src/collaboration.mjs';
import { Overseer } from '../src/overseer.mjs';
import { AccordClient } from '../src/client.mjs';
import { createHttp, listen } from '../src/common.mjs';
import { harness, eventually, link } from './helpers.mjs';

const minute=60000,DAY=86400000;
let serial=0;
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'accord-usage-')),file=join(dir,'coordinator.sqlite');
  let now=200*DAY;
  const s=new Store(file,{now:()=>now,leaderMs:30*DAY});s.takeLeadership();
  s.provision('admin','admin','admin');s.provisionCredential('enroller','enroller','enroll');
  const admin={id:'admin',role:'admin'},v=new SessionAwareness(s),c=new Collaboration(s,file),o=new Overseer(s,v,c);
  t.after(()=>{c.close();s.close();rmSync(dir,{recursive:true,force:true});});
  const f={s,v,c,o,admin,now:()=>now,advance:ms=>{now+=ms;},
    enroll:(label='Agent')=>({id:s.openSession({id:'enroller'},{key:`e${++serial}`,label,harness:'mcp'},()=>`secret-${serial}`).sessionId,role:'worker'}),
    report:(actor,body={})=>v.report(actor,{key:String(++serial),title:'Work',state:'working',...body}),
    bind:(source,externalId,actor)=>v.bind(admin,{key:`b${++serial}`,source,externalId,actor:actor.id}),
    reserve:(actor,body={})=>{const r=c.reserve(actor,{key:`r${++serial}`,resource:'artifact',durationMs:90*minute,...body});c.schedule();return c.reservation(actor,r.id);},
    hold:(actor,body)=>{const r=f.reserve(actor,body);s.activated(r.claimId);return c.reservation(actor,r.id);},
    events:kind=>s.db.prepare('SELECT data FROM events WHERE kind=? ORDER BY seq').all(kind).map(e=>JSON.parse(e.data)),
    unread:actor=>c.inbox(actor).messages};
  return f;
}
const quietPing=f=>{f.o.quiet();f.advance(10000);f.o.quiet();f.o.dispatch();};
const outbox=f=>f.s.db.prepare('SELECT count(*) n FROM message_outbox').get().n;

// 1. Lifecycle notices to a host that cannot take them.
async function peerStub(t,f,reply){
  let calls=0;const {linkProof}=await import('../src/collaboration.mjs');const inbound='in-token',outbound='out-token',authority='old-host';
  const {hash}=await import('../src/common.mjs');
  const server=createHttp(async(req,res,url)=>{
    if(url.pathname==='/.well-known/accord')return {authority,proof:linkProof(hash(outbound),authority,url.searchParams.get('nonce'))};
    calls++;return reply(calls);
  });
  const address=await listen(server);t.after(()=>new Promise(r=>server.close(r)));
  f.c.addLink(f.admin,{key:'link',authority,url:address,inbound,outbound});
  return {authority,calls:()=>calls};
}
const refuse=(code,message,status)=>{throw Object.assign(Error(message),{code,status});};

test('a host too old for lifecycle notices is asked hourly, and gets them in order once upgraded',async t=>{
  const f=fixture(t);let old=true;const seen=[];
  const peer=await peerStub(t,f,()=>old?refuse('FORBIDDEN','Operation cannot be forwarded',403):(seen.push(1),{authority:'old-host',value:{applied:false}}));
  for(let i=0;i<3;i++)f.v.retire(f.admin,{key:`x${i}`,session:f.enroll().id,reason:'operator'});
  for(let i=0;i<20;i++){await f.c.flush();f.advance(1000);}
  assert.equal(peer.calls(),1,'the first refusal pauses the whole destination');
  assert.equal(f.s.db.prepare('SELECT max(attempts) n FROM lifecycle_outbox').get().n,1,'one try counts once');
  old=false;f.advance(3600000);await f.c.flush();
  assert.equal(seen.length,3);
  assert.equal(f.s.db.prepare("SELECT count(*) n FROM lifecycle_outbox WHERE state='delivered'").get().n,3);
});

test('mail to an unreachable host backs off instead of retrying every second',async t=>{
  const f=fixture(t),a=f.enroll();let down=true;
  const peer=await peerStub(t,f,()=>down?refuse('INTERNAL','down',500):{authority:'old-host',value:{}});
  f.c.send(a,{key:'m',to:'old-host/someone',text:'hello'});
  for(let i=0;i<120;i++){await f.c.flush();f.advance(1000);}
  assert.ok(peer.calls()<=10,`${peer.calls()} tries in two minutes`);
  down=false;f.advance(30000);await f.c.flush();
  assert.equal(f.s.db.prepare('SELECT state FROM message_outbox').get().state,'delivered');
});

// 2. The same conversation under a new Accord identity.
test('a conversation that reconnects under a new identity keeps its holds and queue place',t=>{
  const f=fixture(t),old=f.enroll('Old'),next=f.enroll('New'),other=f.enroll('Other');
  f.bind('codex','thread-1',old);
  f.s.registerResource(f.admin,{key:'g'},{id:'gpu',instance:'i',plugin:'cooperative',asset:'x:gpu',enforcement:'agreement'});
  const held=f.hold(old),blocker=f.hold(other,{resource:'gpu'}),queued=f.reserve(old,{resource:'gpu'});
  assert.equal(queued.state,'queued');
  f.bind('codex','thread-1',next);
  const view=f.c.reservation(next,held.id);
  assert.equal(view.state,'running');assert.equal(view.claimId,held.claimId);assert.equal(view.generation,held.generation);assert.equal(view.orphaned,undefined);
  assert.throws(()=>f.c.reservation(old,held.id),{code:'NOT_OWNER'},'one owner at a time');
  f.c.release(other,blocker.id,{key:'done'});f.s.released(blocker.claimId);f.c.schedule();
  assert.equal(f.c.reservation(next,queued.id).state,'preparing','the queued request moved too');
  assert.equal(f.events('reservation.transferred').length,2);assert.equal(f.events('reservation.orphaned').length,0);
  assert.equal(f.c.release(next,held.id,{key:'rel'}).state,'releasing');
});

test('a reconnect inside the orphan grace reclaims the hold, but a closed session passes nothing on',t=>{
  const f=fixture(t),old=f.enroll(),next=f.enroll(),last=f.enroll();
  f.bind('claude','c-1',old);const held=f.hold(old);
  f.v.retire(f.admin,{key:'gone',session:old.id,reason:'process-exited'});
  assert.ok(f.c.reservation(old,held.id).orphaned);
  f.bind('claude','c-1',next);
  assert.equal(f.c.reservation(next,held.id).orphaned,undefined);
  f.s.endSession(next,next.id,{key:'close'});
  f.bind('claude','c-1',last);
  assert.throws(()=>f.c.reservation(last,held.id),{code:'NOT_OWNER'});
  assert.equal(f.s.claim(held.claimId).state,'revoking','a fenced generation never comes back');
});

test('a different agent in the same tile inherits no hold',t=>{
  const f=fixture(t),old=f.enroll(),next=f.enroll();
  f.bind('tessera','tile-1',old);const held=f.hold(old);f.bind('tessera','tile-1',next);
  assert.equal(f.c.reservation(old,held.id).orphaned.reason,'superseded');
  assert.throws(()=>f.c.reservation(next,held.id),{code:'NOT_OWNER'});
});

// 3. Windows that end mid-job.
test('an ended window nobody waits for stays through a short grace and can still be extended',t=>{
  const f=fixture(t),a=f.enroll(),r=f.hold(a);
  f.advance(90*minute);f.s.sweep();
  const late=f.c.reservation(a,r.id);
  assert.equal(late.state,'running');assert.equal(late.graceUntil,r.deadline+15*minute);
  assert.ok(f.s.nextDeadline()>f.now(),'the grace never becomes a busy loop');
  assert.throws(()=>f.s.owned(a,r.claimId,true),{code:'STALE_CLAIM'},'no new work starts in the grace');
  f.s.renew(a,r.claimId,{key:'more',durationMs:30*minute});
  assert.equal(f.c.reservation(a,r.id).deadline,f.now()+30*minute);assert.equal(f.c.reservation(a,r.id).generation,r.generation);
  f.advance(45*minute);f.s.sweep();
  assert.equal(f.s.claim(r.claimId).state,'revoking','the grace itself is bounded');
});

test('a waiter ends the grace at once, and the ownership limit still binds',t=>{
  const f=fixture(t),a=f.enroll(),b=f.enroll(),r=f.hold(a);
  f.advance(91*minute);f.s.sweep();assert.equal(f.s.claim(r.claimId).state,'running');
  f.reserve(b);
  assert.throws(()=>f.s.renew(a,r.claimId,{key:'late',durationMs:minute}),{code:'STALE_CLAIM'});
  f.s.sweep();assert.equal(f.s.claim(r.claimId).state,'revoking');
  f.s.registerResource(f.admin,{key:'g'},{id:'capped',instance:'i',plugin:'cooperative',asset:'x:c',enforcement:'agreement',maxOwnershipMs:minute});
  const capped=f.hold(a,{resource:'capped',durationMs:minute});
  f.advance(minute);f.s.sweep();assert.equal(f.s.claim(capped.claimId).state,'revoking');
});

test('heartbeat leases and orphaned windows get no grace',t=>{
  const f=fixture(t),a=f.enroll(),lease=f.hold(a,{durationMs:undefined,leaseMs:minute});
  f.advance(minute);f.s.sweep();assert.equal(f.s.claim(lease.claimId).state,'revoking');f.s.released(lease.claimId);
  const w=f.hold(a,{durationMs:5*minute});f.v.retire(f.admin,{key:'end',session:a.id,reason:'operator'});
  f.advance(5*minute);f.s.sweep();assert.equal(f.s.claim(w.claimId).state,'revoking');
});

// 4. Replies to a check-in.
test('a reply to the overseer counts as progress, closes the check-in and is marked read',async t=>{
  const f=fixture(t),a=f.enroll();f.c.announce(a,{key:'a',label:'A',activity:'x'});f.report(a);
  f.advance(31*minute);quietPing(f);await f.c.flush();
  assert.equal(f.unread(a).length,1);
  f.c.send(a,{key:'reply',to:f.c.address(f.o.actor),text:'Still building, 20 minutes left'});await f.c.flush();
  f.o.receive();f.o.quiet();f.o.withdraw();
  assert.equal(f.o.incidents().incidents[0].state,'resolved');
  assert.equal(f.unread(f.o.actor).length,0);assert.equal(f.unread(a).length,0);
  assert.equal(f.v.row(a.id).state,'working');
  assert.deepEqual(f.events('overseer.replied').map(e=>e.session),[a.id]);
});

test('a reply also covers the native conversation the check-in was about, and an old reply is not new progress',async t=>{
  const f=fixture(t),a=f.enroll();f.c.announce(a,{key:'a',label:'A',activity:'x'});f.report(a);f.bind('claude','c-9',a);
  const native=f.v.report(f.admin,{key:'n',source:'claude',externalId:'c-9',title:'Native',state:'working'});
  const at=new Date(f.now()+31*minute);
  f.advance(31*minute);
  f.c.send(a,{key:'reply',to:f.c.address(f.o.actor),text:'progress'});await f.c.flush();
  f.c.messages.db.prepare('UPDATE messages SET created_at=?').run(at.toISOString());
  f.advance(3*DAY);f.o.receive();
  assert.equal(f.v.row(native.id).progress_at,at.getTime());
});

// Service log.
test('the macOS service keeps its output, and an install without a log is still recognised as ours',async t=>{
  const {servicePlan,installService}=await import('../src/service.mjs'),{mkdirSync,writeFileSync}=await import('node:fs'),{dirname}=await import('node:path');
  const home=mkdtempSync(join(tmpdir(),'accord-log-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const data=join(home,'data & more'),plan=servicePlan({platform:'darwin',data,home});
  assert.equal(plan.content.match(/<key>Standard(Out|Error)Path<\/key><string>[^<]*data &amp; more[\\/]service\.log<\/string>/g).length,2);
  mkdirSync(dirname(plan.path),{recursive:true});
  writeFileSync(plan.path,servicePlan({platform:'darwin',data,home,node:'/old/node',cli:'/old/src/cli.mjs',log:false}).content);
  assert.equal(installService({platform:'darwin',data,home}).replaced,true);
});

test('a service log past its limit keeps one older copy',async t=>{
  const {trimLog}=await import('../src/service.mjs'),{writeFileSync,readFileSync,existsSync}=await import('node:fs');
  const dir=mkdtempSync(join(tmpdir(),'accord-trim-')),log=join(dir,'service.log');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  trimLog(dir);assert.equal(existsSync(log),false);
  writeFileSync(log,'small');trimLog(dir,10);assert.equal(readFileSync(log,'utf8'),'small');
  writeFileSync(log,'x'.repeat(11));trimLog(dir,10);
  assert.equal(readFileSync(log,'utf8'),'');assert.equal(readFileSync(log+'.1','utf8').length,11);
});

// 2, 3, 5, 7. Two linked hosts.
test('a linked reservation is found by id alone, follows its conversation, warns in replies and shows at join',{timeout:60000},async t=>{
  const a=await harness(),b=await harness();t.after(async()=>{await a.close();await b.close();});
  const {aa,bb}=await link(a,b),admin=a.client('admin');
  const enroll=label=>AccordClient.enroll(a.url,a.credential('bootstrap'),{authority:aa,label});
  await b.client('admin').registerResource({schema:1,id:'coop',asset:'host:b:coop',plugin:'cooperative'});
  const old=await enroll('Old'),next=await enroll('New'),bind=(client,key)=>admin.collaborate('session-bind',{key,source:'codex',externalId:'thread-x',actor:client.session.sessionId});
  await bind(old,'1');
  const r=await old.reserve(`${bb}/coop`,{durationMs:minute});
  const held=await eventually(async()=>{const v=await old.reservation(r.id);return v.state==='running'&&v;});
  assert.equal(held.authority,bb,'no host was named');
  assert.equal((await old.reservation(r.id,aa)).id,r.id,'a wrong host is corrected');
  const reply=await old.collaborate('heartbeat');
  assert.deepEqual(reply.holdsEnding.map(h=>[h.id,h.resource]),[[r.id,`${bb}/coop`]]);
  await bind(next,'2');
  const moved=await eventually(()=>next.reservation(r.id));
  assert.equal(moved.claimId,held.claimId);assert.equal(moved.generation,held.generation);assert.equal(moved.orphaned,undefined);
  await assert.rejects(old.reservation(r.id),{code:'NOT_OWNER'});
  const join=await next.bootstrap();
  assert.deepEqual(join.holds.map(h=>h.id),[r.id]);
  assert.equal(join.host.resources[0].id,`${bb}/coop`,'held resources on every host come first');
  assert.equal(join.host.resources[0].holder.label,'New');
  await next.extend(r.id,{durationMs:60*minute});
  assert.equal((await next.collaborate('heartbeat')).holdsEnding,undefined);
  await next.release(r.id);
  await assert.rejects(next.reservation(randomUUID()),e=>e.code==='NOT_FOUND'&&/host/.test(e.message));
  await assert.rejects(next.reserve('coop'),e=>e.code==='RESOURCE_UNKNOWN'&&/full/.test(e.message));
});

test('a linked host that predates inheritance still orphans the hold',t=>{
  const f=fixture(t),peer={authority:'peer'};
  const old=f.c.remoteActor(peer,'s-old',{label:'Old'}),r=f.hold(old);
  f.c.lifecycleNotice(peer,{session:'s-old',event:'retired',reason:'superseded',successor:'s-new',at:1});
  assert.equal(f.c.reservation(old,r.id).orphaned.reason,'superseded');
});

test('only the linked host’s own sessions can receive a transferred hold',t=>{
  const f=fixture(t),peer={authority:'peer'},local=f.enroll();
  const old=f.c.remoteActor(peer,'s-old',{label:'Old'}),r=f.hold(old);
  f.c.lifecycleNotice(peer,{session:'s-old',event:'retired',reason:'superseded',successor:local.id,inherits:true,label:'New',at:1});
  assert.throws(()=>f.c.reservation(local,r.id),{code:'NOT_OWNER'});
  const heir=f.c.remoteActor(peer,local.id);
  assert.equal(f.c.reservation(heir,r.id).claimId,r.claimId);
  assert.equal(f.c.lifecycleNotice({authority:'stranger'},{session:'s-old',event:'retired',reason:'superseded',successor:'x',inherits:true}).applied,false);
});

// 6. Presence says nothing about progress.
test('an agent that stopped making progress is shown as quiet with its age, after those still working',async t=>{
  const {find}=await import('../src/compact.mjs'),f=fixture(t),a=f.enroll('Stale'),b=f.enroll('Busy');
  for(const x of [a,b]){f.c.announce(x,{key:'a',label:x===a?'Stale':'Busy',activity:'x'});f.report(x,{title:x===a?'Stale':'Busy'});}
  f.bind('claude','c-b',b);f.advance(5*3600000);f.v.heartbeat(a);f.v.heartbeat(b);
  f.v.report(f.admin,{key:'n',source:'claude',externalId:'c-b',title:'Native',state:'working'});
  const rows=f.c.directory().filter(p=>p.kind==='participant'&&['Stale','Busy'].includes(p.label)),by=l=>rows.find(p=>p.label===l);
  assert.equal(by('Stale').progressAt,f.now()-5*3600000);assert.equal(by('Busy').progressAt,f.now(),'the bound conversation counts');
  const real=Date.now()-f.now(),view=find({participants:rows.map(p=>({...p,progressAt:p.progressAt+real}))});
  assert.deepEqual(view.participants.map(p=>[p.label,p.state,p.progress]),[['Busy',undefined,undefined],['Stale','quiet','5h ago']]);
  assert.deepEqual(find(view).participants,view.participants);
});

// 8. Mail to a session that ended.
test('a sender is told once when a recipient ends without reading, unless someone took the mailbox over',async t=>{
  const f=fixture(t),a=f.enroll('Sender'),gone=f.enroll('Gone'),old=f.enroll('Old'),next=f.enroll('Next');
  f.bind('codex','t',old);
  for(const [i,to] of [gone,gone,old].entries())f.c.send(a,{key:`m${i}`,to:f.c.address(to),text:'question'});
  await f.c.flush();
  f.v.retire(f.admin,{key:'x',session:gone.id,reason:'process-exited'});f.bind('codex','t',next);
  f.c.reportUnread(f.o.actor);assert.equal(outbox(f),3,'a restart within the grace may still read it');
  f.advance(16*minute);f.c.reportUnread(f.o.actor);f.c.reportUnread(f.o.actor);await f.c.flush();
  const told=f.unread(a);assert.equal(told.length,1);assert.match(told[0].text,/"Gone" ended without reading 2 messages/);
});

// 9. Check-ins.
test('one check-in per quiet spell, and at most one in four hours for the same session',t=>{
  const f=fixture(t),a=f.enroll();f.c.announce(a,{key:'a',label:'A',activity:'x'});f.report(a);
  f.advance(20*minute);quietPing(f);assert.equal(outbox(f),0);
  f.advance(11*minute);quietPing(f);assert.equal(outbox(f),1);
  f.advance(5*3600000);quietPing(f);assert.equal(outbox(f),1,'silence is not asked about twice');
  f.report(a,{detail:'moved'});f.o.quiet();f.advance(31*minute);quietPing(f);assert.equal(outbox(f),2);
  f.report(a,{detail:'again'});f.o.quiet();f.advance(31*minute);quietPing(f);assert.equal(outbox(f),2);
});

test('nobody is asked while a job or hold explains the silence, or when no agent would read it',t=>{
  const f=fixture(t),holder=f.enroll(),worker=f.enroll(),both=f.enroll();
  for(const x of [holder,worker,both]){f.c.announce(x,{key:'a',label:'A',activity:'x'});f.report(x);}
  f.hold(holder);f.v.job(worker,{key:'j',title:'Training',state:'working'});
  f.bind('claude','c-1',both);f.bind('tessera','tile-1',both);f.report(both,{state:'done'});
  f.v.lifecycleConfig=()=>({scannedSources:['claude']});
  const observe=(source,externalId)=>f.v.report(f.admin,{key:source+externalId,source,externalId,title:'N',state:'working'});
  observe('claude','c-1');observe('claude','nobody');observe('tessera','tile-1');
  f.advance(31*minute);quietPing(f);
  assert.deepEqual(f.s.db.prepare('SELECT envelope FROM message_outbox').all().map(r=>JSON.parse(r.envelope).to.split('/')[1]),
    [f.s.db.prepare("SELECT id FROM session_views WHERE external_id='c-1'").get().id],'one agent, one check-in');
});

test('an untouched old check-in rule is upgraded and an edited one is kept',t=>{
  const f=fixture(t),config=()=>JSON.parse(f.s.db.prepare("SELECT config FROM overseer_rules WHERE id='quiet-work'").get().config);
  const set=c=>{f.s.db.prepare("UPDATE overseer_rules SET config=? WHERE id='quiet-work'").run(JSON.stringify(c));new Overseer(f.s,f.v,f.c);};
  set({kind:'quiet-session',quietMs:900000,cooldownMs:900000,maxPings:3});assert.equal(config().maxPings,1);
  set({kind:'quiet-session',quietMs:900000,cooldownMs:900000,maxPings:2});assert.equal(config().maxPings,2);
});

// 10. Search results.
test('find returns the resources a query names and only counts the rest',async()=>{
  const {find}=await import('../src/compact.mjs');
  const r=(id,extra={})=>({id:`h/${id}`,localId:id,plugin:'cooperative',state:'unclaimed',enforcement:'cooperative agreement only',...extra});
  const list=[r('gpu-one'),r('release',{state:'held',holder:{label:'Training run',address:'h/x',state:'running'}}),r('docs')];
  const once=find({participants:[],hosts:[{authority:'h',status:'observed',resources:list}]},'training gpu');
  assert.deepEqual(once.resources.map(x=>x.id),['h/gpu-one','h/release']);assert.equal(once.otherResources,1);
  assert.ok(!JSON.stringify(once).includes('agreement'));
  assert.deepEqual(find(once,'training gpu'),once);
  assert.equal(find({participants:[],hosts:[{authority:'h',status:'observed',resources:list}]}).resources.length,3);
});

// 11. Reservation length.
test('past holds suggest a length and a likely free time',t=>{
  const f=fixture(t),a=f.enroll(),b=f.enroll();
  assert.equal(f.s.typicalHold('artifact'),null);
  for(let i=0;i<6;i++){const r=f.hold(a);f.advance(8*minute);f.c.release(a,r.id,{key:`d${i}`});f.s.released(r.claimId);}
  assert.equal(f.s.typicalHold('artifact'),8*minute);
  assert.match(f.c.advice('artifact',90*minute),/usually last about 8 min/);
  assert.equal(f.c.advice('artifact',15*minute),undefined);
  const r=f.hold(a),q=f.reserve(b);
  assert.equal(q.likelyFreeAt,f.now()+8*minute);assert.equal(q.freeBy,r.deadline);
  f.advance(20*minute);assert.equal(f.c.reservation(b,q.id).likelyFreeAt,undefined,'an overdue guess is no guess');
});

// 12. Polling.
test('an empty inbox tells a session with a live wake hook that it need not poll',{timeout:20000},async t=>{
  const h=await harness();t.after(()=>h.close());const admin=h.client('admin'),authority=(await admin.host()).authority;
  const a=await AccordClient.enroll(h.url,h.credential('bootstrap'),{authority,label:'A'});
  assert.equal((await a.inbox()).next,undefined);
  await admin.collaborate('session-bind',{key:'b',source:'claude',externalId:'c-1',actor:a.session.sessionId});
  await admin.collaborate('context-wait',{source:'claude',externalId:'c-1',waiter:'1',waitMs:0});
  assert.match((await a.inbox()).next,/wakes this session/);
});

// 13. History.
test('observations log state changes only, and old ones are trimmed in batches',t=>{
  const f=fixture(t),a=f.enroll(),n=()=>f.events('session.observed').length;
  f.report(a);f.report(a,{detail:'one'});f.report(a,{detail:'two'});assert.equal(n(),1);
  f.report(a,{state:'idle'});assert.equal(n(),2);
  f.hold(a);f.advance(15*DAY);f.report(a);
  assert.equal(f.s.pruneHistory(1),true);assert.equal(n(),2);
  while(f.s.pruneHistory(1));assert.equal(n(),1);
  assert.equal(f.events('claim.active').length,1,'ownership history stays');
});

test('host names stand in for host ids',{timeout:20000},async t=>{
  const {mkdirSync,writeFileSync}=await import('node:fs'),dir=mkdtempSync(join(tmpdir(),'accord-links-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const a=await harness({serverEnv:{ACCORD_LINKS_DIR:dir}}),b=await harness();t.after(async()=>{await a.close();await b.close();});
  const {bb}=await link(a,b);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'b.json'),JSON.stringify({host:'gpu-box',authority:bb}));
  await b.client('admin').registerResource({schema:1,id:'coop',asset:'host:b:coop',plugin:'cooperative'});
  const c=a.client('agent-a'),r=await c.reserve('gpu-box/coop',{durationMs:minute});
  await eventually(async()=>(await c.reservation(r.id)).state==='running');
  const join1=await c.bootstrap();
  assert.equal(join1.directory.hosts.find(h=>h.authority===bb).name,'gpu-box');
  assert.equal(join1.host.resources[0].host,'gpu-box');
  const {bootstrap}=await import('../src/compact.mjs');
  assert.deepEqual(bootstrap({address:'h/me',hosts:join1.directory.hosts.filter(h=>h.authority===bb)}).hosts,[`gpu-box (${bb})`]);
});

// Found in review of the above.
test('a session still working in another conversation keeps its holds when one moves away',t=>{
  const f=fixture(t),a=f.enroll(),b=f.enroll();
  f.bind('claude','c-1',a);f.bind('claude','c-2',a);const held=f.hold(a);
  f.bind('claude','c-1',b);
  assert.throws(()=>f.c.reservation(b,held.id),{code:'NOT_OWNER'});
  f.v.heartbeat(a);
  assert.equal(f.c.reservation(a,held.id).state,'running');assert.equal(f.c.reservation(a,held.id).orphaned,undefined);
});

test('a conversation that returns to its earlier identity takes its holds back',t=>{
  const f=fixture(t),a=f.enroll(),b=f.enroll(),other=f.enroll();
  f.bind('claude','c-1',a);const held=f.hold(a);f.bind('claude','c-1',b);f.bind('claude','c-1',a);
  assert.equal(f.c.reservation(a,held.id).orphaned,undefined);
  f.c.release(a,held.id,{key:'r'});f.s.released(held.claimId);
  const block=f.hold(other),queued=f.reserve(a);assert.equal(queued.state,'queued','a live session is not treated as retired');
  f.c.release(other,block.id,{key:'r'});f.s.released(block.claimId);f.c.schedule();
  // The same A, B, A on the host that owns the resource.
  const g=fixture(t),peer={authority:'peer'},ra=g.c.remoteActor(peer,'A',{label:'A'}),r=g.hold(ra);
  const notice=(session,successor)=>g.c.lifecycleNotice(peer,{session,event:'retired',reason:'superseded',successor,inherits:true,label:successor,at:1});
  notice('A','B');g.c.lifecycleNotice(peer,{session:'A',event:'revived',at:2});notice('B','A');
  assert.equal(g.c.reservation(ra,r.id).claimId,r.claimId);
  // Without the revival, B must not be named its own heir.
  const h=fixture(t),a2=h.c.remoteActor(peer,'A',{label:'A'}),r2=h.hold(a2);
  const say=(session,successor)=>h.c.lifecycleNotice(peer,{session,event:'retired',reason:'superseded',successor,inherits:true,label:successor,at:1});
  say('A','B');say('B','A');assert.equal(h.events('reservation.transferred').length,1);
  assert.equal(h.c.reservation({id:h.c.remoteActor(peer,'B').id,role:'worker'},r2.id).orphaned.reason,'superseded');
});

test('a linked host cannot break a session with a bad deadline or claim another host’s reservation',t=>{
  const f=fixture(t),a=f.enroll(),row=(id,extra)=>({id,resource:'gpu',state:'running',deadline:f.now()+minute,durationMs:minute,...extra});
  for(const [i,bad] of [{deadline:1e17},{deadline:8e15+1},{deadline:'soon'},{durationMs:1e17},{deadline:-1}].entries())f.c.track('peer',a,'reserve',{},row(`x${i}`,bad));
  assert.deepEqual(f.c.holds(a),[]);assert.equal(f.c.holdsEnding(a),undefined);
  f.c.track('peer',a,'reserve',{},row('ok'));
  f.c.track('peer',a,'renew',{id:'ok',durationMs:minute},{deadline:1e17});
  assert.equal(f.c.holds(a)[0].deadline,f.now()+minute);
  f.c.track('other',a,'renew',{id:'ok',durationMs:minute},{deadline:f.now()+2*minute});
  assert.equal(f.c.holds(a)[0].deadline,f.now()+minute,'only the owning host updates it');
  f.c.track('peer',a,'reservation',{id:'asked'},row('someone-elses'));
  assert.equal(f.c.hostOf('someone-elses'),undefined);
});

test('no sender is told to expect no answer while the resumed conversation holds the mail',async t=>{
  const f=fixture(t),a=f.enroll('Sender'),old=f.enroll('Old'),next=f.enroll('Next');
  f.bind('claude','c-1',old);f.c.send(a,{key:'m',to:f.c.address(old),text:'question'});await f.c.flush();
  f.s.endSession(old,old.id,{key:'bye'});f.bind('claude','c-1',next);
  assert.equal(f.unread(next).length,1);
  f.advance(16*minute);f.c.reportUnread(f.o.actor);assert.equal(outbox(f),1);
});
