// Interleaved synthetic p95 in microseconds. Each row reports control, capture,
// and dispatch only. One warmup, five rounds, 50 active testers, 120s compressed.
// Excludes DOM, network and storage. Use benchmarkTripDiagnostics.mjs for packing.
import { recorder } from '../src/diagnostics/capture.js';
import { resolveNavigationFrame } from '../src/utils/rngNavigation.js';
const coordinates=Array.from({length:64},(_,i)=>[50,30+i*.00001]);
const step={type:'stepStart',floor:0,coord:{lat:30,lon:50},routeM:0};
const p95=a=>a.sort((a,b)=>a-b)[Math.floor(a.length*.95)];
const now=()=>performance.now();
for(let round=-1;round<5;round++) {
 const controls=[],samples=[],dispatch=[];
 let mono=0;
 const users=Array.from({length:50},()=>{
   const q=[];
   return recorder(e=>{q.push(e); if(q.length>640)q.shift()},()=>mono);
 });
 for(let i=0;i<120;i++){
  mono=i*1000;
  const geo={lng:50,lat:30+i*.000005};
  const input={step,routeCoordinates:coordinates,isRoutingActive:true,walking:true,userLocation:[geo.lat,geo.lng],gpsTimestamp:mono,now:mono};
  for(let j=0;j<users.length;j++){
    const log=users[j];
    log('gps.sample',{latitude:geo.lat,longitude:geo.lng,accuracy:5});
    log('sensor.event',{geoPosition:geo,stepCount:i});
    log('walking.decision',{decision:i>80?'hold':'step',step:0,floor:0});
    for(let n=0;n<2;n++){
      const enabled=(i+j+n)%2;
      const t=now();
      const f=resolveNavigationFrame(input);
      const x=now();
      if(enabled)log('marker.frame',{geo:f.geo,floor:0,routeM:f.routeM});
      const end=now();
      (enabled?samples:controls).push((end-t)*1000);
      if(enabled)dispatch.push((end-x)*1000);
    }
  }
  if(i===90)await new Promise(r=>setTimeout(r,50));
 }
 if(round>=0)console.log(...[controls,samples,dispatch].map(a=>p95(a).toFixed(2)));
}
