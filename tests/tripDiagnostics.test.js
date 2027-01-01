import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recorder, project, snapshot } from '../src/diagnostics/capture.js';
import { outbox, compact } from '../src/diagnostics/outbox.js';
import { signalNavigation, observeNavigation, traceNavigation } from '../src/utils/navigationTrace.js';

test('inert until authorized and observer exceptions never interrupt navigation', () => {
  let calls = 0;
  signalNavigation('start');
  traceNavigation('marker.frame', {});
  assert.equal(calls,0);
  observeNavigation(() => { calls++; throw Error('sink'); });
  traceNavigation('walking.decision',{});
  assert.equal(calls,1);
  observeNavigation(null);
});

test('only explicit coordinates, numeric context and enum values cross the boundary', () => {
  const d = { geo:{lat:30,lng:50}, raw:{lat:31,lng:51}, result:{geo:{lat:32,lng:52}},
    accuracy:7, latitude:33, longitude:53, origin:{coordinates:[34,54]}, floor:-1,
    doorId:7, accessId:8, reason:'private', qrCode:'private', token:'private', phone:'private' };
  const events = ['gps.sample','geometry.step','marker.frame','reroute.blocked','reroute.request','qr'].map(k => project(k,d));
  assert.deepEqual(events[0].gps,[53,33]);
  assert.equal(events[0].accuracy,7);
  assert.deepEqual(events[1].raw,[51,31]);
  assert.deepEqual(events[1].corrected,[52,32]);
  assert.deepEqual(events[2].marker,[50,30]);
  assert.equal(events[3].origin,undefined);
  assert.deepEqual(events[4].origin,[54,34]);
  assert.equal(JSON.stringify(events).includes('private'),false);
  const route = snapshot({properties:{segments:[{kind:'walk',floor:-1,id:2,
    geometry:{coordinates:Array(600).fill([55,35])}}]}}, [{routeStep:{...d,type:'stepPassDoor'}}],0);
  assert.equal(route.segments[0].points.length,512);
  assert.equal(route.truncated,true);
  assert.equal(route.steps[0].door,7);
  assert.equal(JSON.stringify(route).includes('private'),false);
});

test('bounded sparse samples, incident history, follow-up, route revisions and ordered decisions', async () => {
  let time=0;
  const events=[];
  const log=recorder(e=>events.push(e),()=>time);
  log('route',[{},[],0]);
  for (;time<70000;time+=100) log('marker.frame',{});
  assert.equal(events.length,19);
  log('door.rejected',{reason:'missing-directional-grant',doorId:21});
  assert.equal(events.length,20);
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(events.filter(e=>e.mono===1000).length,0);
  assert.equal(events.filter(e=>e.mono===11000).length,1);
  for (;time<140000;time+=1000) log('marker.frame',{});
  assert.equal(events.filter(e=>e.mono>70000 && e.mono<=130000).length,60);
  log('route',[{},[],1]);
  log('door.accepted',{doorId:21});
  log('arrival.confirmed');
  assert.equal(events.at(-1).revision,2);
  assert.equal(new Set(events.map(e=>e.seq)).size,events.length);
});

test('offline retry uses identical IDs, batches, bounded eviction and TTL',async()=>{
  let now=Date.now(), rows=[], attempts=[];
  const box=outbox({tester:'test',frontend:'93b2ad9',now:()=>now,change:async fn=>rows=fn(rows),
    send:async (action,body)=>{ attempts.push(body); if(attempts.length===1) throw Error('offline'); return {ok:true}; }});
  for(let i=1;i<=700;i++) box.push('trip',{seq:i,at:now,kind:'marker.frame'});
  assert.equal(rows.length,0);
  await box.flush();
  assert.equal(rows.length,8);
  assert.equal(rows[0].body.dropped,60);
  assert.ok(rows.every(row=>JSON.stringify(row.body).length<65536));
  await box.flush();
  assert.equal(attempts.length,1);
  now+=7000;
  await box.flush();
  assert.deepEqual(attempts[1],attempts[0]);
  assert.equal(rows.length,7);
  for (let i=0;i<4;i++) {
    await box.flush();
    assert.equal(rows.length,7-i);
    now+=10001;
    await box.flush();
  }
  assert.equal(rows.length,3);
  assert.equal(compact(Array(80).fill(rows[0]),now).length,64);
  now+=86400000;
  await box.flush();
  assert.equal(rows.length,0);
  await box.close(true);
});

test('late gate keeps indexed route context, transfer and live revision evidence', () => {
  const segments = Array.from({length:36},(_,id)=>({
    id, kind:id===0?'stairs':'walk',floor:id?1:0,toFloor:1,
    geometry:{coordinates:Array.from({length:700},(_,n)=>[50+n/10000,30])},
  }));
  const route={properties:{segments}};
  const steps=Array.from({length:200},(_,i)=>({type:'stepPassDoor',segmentId:35,doorId:i,floor:1,routeM:.9}));
  const plan=snapshot(route,steps,0);
  assert.equal(plan.truncated,true);
  assert.equal(plan.segments[0].transfer,true);
  assert.equal(plan.segments[0].toFloor,1);
  assert.equal(plan.segments.at(-1).index,35);
  assert.equal(plan.steps.at(-1).index,199);
  const events=[];
  const log=recorder(e=>events.push(e));
  log('trip.step',{route,steps,step:198,floor:1});
  log('walking.decision',{heading:40,decision:'hold',issue:'geometry',snapshotAge:650,
    geometrySource:'live',layoutVersion:'a'.repeat(64),accessVersion:'b'.repeat(64),policyVersion:19});
  log('door.rejected',{doorId:198,reason:'wrong-area-or-access'});
  assert.equal(events[0].decision,'hold');
  assert.equal(events[0].accessVersion,'b'.repeat(64));
  assert.equal(events[0].snapshotAge,650);
  assert.equal(events[1].window.index,198);
  assert.equal(events[1].window.segment,35);
  assert.equal(events[1].window.offset,624);
  assert.deepEqual(events[1].window.points[0],[50.0624,30]);
  assert.equal(project('reroute.failed',{status:503}).reason,'http');
  assert.equal(project('reroute.failed',{aborted:true}).reason,'aborted');
});

test('prolonged rejection cannot perpetually extend detailed capture or grow the queue',async()=>{
  let t=0, drops=0;
  const events=[];
  const log=recorder(e=>events.push(e),()=>t,()=>drops++);
  for(;t<180000;t+=100) {
    log('dr.gate',{reason:'floor-mismatch'});
    log('marker.frame',{});
  }
  assert.ok(drops>1000);
  assert.ok(events.filter(e=>e.kind==='marker.frame' && e.mono>60000).length<=30);
  let rows=[];
  const box=outbox({tester:'a',frontend:'93b2ad9',change:async fn=>rows=fn(rows),send:async()=>{ throw Error('offline'); }});
  for(let i=0;i<100;i++){
    box.push('trip',{seq:i+1,at:Date.now(),kind:'route',fixture:'a'.repeat(60000)});
    await box.flush();
  }
  assert.ok(rows.length<=64);
  assert.ok(JSON.stringify(rows).length<4*1024*1024);
});

test('late response after purge cannot restore pending rows or start another upload', async()=>{
  let rows=[], release, calls=0;
  let notify;
  const started=new Promise(resolve=>{ notify=resolve; });
  const box=outbox({tester:'a',frontend:'93b2ad9',change:async fn=>rows=fn(rows),
    send:()=>{ calls++; notify(); return new Promise(resolve=>{ release=resolve; }); }});
  for(let i=1;i<=90;i++) box.push('trip',{seq:i,at:Date.now(),kind:'marker.frame'});
  const flight=box.flush();
  await started;
  await box.close(true);
  release({ok:true});
  await flight;
  assert.equal(calls,1);
  assert.equal(rows.length,0);
});

test('unequal spacing after transfer uses distance along the original floor segment',()=>{
  const dense = Array.from({length:690},(_,i)=>[50+i*.000001,0]);
  const sparse = Array.from({length:10},(_,i)=>[50+(i+1)*.01,0]);
  const route={properties:{segments:[
    {kind:'stairs',id:0,fromFloor:0,toFloor:1},
    {kind:'walk',floor:1,id:1,geometry:{coordinates:[...dense,...sparse]}},
  ]}};
  const steps=Array.from({length:201},()=>({type:'stepPassDoor',segmentId:1,doorId:21,floor:1,
    routeM:.9,coord:{lon:50.09,lat:0}}));
  const events=[];
  const log=recorder(e=>events.push(e));
  log('route',[route,steps,1]);
  log('trip.step',{route,steps,step:199,floor:1});
  log('door.rejected',{reason:'missing-directional-grant',doorId:21});
  assert.equal(events[0].segments[0].transfer,true);
  assert.equal(events[0].segments[0].toFloor,1);
  assert.equal(events[0].truncated,true);
  const win=events[1].window;
  assert.equal(win.index,199);
  assert.equal(win.segment,1);
  assert.equal(win.floor,1);
  assert.equal(win.offset,688);
  assert.deepEqual(win.points[698-win.offset],[50.09,0]);
  assert.deepEqual(win.point,[50.09,0]);
});

test('silent hold complaint recovers the first constraint after delayed delivery without inferring an error', async()=>{
  let t=0;
  const queued=[], received=[];
  const log=recorder(e=>queued.push(e),()=>t);
  const report=()=>received.slice().sort((a,b)=>a.seq-b.seq).find(e=>e.decision==='hold');
  for (;t<31000;t+=1000) {
    log('walking.decision',{decision:t<13000?'step':'hold',floor:1,step:12,routeM:.78,
      issue:t===13000?'geometry-constraint':undefined});
    log('marker.frame',{floor:1,geo:{lat:30,lng:50},routeM:.78});
  }
  received.push(...queued.splice(0));
  assert.equal(report().mono,16000);
  assert.equal(report().reason,'hold');
  await new Promise(resolve=>setTimeout(resolve,50));
  received.push(...queued);
  assert.equal(report().mono,13000);
  assert.equal(report().reason,'geometry-constraint');
  assert.equal(report().step,12);
  assert.equal(received.some(e=>e.kind==='error'),false);
});

test('immediate flush defers plan and gate geometry, preserving the original revision and sample',async()=>{
  let reads=0, rows=[];
  const line=Array.from({length:4096},(_,i)=>[50+i*.00001,30]);
  const route={geometry:{get coordinates(){reads++; return line;}}};
  const steps=[{type:'stepPassDoor',floor:1,doorId:21,routeM:.5}];
  const box=outbox({tester:'a',frontend:'93b2ad9',change:async fn=>rows=fn(rows)});
  const log=recorder(e=>box.push('trip',e),()=>1234);
  log('route',[route,steps,1,'c84dc62']);
  log('trip.step',{route,steps,step:0,floor:1});
  const geo={lat:30,lng:50};
  log('marker.frame',{geo});
  geo.lng=0;
  log('door.rejected',{reason:'direction'});
  log('route',[{geometry:{coordinates:[]}},[],2]);
  const flush=box.flush(false);
  // Only the selection of the original segment may read the line so far.
  assert.equal(reads,1);
  await Promise.resolve();
  assert.equal(reads,1);
  await flush;
  const [plan,marker,gate,next]=rows[0].body.events;
  assert.equal(plan.segments[0].points.length,512);
  assert.equal(plan.routeBuild,'c84dc62');
  assert.equal(gate.window.points.length,12);
  assert.equal(gate.window.door,21);
  assert.deepEqual(marker.marker,[50,30]);
  assert.deepEqual([gate.revision,gate.mono,next.revision],[1,1234,2]);
});

test('reconnect jitter, cooldown and both Retry-After formats preserve the FIFO until acknowledged',async()=>{
  let now=1700000000000, rows=[], calls=[];
  const box=outbox({tester:'a',frontend:'93b2ad9',now:()=>now,random:()=>.5,change:async fn=>rows=fn(rows),
    send:async (_,body)=>{
      calls.push(body.batch);
      if (calls.length>2) return {ok:true};
      const hint=calls.length===1 ? '60' : new Date(now+90000).toUTCString();
      return {status:calls.length===1?429:503,headers:new Headers({'Retry-After':hint})};
    }});
  for(let i=1;i<=161;i++) box.push('trip',{kind:'marker.frame',at:now,seq:i});
  await box.reconnect();
  const ids=rows.map(r=>r.id);
  assert.equal(ids.length,3);
  now+=20999;
  await box.flush();
  assert.deepEqual(calls,[]);
  now++;
  await box.flush();
  now+=59000;
  await box.reconnect();
  await box.flush();
  assert.deepEqual(calls,[ids[0]]);
  now+=21000;
  await box.flush();
  now+=89000;
  await box.flush();
  assert.equal(rows.length,3);
  assert.equal(calls.length,2);
  now+=3000;
  await box.flush();
  await box.flush();
  assert.equal(rows.length,2);
  for(let i=0;i<2;i++){now+=7500;await box.flush();}
  assert.deepEqual(calls,[ids[0],ids[0],...ids]);
  assert.equal(rows.length,0);
  await box.close();
});

test('server cooldown survives queue reopen and owner withdrawal cancels the retry',async()=>{
  let now=Date.now(), rows=[], calls=0;
  const options={tester:'a',frontend:'93b2ad9',now:()=>now,random:()=>0,change:async fn=>rows=fn(rows),
    send:async()=>{calls++;return {status:429,headers:new Headers({'Retry-After':'120'})};}};
  const first=outbox(options);
  first.push('trip',{kind:'error',seq:1,at:now});
  await first.flush();
  first.close();
  const second=outbox(options);
  await second.flush();
  now+=119999;
  await second.flush();
  assert.equal(calls,1);
  now++;
  await second.flush();
  assert.equal(calls,2);
  await second.close(true);
  now+=200000;
  await second.flush();
  assert.equal(rows.length,0);
  assert.equal(calls,2);
});

test('departure review preserves the two specific constraints without passing arbitrary fields',()=>{
  for (const reason of ['competing-route-legs','awaiting-outward-motion']) {
    const e=project('dr.departureBlocked',{reason,token:'private'});
    assert.equal(e.reason,reason);
    assert.equal(e.token,undefined);
  }
});
