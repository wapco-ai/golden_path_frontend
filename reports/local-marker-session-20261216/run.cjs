const {chromium}=require('playwright'),fs=require('fs'),assert=require('node:assert/strict');
const out=__dirname, log=(...args)=>console.log(new Date().toISOString().slice(11,19),...args),save=(file,v)=>fs.writeFileSync(out+'/'+file+'.json',JSON.stringify(v,null,2));
const wait=ms=>new Promise(r=>setTimeout(r,ms)), within=async(fn,ms=35000)=>{let t=Date.now();do{let v=await fn();if(v)return v;await wait(180)}while(Date.now()-t<ms);throw Error('Timed out: '+fn.toString().slice(0,170))};
(async()=>{
const browser=await chromium.launch({args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const page=await browser.newPage({viewport:{width:1480,height:1550},deviceScaleFactor:0.72});page.setDefaultTimeout(95000);
const report={routes:[],checks:[],errors:[],start:new Date()},calls=new Map();
const shot=async n=>page.screenshot({path:out+'/'+n+'.jpg',quality:80,timeout:20000}).catch(()=>{});
let f;
page.on('pageerror',e=>{report.errors.push(e.message);log('error',e.message.slice(0,150))});
page.on('request',r=>{if(new URL(r.url()).pathname==='/api/v1/routing/route'){const body=r.postDataJSON();let q={time:Date.now(),url:r.url(),body};calls.set(r,q); report.routes.push(q);log('POST',report.routes.length,body.origin.lat,body.origin.lon,'to',body.destination.lat,body.destination.lon)}});
page.on('requestfailed',r=>{if(calls.has(r)){calls.get(r).error=r.failure();log(r.failure())}});
page.on('response',async r=>{let q=calls.get(r.request());if(q){q.ms=Date.now()-q.time;q.status=r.status();let j=await r.json().catch(()=>({}));Object.assign(q,{source:j.source,distance:j.distanceMeters,areas:j.sahns,line:j.geo?.geometry?.coordinates});log('server',r.status(),q.ms,'ms',q.source,q.distance);save('report',report)}});
await page.route(/\/(?:tiles|tms)\//,r=>r.abort('blockedbyclient'));
report.backgroundTiles='blocked in test browser';
try{
await page.goto('http://localhost:5173/navigation-lab.html',{waitUntil:'domcontentloaded'});
await page.selectOption('#route','app');await page.click('#load');
await page.waitForFunction(()=>!navigationLab.seed && document.getElementById('preview').contentWindow.policy,null,{timeout:60000});
f=await (await page.$('#preview')).contentFrame();
await f.locator('.map-current-location').waitFor();
report.policy=await f.evaluate(()=>policy());
await f.evaluate(async()=>{
const src=await(await fetch('/src/components/map/RouteMap.jsx')).text();
const {Map:GL,Marker}=(await import(src.match(/["']([^"']*\/maplibre-gl\.js\?[^"']+)["']/)[1])).default;
const maps=new Set(),markers=new Set();const fire=GL.prototype.fire,set=Marker.prototype.setLngLat;
const unproject=GL.prototype.unproject,project=GL.prototype.project;
GL.prototype.unproject=function(...args){maps.add(this);return unproject.apply(this,args)};
GL.prototype.project=function(...args){maps.add(this);return project.apply(this,args)};
Marker.prototype.setLngLat=function(...args){markers.add(this);return set.apply(this,args)};
const {useRouteStore}=await import('/src/store/routeStore.js');
const {haversineMeters:d,getLineDistanceMeters}=await import('/src/utils/routeSegments.js');
const {projectPointOnRoute:proj,bearingAtRouteM:bear}=await import('/src/utils/rngNavigation.js');
const lab=parent.navigationLab,el=id=>parent.document.getElementById(id);
const marker=()=>[...markers].find(m=>m.getElement().isConnected&&m.getElement().querySelector('[data-navigation-marker="active"]'))?.getLngLat().toArray();
const here=()=>{const p=lab.sample();return [p.lng,p.lat]};
let decision,ver=0,history=[],commits=[],decisions=[];
window.addEventListener('walking-decision',e=>{decision=e.detail;decisions.push({t:Date.now(),...decision})});
function read(){
 const line=useRouteStore.getState().routeGeo?.geometry?.coordinates,p=here(),m=marker();
 const pr=line&&proj(p,line),mp=line&&m&&proj(m,line);
 return {t:Date.now(),ver,mode:document.querySelector('.routing-page')?.dataset.navigationMode,person:p,marker:m,
   markerGap:m?d(p,m):null,originGap:line&&d(p,line[0]),endGap:line&&d(p,line.at(-1)),heading:pr&&bear(line,pr.routeM),
   destinationBearing:line&&bear([p,line.at(-1)],0),offset:pr?.lateralDistanceM,personAlong:pr?.alongDistanceM,markerAlong:mp?.alongDistanceM,
   steps:+el('steps').textContent,progress:+el('along').textContent,source:decision?.source,decision:decision?.decision,match:decision?.position,
   gps:el('fixText').textContent,requests:el('requests').textContent};
}
useRouteStore.subscribe((s,prev)=>{if(!s.routeGeo||s.routeGeo===prev.routeGeo)return;
 const coords=s.routeGeo.geometry.coordinates;ver++;commits.push({...read(),start:coords[0],end:coords.at(-1),length:getLineDistanceMeters(coords),source:s.origin?.source,appOrigin:s.origin?.coordinates});
});
window.probe={read,commits,history,decisions,store:useRouteStore,map:()=>[...maps].find(m=>m.getCanvas()?.isConnected&&m.getCanvas().closest('.map-routing-container')),same:()=>parent.navigationLab===lab};
setInterval(()=>{if(ver)history.push(read())},120);
window.dispatchEvent(new Event('resize'));
});
const read=()=>f.evaluate(()=>probe.read()),nRoutes=()=>f.evaluate(()=>probe.commits.length);
const check=async label=>{let row={label,...await read()};report.checks.push(row);save('report',report);log(label,JSON.stringify(row));return row};
async function pick(field,p){
 log('choose',field,p);await f.locator(field).first().evaluate(el=>el.click());await f.locator('.map-option-item').first().evaluate(el=>el.click());
 await f.locator('.map-routing-container.hide-attribution').waitFor();await f.evaluate(()=>dispatchEvent(new Event('resize')));
 await f.locator('.map-routing-container canvas.maplibregl-canvas').hover({position:{x:120,y:115},force:true});await f.waitForFunction(()=>!!probe.map(),null,{timeout:18000});
 await f.evaluate(pt=>probe.map().stop().jumpTo({center:pt,zoom:19}),p);
 await wait(700);
 const pos=await f.evaluate(pt=>{const {x,y}=probe.map().project(pt);return {x,y}},p);
 log('map click',pos);
 await f.locator('.map-routing-container .maplibregl-canvas').evaluate((el,pos)=>{const rect=el.getBoundingClientRect();const opts={bubbles:true,clientX:rect.left+pos.x,clientY:rect.top+pos.y,view:window};for(const type of ['mousedown','mouseup','click'])el.dispatchEvent(new MouseEvent(type,opts))},pos);
 await f.locator('.map-routing-container.hide-attribution').waitFor({state:'hidden',timeout:20000});
}
async function preview(label,action,last=false){
 const v=await nRoutes();await action();
 for(let i=0;i<4;i++){try{await within(async()=>await nRoutes()>v,40000);break}catch(e){if(i===3||!report.routes.at(-1)?.error)throw e;log('Retry after timeout');await f.locator('.gender-btn:not(.active)').first().click()}}if(last)await f.locator('.navigate-btn').first().evaluate(el=>el.click());
 if(last)await within(async()=>await page.isEnabled('#begin'),90000);
 await wait(650);const row=await check(label);
 if(row.originGap>.03)throw Error('wrong simulated origin');
 if(!last){await f.locator('.swap-btn').waitFor({state:'attached'})}
}
await pick('.map-current-location',[59.61299,36.28758]);
await preview('A-B',()=>pick('.map-destination-input-wrapper',[59.61324,36.28685]));
await preview('B-A',()=>f.locator('.swap-btn').evaluate(el=>el.click()));
await preview('C-A',()=>pick('.origin-input',[59.613615,36.28691]));
await preview('C-D',()=>pick('.destination-input',[59.61279,36.28788]),true);
await check("preview");
await page.evaluate(()=>document.querySelector('#begin').click());
await within(async()=>{if(await page.isEnabled('#accept'))await page.evaluate(()=>document.querySelector('#accept').click());return (await read()).mode==='live'},18000);
await within(async()=>{let r=await read();return r.marker&&r.markerGap<.7},42000);
await check('live-start');
const version=await nRoutes(),count=report.routes.length;
await page.fill('#speed','1.5');await page.evaluate(()=>document.querySelector('#play').click());
await within(async()=> (await read()).personAlong>=14,28000);
let base=await check('on-route');
const turn=Math.round((base.heading+270)%360);
await page.fill('#angle',String(turn));await page.selectOption('#direction','free');
log('exit bearing',turn);
await within(async()=>report.routes.length>count,40000);
let atRequest=await check('request');await page.fill('#angle',String(Math.round(base.heading)%360));
await within(async()=>await nRoutes()>version||(await read()).steps>=atRequest.steps+5,15000);
const stoppedForResponse=await nRoutes()===version;
if(stoppedForResponse){await page.evaluate(()=>document.querySelector('#play').click());await check('waiting-on-reply')}
await within(async()=>await nRoutes()>version,130000);
let after=await check('recalculated');await page.selectOption('#direction','path');if(stoppedForResponse){await wait(1800);await check('settled');await page.evaluate(()=>document.querySelector('#play').click())}
await wait(2500);await check('following');save('live',await f.evaluate(()=>({commits:probe.commits,history:probe.history})));
await within(async()=>{let r=await read();return r.progress>Math.max(9,after.progress+7)&&r.markerGap<2.8},32000);
await page.evaluate(()=>document.querySelector('#play').click());await wait(2400);let stop=await check('stopped');await shot('finish');
report.sameSession=await f.evaluate(()=>probe.same());
assert(report.sameSession);assert(stop.markerGap<1);assert(stop.offset<.3);assert.equal(stop.mode,'live');
report.finished=true;
}catch(e){log('FAIL',e.message.slice(0,810));report.failure=e.message;process.exitCode=1;await shot('failure');if(f)log(await f.evaluate(()=>[location.hash,document.body.innerText.slice(0,340)]).catch(()=>''))}
finally{if(f){const data=await f.evaluate(()=>({commits:probe.commits,history:probe.history,decisions:probe.decisions,same:probe.same()})).catch(()=>null);if(data){report.commits=data.commits;report.sameSession=data.same;save('trace',data)}}
save('report',report);await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})

