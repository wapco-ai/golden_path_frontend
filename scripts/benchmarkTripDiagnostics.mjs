// Local, sequential CPU simulation. No sockets, sensors, browser or production data.
import { recorder } from '../src/diagnostics/capture.js';
import { outbox } from '../src/diagnostics/outbox.js';
import { resolveNavigationFrame } from '../src/utils/rngNavigation.js';
import { RouteRequestOwner } from '../src/utils/routeRequestOwner.js';
import { writeFileSync } from 'node:fs';

const coordinates = Array.from({length:64}, (_,i)=>[50,30+i*.00001]);
const route = { geometry:{coordinates}, properties:{floor:0} };
const steps = [{type:'stepStart',floor:0,coord:{lat:30,lon:50},routeM:0}];
const p95 = values => +(values.sort((a,b)=>a-b)[Math.floor(values.length*.95)]*1000).toFixed(2);
const active = 50;
const seconds = 120;
const base = Date.now() - seconds*1000;
const batches = [];
async function run(enabled, warmup=false) {
  global.gc?.();
  const cpu = process.cpuUsage(), heap = process.memoryUsage().heapUsed;
  const init=[], marker=[], reroute=[];
  let bytes=0, events=0, now=0;
  const users = Array.from({length:5000},(_,i)=>{
    if (i>=active) return null;
    const tester = crypto.randomUUID(), trip = crypto.randomUUID();
    let rows=[];
    const box = enabled && outbox({frontend:'93b2ad9',tester,now:()=>base+now,
      change:async fn=>rows=fn(rows),send:async (_,body)=>{
        bytes+=JSON.stringify(body).length;
        events+=body.events.length;
        if(!warmup) batches.push(body);
        return {ok:true};
      }});
    const start=performance.now();
    const owner=new RouteRequestOwner(()=>({trip}));
    const log=enabled ? recorder(event=>{ event.at=base+now; box.push(trip,event); },()=>now) : undefined;
    resolveNavigationFrame({step:steps[0],routeCoordinates:coordinates});
    log?.('start',{floor:0});
    log?.('route',[route,steps,0]);
    init.push(performance.now()-start);
    return {box,log,owner,queued:()=>rows.length};
  });
  for(let t=0;t<seconds;t++) {
    now=t*1000;
    if (t===71 && enabled) await new Promise(resolve=>setTimeout(resolve,25));
    for(const user of users) {
      if(!user) continue;
      const {log,box,owner}=user;
      const geo={lng:50,lat:30+t*.000005};
      log?.('gps.sample',{latitude:geo.lat,longitude:geo.lng,accuracy:5});
      log?.('sensor.event',{geoPosition:geo,stepCount:t});
      log?.('walking.decision',{decision:'step',step:0,floor:0});
      const start=performance.now();
      const frame=resolveNavigationFrame({step:steps[0],routeCoordinates:coordinates,isRoutingActive:true,
        walking:true,userLocation:[geo.lat,geo.lng],gpsTimestamp:now,now});
      log?.('marker.frame',{geo:frame.geo,floor:0,routeM:frame.routeM});
      marker.push(performance.now()-start);
      if(t===60) {
        const begin=performance.now();
        const ticket=owner.begin('reroute');
        log?.('reroute.request',{origin:{coordinates:[geo.lat,geo.lng],floor:0}});
        owner.commit(ticket);
        log?.('reroute.committed',{});
        reroute.push(performance.now()-begin);
      }
      if(t===70 && user===users[0]) log?.('door.rejected',{reason:'floor-mismatch',doorId:21});
      if(enabled && (t+1)%40===0) await box.flush();
    }
  }
  // Advance the synthetic clock through the paced backlog, preserving every batch.
  if (enabled) for (let i=0;i<64;i++) {
    const queued=users.filter(user=>user?.queued());
    if (!queued.length) break;
    now+=10001;
    for (const user of queued) await user.box.flush();
  }
  if (users.some(user=>user?.queued())) throw Error("undrained synthetic evidence");
  const elapsed=process.cpuUsage(cpu);
  if(!warmup) console.log({enabled,users:users.length,active,seconds,bytes,events,batches:batches.length,
    cpuMs:(elapsed.system+elapsed.user)/1000,heapDelta:process.memoryUsage().heapUsed-heap,
    markerUs:p95(marker),initUs:p95(init),rerouteUs:p95(reroute)});
}
await run(false,true);
await run(true,true);
await run(false);
await run(true);
if(process.argv[2]) writeFileSync(process.argv[2],JSON.stringify(batches));
