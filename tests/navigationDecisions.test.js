import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { originAnchor, matchesDestinationQr, validDestination } from '../src/utils/navigationDecisions.js';
import { collectFixes, canKeepFirstLeg, consistentFix } from '../src/utils/startFix.js';
import { zeroTrip } from '../src/utils/navigationDecisions.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { gpsMeasurement, acquireGpsEndpoint } from '../src/utils/locationQuality.js';
import { normalizeRouteSnapshot } from '../src/services/routingService.js';
import { withPreviewArrivalInstruction } from '../src/utils/rngMessages.js';
import { gpsOriginCovered } from '../src/services/areaDoorsService.js';

test('a shared courtyard requires matching access areas, segment, floor and server courtyard metadata', () => {
  const door = { type: 'stepPassDoor', floor: 0, segmentId: 1, coord: { lat: 36.287, lon: 59.615 } };
  const entry = { ...door, routeM: .1, toAreaId: 42 };
  const exit = { ...door, routeM: .9, fromAreaId: 42 };
  const until = (next, sahns = [{ areaId: 42 }]) =>
    normalizeRouteSnapshot({ steps: [entry, next], sahns }).steps[0].courtyardUntilM;
  assert.equal(until(exit), .9);
  assert.equal(until(exit, [{ areaId: 12, name: 'صحن' }]), undefined);
  for (const change of [{ fromAreaId: 41 }, { segmentId: 2 }, { floor: -1 }, { type: 'stepChangeFloor' }]) {
    assert.equal(until({ ...exit, ...change }), undefined);
  }
  assert.equal(entry.courtyardUntilM, undefined);
});

const policy = {...DEFAULT_NAVIGATION_POLICY, gps_enabled:true, gps_max_accuracy_m:30, gps_progress_accuracy_m:10,
  gps_arrival_accuracy_m:4, manual_accuracy_m:10, qr_accuracy_m:3, route_window_m:6, reroute_distance_m:15,
  reroute_gps_accuracy_m:10, arrival_samples:2, arrival_dwell_ms:500, arrival_radius_m:5, snap_distance_m:50, warning_uncertainty_m:100};
const now=2000000;
const point = (m=0,x=0)=>({lat:m/111195,lng:x/111320});
const origin={coordinates:[0,0],floor:0};
const coords=[[0,0],[0,60/111195]];
const steps=[{fromM:0,floor:0,segmentId:1},{fromM:1,floor:0,segmentId:1,type:'stepArriveDestination'}];
test.beforeEach(()=>assert.ok(setNavigationPolicy(policy)));
test('a late sample must be consistent both with the manual point and with the checked GPS fix',()=>{
  const first={...point(5),accuracy:3,timestamp:now,floor:0};
  const latest={...first,timestamp:now+1000};
  assert.equal(consistentFix(first,latest,point(),policy),latest);
  assert.equal(consistentFix(first,{...latest,...point(6)},point(),policy),first);
  for(const sample of [null,{...latest,floor:-1},{...latest,...point(13)},{...latest,...point(9)}])
    assert.equal(consistentFix(first,sample,point(),policy),null);
  assert.equal(consistentFix({...first,...point(9)},{...latest,...point(11)},point(),policy),null);
  const old={...first,timestamp:now-6001};
  assert.equal(originAnchor(origin,null,consistentFix(old,{...latest,...point(6)},point(),policy),policy,now),null);
});
test('a sub-accuracy adjustment keeps only an existing first leg inside the route window',()=>{
  const step={lat:0,lon:0},gps=m=>({...point(m),accuracy:3});
  for(const m of [.1,1])assert.equal(canKeepFirstLeg(point(),gps(m),step,policy),true);
  for(const m of [3,5,9])assert.equal(canKeepFirstLeg(point(),gps(m),step,policy),false);
  assert.equal(canKeepFirstLeg(point(),gps(1),null,policy),false);
  assert.equal(canKeepFirstLeg(point(),gps(1),{lat:1,lon:1},policy),false);
  assert.equal(canKeepFirstLeg(point(),gps(1),step,{...policy,route_window_m:3}),false);
});
test('startup requires distinct fresh fixes and recovers after a jump or rejected fix',()=>{
  const buffer=collectFixes();
  const add=(ms,m=0,accuracy=3,floor=0)=>buffer.push({...point(m),accuracy,floor,timestamp:now+ms});
  add(0);add(0);add(1);
  assert.equal(buffer.read(now+1).precise,false);
  add(2,50);add(3);add(4);
  assert.equal(buffer.read(now+4).precise,false);
  add(5);
  assert.equal(buffer.read(now+5).precise,true);
  add(6,0,31);add(7);add(8);
  assert.equal(buffer.read(now+8).precise,false);
  add(9,0,3,-1);
  assert.equal(buffer.read(now+9).precise,false);
  assert.equal(buffer.read(now+6010).latest,undefined);
});
test('coincident endpoints block a start only with known matching floors',()=>{
  assert.equal(zeroTrip(origin,origin),true);
  assert.equal(zeroTrip(origin,{...origin,floor:-1}),false);
  assert.equal(zeroTrip(origin,{...origin,floor:null}),false);
});
function fixture(line=coords, initial=0) {
  const tracker=new NavigationProgressTracker();
  tracker.reset(initial);
  let currentStep=0;
  let time=now;
  function send(m,accuracy=3,x=0,delay=1000,age=0,floor=0) {
    time+=delay;
    const fix={...point(m,x),timestamp:time-age,accuracy,floor};
    const result=tracker.update({steps,coordinates:line,currentStep,context:'route',mode:'walk',floor,now:time,gpsWalk:{fix,distance:0}});
    currentStep=result.nextStep;
    return result;
  }
  return {tracker,send};
}
test('QR is bound to the exact start, floor and 120 second start validity',()=>{
  const qr={geo:point(),timestamp:now-120000,floor:0};
  const start={...origin,source:'qr'};
  assert.equal(originAnchor(start,qr,null,policy,now).accuracy,3);
  assert.equal(originAnchor(start,qr,null,policy,now+1),null);
  assert.equal(originAnchor(start,{...qr,linked:true},null,policy,now),null);
  assert.equal(originAnchor(start,{...qr,floor:-1},null,policy,now),null);
  assert.equal(originAnchor(start,{...qr,geo:point(1)},null,policy,now),null);
  assert.equal(originAnchor(origin,null,null,policy,now,true).accuracy,10);
});
test('GPS origin eligibility is tighter than selection, including age, distance and floor',()=>{
  const fix={...point(9),accuracy:6,timestamp:now-6000,floor:0};
  assert.equal(originAnchor(origin,null,fix,policy,now).source,'gps');
  for(const override of [{lat:point(11).lat},{accuracy:6.01},{timestamp:now-6001},{floor:-1},{accuracy:-1}])
    assert.equal(originAnchor(origin,null,{...fix,...override},policy,now),null);
  assert.equal(originAnchor({...origin,source:'gps',accuracy:25,timestamp:now},null,null,policy,now),null);
});
test('GPS button intent is required for direct use of a saved fix', () => {
  const selected = { ...origin, source: 'gps', timestamp: now, accuracy: 3 };
  const fix = { ...point(), floor: 0, timestamp: now, accuracy: 3 };
  assert.equal(originAnchor(selected, null, null, policy, now, false, true).source, 'gps');
  assert.equal(originAnchor(selected, null, null, policy, now), null);
  assert.equal(originAnchor(selected, null, fix, policy, now, true).source, 'manual');
  assert.equal(originAnchor(selected, null, null, policy, now+15001, false, true),null);
  assert.equal(originAnchor({...selected,accuracy:30}, null, null, policy, now, false, true).source,'gps');
  for (const distance of [175, 1200, 5000, 20000]) {
    const far = { ...fix, ...point(0, distance) };
    assert.deepEqual(originAnchor(origin, null, far, policy, now, true).geo, point());
  }
});
test('only an explicit unmapped area excludes a distant GPS origin and cancellation wins', async () => {
  const bounds = { minLat: -.01, maxLat: .01, minLng: -.01, maxLng: .01 };
  const controller = new AbortController();
  const check = (distance, lookup) => gpsOriginCovered({ ...point(0, distance), accuracy: 3 },
    0, bounds, controller.signal, lookup);
  let queries = 0;
  const missing = async () => { queries++; throw { status: 404, areaStatus: 'not_found' }; };
  assert.equal(await check(175, missing), true);
  assert.equal(queries, 0);
  for (const distance of [1200, 20000]) assert.equal(await check(distance, missing), false);
  assert.equal(await check(1200, async () => ({})), true);
  assert.equal(await check(1200, async () => { throw new Error('offline'); }), true);
  assert.equal(await check(1200, async () => controller.abort()), false);
});
test('general fix accepts 30m at 15s, discards 30.01m and stale samples',()=>{
  const position=(accuracy,age)=>({timestamp:now-age,coords:{accuracy,latitude:0,longitude:0}});
  assert.ok(gpsMeasurement(position(30,15000),null,now));
  assert.equal(gpsMeasurement(position(30.01,0),null,now),null);
  assert.equal(gpsMeasurement(position(1,15001),null,now),null);
});
test('endpoint honors both the default and custom GPS limit, ignores aborted and late fixes', () => {
  for (const limit of [DEFAULT_NAVIGATION_POLICY.gps_max_accuracy_m, 30, 40]) {
    assert.ok(setNavigationPolicy({ ...policy, gps_max_accuracy_m: limit }));
    let send, cleared = 0;
    const accepted = [], samples = [];
    const controller = new AbortController();
    const geo = {
      watchPosition(cb) {
        send = accuracy => cb({ coords: {latitude: 0, longitude: 0, accuracy}, timestamp: Date.now() });
        return 1;
      },
      clearWatch() { cleared++; }
    };
    const options = {signal: controller.signal, onSample: p => samples.push(p.accuracy),
      onFix: p => accepted.push(p.accuracy), onFailure: assert.fail};
    acquireGpsEndpoint(geo, options);
    send(limit + .01);
    send(limit);
    send(1);
    acquireGpsEndpoint(geo, options);
    controller.abort();
    send(2);
    assert.deepEqual(samples, [limit + .01]);
    assert.deepEqual(accepted, [limit]);
    assert.equal(cleared, 2);
  }
});
test('a clock tick between step events cannot consume the next distance or restart direction confirmation', () => {
  const geo = {lat:36.287,lng:59.615};
  const anchor = {...geo,timestamp:now,accuracy:10};
  const fix = {...geo,accuracy:18,timestamp:now+10};
  const coordinates = [[geo.lng,geo.lat],[geo.lng,geo.lat+60/111195]];
  for (const interrupted of [0,1,2,3,4,5]) {
    const tracker = new NavigationProgressTracker();
    const feed = (step, counter=step) => {
      const timestamp = now + step*600;
      const dr = {...geo,lat:geo.lat + step*.7/111111,timestamp,heading:0};
      tracker.update({steps,coordinates,currentStep:0,context:'route',mode:'walk',floor:0,
        now:now + counter*600 + 10, gpsWalk:{
          fix,anchor,trustedAnchor:anchor,dr,distance:counter*.7,stepTimestamp:step ? timestamp : null
        }});
    };
    feed(0);
    for(let i=1;i<=5;i++) {
      if (i===interrupted) feed(i-1,i);
      feed(i);
      if (i<3) assert.equal(tracker.along,0);
    }
    assert.equal(tracker.along.toFixed(1), '3.5');
  }
});

test('initial acquisition from 8 m does not freeze and requires three independent observations',()=>{
  const {send,tracker}=fixture();
  send(8);send(8);send(8,3,0,0);assert.equal(tracker.along,0);
  assert.ok(send(8).walkingFix);assert.ok(Math.abs(tracker.along-8)<.01);
});
test('reject beyond the 21m initial window or a plausible parallel return leg',()=>{
  const parallel=[[0,0],[0,30/111195],[2/111320,30/111195],[2/111320,0]];
  for(const [m,line] of [[21.1,coords],[8,parallel]]){
    const {tracker,send}=fixture(line);
    for(let i=0;i<5;i++)send(m,3);
    assert.equal(tracker.along,0);
  }
});
test('GPS thresholds for freshness, lateral distance and recovery',()=>{
  const {send,tracker}=fixture();
  assert.ok(send(4,10,9.99,1000,6000).walkingFix);
  assert.equal(send(5,10,10.1).walkingFix,undefined);
  assert.equal(tracker.walkEstimated,true);
  assert.equal(send(6,10.1).walkingFix,undefined);
  assert.equal(send(7,3,0,7000,6001).walkingFix,undefined);
  assert.equal(send(6).walkingFix,undefined);assert.equal(send(6).walkingFix,undefined);
  assert.ok(send(6).walkingFix);
});
test('departure requires three accurate consistent fixes beyond 15m spanning 3s',()=>{
  const {send}=fixture();send(1);
  for (const x of [14.9,14.9,14.9]) assert.equal(send(2,10,x,1600).rerouteFix,undefined);
  for (const a of [10.1,10.1,10.1]) assert.equal(send(2,a,16,1600).rerouteFix,undefined);
  assert.equal(send(2,10,16).rerouteFix,undefined);assert.equal(send(2,10,16,1500).rerouteFix,undefined);
  assert.ok(send(2,10,16,1500).rerouteFix);
});
test('arrival needs independent fixes, correct floor, direct and remaining distances',()=>{
  for (const [m,a,x,floor,expected] of [[58,4,0,0,true],[58,4.1,0,0,false],[58,4,0,-1,false],[56,3,4,0,false],[54,3,0,0,false]]) {
    const {send}=fixture(coords,.93);
    for(let i=0;i<3;i++)assert.equal(send(m,a,x,1000,0,floor).arrived,false);
    assert.equal(send(m,a,x,0,0,floor).arrived,false);
    assert.equal(send(m,a,x,499,0,floor).arrived,false);
    assert.equal(send(m,a,x,1,0,floor).arrived,expected);
  }
});
test('verified QR identity, geometry, final segment and floor must all match',()=>{
  const qr={...origin,source:'qr',verified:true,qrCode:'123'};
  const matches=(a,b,s=steps)=>matchesDestinationQr({...qr,...a},{...origin,poiId:123,...b},s,0,0,5);
  assert.equal(matches({},{}),true);
  for(const bad of [{floor:-1},{source:'gps'},{verified:false},{qrCode:'124'},{coordinates:[1,1]}])assert.equal(matches(bad,{}),false);
  assert.equal(matches({},{poiId:undefined}),false);
  assert.equal(matches({},{},[{segmentId:0},steps[1]]),false);
});
test('empty destination never implies a fixed coordinate, valid private IDs remain routable',()=>{
  for (const point of [null, {}, {coordinates:[]}, {coordinates:[null,null]}, {privateArea:true,areaId:0}]) {
    assert.equal(validDestination(point), false);
  }
  assert.equal(validDestination({privateArea:true,areaId:23}),true);
  assert.equal(validDestination({coordinates:[36.287,59.615],floor:0}),true);
});

test('GPS, QR and map origins preserve the same available route choices',()=>{
  for (const source of ['gps', 'qr', 'manual']) {
    for (const count of [0, 1, 2]) {
      const alternatives = Array.from({length: count}, (_, i) => ({steps:[], distanceMeters: 80 + i}));
      const result = normalizeRouteSnapshot({alternatives}, {source});
      assert.deepEqual(result.alternatives.map(a => a.distanceMeters), alternatives.map(a => a.distanceMeters));
    }
  }
});
test('an incomplete last instruction is completed while a meaningful instruction survives',()=>{
  const intl={formatMessage:({id},v)=>id==='destination'?'مقصد':'رسیدن به '+v.name};
  const show=(instruction,name)=>withPreviewArrivalInstruction([{type:'stepArriveDestination',instruction}],intl,name)[0].instruction;
  assert.equal(show('رسیدن به ','دارالحجه'),'رسیدن به دارالحجه');
  assert.equal(show('رسیدن به',''),'رسیدن به مقصد');
  assert.equal(show('ورودی شرقی','دارالحجه'),'ورودی شرقی');
});
