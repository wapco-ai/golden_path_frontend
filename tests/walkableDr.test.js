import { validWalkingOrigin } from '../src/utils/walkingRecovery.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWalkableTrip } from '../src/services/walkableAreasService.js';
import { sameObservedWalkingAccess } from '../src/services/walkingAccess.js';
import { hasLiveFloor, isLocalGeometry, legalLiveDoorCrossing, localWalkableGeometry, constrainWalkingDr, normalizeWalkableAreas, certifiedRouteDoors, legalRouteInterval, legalWalkingFix } from '../src/utils/walkableDr.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { haversineMeters } from '../src/utils/routeSegments.js';

const lat=36.287,lng=59.615;
const xy=(x,y)=>[lng+x/(111195*Math.cos(lat*Math.PI/180)),lat+y/111195];
const geo=(x,y)=>{const [lng,lat]=xy(x,y);return {lng,lat};};
const rect=(x1,y1,x2,y2)=>[xy(x1,y1),xy(x2,y1),xy(x2,y2),xy(x1,y2),xy(x1,y1)];
const route=[xy(0,0),xy(0,100)];
const check=(previous,raw,areas,meters=1,coordinates=route,along=0,doors=[])=>
  constrainWalkingDr({previous,raw,areas,meters,coordinates,along,doors});
const raw=(x,y,heading)=>({...geo(x,y),heading});
const distance=(a,b)=>haversineMeters([a.lng,a.lat],[b.lng,b.lat]);

test('raw legal DR movement remains eligible for real rerouting',()=>{
  const result=check(geo(0,0),raw(.8,0,90),[[rect(-2,-2,40,120)]]);
  assert.equal(result.corrected,false);
  assert.deepEqual(result.geo,geo(.8,0));
});
test('diagonal drift into a wall corrects and advances on the active path',()=>{
  const result=check(geo(0,0),raw(.6,.8,37),[[rect(-2,-2,.2,120)]]);
  assert.equal(result.corrected,true);
  assert.ok(distance(result.geo,geo(0,1))<.03);
  assert.ok(distance(result.geo,geo(0,0))>.9);
});
test('touching neighboring room cannot be entered without a route door',()=>{
  const result=check(geo(0,0),raw(.8,0,90),[[rect(-2,-2,.2,5)],[rect(.2,-2,2,5)]]);
  assert.ok(!result||result.geo.lng<=xy(.2,0)[0]);
  assert.notEqual(result?.corrected,false);
});
test('a hole cannot be crossed even with legal endpoints',()=>{
  const result=check(geo(0,0),raw(.9,0,90),[[rect(-2,-2,2,5),rect(.2,-1,.7,1)]]);
  assert.notEqual(result?.corrected,false);
  assert.ok(!result||result.geo.lng<xy(.2,0)[0]);
});
test('server-certified door route can cross touching polygons',()=>{
  const line=[xy(0,0),xy(2,0)];
  const result=check(geo(0,0),raw(.8,0,90),[[rect(-2,-2,.2,5)],[rect(.2,-2,2,5)]],.8,line,0,[.2]);
  assert.ok(result?.corrected);
  assert.ok(distance(result.geo,geo(.8,0))<.03);
});
test('missing geometry permits only compatible route movement, not an invented side exit',()=>{
  assert.equal(check(geo(0,0),raw(1,0,90),null),null);
  assert.ok(check(geo(0,0),raw(.6,.8,37),null)?.corrected);
  assert.equal(check(geo(0,0),raw(0,1,0),[]),null,'known blocked area is not offline fallback');
});
test('malformed geometry is rejected rather than being interpreted as an allowed area',()=>{
  assert.equal(normalizeWalkableAreas({areas:[{type:'Polygon',coordinates:[[xy(0,0),xy(1,1)]]}]}),null);
  assert.deepEqual(normalizeWalkableAreas({areas:[{type:'Polygon',coordinates:[rect(-1,-1,1,1)]}]}),[[rect(-1,-1,1,1)]]);
});

for (const gps of [true,false]) {
 test('tracker never shows a wall-crossing DR sample or reroutes from it gps='+gps,()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:gps});
  const tracker=new NavigationProgressTracker();
  const steps=[{type:'stepStart',routeM:0,floor:0,segmentId:'leg'},{type:'stepArriveDestination',routeM:1,floor:0,segmentId:'leg'}];
  let timestamp=100000,walked=0,last=geo(0,0),sample=null;
  const anchor={...last,timestamp,accuracy:2};
  function update(){
    return tracker.update({coordinates:route,steps,currentStep:0,context:'leg',mode:'walk',floor:0,now:timestamp,
      walkableAreas:[[rect(-1,-1,.25,120)]],
      measurement:gps?null:sample,gpsWalk:gps?{anchor,dr:sample,distance:walked,stepTimestamp:sample?.timestamp}:null});
  }
  update();
  for(let i=0;i<8;i++){
   timestamp+=600;walked+=.7;
   sample={lat:last.lat+.55/111195,lng:last.lng+.43/(111195*Math.cos(lat*Math.PI/180)),heading:38,accuracy:3,trusted:true,
     source:'dead_reckoning',timestamp,positionTimestamp:timestamp,distanceSinceAnchor:walked};
   const progress=update();
   assert.ok(progress.geometryCorrection);
   last=progress.geometryCorrection;
   assert.ok(tracker.snappedGeo.lng<=xy(.25,0)[0]+1e-10);
   assert.equal(progress.drReroute,undefined);
   assert.equal(progress.arrived,false);
  }
  assert.ok(distance(tracker.snappedGeo,geo(0,0))>3);
 });
}

for(const gps of [true,false]){
 test('legal off-route DR retains rerouting after enough real movement gps='+gps,()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:gps,warning_uncertainty_m:100});
  const tracker=new NavigationProgressTracker();
  const steps=[{type:'stepStart',routeM:0,floor:0,segmentId:'leg'},{type:'stepArriveDestination',routeM:1,floor:0,segmentId:'leg'}];
  let timestamp=100000,walked=0,sample=null,departure=null;
  const anchor={...geo(0,0),timestamp,accuracy:2};
  function update(){
    return tracker.update({coordinates:route,steps,currentStep:0,context:'leg',mode:'walk',floor:0,now:timestamp,
      walkableAreas:[[rect(-1,-1,100,120)]],
      measurement:gps?null:sample,gpsWalk:gps?{anchor,dr:sample,distance:walked,stepTimestamp:sample?.timestamp}:null});
  }
  update();
  for(let i=1;i<=70;i++){
    timestamp+=600;walked+=.7;
    sample={...geo(i*.7,0),heading:90,accuracy:2,trusted:true,source:'dead_reckoning',timestamp,positionTimestamp:timestamp,distanceSinceAnchor:walked};
    const progress=update();
    assert.equal(progress.geometryCorrection,undefined);
    departure=progress.drReroute??departure;
  }
  assert.ok(departure,'real reachable departure remains enabled');
 });
}

test('geometry request rejects a stale or wrong-floor response',async (t)=>{
 const {fetchWalkableAreas}=await import('../src/services/walkableAreasService.js');
 const original=globalThis.fetch;
 t.after(()=>{globalThis.fetch=original;});
 globalThis.fetch=async (url,options)=>{
   assert.equal(options.cache,'no-store');
   const q=new URL(url).searchParams;
   return {ok:true,json:async()=>({floor:0,gender:'both',snapshot:q.get('snapshot'),areas:[]})};
 };
 assert.deepEqual(await fetchWalkableAreas(0,'both'),[]);
 await assert.rejects(fetchWalkableAreas(1,'both'),/context changed/);
 globalThis.fetch=async()=>({ok:true,json:async()=>({floor:0,gender:'both',snapshot:'old',areas:[]})});
 await assert.rejects(fetchWalkableAreas(0,'both'),/context changed/);
});

test('repeated oblique wall impacts continue in the measured tangential direction',()=>{
  const areas=[[rect(-2,-2,.2,120)],[rect(.2,-2,4,120)]];
  let last=geo(.17,0);
  for(let i=0;i<20;i++){
    const sample={lng:last.lng+.68/(111195*Math.cos(lat*Math.PI/180)),lat:last.lat+.15/111195,heading:Math.atan2(.68,.15)*180/Math.PI};
    const result=check(last,sample,areas,.7,route,0);
    assert.ok(result?.corrected,'oblique impact must not freeze at the wall');
    assert.ok(result.geo.lng<xy(.2,0)[0]);
    assert.ok(result.geo.lat>last.lat);
    assert.ok(distance(last,result.geo)<=.82);
    last=result.geo;
  }
  assert.ok(distance(last,geo(.17,0))>2.5);
});

test('head-on wall impact stops without fabricating lateral movement',()=>{
  const areas=[[rect(-2,-2,.2,120)],[rect(.2,-2,4,120)]];
  const last=geo(.18,0);
  assert.equal(check(last,raw(.88,0,90),areas,.7),null);
});

test('ambiguous shared boundary cannot authorize movement into either room',()=>{
  const areas=[[rect(-2,-2,.2,120)],[rect(.2,-2,4,120)]];
  assert.equal(check(geo(.2,0),raw(.9,0,90),areas,.7),null);
});

test('oblique drift along a hole slides outside it and cannot cross it',()=>{
  const area=[[rect(-2,-2,10,120),rect(.2,-1,3,100)]];
  let last=geo(.17,0);
  for(let i=0;i<10;i++){
    const sample={lng:last.lng+.68/(111195*Math.cos(lat*Math.PI/180)),lat:last.lat+.15/111195,heading:Math.atan2(.68,.15)*180/Math.PI};
    const result=check(last,sample,area,.7);
    assert.ok(result?.corrected);
    assert.ok(result.geo.lng<xy(.2,0)[0]);
    last=result.geo;
  }
  assert.ok(last.lat>xy(0,1)[1]);
});

for(const gps of [true,false]){
 test('wall correction moves the rendered marker without falsely advancing guidance gps='+gps,()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:gps});
  const tracker=new NavigationProgressTracker();
  const steps=[{type:'stepStart',routeM:0,floor:0,segmentId:'leg'},{type:'stepArriveDestination',routeM:1,floor:0,segmentId:'leg'}];
  let timestamp=100000,walked=0,last=geo(0,0),sample=null;
  const anchor={...last,timestamp,accuracy:2};
  function update(){
    return tracker.update({coordinates:route,steps,currentStep:0,context:'leg',mode:'walk',floor:0,now:timestamp,
      walkableAreas:[[rect(-1,-1,.2,120)],[rect(.2,-1,4,120)]],
      measurement:gps?null:sample,gpsWalk:gps?{anchor,dr:sample,distance:walked,stepTimestamp:sample?.timestamp}:null});
  }
  update();
  for(let i=0;i<20;i++){
    timestamp+=600;walked+=.7;
    sample={lng:last.lng+.68/(111195*Math.cos(lat*Math.PI/180)),lat:last.lat+.15/111195,heading:Math.atan2(.68,.15)*180/Math.PI,
      accuracy:3,trusted:true,source:'dead_reckoning',timestamp,positionTimestamp:timestamp,distanceSinceAnchor:walked};
    const p=update();
    assert.ok(p.geometryCorrection);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.arrived,false);
    last=p.geometryCorrection;
    assert.ok(tracker.display.geo.lng<xy(.2,0)[0]);
    assert.ok(distance(tracker.display.geo,last)<.02);
  }
  assert.ok(tracker.display.geo.lat>xy(0,2)[1]);
  assert.ok(tracker.along<.1,'corrected display is not a trusted instruction advance');
 });
}


test('missing polygon snapshot allows only route-constrained blind DR, not free-form movement',()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:false});
  const tracker=new NavigationProgressTracker();
  tracker.snappedGeo=geo(0,0);
  tracker.along=0;
  tracker.routeM=0;
  tracker.context='leg';
  tracker.timestamp=99999;
  const steps=[{type:'stepStart',routeM:0,floor:0,segmentId:'leg'},{type:'stepArriveDestination',routeM:1,floor:0,segmentId:'leg'}];
  let timestamp=100000,walked=0;
  let last=geo(0,0);
  for(let i=0;i<6;i++){
    timestamp+=600;
    walked+=.7;
    const point={...geo(0,walked),heading:0,accuracy:8,trusted:false,source:'dead_reckoning',
      timestamp,positionTimestamp:timestamp,distanceSinceAnchor:walked};
    const progress=tracker.update({coordinates:route,steps,currentStep:0,context:'leg',mode:'walk',floor:0,now:timestamp,
      walkableAreas:null,measurement:point});
    assert.ok(tracker.snappedGeo);
    assert.ok(distance(tracker.snappedGeo,last)<=.82);
    assert.equal(progress.drReroute,undefined);
    last=tracker.snappedGeo;
  }
  assert.ok(tracker.along>1,'route-aligned motion should eventually advance guidance');
  const blocked=new NavigationProgressTracker();
  blocked.snappedGeo=geo(0,0);
  blocked.along=0;
  blocked.routeM=0;
  blocked.context='leg';
  blocked.timestamp=199999;
  const before=blocked.snappedGeo;
  const offRoute={...geo(.8,.1),heading:90,accuracy:8,trusted:false,source:'dead_reckoning',
    timestamp:200600,positionTimestamp:200600,distanceSinceAnchor:.7};
  blocked.update({coordinates:route,steps,currentStep:0,context:'leg',mode:'walk',floor:0,now:200600,
    walkableAreas:null,measurement:offRoute});
  assert.equal(blocked.along,0);
  assert.deepEqual(blocked.snappedGeo,before,'unverified lateral movement must not create an exit');
});

test('offline diagonal steps retain their longitudinal component', () => {
  const result = check(geo(0,0),raw(.495,.495,45),null,.7);
  assert.ok(result?.corrected);
  assert.ok(distance(result.geo,geo(0,.495))<.02);
});

for (const gps of [true,false]) {
 test('offline aligned DR may ask for arrival, but never arrives automatically gps='+gps,()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:gps});
  const tracker=new NavigationProgressTracker();
  const coordinates=[xy(0,0),xy(0,10)];
  const steps=[{type:'stepStart',routeM:0,floor:0,segmentId:'leg'},{type:'stepArriveDestination',routeM:1,floor:0,segmentId:'leg'}];
  let timestamp=100000,walked=0,last=geo(0,0),sample=null,asked=false;
  const anchor={...last,timestamp,accuracy:2};
  function update(){
    return tracker.update({coordinates,steps,currentStep:0,context:'leg',mode:'walk',floor:0,now:timestamp,
      walkableAreas:null,measurement:gps?null:sample,
      gpsWalk:gps?{anchor,dr:sample,distance:walked,stepTimestamp:sample?.timestamp}:null});
  }
  update();
  for(let i=0;i<14;i++){
    timestamp+=600;walked+=.7;
    sample={...geo(0,0),lng:last.lng,lat:last.lat+.7/111195,heading:0,accuracy:3,trusted:true,
      source:'dead_reckoning',timestamp,positionTimestamp:timestamp,distanceSinceAnchor:walked};
    const progress=update();
    assert.equal(progress.arrived,false);
    assert.ok(!progress.drReroute);
    asked ||= Boolean(progress.askArrival);
    last=progress.geometryCorrection??sample;
  }
  assert.ok(asked,'trusted aligned steps can request human confirmation');
 });
}

test('S6: touching areas are not traversable without a verified door, even on the route',()=>{
  const line=[xy(0,0),xy(2,0)];
  const areas=[[rect(-2,-2,.2,5)],[rect(.2,-2,2,5)]];
  const step={type:'stepPassDoor',segmentId:'leg',floor:0,doorId:42,routeM:.1,coord:{lon:xy(.2,0)[0],lat:lat}};
  const doors=certifiedRouteDoors([step],line,'leg',0);
  assert.equal(doors.length,1);
  for(const invalid of [{...step,doorId:null},{...step,floor:1},{...step,segmentId:'other'},{...step,coord:{lon:lng,lat:lat+.001}}]){
    assert.deepEqual(certifiedRouteDoors([invalid],line,'leg',0),[]);
  }
  assert.equal(legalRouteInterval(line,0,1,areas,[]),false);
  assert.equal(legalRouteInterval(line,0,1,areas,doors),true);
  assert.equal(legalWalkingFix(geo(0,0),geo(1,0),line,areas,[]),false);
  assert.equal(legalWalkingFix(geo(0,0),geo(1,0),line,areas,doors,2),true);
  assert.equal(legalWalkingFix(geo(0,0),geo(1,0),line,areas,doors,.5),false);
  assert.ok(!check(geo(0,0),raw(.8,0,90),areas,.8,line)?.geo || check(geo(0,0),raw(.8,0,90),areas,.8,line).geo.lng<=xy(.2,0)[0]);
  assert.equal(legalRouteInterval(line,0,1,[[rect(-2,-2,.2,5)],[rect(.4,-2,2,5)]],doors),false);
  assert.equal(check(geo(0,0),raw(.8,0,90),null,.8,line,0,doors),null);
});

for (const gps of [true, false]) {
  test('physical retreat with 35 degree compass bias stays on the same leg gps=' + gps, () => {
    setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY, gps_enabled:gps});
    const tracker = new NavigationProgressTracker();
    const steps = [{type:'stepStart',routeM:0,floor:0},{type:'stepArriveDestination',routeM:1,floor:0}];
    const anchor = {...geo(0,0),timestamp:100000,accuracy:2};
    let now=anchor.timestamp, walked=0;
    const update = sample => tracker.update({coordinates:route,steps,currentStep:0,context:'walk',mode:'walk',floor:0,now,
      walkableAreas:[[rect(-30,-10,30,110)]], measurement:gps?null:sample,
      gpsWalk:gps?{anchor,dr:sample,distance:walked,stepTimestamp:sample?.timestamp}:null});
    update(null);
    const step = (x,y,heading) => {
      now+=600; walked+=.7;
      const p=update({...geo(x,y),heading,accuracy:2,trusted:true,source:'dead_reckoning',
        timestamp:now,positionTimestamp:now,distanceSinceAnchor:walked});
      assert.equal(p.arrived,false);
      assert.equal(p.drReroute,undefined);
    };
    for(let i=1;i<=20;i++) step(0,i*.7,0);
    const before=tracker.along;
    for(let i=1;i<=6;i++){
      step(.4*i,14-.57*i,145);
      if(i<3) assert.equal(tracker.along,before);
    }
    assert.ok(tracker.along<before-3);
    assert.ok(tracker.display.geo.lat<geo(0,11).lat);
    for(let i=7;i<=17;i++) step(.4*i,14-.57*i,145);
    assert.equal(tracker.display.matched,false);
    assert.ok(distance(tracker.display.geo,geo(6.8,4.31))<.1);
  });
}

test('drift near a certified entrance approaches the door before crossing',()=>{
  const areas=[[rect(-5,-5,5,10)],[rect(-5,10,5,25)]];
  const doors=certifiedRouteDoors([{type:'stepPassDoor',floor:0,doorId:42,routeM:.1,
    coord:{lon:lng,lat:geo(0,10).lat}}],route,undefined,0);
  assert.equal(doors.length,1);
  const start=geo(.6,9.7);
  const target=raw(.6,10.4,0);
  const approach=check(start,target,areas,.7,route,9.7,doors);
  assert.ok(approach?.corrected);
  assert.ok(distance(approach.geo,geo(0,10))<.05);
  assert.ok(distance(start,approach.geo)<=.71);
  const inside=check(approach.geo,raw(0,10.7,0),areas,.7,route,10,doors);
  assert.ok(inside?.geo.lat>geo(0,10.5).lat);
  for(const other of [[],[15],[9.9,10]]) {
    const blocked=check(start,target,areas,.7,route,9.7,other);
    assert.ok(!blocked || (blocked.geo.lat<geo(0,10).lat && blocked.geo.lng>geo(.5,0).lng));
  }
  assert.equal(check(start,target,null,.7,route,9.7,doors),null);
});

test('a failed access snapshot is retried quickly and a stopped watcher cannot restore access',async t=>{
  const {watchWalkableAreas}=await import('../src/services/walkableAreasService.js');
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const seen=[];
  let calls=0, stop;
  globalThis.fetch=async (url,{signal})=>{
    if(++calls===1) throw new TypeError('empty response');
    const q=new URL(url).searchParams;
    if(calls===3) stop();
    return {ok:true,json:async()=>({floor:0,gender:'male',snapshot:q.get('snapshot'),areas:[]})};
  };
  t.mock.timers.enable({apis:['setTimeout']});
  stop=watchWalkableAreas(0,'male',a=>seen.push(a));
  t.after(()=>stop());
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  await settle();
  assert.deepEqual(seen,[null]);
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(seen,[null,[]]);
  t.mock.timers.tick(15000);
  await settle();
  t.mock.timers.tick(30000);
  assert.equal(calls,3);
  assert.deepEqual(seen,[null,[]]);
});

test('verified perpendicular steps release the marker only beyond the configured radius',()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:true});
  const tracker=new NavigationProgressTracker();
  const steps=[{type:'stepStart',routeM:0,floor:0},{type:'stepArriveDestination',routeM:1,floor:0}];
  const anchor={...geo(0,0),timestamp:100000,accuracy:3};
  for(let i=0;i<=8;i++){
    const now=100000+i*600;
    const dr=i ? {...geo(i*.7,0),timestamp:now,heading:90,trusted:true,accuracy:4} : null;
    const p=tracker.update({coordinates:route,steps,currentStep:0,context:'walk',mode:'walk',floor:0,now,
      walkableAreas:[[rect(-5,-5,50,110)]], gpsWalk:{anchor,dr,distance:i*.7,stepTimestamp:dr?.timestamp}});
    assert.equal(p.drReroute,undefined);
    assert.equal(tracker.along,0);
    if(i<3) assert.ok(distance(tracker.snappedGeo,anchor)<.01);
    if(i>=3) {
      assert.equal(tracker.display.matched,i*.7<=DEFAULT_NAVIGATION_POLICY.marker_snap_m);
      assert.ok(distance(tracker.display.geo,geo(i<=7 ? 0 : i*.7,0))<.01);
      assert.ok(distance(tracker.drGeometryPosition,geo(i*.7,0))<.01);
    }
  }
});

test('field diagnostics are opt-in and explain a blocked door and DR reroute without changing decisions', t=>{
  const originalWindow=globalThis.window;
  const lines=[];
  t.mock.method(console,'info',line=>lines.push(line));
  t.after(()=>{
    if(originalWindow===undefined) delete globalThis.window;
    else globalThis.window=originalWindow;
  });
  const doorLine=[xy(0,0),xy(2,0)];
  const areas=[[rect(-2,-2,.2,5)],[rect(.2,-2,2,5)]];
  const previous=geo(0,0), sample=raw(.8,0,90);
  globalThis.window={location:{search:''}};
  const blocked=check(previous,sample,areas,.8,doorLine,0,[]);
  assert.equal(lines.length,0);
  globalThis.window.location.search='?nav-debug=1';
  assert.deepEqual(check(previous,sample,areas,.8,doorLine,0,[]),blocked);
    const entranceAreas=[[rect(-5,-5,5,10)],[rect(-5,10,5,25)]];
  const entrance=certifiedRouteDoors([{type:'stepPassDoor',floor:0,doorId:42,routeM:.1,
    coord:{lon:lng,lat:geo(0,10).lat}}],route,undefined,0);
  check(geo(.6,9.5),raw(.6,10.2,0),entranceAreas,.7,route,9.5,entrance);
  const tracker=new NavigationProgressTracker();
  const policy={...DEFAULT_NAVIGATION_POLICY,gps_enabled:true};
  setNavigationPolicy(policy);
  tracker.observeDrDeparture({...geo(0,0),timestamp:100000,accuracy:2,trusted:true},0,route,policy,100000);
  const events=lines.map(line=>{
    assert.ok(line.startsWith('[GP-NAV] '));
    return JSON.parse(line.slice('[GP-NAV] '.length));
  });
  assert.ok(events.some(e=>e.event==='geometry.intervalRejected' && e.reason==='no-certified-door'));
  assert.ok(events.some(e=>e.event==='geometry.step' && e.result?.corrected!==false));
  const entryAttempt=events.find(e=>e.event==='geometry.step' && e.doorApproach?.reason==='entry-beyond-step-budget');
  assert.ok(entryAttempt);
  assert.equal(entryAttempt.routeCorrection.reason,'route-offset-exceeds-limit');
  assert.ok(entryAttempt.routeOffset>entryAttempt.routeCorrection.offsetLimitM);
  assert.ok(entryAttempt.doorApproach.entryDistanceM>entryAttempt.doorApproach.entryDistanceLimitM);
  assert.equal(entryAttempt.doorApproach.candidates[0].doorId,42);
  assert.ok(events.some(e=>e.event==='dr.departureBlocked' && e.reason==='insufficient-offset'
    && e.rerouteDistance===policy.reroute_distance_m));
  assert.ok(events.every((e,i)=>Number.isFinite(e.at)&&e.seq>0&&(i===0||e.seq>events[i-1].seq)));
});

const grant = {doorId:42,accessId:7,floor:0,fromAreaId:1,toAreaId:2,bidirectional:false,point:xy(0,10)};
const passage = {...grant,type:'stepPassDoor',segmentId:'leg',routeM:.1,coord:{lon:lng,lat:geo(0,10).lat}};
const snapshot = (doors=[grant])=>normalizeWalkableAreas({floor:0,doors,
  areas:[[-5,10],[10,20],[20,110]].map(([south,north],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[rect(-5,south,5,north)]
  }))});

test('DR recovers from a blocked wall slide within the same area and stride',()=>{
  const areas=normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(-2,-2,2,110),rect(.3,5.01,1.5,8)]}
  ]});
  const previous={...geo(.86,5),wallSlide:true};
  const input={previous,raw:raw(.86,5.7,0),areas,meters:.7,coordinates:route,along:5.054};
  const result=constrainWalkingDr(input);
  assert.ok(result?.corrected);
  assert.ok(distance(previous,result.geo)<=.71);
  assert.ok(distance(result.geo,geo(0,5))<.2);
  const next={...result.geo,lat:result.geo.lat+.7/111195,heading:0};
  assert.ok(check(result.geo,next,areas,.7,route,4.9)?.geo.lat>result.geo.lat);
  assert.equal(constrainWalkingDr({...input,boundaries:[5.03]}),null);
  const divided=normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(.3,-2,2,5.01)]},
    {type:'Polygon',areaId:2,coordinates:[rect(-2,-2,.3,110)]}
  ]});
  assert.equal(constrainWalkingDr({...input,areas:divided}),null);
});

test('DR can approach a certified door over two bounded steps before crossing',()=>{
  const areas=snapshot();
  const doors=certifiedRouteDoors([passage],route,'leg',0,areas);
  const start=geo(.65,9.34);
  const target=raw(.65,10.04,0);
  const first=check(start,target,areas,.7,route,9.34,doors);
  assert.ok(first?.corrected);
  assert.ok(distance(start,first.geo)<=.71);
  assert.ok(first.geo.lat<geo(0,10).lat);
  assert.ok(distance(first.geo,geo(0,10))<.25);
  const second=check(first.geo,raw(.16,10.54,0),areas,.7,route,9.34,doors);
  assert.ok(second?.geo.lat>=geo(0,10).lat-1e-8);
  const third=check(second.geo,raw(0,10.7,0),areas,.7,route,10,doors);
  assert.ok(third?.geo.lat>geo(0,10).lat);
  const revoked=check(start,target,snapshot([]),.7,route,9.34,doors);
  assert.ok(!revoked || distance(revoked.geo,geo(0,10))>.25);
});

test('directional credentials bind the live snapshot, route, area pair, access point and segment',()=>{
  const areas=snapshot();
  const certify=(step=passage,data=areas)=>certifiedRouteDoors([step],route,'leg',0,data);
  const credentials=certify();
  assert.ok(legalRouteInterval(route,9,11,areas,credentials));
  assert.ok(!legalRouteInterval(route,11,9,areas,credentials));
  assert.ok(!legalRouteInterval(route,10,9,areas,credentials));
  assert.ok(!legalRouteInterval(route,9,11,snapshot([]),credentials));
  assert.ok(!legalRouteInterval([...route],9,11,areas,credentials));
  assert.ok(!legalRouteInterval(route,9,11,areas,[10]));
  for (const change of [{doorId:43},{accessId:8},{floor:1},{segmentId:'other'},
    {fromAreaId:2,toAreaId:1},{authorized:false},{services:{walking:false}}]) {
    assert.equal(certify({...passage,...change}).length,0);
  }
  for(const grants of [[],[grant,grant],[{...grant,point:xy(1,10)}],[{...grant,floor:1}]]) {
    assert.equal(certify(passage,snapshot(grants)).length,0);
  }
  assert.equal(legalWalkingFix(geo(0,11),geo(0,9),route,areas,credentials),false);
  assert.equal(legalWalkingFix(geo(2,9),geo(2,11),route,areas,credentials),false);
  const reverse=check(geo(0,10.3),raw(0,9.6,180),areas,.7,route,10.3,credentials);
  assert.ok(!reverse || reverse.geo.lat>=geo(0,10).lat);
});

test('live snapshots allow lateral departure inside a room but no hole, wall or denied correction',()=>{
  const areas=snapshot([]);
  assert.equal(check(geo(0,5),raw(.7,5,90),areas,.7,route,5).corrected,false);
  const blocked=check(geo(0,9.7),raw(0,10.4,0),areas,.7,route,9.7,certifiedRouteDoors([passage],route,'leg',0,areas));
  assert.ok(!blocked || (blocked.geo.lat<geo(0,10).lat && distance(geo(0,9.7),blocked.geo)<=.71));
  const perforated=normalizeWalkableAreas({areas:[{type:'Polygon',areaId:1,
    coordinates:[rect(-5,-5,5,10),rect(-1,4,1,6)]}]});
  assert.equal(legalRouteInterval(route,3,7,perforated),false);
  assert.equal(normalizeWalkableAreas({areas:[{type:'Polygon',coordinates:[[xy(0,0),xy(0,1),xy(0,2),xy(0,0)]]}]}),null);
});

test('GPS recovery cannot skip the expected door or claim arrival across a revoked threshold',()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:true});
  const second={...grant,doorId:43,accessId:8,fromAreaId:2,toAreaId:3,point:xy(0,20)};
  const later={...passage,...second,routeM:.2,coord:{lon:lng,lat:geo(0,20).lat}};
  const areas=snapshot([grant,second]);
  const steps=[{type:'stepStart',floor:0,segmentId:'leg',routeM:0},passage,later,
    {type:'stepArriveDestination',floor:0,segmentId:'leg',routeM:1}];
  const tracker=new NavigationProgressTracker();
  const anchor={...geo(0,0),timestamp:100000,accuracy:1};
  const update=(now,fix,walkableAreas)=>tracker.update({coordinates:route,steps,currentStep:0,context:'leg',
    mode:'walk',floor:0,now,walkableAreas,gpsWalk:{anchor,fix,distance:0}});
  update(100000,null,areas);
  for(const [batch,data] of [areas,snapshot([second]),null].entries()) {
    for(let i=0;i<5;i++){
      const now=180000+i*2000+batch*20000;
      const result=update(now,{...geo(0,100),timestamp:now,accuracy:1},data);
      assert.ok(!result.walkingFix && !result.arrived && !result.askArrival && !result.rerouteFix);
      assert.equal(tracker.passedDoors,0);
    }
  }
});

test('two physical passages consume one grant each and keep the guide moving',()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:false});
  const second={...grant,doorId:43,accessId:8,fromAreaId:2,toAreaId:3,point:xy(0,20)};
  const areas=snapshot([grant,second]);
  const steps=[{type:'stepStart',floor:0,segmentId:'leg',routeM:0},passage,
    {...passage,...second,routeM:.2,coord:{lon:lng,lat:geo(0,20).lat}},
    {type:'stepArriveDestination',floor:0,segmentId:'leg',routeM:1}];
  const tracker=new NavigationProgressTracker();
  let currentStep=0;
  for(let i=1;i<=35;i++){
    const now=100000+i*600;
    const result=tracker.update({coordinates:route,steps,currentStep,context:'leg',mode:'walk',floor:0,
      now,walkableAreas:areas,measurement:{...raw(0,i*.7,0),timestamp:now,positionTimestamp:now,
        distanceSinceAnchor:i*.7,accuracy:3,trusted:true,source:'dead_reckoning'}});
    assert.equal(tracker.passedDoors,Math.floor(i*.7/10),'step '+i);
    currentStep=result.nextStep;
  }
  assert.ok(tracker.along>24);
});

test('single-floor guide steps can certify a door on server segment zero',()=>{
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:false});
  const routeSteps=[
    {type:'stepStart',floor:0,segmentId:0,routeM:0},
    {...passage,segmentId:0},
    {type:'stepArriveDestination',floor:0,segmentId:0,routeM:1}
  ];
  const steps=[
    {type:'stepPassDoor',fromM:0,toM:.1,routeStep:routeSteps[1]},
    {type:'stepArriveDestination',fromM:.1,toM:1,routeStep:routeSteps[2]}
  ];
  for (const allow of [true,false]) {
    const walkableAreas=snapshot(allow?[grant]:[]);
    const tracker=new NavigationProgressTracker();
    let currentStep=0;
    for(let i=1;i<=19;i++){
      const now=100000+i*600;
      const result=tracker.update({coordinates:route,steps,routeSteps,currentStep,context:'route|0|0',
        mode:'walk',floor:0,now,walkableAreas,measurement:{...raw(0,i*.7,0),timestamp:now,
          positionTimestamp:now,distanceSinceAnchor:i*.7,accuracy:3,trusted:true,source:'dead_reckoning'}});
      currentStep=result.nextStep;
    }
    assert.equal(tracker.passedDoors,allow?1:0);
    assert.equal(tracker.along>10,allow);
  }
});

const settleGeometry = () => new Promise(resolve => setImmediate(resolve));
function responseFor(url, overrides = {}) {
  const params = new URL(url).searchParams;
  const floor = Number(params.get('floor'));
  const rooms = [[-5,10],[10,110]].map(([south,north],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[rect(-5,south,5,north)]
  }));
  return {ok:true, json:async()=>({floor,gender:params.get('gender'),snapshot:params.get('snapshot'),
    areas:rooms,doors:[{...grant,floor}],...overrides})};
}

function tripTest(t, fetcher, steps = [], cache) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});
  const trip = createWalkableTrip(route, 'male', steps, cache);
  t.after(() => {trip.close(); globalThis.fetch = original;});
  trip.watch(0);
  return trip;
}

test('timeout preserves same-room motion while revoking live and certified door access immediately', async t => {
  let calls = 0;
  const trip = tripTest(t, async (url,{signal}) => {
    if (++calls === 2) return new Promise((_,reject) => signal.addEventListener('abort',()=>reject(signal.reason)));
    return responseFor(url);
  });
  await settleGeometry();
  const read = () => trip.read(0,'male',route);
  const a = geo(0,9.7), b = geo(0,10.3);
  const live = read().areas;
  const credentials = certifiedRouteDoors([passage],route,'leg',0,live);
  assert.equal(credentials.length,1);
  assert.ok(legalLiveDoorCrossing(a,b,live,.7));
  t.mock.timers.tick(15000);
  t.mock.timers.tick(9999);
  assert.equal(read().areas,live);
  t.mock.timers.tick(1);
  await settleGeometry();
  const local = read().areas;
  assert.ok(isLocalGeometry(local));
  assert.equal(read().live,false);
  assert.equal(hasLiveFloor(local,0),false);
  assert.ok(check(geo(.8,2),raw(.8,2.7,0),local,.7).geo);
  assert.ok(!legalLiveDoorCrossing(a,b,local,.7));
  assert.ok(!legalWalkingFix(a,b,route,local,credentials,.7,1));
  assert.ok(!legalRouteInterval(route,9,11,local,credentials));
  assert.deepEqual(certifiedRouteDoors([passage],route,'leg',0,local),[]);
  assert.equal(trip.read(0,'female',route),null);
  assert.equal(trip.read(0,'male',route.slice()),null);
  t.mock.timers.tick(1000);
  await settleGeometry();
  assert.ok(read().live && legalLiveDoorCrossing(a,b,read().areas,.7));
  assert.ok(!legalRouteInterval(route,9,11,read().areas,credentials));
});

test('suspended timers cannot extend the lifetime of door grants or restore them on clock rollback', async t => {
  const trip = tripTest(t, async url => responseFor(url));
  await settleGeometry();
  const snapshot = trip.read(0,'male',route);
  assert.ok(snapshot.live);
  assert.ok(isLocalGeometry(trip.read(0,'male',route,snapshot.at + 30001).areas));
  assert.equal(trip.read(0,'male',route,snapshot.at).live,false);
});

test('prepare only route floors, keep geometry on pause and never accept background door grants', async t => {
  const requested = [];
  let offline = false;
  const trip = tripTest(t, async url => {
    requested.push(Number(new URL(url).searchParams.get('floor')));
    if (offline) throw new TypeError('network');
    return responseFor(url);
  }, [{floor:0,toFloor:-1},{floor:-1},{floor:null}]);
  await settleGeometry();
  assert.deepEqual(requested,[0,-1]);
  assert.equal(trip.read(-1,'male',route),null);
  offline = true;
  const pause = trip.watch(-1);
  await settleGeometry();
  const saved = trip.read(-1,'male',route);
  assert.ok(saved && !saved.live && isLocalGeometry(saved.areas));
  assert.ok(!legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),saved.areas,.7));
  assert.equal(trip.read(0,'male',route),null);
  pause();
  assert.equal(trip.read(-1,'male',route),null);
  trip.watch(0);
  await settleGeometry();
  assert.ok(isLocalGeometry(trip.read(0,'male',route).areas));
  trip.close();
  assert.equal(trip.read(0,'male',route),null);
});

test('a late disk result cannot overwrite a live empty floor or revive explicitly denied geometry', async t => {
  let finish, calls = 0;
  const cache = {
    activate:()=>new Promise(resolve=>{finish=resolve;}),
    put:(floor,areas)=>localWalkableGeometry(areas,floor),remove:()=>{},close:()=>{}
  };
  const trip = tripTest(t, async url => ++calls===1 ? responseFor(url,{areas:[],doors:[]}) :
    {ok:false,status:403}, [], cache);
  await settleGeometry();
  finish({areas:localWalkableGeometry(snapshot(),0),at:90000});
  await settleGeometry();
  assert.deepEqual(trip.read(0,'male',route).areas,[]);
  t.mock.timers.tick(15000);
  await settleGeometry();
  assert.equal(trip.read(0,'male',route),null);
});

test('a failed refresh cannot resurrect revoked geometry or an earlier trip', async t => {
  let calls = 0;
  const trip = tripTest(t, async url => {
    if (++calls === 1) return responseFor(url);
    if (calls === 2) return responseFor(url,{areas:[],doors:[]});
    throw new TypeError('offline');
  });
  await settleGeometry();
  for (let i=0;i<2;i++) { t.mock.timers.tick(15000); await settleGeometry(); }
  assert.equal(trip.read(0,'male',route).live,false);
  assert.deepEqual(trip.read(0,'male',route).areas,[]);
  trip.close();
  const next = createWalkableTrip(route,'male');
  next.watch(0);
  await settleGeometry();
  assert.equal(next.read(0,'male',route),null);
  next.close();
});

test('a ten-second timeout and sustained network loss preserve all 260 strides', async t => {
  let count=0;
  const trip=tripTest(t,async (url,{signal})=>{
    if (++count === 1) return responseFor(url,{doors:[],areas:[
      {type:'Polygon',areaId:1,coordinates:[rect(-4,-2,4,410)]}
    ]});
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  });
  await settleGeometry();
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:true,warning_uncertainty_m:100});
  const tracker=new NavigationProgressTracker();
  const coordinates=[xy(0,0),xy(0,400)];
  const steps=[{type:'stepStart',floor:0,segmentId:1,fromM:0},{type:'stepArriveDestination',floor:0,segmentId:1,fromM:1}];
  const anchor={...geo(.8,0),timestamp:Date.now(),accuracy:3};
  let pos=anchor;
  tracker.walkDistance=0;
  tracker.snappedGeo=tracker.drGeometryPosition=anchor;
  for(let i=1;i<=260;i++){
    t.mock.timers.tick(i===1 ? 300 : 600);
    await settleGeometry();
    const now=Date.now();
    const data=trip.read(0,'male',route,now);
    assert.equal(data.live,i<=42);
    const dr={...pos,lat:pos.lat+.7/111195,timestamp:now,heading:0,accuracy:3+i*.21,trusted:true,
      source:'dead_reckoning',positionTimestamp:now,distanceSinceAnchor:i*.7};
    const p=tracker.update({mode:'walk',floor:0,currentStep:0,steps,coordinates,context:'offline',
      walkableAreas:data.areas,now,doorPassages:[],
      gpsWalk:{anchor,trustedAnchor:anchor,distance:i*.7,stepTimestamp:now,dr}});
    assert.ok(!p.geometryCorrection && !p.arrived && !p.drReroute);
    pos=dr;
    if (i>=35) assert.ok(Math.abs(tracker.along-i*.7)<.05,'step '+i);
  }
  assert.ok(count>2);
});

test('a late successful response after a suspended timeout cannot grant access', async t => {
  const trip=tripTest(t,async url=>{
    t.mock.timers.setTime(110001);
    return responseFor(url);
  });
  await settleGeometry();
  assert.equal(trip.read(0,'male',route),null);
});

test('readiness waits for the response body, not HTTP headers, and reports an initial timeout', async t => {
  let calls = 0;
  const trip = tripTest(t, async (url,{signal}) => {
    if (++calls > 1) return responseFor(url);
    return { ok:true, json:() => new Promise((_,reject) =>
      signal.addEventListener('abort',()=>reject(signal.reason))) };
  });
  await settleGeometry();
  assert.equal(trip.preparation(),'preparing');
  t.mock.timers.tick(10000);
  await settleGeometry();
  assert.equal(trip.preparation(),'limited');
  assert.equal(trip.read(0,'male',route),null);
  t.mock.timers.tick(1000);
  await settleGeometry();
  assert.equal(trip.preparation(),'ready');
  assert.ok(trip.read(0,'male',route).areas.length);
});

test('preview readiness requires nonempty geometry on every route floor and retries a missing floor', async t => {
  const requests = [];
  let otherFloorCalls = 0;
  const trip = tripTest(t, async url => {
    const floor = Number(new URL(url).searchParams.get('floor'));
    requests.push(floor);
    return floor === -1 && ++otherFloorCalls === 1
      ? responseFor(url,{areas:[],doors:[]}) : responseFor(url);
  }, [{floor:0,toFloor:-1}]);
  assert.equal(trip.preparation(),'preparing');
  await settleGeometry();
  assert.equal(trip.preparation(),'limited');
  assert.deepEqual(requests,[0,-1]);
  t.mock.timers.tick(15000);
  await settleGeometry();
  assert.equal(trip.preparation(),'ready');
  assert.deepEqual(requests,[0,-1,0,-1]);
  assert.equal(trip.read(-1,'male',route),null);
});

test('prepared constraints survive a failed refresh but an explicit invalidation changes readiness', async t => {
  let calls=0;
  const trip=tripTest(t,async url=>{
    if (++calls===1) return responseFor(url);
    if (calls===2) throw new TypeError('offline');
    return {ok:false,status:403};
  });
  await settleGeometry();
  assert.equal(trip.preparation(),'ready');
  t.mock.timers.tick(15000);
  await settleGeometry();
  assert.equal(trip.preparation(),'ready');
  assert.equal(trip.read(0,'male',route).live,false);
  t.mock.timers.tick(1000);
  await settleGeometry();
  assert.equal(trip.preparation(),'limited');
  assert.equal(trip.read(0,'male',route),null);
});

test('cancelled preview cannot announce readiness or leak late geometry to another selection', async t => {
  const original=globalThis.fetch;
  let deliver;
  const updates=[];
  globalThis.fetch=async url=>({ok:true,json:()=>new Promise(resolve=>{
    deliver=async()=>resolve(await responseFor(url).json());
  })});
  const trip=createWalkableTrip(route,'male',[],undefined,(status,floor)=>updates.push([status,floor]));
  t.after(()=>{trip.close();globalThis.fetch=original;});
  trip.watch(0);
  await settleGeometry();
  assert.deepEqual(updates,[['preparing',0]]);
  trip.close();
  await deliver();
  await settleGeometry();
  assert.deepEqual(updates,[['preparing',0]]);
  assert.equal(trip.read(0,'male',route),null);
});

function leaseResponse(url, {offline=true,ttl=10800000,doors,version='a'.repeat(64),extra={},boundary=10}={}) {
  const params=new URL(url).searchParams;
  const floor=Number(params.get('floor'));
  const {point,...door}=grant;
  const areas=[[-5,boundary],[boundary,210]].map(([south,north],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[rect(-5,south,5,north)]
  }));
  const issuedAt=Date.now();
  return {ok:true,json:async()=>({floor,gender:params.get('gender'),snapshot:params.get('snapshot'),
    mode:'walk',protocol:'walk-v1',issuedAt,expiresAt:issuedAt+ttl,layoutVersion:version,
    layout:params.get('layoutVersion')===version ? null : JSON.stringify({areas,points:[[grant.accessId,xy(0,boundary)]]}),
    doors:doors??[{...door,floor,offline}],...extra})};
}

test('cached public access keeps direction and exact point after disconnect, then expires without renewal', async t=>{
  let calls=0;
  const trip=tripTest(t,async url=>{
    if (++calls>1) throw new TypeError('offline');
    return leaseResponse(url);
  });
  await settleGeometry();
  const read=(now)=>trip.read(0,'male',route,now);
  const old=certifiedRouteDoors([passage],route,'leg',0,read().areas);
  t.mock.timers.tick(15000);
  await settleGeometry();
  const {areas,leased,live}=read();
  assert.ok(leased && !live);
  const a=geo(0,9.7), b=geo(0,10.3);
  assert.ok(legalLiveDoorCrossing(a,b,areas,.7));
  assert.ok(!legalLiveDoorCrossing(b,a,areas,.7));
  assert.ok(!legalLiveDoorCrossing(geo(2,9.7),geo(2,10.3),areas,.7));
  assert.ok(!legalRouteInterval(route,9,11,areas,old));
  assert.equal(certifiedRouteDoors([passage],route,'leg',0,areas).length,1);
  assert.equal(certifiedRouteDoors([{...passage,accessId:8}],route,'leg',0,areas).length,0);
  assert.equal(read(100000+10800000-1).leased,true);
  assert.equal(read(100000+10800000).leased,false);
  assert.equal(read().leased,false);
});

test('same version revalidates permissions and a later transport failure cannot undo revocation',async t=>{
  let calls=0;
  const trip=tripTest(t,async url=>{
    if (++calls===1) return leaseResponse(url);
    if (calls===2) {
      assert.equal(new URL(url).searchParams.get('layoutVersion'),'a'.repeat(64));
      return leaseResponse(url,{doors:[]});
    }
    throw new TypeError('offline');
  });
  await settleGeometry();
  const read=()=>trip.read(0,'male',route);
  const valid=()=>legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),read().areas,.7);
  assert.ok(valid());
  t.mock.timers.tick(15000);await settleGeometry();
  assert.ok(read().live && !valid());
  t.mock.timers.tick(15000);await settleGeometry();
  assert.ok(!read().leased && !valid());
});

test('online-only doors never inherit offline grants, even after pause or clock rollback',async t=>{
  let calls=0;
  const trip=tripTest(t,async url=>{
    if (++calls===1) return leaseResponse(url,{offline:false});
    throw new TypeError('offline');
  });
  await settleGeometry();
  const read=()=>trip.read(0,'male',route);
  assert.ok(legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),read().areas,.7));
  trip.watch(0);await settleGeometry();
  assert.ok(isLocalGeometry(read().areas));
  assert.ok(!legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),read().areas,.7));
});

test('a session may reuse a public door but never a previous route certificate or another user',async t=>{
  const {walkingSessionFor}=await import('../src/services/walkingAccess.js');
  const old=globalThis.fetch;
  let offline=false;
  globalThis.fetch=async url=>{
    if (offline) throw new TypeError('offline');
    return leaseResponse(url);
  };
  const make=(key,session)=>createWalkableTrip(key,'male',[],undefined,undefined,session);
  const session=walkingSessionFor(1,123,'male');
  const first=make(route,session);
  t.after(()=>{first.close();globalThis.fetch=old;});
  first.watch(0);await settleGeometry();
  const doors=certifiedRouteDoors([passage],route,'leg',0,first.read(0,'male',route).areas);
  first.close();offline=true;
  const next=route.slice(), second=make(next,session);
  t.after(()=>second.close());
  second.watch(0);await settleGeometry();
  const read=()=>second.read(0,'male',next);
  assert.ok(read().leased);
  assert.ok(!legalRouteInterval(route,9,11,read().areas,doors));
  assert.equal(second.read(0,'female',next),null);
  assert.equal(second.read(1,'male',next),null);
  assert.equal(second.read(0,'male',route),null);
  const third=make(next,walkingSessionFor(2,456,'male'));
  t.after(()=>third.close());
  third.watch(0);await settleGeometry();
  assert.equal(third.read(0,'male',next),null);
  assert.ok(!read().leased);
});

test('floor prefetch uses only server-authorized offline doors, reconnect applies a changed layout',async t=>{
  const listeners=new Map();
  const backup=[globalThis.addEventListener,globalThis.removeEventListener];
  globalThis.addEventListener=(name,cb)=>listeners.set(name,cb);
  globalThis.removeEventListener=(name,cb)=>{if(listeners.get(name)===cb) listeners.delete(name);};
  t.after(()=>{[globalThis.addEventListener,globalThis.removeEventListener]=backup;});
  let mode='initial';
  const trip=tripTest(t,async url=>{
    if(mode==='offline')throw new TypeError('offline');
    return leaseResponse(url,mode==='changed'?{version:'b'.repeat(64),boundary:12}:{});
  },[{floor:0,toFloor:1}]);
  await settleGeometry();mode='offline';
  trip.watch(1);await settleGeometry();
  const read=()=>trip.read(1,'male',route);
  assert.ok(read().leased && !read().live);
  assert.ok(legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),read().areas,.7));
  mode='changed';listeners.get('online')();await settleGeometry();
  assert.ok(read().live);
  assert.ok(!legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),read().areas,.7));
  assert.ok(legalLiveDoorCrossing(geo(0,11.7),geo(0,12.3),read().areas,.7));
  trip.close();assert.equal(listeners.size,0);
});

for (const [label,reply] of [
  ['denied',()=>({ok:false,status:403})],
  ['oversized TTL',url=>leaseResponse(url,{ttl:10800001})],
  ['incorrect scope',url=>leaseResponse(url,{extra:{gender:'female'}})],
  ['unrecognized cached version',url=>leaseResponse(url,{extra:{layoutVersion:'b'.repeat(64),layout:null}})]
]) test('invalid access cannot reuse previous lease: '+label,async t=>{
  let calls=0;
  const trip=tripTest(t,async url=>++calls===1?leaseResponse(url):reply(url));
  await settleGeometry();
  t.mock.timers.tick(15000);await settleGeometry();
  assert.equal(trip.read(0,'male',route),null);
});

for (const offline of [true,false]) test('38.22m boundary over 154m of simulated steps, offline grant='+offline,async t=>{
  let calls=0;
  const boundary=38.22018061950508;
  const trip=tripTest(t,async url=>{
    if(++calls>1) throw new TypeError('offline');
    return leaseResponse(url,{boundary,offline});
  });
  await settleGeometry();
  setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:true,warning_uncertainty_m:100});
  const tracker=new NavigationProgressTracker();
  const coordinates=[xy(0,0),xy(0,200)];
  const door={...passage,routeM:boundary/200,coord:{lon:lng,lat:geo(0,boundary).lat}};
  const steps=[{type:'stepStart',floor:0,segmentId:'leg',routeM:0},door,
    {type:'stepArriveDestination',floor:0,segmentId:'leg',routeM:1}];
  const anchor={...geo(0,0),timestamp:Date.now(),accuracy:3};
  tracker.walkDistance=0;
  tracker.snappedGeo=tracker.drGeometryPosition=anchor;
  let currentStep=0;
  for(let i=1;i<=220;i++){
    t.mock.timers.tick(600);await settleGeometry();
    const now=Date.now(), data=trip.read(0,'male',route);
    const dr={...geo(0,i*.7),timestamp:now,heading:0,accuracy:3+i*.21,trusted:true,
      source:'dead_reckoning',positionTimestamp:now,distanceSinceAnchor:i*.7};
    const p=tracker.update({mode:'walk',floor:0,currentStep,steps,coordinates,context:'offline',
      walkableAreas:data.areas,now,doorPassages:[door],
      gpsWalk:{anchor,trustedAnchor:anchor,distance:i*.7,stepTimestamp:now,dr}});
    currentStep=p.nextStep;
    assert.ok(!p.arrived && !p.drReroute);
    if(i===55) assert.equal(data.leased,offline);
  }
  assert.equal(tracker.passedDoors,offline ? 1 : 0);
  assert.ok(offline ? tracker.along>153 : tracker.along<boundary);
});

test('a clock rollback cannot reactivate a lease, and local constraints expire at 24 hours',async t=>{
  const trip=tripTest(t,async url=>leaseResponse(url));
  await settleGeometry();
  const read=now=>trip.read(0,'male',route,now);
  assert.ok(read(131000).leased);
  assert.ok(!read(130000).leased);
  assert.ok(!read(132000).leased);
  assert.equal(read(100000+86400000),null);
  assert.equal(read(133000),null);
});

test('a successful refresh renews a short lease but a timeout cannot extend it',async t=>{
  let calls=0;
  const trip=tripTest(t,async (url,{signal})=>{
    if (++calls<=2) return leaseResponse(url,{ttl:26000});
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  });
  await settleGeometry();
  for (const delay of [15000,15000,10000]) {
    t.mock.timers.tick(delay);
    await settleGeometry();
  }
  assert.ok(trip.read(0,'male',route).leased);
  assert.ok(!trip.read(0,'male',route,141000).leased);
});

test('server zero TTL keeps live access but cannot issue offline access',async t=>{
  let calls=0;
  const trip=tripTest(t,async url=>{
    if (++calls===1) return leaseResponse(url,{ttl:0});
    throw new TypeError('offline');
  });
  await settleGeometry();
  assert.equal(trip.read(0,'male',route).live,true);
  t.mock.timers.tick(15000);
  await settleGeometry();
  assert.ok(isLocalGeometry(trip.read(0,'male',route).areas));
});

test('unchanged versions renew access without resending the layout or door list; mismatches revoke it',async t=>{
  const accessVersion='c'.repeat(64);
  let calls=0;
  const trip=tripTest(t,async url=>{
    const params=new URL(url).searchParams;
    if (++calls===1) {
      assert.equal(params.has('accessVersion'),false);
      return leaseResponse(url,{ttl:20000,extra:{accessVersion}});
    }
    assert.equal(params.get('accessVersion'),accessVersion);
    assert.equal(params.get('layoutVersion'),'a'.repeat(64));
    if (calls===3) throw new TypeError('offline');
    return leaseResponse(url,{ttl:20000,extra:{doors:null,accessVersion:calls===2?accessVersion:'d'.repeat(64)}});
  });
  const read=()=>trip.read(0,'male',route);
  await settleGeometry();
  const initial = read().areas;
  t.mock.timers.tick(15000);await settleGeometry();
  assert.ok(read().live);
  const revalidated = read().areas;
  assert.notEqual(revalidated,initial);
  assert.ok(sameObservedWalkingAccess(initial,revalidated));
  t.mock.timers.tick(15000);await settleGeometry();
  assert.ok(read().leased);
  assert.ok(!sameObservedWalkingAccess(revalidated,read().areas));
  assert.ok(legalLiveDoorCrossing(geo(0,9.7),geo(0,10.3),read().areas,.7));
  t.mock.timers.tick(1000);await settleGeometry();
  assert.equal(read(),null);
});

test('search beyond one stride only approaches a reachable authorized entrance on the source side',()=>{
  const policy={...DEFAULT_NAVIGATION_POLICY,marker_snap_m:10,route_window_m:6};
  const previous=geo(1.403,9.607);
  // A recess blocks the perpendicular projection but not the diagonal entry.
  const areas=normalizeWalkableAreas({floor:0,doors:[grant],areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(-5,-5,5,10),rect(.3,9.5,.6,9.7)]},
    {type:'Polygon',areaId:2,coordinates:[rect(-5,10,5,110)]}
  ]});
  const doors=certifiedRouteDoors([passage],route,'leg',0,areas);
  const input={previous,raw:{...raw(.913,10.107,316),trusted:true,accuracy:3},
    areas,doors,policy,coordinates:route,along:9.607,meters:.7};
  const first=constrainWalkingDr(input);
  assert.ok(first?.corrected && !first.crossing && !first.wallSlide);
  assert.ok(distance(previous,first.geo)<=.701);
  assert.ok(first.geo.lat<geo(0,10).lat);
  assert.ok(distance(first.geo,geo(0,10))<.77);
  for(const change of [{areas:snapshot([])},{doors:[]},
    {raw:{...input.raw,trusted:false}},{raw:{...input.raw,bridged:true}},
    {raw:{...input.raw,accuracy:policy.warning_uncertainty_m}},
    {policy:{...policy,route_window_m:1}},{raw:{...raw(1.893,10.107,44),trusted:true,accuracy:3}}]){
    const held=constrainWalkingDr({...input,...change});
    assert.ok(!held || (!held.crossing && distance(held.geo,geo(0,10))>.8));
  }
});

const measuredOpening = width => ({accessId:7,provenance:'measured_verified',endpoints:[xy(-width/2,10),xy(width/2,10)]});
const orderedStep = (areas,x,options={}) => {
  const doors=certifiedRouteDoors([passage],route,'leg',0,areas,'walk',0,true);
  return constrainWalkingDr({previous:geo(x,9.7),raw:{...raw(x,10.4,0),trusted:true,accuracy:2},
    meters:.7,coordinates:route,along:9.7,policy:DEFAULT_NAVIGATION_POLICY,doors,areas,...options});
};

function held(step) {
  assert.ok(!step || (!step.crossing && step.geo.lat<=geo(0,10).lat));
}

test('only the active route may use measured or bounded unknown width, including a diagonal stride',()=>{
  for (const [width,x,allowed] of [[8,3,true],[12,-5,true],[.8,.6,false],[.8,.3,true],
    [null,1.8,true],[null,-1.8,true],[null,2.01,false],[null,-2.01,false]]) {
    const areas=normalizeWalkableAreas({floor:0,doors:[{...grant,...(width ? {opening:measuredOpening(width)} : {})}],
      areas:[[-5,10],[10,110]].map(([s,n],i)=>({type:'Polygon',areaId:i+1,coordinates:[rect(-9,s,9,n)]}))});
    const step=orderedStep(areas,x);
    assert.equal(step?.crossing?.accessId===7,allowed,String([width,x]));
    if (allowed) assert.deepEqual(step.geo,geo(x,10.4));
    else assert.ok(!step || step.geo.lat<=geo(0,10).lat);
    if (Math.abs(x)>.75) {
      assert.ok(!legalLiveDoorCrossing(geo(x,9.7),geo(x,10.4),areas,Infinity));
      held(orderedStep(areas,x,{doors:[]}));
    }
  }
  const areas=snapshot();
  const diagonal=orderedStep(areas,1.6,{raw:{...raw(1.9,10.33,25),trusted:true,accuracy:2}});
  assert.equal(diagonal.crossing.accessId,7);
  held(orderedStep(areas,1.8,{raw:{...raw(1.8,10.4,90),trusted:true,accuracy:2}}));
});

test('measured geometry needs provenance, the exact ID, a shared straight boundary and a unique grant',()=>{
  const base=measuredOpening(8);
  for (const opening of [null,{...base,provenance:'display'},{...base,provenance:undefined},
      {...base,accessId:77},{...base,endpoints:[xy(-4,10),xy(4,10.01)]},
      {...base,endpoints:[xy(1,10),xy(4,10)]},measuredOpening(14)]) {
    const areas=snapshot([{...grant,opening}]);
    assert.equal(certifiedRouteDoors([passage],route,'leg',0,areas).length,0);
    held(orderedStep(areas,1.5));
  }
  const areas=snapshot([{...grant,opening:{...base,provenance:'measured_verified'}}]);
  assert.equal(orderedStep(areas,3).crossing.accessId,7);
  const stale=certifiedRouteDoors([passage],route,'leg',0,areas);
  held(orderedStep(snapshot(),1.8,{doors:stale}));
  held(orderedStep(areas,3,{coordinates:route.slice()}));
  for (const grants of [[],[{...grant,authorized:false}],[grant,{...grant,doorId:43}], [{...grant,floor:1}],
      [{...grant,accessId:8}], [{...grant,point:xy(.16,10)}],[{...grant,fromAreaId:2,toAreaId:1}]]) {
    held(orderedStep(snapshot(grants),1.8));
  }
});

test('clip just the affected flank at vertices, third rings, holes, and competing portals',()=>{
  const floor=(source,target,extra=[])=>normalizeWalkableAreas({floor:0,doors:[grant],areas:[
    {type:'Polygon',areaId:1,coordinates:source},{type:'Polygon',areaId:2,coordinates:target},...extra]});
  const a=rect(-5,-5,5,10), b=rect(-5,10,5,110);
  for (const areas of [
    floor([a],[[b[0],xy(1,10),...b.slice(1)]]),
    floor([a],[b],[{type:'Polygon',areaId:3,coordinates:[rect(.9,9,1.1,11)]}]),
    floor([a,rect(.9,9.5,1.1,10)],[b]),
    snapshot([grant,{...grant,doorId:43,accessId:8,point:xy(3,10)}]),
    snapshot([grant,{...grant,doorId:43,accessId:8,point:xy(3,10),
      opening:{accessId:8,provenance:'measured_verified',endpoints:[xy(1.5,10),xy(4,10)]}}])
  ]) {
    held(orderedStep(areas,1.8));
    assert.equal(orderedStep(areas,-1.8)?.crossing?.accessId,7);
  }
  const corner=floor([a],[[b[0],xy(0,10),...b.slice(1)]]);
  held(orderedStep(corner,1.8));
  const obstruction=floor([a,rect(1.7,9.8,1.9,9.9)],[b]);
  held(orderedStep(obstruction,1.8));
  const gap=floor([a],[rect(-5,10.01,5,110)]);
  held(orderedStep(gap,1.8));
  const overlap=snapshot([{...grant,opening:measuredOpening(8)},{...grant,doorId:43,accessId:8,point:xy(3,10)}]);
  held(orderedStep(overlap,1.8));
});

test('a verified opening survives only the matching live and unexpired offline lease, never a reroute origin',async t=>{
  const layout=JSON.stringify({areas:[[-5,10],[10,110]].map(([s,n],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[rect(-6,s,6,n)]})),points:[[7,xy(0,10)]],
    openings:[[7,[xy(-4,10),xy(4,10)],'measured_verified']]});
  let calls=0;
  const trip=tripTest(t,async url=>{
    if (++calls>1) throw new TypeError('offline');
    return leaseResponse(url,{ttl:60000,extra:{layout}});
  });
  await settleGeometry();
  const read=()=>trip.read(0,'male',route);
  const live=read().areas;
  assert.equal(orderedStep(live,3).crossing.accessId,7);
  assert.equal(trip.read(0,'female',route),null);
  assert.equal(trip.read(1,'male',route),null);
  const origin={...geo(3,10.4),accuracy:1,timestamp:Date.now()};
  assert.equal(validWalkingOrigin(origin,geo(3,9.7),0,live,null,null,Date.now()),false);
  assert.equal(calls,1);
  t.mock.timers.tick(15000);await settleGeometry();
  assert.ok(read().leased);
  assert.equal(orderedStep(read().areas,3).crossing.accessId,7);
  t.mock.timers.tick(45000);await settleGeometry();
  assert.ok(!read().leased);
  held(orderedStep(read().areas,3));
});

test('a withheld neighbouring point remains a geometric stop without becoming a credential',async t=>{
  const layout=JSON.stringify({areas:[[-5,10],[10,110]].map(([s,n],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[rect(-6,s,6,n)]})),points:[[7,xy(0,10)],[8,xy(3,10)]]});
  const trip=tripTest(t,async url=>leaseResponse(url,{extra:{layout}}));
  await settleGeometry();
  const {areas}=trip.read(0,'male',route);
  assert.equal(orderedStep(areas,-1.8).crossing.accessId,7);
  held(orderedStep(areas,1.8));
  assert.ok(!legalLiveDoorCrossing(geo(3,9.7),geo(3,10.4),areas,1));
});

test('the route projector cannot turn a rejected, out-of-order or too narrow opening into a crossing',()=>{
  const narrow=snapshot([{...grant,opening:measuredOpening(.8)}]);
  const shifted=[xy(.6,0),xy(.6,100)];
  for (const live of [false,true]) {
    const doors=certifiedRouteDoors([passage],shifted,'leg',0,narrow,'route',0,live);
    assert.equal(doors.length,1);
    assert.ok(!legalRouteInterval(shifted,9.7,10.4,narrow,doors));
    assert.ok(!legalWalkingFix(geo(.6,9.7),geo(.6,10.4),shifted,narrow,doors,1,5));
  }
  const areas=snapshot();
  const reverse={previous:geo(1.8,10.4),raw:{...raw(1.8,9.7,180),accuracy:2,trusted:true}};
  const back=orderedStep(areas,1.8,reverse);
  assert.ok(!back || (!back.crossing && back.geo.lat>=geo(0,10).lat));
  for (const sequence of [[{...passage,isAllowed:false}],[{...passage,floor:1}],
    [{...passage,accessId:99},passage],[passage,{...passage,routeM:.09}]]) {
    const doors=certifiedRouteDoors(sequence,route,'leg',0,areas,'route',0,true);
    assert.equal(doors.length,0);
    held(orderedStep(areas,1.8,{doors}));
  }
});

test('slow conditional snapshots refresh from start, serialize prefetch and expire on either clock', async t=>{
  let mono=0, busy=0, peak=0;
  t.mock.method(performance,'now',()=>mono);
  const calls=[];
  const trip=tripTest(t,async (url,{signal})=>{
    const params=new URL(url).searchParams;
    calls.push([params.get('floor'),mono,params.has('layoutVersion')]);
    peak=Math.max(peak,++busy);
    try {
      const response=leaseResponse(url,{ttl:60000});
      await new Promise((resolve,reject)=>{
        setTimeout(resolve,8000);
        signal.addEventListener('abort',()=>reject(signal.reason));
      });
      return response;
    } finally {busy--;}
  },[{floor:0,toFloor:1}]);
  const tick=async ms=>{mono+=ms;t.mock.timers.tick(ms);await settleGeometry();};
  const read=()=>trip.read(0,'male',route);
  await settleGeometry();
  await tick(8000);
  assert.equal(read()?.live,true);
  assert.equal(read().at,100000);
  await tick(7000);
  await tick(1000);
  await tick(8000);
  assert.equal(read().at,116000);
  await tick(7000);
  assert.deepEqual(calls,[['0',0,false],['1',8000,false],['0',16000,true],['0',31000,true]]);
  assert.equal(peak,1);
  mono=46001;
  assert.equal(read().live,false);
  assert.ok(read().leased);
});

for(const kind of ['invalid','negativeTTL','revoked','late','cancelled','rollback']){
  test('delayed conditional response cannot restore a grant: '+kind,async t=>{
    let mono=0, finish, requests=0;
    t.mock.method(performance,'now',()=>mono);
    const trip=tripTest(t,async url=>{
      if(++requests===1)return leaseResponse(url);
      return new Promise(resolve=>{finish=()=>resolve(leaseResponse(url,{
        doors:kind==='revoked'?[]:undefined,
        extra:kind==='invalid'?{snapshot:'wrong'}:kind==='negativeTTL'?{issuedAt:9100000,expiresAt:9099999}:{issuedAt:1000,expiresAt:61000}
      }));});
    });
    await settleGeometry();
    t.mock.timers.tick(15000);await settleGeometry();
    t.mock.timers.tick(8000);
    if(kind==='cancelled')trip.close();
    if(kind==='late')mono=10001;
    if(kind==='rollback')t.mock.timers.setTime(114999);
    finish();await settleGeometry();
    const result=trip.read(0,'male',route);
    assert.equal(requests,2);
    if(kind==='revoked'){
      assert.ok(result?.live);
      assert.equal(certifiedRouteDoors([passage],route,'leg',0,result.areas).length,0);
    }else assert.ok(!result?.live);
  });
}


test('wall expiry counts the transfer and a rollback cannot restore live access',async t=>{
  const trip=tripTest(t,async url=>{
    const response=leaseResponse(url);
    t.mock.timers.setTime(109000);
    return response;
  });
  await settleGeometry();
  const read=now=>trip.read(0,'male',route,now);
  assert.ok(read(129999).live);
  assert.equal(read(130000).live,false);
  assert.equal(read(129999).live,false);
});

for (const issuedAt of [1000, 9100000]) {
  for (const ttl of [0, 7000, 20000]) {
    test(`server epoch ${issuedAt}, offline TTL ${ttl}: live access is independent, lease starts at request`, async t=>{
      let mono=0, calls=0;
      t.mock.method(performance,'now',()=>mono);
      const trip=tripTest(t,async url=>{
        if (++calls>1) throw new TypeError('offline');
        await new Promise(resolve=>setTimeout(resolve,8000));
        return leaseResponse(url,{extra:{issuedAt,expiresAt:issuedAt+ttl}});
      });
      const read=()=>trip.read(0,'male',route);
      const tick=async ms=>{mono+=ms;t.mock.timers.tick(ms);await settleGeometry();};
      await settleGeometry();
      await tick(8000);
      assert.ok(read()?.live);
      assert.equal(certifiedRouteDoors([passage],route,'leg',0,read().areas).length,1);
      await tick(7000);
      assert.equal(calls,2);
      assert.equal(read().live,false);
      assert.equal(read().leased,ttl>15000);
      if(ttl>15000){
        await tick(4999);
        assert.ok(read().leased);
        await tick(1);
      }
      assert.ok(!read().leased && isLocalGeometry(read().areas));
      assert.equal(certifiedRouteDoors([passage],route,'leg',0,read().areas).length,0);
    });
  }
}

test('roundoff at an exact shared edge preserves the real ordered opening at high DR uncertainty', () => {
  const turn = 43 * Math.PI / 180;
  const onFloor = (u,n) => xy(u*Math.cos(turn)-n*Math.sin(turn), 10+u*Math.sin(turn)+n*Math.cos(turn));
  const position = (u,n) => {
    const [lng,lat] = onFloor(u,n);
    return {lng,lat};
  };
  const extent = 1.298;
  const polygon = (s,n,lo=-extent,hi=extent) =>
    [onFloor(lo,s),onFloor(hi,s),onFloor(hi,n),onFloor(lo,n),onFloor(lo,s)];
  const dap = .000041;
  const path = [onFloor(0,-8),onFloor(0,8)];
  const door = {...passage, routeM:.5, coord:{lon:onFloor(0,dap)[0],lat:onFloor(0,dap)[1]}};
  const access = {...grant,point:onFloor(0,dap),bidirectional:false};
  const ground = ({doors=[access],portals,gap=0,hole=false,floor=0,overlap=false}={}) => normalizeWalkableAreas({
    floor, doors, portals, areas:[
      {type:'Polygon',areaId:1,coordinates:[polygon(-8,0),...(hole ? [polygon(-.015,-.005,.95,1.10)] : [])]},
      {type:'Polygon',areaId:2,coordinates:[polygon(gap,8)]},
      ...(overlap ? [{type:'Polygon',areaId:1,coordinates:[polygon(-1,1,-.2,.2)]}] : [])
    ]
  });
  const step = (areas,u=1.024,extra={}) => constrainWalkingDr({
    previous:position(u,-.02), raw:{...position(u,.68),heading:317,trusted:true,accuracy:112.5},
    areas, meters:.7, along:7.98, coordinates:path, policy:DEFAULT_NAVIGATION_POLICY,
    doors:certifiedRouteDoors([door],path,'leg',0,areas,'walk',0,true), ...extra
  });
  const valid = ground();
  assert.equal(legalLiveDoorCrossing(position(1.024,-.02),position(1.024,.68),valid,.82),false);
  assert.deepEqual(step(valid)?.crossing,{doorId:access.doorId,accessId:access.accessId});
  assert.deepEqual(step(valid)?.geo,position(1.024,.68));
  for (const [index,[areas,u]] of [
    [valid,extent], [valid,extent+.01],
    [ground({gap:.0004}),1.024], [ground({hole:true}),1.024], [ground({overlap:true}),1.024],
    [ground({floor:1}),1.024], [ground({doors:[]}),1.024],
    [ground({doors:[{...access,authorized:false}]}),1.024],
    [ground({doors:[{...access,fromAreaId:2,toAreaId:1}]}),1.024],
    [ground({portals:[access,{accessId:8,point:onFloor(1.2,dap)}]}),1.024],
    [ground({doors:[{...access,point:onFloor(0,.0015)}]}),1.024]
  ].entries()) assert.equal(step(areas,u)?.crossing,undefined, String(index));
  assert.equal(step(valid,1.024,{doors:[]})?.crossing,undefined);
  assert.equal(step(valid,1.024,{raw:{...position(1.024,.68),heading:317,trusted:true,bridged:true,accuracy:112.5}})?.crossing,undefined);
  assert.equal(step(valid,1.024,{raw:{...position(1.024,.68),heading:227,trusted:true,accuracy:112.5}})?.crossing,undefined);
});
