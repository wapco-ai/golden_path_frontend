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

test('bounded sparse samples, incident history, follow-up, route revisions and ordered decisions', () => {
  let time=0;
  const events=[];
  const log=recorder(e=>events.push(e),()=>time);
  log('route',[{},[],0]);
  for (;time<70000;time+=100) log('marker.frame',{});
  assert.equal(events.length,19);
  log('door.rejected',{reason:'missing-directional-grant',doorId:21});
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
  assert.equal(rows.length,3);
  assert.equal(compact(Array(80).fill(rows[0]),now).length,64);
  now+=86400000;
  await box.flush();
  assert.equal(rows.length,0);
  await box.close(true);
});
