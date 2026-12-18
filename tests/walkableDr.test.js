import test from 'node:test';
import assert from 'node:assert/strict';
import { constrainWalkingDr, normalizeWalkableAreas } from '../src/utils/walkableDr.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { haversineMeters } from '../src/utils/routeSegments.js';

const lat=36.287,lng=59.615;
const xy=(x,y)=>[lng+x/(111195*Math.cos(lat*Math.PI/180)),lat+y/111195];
const geo=(x,y)=>{const [lng,lat]=xy(x,y);return {lng,lat};};
const rect=(x1,y1,x2,y2)=>[xy(x1,y1),xy(x2,y1),xy(x2,y2),xy(x1,y2),xy(x1,y1)];
const route=[xy(0,0),xy(0,100)];
const check=(previous,raw,areas,meters=1,coordinates=route,along=0)=>
  constrainWalkingDr({previous,raw,areas,meters,coordinates,along});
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
  const result=check(geo(0,0),raw(.8,0,90),[[rect(-2,-2,.2,5)],[rect(.2,-2,2,5)]],.8,line);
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
