import { walkingDisplay } from '../src/utils/walkingDisplay.js';
// S9 scenario checks using existing navigation components.
// [partial] means the scenario still needs some acceptance evidence (see S9 audit).
// A5 asserts the approved behavior, including the rendered marker and valid DR.
// Keep the full scenario checks distinct from the explicitly partial checks.
import drService, { DR_MAX_ANCHOR_AGE } from '../src/services/AdvancedDeadReckoningService.js';
import { stepUncertainty, isCurrentDeparture, matchesWalkingDestination, walkingSourcesExpired, reviewRecovery } from '../src/utils/walkingRecovery.js';
import { RouteRequestOwner } from '../src/utils/routeRequestOwner.js';
import { legalWalkableConnection } from '../src/utils/walkableDr.js';
import { pauseRouteKey, readPausedNavigation, savePausedNavigation, resumeStepAt, walkingResumeEvidence, getWalkingResumePosition } from '../src/utils/rngPause.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';


import { OPTION_DEFAULTS } from '../src/services/navigationOptions.js';
import { rerouteProgress } from '../src/utils/walkingRecovery.js';

const v19 = { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true, manual_accuracy_m: 10, qr_accuracy_m: 3,
  gps_progress_accuracy_m: 10, gps_max_accuracy_m: 30, reroute_gps_accuracy_m: 10,
  gps_arrival_accuracy_m: 4, arrival_radius_m: 5, reroute_distance_m: 15, route_window_m: 6,
  snap_distance_m: 50, warning_uncertainty_m: 100 };
const lat = 36.287, lng = 59.615;
const point = (n, e = 0) => ({ lat: lat + n / 111195, lng: lng + e / (111195 * Math.cos(lat * Math.PI / 180)) });
const line = points => points.map(([n, e]) => [point(n, e).lng, point(n, e).lat]);
const rectangle = (s, w, n, e) => [line([[s,w],[s,e],[n,e],[n,w],[s,w]])];
const openArea = [rectangle(-10,-100,510,100)];
const north = geo => (geo.lat - lat) * 111195;
const east = geo => (geo.lng - lng) * 111195 * Math.cos(lat * Math.PI / 180);
const close = (actual, expected, tolerance = .05) => assert.ok(Math.abs(actual - expected) < tolerance,
  `expected ${expected}, got ${actual}`);
const end = { type: 'stepArriveDestination', fromM: 1, segmentId: 1, floor: 0 };
const route = [{ type: 'stepStart', fromM: 0, segmentId: 1, floor: 0 }, end];

function walk(policy = v19, shape = [[0], [500]], steps = route, walkableAreas) {
  assert.ok(setNavigationPolicy(policy));
  const tracker = new NavigationProgressTracker();
  const coordinates = line(shape);
  let now = 100000, distance = 0, stepTimestamp = null, dr = null, fix = null, index = 0;
  const anchor = { lat, lng, accuracy: policy.manual_accuracy_m, timestamp: now };
  if (!policy.gps_enabled) tracker.snappedGeo = { lat, lng };
  function update() {
    const result = tracker.update({ coordinates, steps, currentStep: index, context: 'walk|0', mode: 'walk', now,
      floor: 0, routeSteps: steps, walkableAreas, measurement: policy.gps_enabled ? null : dr,
      gpsWalk: policy.gps_enabled ? { anchor, trustedAnchor: anchor, fix, dr, distance, stepTimestamp } : null });
    index = result.nextStep;
    return result;
  }
  update();
  return { tracker, source: () => tracker.walkingPositionSource(now, true), index: () => index,
    gps(n, e = 0, accuracy = 3, dt = 1600, floor = 0) {
      now += dt;
      fix = { ...point(n, e), timestamp: now, accuracy, floor };
      return update();
    },
    step(n, e = 0, heading = 0, gps = null, dt = 600, quality = {}) {
      now += dt;
      distance += .7;
      stepTimestamp = now;
      dr = { ...point(n, e), heading, trusted: true, accuracy: anchor.accuracy + distance * .3, source: 'dead_reckoning',
        positionTimestamp: now, timestamp: now, distanceSinceAnchor: distance, ...quality };
      if (gps) fix = { ...gps, timestamp: now };
      return update();
    },
    wait(ms) { now += ms; return update(); }
  };
}

test('A1 accurate forward GPS advances', () => {
  const t = walk();
  for (const n of [0, 3, 6, 9]) t.gps(n);
  close(t.tracker.along, 9);
});
test('A2 small lateral offset remains matched', () => {
  const t = walk();
  for (const n of [0, 3, 6, 9]) t.gps(n, 2);
  assert.equal(t.tracker.display.matched, true);
});
test('A3 parallel GPS on legal open ground remains matched', () => {
  const t = walk({...v19, marker_snap_m: 10}, [[0],[500]], route, openArea);
  for (const n of [0,3,6,9,12,15,18,21,24,27,30]) t.gps(n, 7);
  close(t.tracker.along, 30);
  assert.equal(t.tracker.display.matched, true);
  close(east(t.tracker.display.geo), 0);
  close(east(t.tracker.walkTrustedPosition), 7);
});
test('A4 [partial] parallel GPS beyond snap tolerance stays on the current route', () => {
  const t = walk(v19, [[0],[500]], route, openArea);
  for (const n of [0,3,6,9,12,15,18,21,24]) {
    const p = t.gps(n, 12);
    assert.equal(p.rerouteFix, undefined);
    assert.equal(p.drReroute, undefined);
  }
  close(t.tracker.along, 24);
  close(east(t.tracker.display.geo), 12);
  assert.equal(t.tracker.display.matched, false);
});
test('A5 unconfirmed plausible departure must not move display or trusted position', () => {
  const t = walk(v19, [[0],[500]], route, openArea);
  for (const n of [0, 3, 6, 9, 12]) t.gps(n);
  const before = { ...t.tracker.display.geo };
  const trusted = { ...t.tracker.walkTrustedPosition };
  const along = t.tracker.along;
  const index = t.index();
  // 16 m in 5 s plus position accuracy is plausible, but only one sample.
  const result = t.gps(12, 16, 3, 5000);
  assert.equal(result.rerouteFix, undefined);
  assert.equal(result.drReroute, undefined);
  assert.equal(result.walkingFix, undefined);
  assert.equal(result.arrived, false);
  assert.equal(t.index(), index);
  close(t.tracker.along, along);
  assert.deepEqual(t.tracker.walkTrustedPosition, trusted);
  assert.notEqual(t.source(), 'gps', 'unconfirmed departure must not become a trusted GPS source');
  const actual = { ...t.tracker.display.geo };
  // Independently check the return gate before asserting the original frame.
  for(let i=0;i<2;i++) {
    assert.equal(t.gps(12).walkingFix,undefined);
    assert.equal(t.tracker.along,along);
  }
  assert.ok(t.gps(12).walkingFix);
  close(east(t.tracker.display.geo),0);
  assert.deepEqual(actual, before, 'unconfirmed GPS changed the rendered marker');
});
test('A5 pending departure must not consume independently valid DR steps', () => {
  const t = walk(v19, [[0],[500]], route, openArea);
  for (let i=1;i<=20;i++) t.step(i*.7);
  close(t.tracker.along,14);
  const trusted={...t.tracker.walkTrustedPosition};
  for(let i=21;i<=22;i++){
    const p=t.step(i*.7,0,0,{...point(i*.7,16),accuracy:3});
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.walkingFix,undefined);
    assert.ok(p.estimate);
    close(t.tracker.along,i*.7);
    close(east(t.tracker.display.geo),0);
    assert.equal(t.tracker.display.matched,true);
    assert.equal(t.source(),'dr');
    assert.deepEqual(t.tracker.walkTrustedPosition,trusted);
  }
  assert.equal(t.tracker.walkDeparture.samples,2);
});
test('A5 genuinely confirmed departure releases the marker and authorizes reroute', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(const n of [0,3,6,9,12])t.gps(n);
  const before={...t.tracker.display.geo};
  assert.equal(t.gps(12,16,3,5000).rerouteFix,undefined);
  assert.deepEqual(t.tracker.display.geo,before);
  assert.equal(t.gps(12,16,3,1600).rerouteFix,undefined);
  assert.deepEqual(t.tracker.display.geo,before);
  const p=t.gps(12,16,3,1600);
  assert.ok(p.rerouteFix);
  close(east(t.tracker.display.geo),16);
  assert.equal(t.tracker.display.matched,false);
  assert.equal(t.source(),'gps');
});
test('A6 plausible stable GPS departure on walkable ground requests reroute', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  assert.ok(setNavigationPolicy(v19,1.2,{options_version:1,options:{...OPTION_DEFAULTS,reroute_samples:2,reroute_dwell_ms:1500}}));
  t.gps(0,10);
  assert.equal(t.gps(0,16).rerouteFix,undefined);
  const p=t.gps(0,18,3,1500);
  assert.ok(p.rerouteFix);
  close(east(p.rerouteFix),18);
  assert.equal(t.source(),'gps');
});
test('A7 distant accurate GPS is rejected while valid DR continues', () => {
  const t = walk();
  for(let i=1;i<=20;i++){
    const p=t.step(i*.7,0,0,{...point(0,1200),accuracy:3});
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.walkingFix,undefined);
  }
  close(t.tracker.along,14);
  close(east(t.tracker.display.geo),0);
  assert.equal(t.source(),'dr');
});
test('A8 [partial] plausible stationary GPS that disagrees with walking yields to real steps', () => {
  const t=walk();
  t.gps(0);
  for(let i=1;i<=20;i++){
    t.gps(0,0,3,10);
    t.step(i*.7);
  }
  assert.equal(t.source(),'dr');
  assert.ok(t.tracker.along>7);
});
test('A9 weak GPS does not consume simultaneous valid steps', () => {
  for(const accuracy of [11,20,30]){
    const t=walk();
    for(let i=1;i<=20;i++){
      const p=t.step(i*.7,0,0,{...point(i*.7,16),accuracy});
      assert.equal(p.rerouteFix,undefined);
      assert.equal(p.drReroute,undefined);
    }
    close(t.tracker.along,14);
    assert.equal(t.source(),'dr');
  }
});
test('A10 GPS worse than reception limit cannot advance', () => {
  const t = walk();
  for (const n of [0, 3, 6]) t.gps(n, 0, 40);
  close(t.tracker.along, 0);
});
test('A11 [partial] waiting with the same timestamp cannot advance', () => {
  const t = walk();
  t.gps(3);
  const along = t.tracker.along;
  for (let i = 0; i < 4; i++) t.wait(0);
  close(t.tracker.along, along);
});
test('A12 GPS source does not regain control on isolated precise samples', () => {
  const t=walk();
  for(let i=1;i<=20;i++) t.step(i*.7);
  for(let i=0;i<4;i++){
    t.gps(14,0,3);
    assert.notEqual(t.source(),'gps');
    t.step((21+i)*.7,0,0,{...point(14),accuracy:25});
    assert.notEqual(t.source(),'gps');
  }
  assert.ok(t.tracker.along>=13.9);
});
test('A13 fresh steps can advance after GPS loss', () => {
  const t = walk();
  t.gps(0);
  t.wait(10000);
  for (let i = 1; i <= 4; i++) t.step(i * .7);
  assert.ok(t.tracker.along > 0);
});
test('A14 no GPS and no steps cannot advance', () => {
  const t = walk();
  t.gps(0);
  const along = t.tracker.along;
  t.wait(20000);
  close(t.tracker.along, along);
});
test('A15 stationary GPS with real steps allows DR', () => {
  const t = walk();
  for (let i = 1; i <= 5; i++) t.step(i * .7, 0, 0, { ...point(0), accuracy: 3 });
  assert.ok(t.tracker.along > 0);
});
test('A16 explicit adjacent room GPS cannot cross an uncertified wall', () => {
  const t=walk(v19,[[0],[500]],route,[rectangle(-5,-5,510,1),rectangle(-5,1,510,8)]);
  for(const n of [0,3,6,9,12]) t.gps(n,0,1);
  const before={...t.tracker.display.geo};
  for(let i=0;i<5;i++){
    const p=t.gps(12,4,3);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.drReroute,undefined);
    assert.deepEqual(t.tracker.display.geo,before);
  }
  close(t.tracker.along,12);
});
test('B1 weak GPS plus trusted direction advances DR', () => {
  const t=walk();
  for(let i=1;i<=10;i++)t.step(i*.7,0,0,{...point(i*.7),accuracy:20});
  close(t.tracker.along,7);
  assert.equal(t.source(),'dr');
});
test('B2 [partial] three initial steps are applied once direction stabilizes', () => {
  const t=walk();
  for(let i=1;i<=2;i++){t.step(i*.7);close(t.tracker.along,0);}
  t.step(2.1);
  close(t.tracker.along,2.1);
  t.wait(0);
  close(t.tracker.along,2.1);
});
test('B3 actual steps without heading cannot move the estimate', () => {
  const t = walk();
  for(let i=1;i<=10;i++){
    const p=t.step(i*.7,0,null);
    assert.equal(p.estimate,undefined);
    assert.equal(p.drReroute,undefined);
  }
  close(t.tracker.along,0);
});
test('B4 [partial] phone heading can rotate in place without inventing steps', async t => {
  t.mock.timers.enable({apis:['Date'],now:100000});
  setNavigationPolicy(v19);
  const dr=new drService.constructor();
  dr._startSensors=async()=>{};
  try{
    await dr.start(point(0));
    for(const alpha of [0,90,180,270]){
      dr._handleOrientation({type:'deviceorientationabsolute',alpha});
      t.mock.timers.tick(100);
    }
    assert.equal(dr.stepCount,0);
    assert.deepEqual(dr.geoPosition,point(0));
    assert.ok(Number.isFinite(dr.heading));
  }finally{dr.stop();}
});
test('B5 [partial] isolated low-amplitude sensor noise does not trigger a step', async t => {
  t.mock.timers.enable({apis:['Date'],now:100000});
  setNavigationPolicy(v19);
  const dr=new drService.constructor();
  dr._startSensors=async()=>{};
  try{
    await dr.start(point(0));
    dr._handleOrientation({type:'deviceorientationabsolute',alpha:0});
    for(let i=0;i<100;i++){
      t.mock.timers.tick(50);
      dr._handleMotion({timeStamp:100000+i*50,accelerationIncludingGravity:{x:0,y:0,z:[9.8,9.9,9.7,9.83,9.8,9.81][i%6]}});
    }
    assert.equal(dr.stepCount,0);
    assert.deepEqual(dr.geoPosition,point(0));
  }finally{dr.stop();}
});
test('B6 continuous gyro bridge is bounded and stale direction cannot take a bend', async t => {
  t.mock.timers.enable({apis:['Date'],now:100000});
  setNavigationPolicy(v19);
  const dr=new drService.constructor();
  dr._startSensors=async()=>{};
  try {
    await dr.start(point(0));
    dr._handleOrientation({type:'deviceorientationabsolute',alpha:0});
    for(let i=1;i<=100;i++){
      t.mock.timers.tick(100);
      dr._handleMotion({rotationRate:{alpha:0,beta:0,gamma:0},accelerationIncludingGravity:{x:0,y:0,z:9.8}});
      if(i>50&&i%5===0)dr._processStep();
    }
    close(north(dr.geoPosition),4.9);
    assert.equal(dr.positionTimestamp,null);
    dr._handleOrientation({type:'deviceorientationabsolute',alpha:0});
    dr._processStep();
    close(north(dr.geoPosition),5.6);
    t.mock.timers.tick(5100);
    dr._processStep();
    assert.equal(dr.positionTimestamp,null);
  }finally{dr.stop();}
  const w=walk(v19,[[0],[10],[10,70]]);
  for(let i=1;i<=14;i++)w.step(i*.7);
  for(let i=1;i<=10;i++){
    const p=w.step(9.8,i*.7,90,null,600,{bridged:true});
    assert.equal(p.drReroute,undefined);
  }
  close(w.tracker.along,9.8);
});
test('B7 steps with expired or missing heading preserve position', () => {
  const t = walk();
  for(let i=1;i<=10;i++) t.step(i*.7);
  close(t.tracker.along,7);
  t.wait(6000);
  for(let i=1;i<=5;i++){
    const p=t.step(7+i*.7,0,null);
    assert.equal(p.estimate,undefined);
    assert.equal(p.drReroute,undefined);
  }
  close(t.tracker.along,7);
});
test('B8 direction recovery waits for stable steps and resumes', () => {
  const t=walk();
  for(let i=1;i<=5;i++) t.step(i*.7,0,null);
  close(t.tracker.along,0);
  for(let i=1;i<=2;i++){
    t.step(i*.7);
    close(t.tracker.along,0);
  }
  t.step(2.1);
  assert.ok(t.tracker.along>0);
  assert.equal(t.source(),'dr');
});
test('B9 [partial] unstable headings cannot fabricate progress or reroute', () => {
  const t=walk();
  let n=0,e=0;
  for(let i=0;i<20;i++){
    const h=(i%2?1:-1)*50;
    n+=.7*Math.cos(h*Math.PI/180);
    e+=.7*Math.sin(h*Math.PI/180);
    const p=t.step(n,e,(360+h)%360);
    assert.equal(p.drReroute,undefined);
  }
  close(t.tracker.along,0);
});
test('B10 parallel DR offset above 15 m with overlapping uncertainty cannot reroute', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=30;i++) t.step(0,i*.7,90);
  for(let i=1;i<=30;i++){
    const p=t.step(i*.7,21,0);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.rerouteFix,undefined);
  }
  assert.equal(t.tracker.drDeparture,null);
});
test('B11 real perpendicular DR departure requires a trusted reachable reference', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=42;i++) assert.equal(t.step(0,i*.7,90).drReroute,undefined);
  let request=null;
  for(let i=43;i<=70;i++) request=t.step(0,i*.7,90).drReroute??request;
  assert.ok(request,'legitimate reachable movement must remain eligible');
  const wall=walk(v19,[[0],[500]],route,[rectangle(-5,-1,510,.2),rectangle(-5,.2,510,4)]);
  let last=point(0);
  for(let i=0;i<20;i++){
    const p=wall.step(north(last)+.15,east(last)+.68,Math.atan2(.68,.15)*180/Math.PI);
    assert.ok(p.geometryCorrection);
    assert.equal(p.drReroute,undefined);
    last=p.geometryCorrection;
    assert.ok(east(wall.tracker.display.geo)<.2);
  }
  assert.ok(north(wall.tracker.display.geo)>2,'wall correction must move the marker on legal ground');

  const bad=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=70;i++) assert.equal(bad.step(0,i*.7,90,null,600,{trusted:false}).drReroute,undefined);
});
test('B12 [partial] GPS advances without step input', () => {
  const t = walk();
  for (const n of [0, 3, 6, 9]) t.gps(n);
  close(t.tracker.along, 9);
});
test('B13 [partial] no usable observation does not advance', () => {
  const t = walk();
  t.gps(0, 0, 40);
  t.wait(30000);
  close(t.tracker.along, 0);
});
test('B14 [partial] GPS disabled supports directed step movement', () => {
  const t = walk({ ...v19, gps_enabled: false });
  for (let i = 1; i <= 5; i++) t.step(i * .7);
  assert.ok(t.tracker.along > 0);
});
test('B16 expired DR anchor cannot produce a trusted position', async t => {
  t.mock.timers.enable({apis:['Date'],now:100000});
  setNavigationPolicy(v19);
  const dr=new drService.constructor();
  dr._startSensors=async()=>{};
  try{
    await dr.start(point(0));
    dr._handleOrientation({type:'deviceorientationabsolute',alpha:0});
    dr._processStep();
    const before={...dr.geoPosition};
    t.mock.timers.tick(DR_MAX_ANCHOR_AGE+1);
    dr._handleOrientation({type:'deviceorientationabsolute',alpha:0});
    dr._processStep();
    assert.equal(dr.positionTimestamp,null);
    assert.deepEqual(dr.geoPosition,before);
  }finally{dr.stop();}
});
test('C1 [partial] GPS aligned with DR recovers only after three fresh fixes', () => {
  const t=walk();
  for(let i=1;i<=20;i++)t.step(i*.7);
  assert.equal(t.source(),'dr');
  for(let i=0;i<2;i++){
    assert.equal(t.gps(14).walkingFix,undefined);
    assert.notEqual(t.source(),'gps');
  }
  assert.ok(t.gps(14).walkingFix);
  close(t.tracker.along,14);
  assert.equal(t.source(),'gps');
});
test('C2 [partial] GPS a few metres ahead of actual DR recovers after confirmation', () => {
  const t=walk();
  for(let i=1;i<=20;i++)t.step(i*.7);
  for(let i=0;i<2;i++){
    assert.equal(t.gps(17).walkingFix,undefined);
    close(t.tracker.along,14);
  }
  assert.ok(t.gps(17).walkingFix);
  close(t.tracker.along,17);
});
test('C3 [partial] GPS a few metres behind actual DR recovers after confirmation', () => {
  const t=walk();
  for(let i=1;i<=20;i++)t.step(i*.7);
  for(let i=0;i<2;i++){
    assert.equal(t.gps(11).walkingFix,undefined);
    close(t.tracker.along,14);
  }
  assert.ok(t.gps(11).walkingFix);
  close(t.tracker.along,11);
});
test('C4 long outage can recover forward with repeated fixes', () => {
  const t = walk();
  for (let n = 0; n <= 20; n += 2) t.gps(n, 0, 3, 1000);
  t.wait(90000);
  for (let i = 0; i < 3; i++) t.gps(150);
  close(t.tracker.along, 150);
});
test('C5 [partial] long outage can recover backward with repeated fixes', () => {
  const t = walk();
  for (let n = 0; n <= 50; n += 2) t.gps(n, 0, 3, 1000);
  t.wait(90000);
  for (let i = 0; i < 3; i++) t.gps(20);
  close(t.tracker.along, 20);
});
test('C6 GPS recovery outside route after DR needs confirmation and a legal connection', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=30;i++)t.step(i*.7);
  for(let i=0;i<2;i++)assert.equal(t.gps(21,18,3).rerouteFix,undefined);
  const p=t.gps(21,18,3);
  assert.ok(p.rerouteFix);
  close(east(p.rerouteFix),18);
  assert.equal(t.source(),'gps');
});
test('C7 GPS recovery behind a real wall cannot relocate the marker', () => {
  const t=walk(v19,[[0],[500]],route,[rectangle(-5,-5,510,1),rectangle(-5,1,510,8)]);
  for(let n=0;n<=20;n+=2)t.gps(n,0,1,1000);
  const before={...t.tracker.display.geo};
  t.wait(70000);
  for(let i=0;i<3;i++){
    const p=t.gps(150,2,3);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
    assert.deepEqual(t.tracker.display.geo,before);
  }
  close(t.tracker.along,20);
});
test('C8 GPS beside parallel return leg cannot skip it after outage', () => {
  const t=walk(v19,[[0,0],[150,0],[150,4],[0,4]],route,openArea);
  for(let n=0;n<=20;n+=2)t.gps(n,0,1,1000);
  t.wait(70000);
  for(let i=0;i<3;i++){
    const p=t.gps(20,2,3);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
  }
  close(t.tracker.along,20);
});
test('C9 after 210 m of DR, plausible GPS 50 m ahead recovers only after confirmation', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=300;i++)t.step(i*.7);
  close(t.tracker.along,210);
  for(let i=0;i<2;i++){
    const p=t.gps(260);
    assert.equal(p.walkingFix,undefined);
    close(t.tracker.along,210);
  }
  assert.ok(t.gps(260).walkingFix);
  close(t.tracker.along,260);
  assert.equal(t.source(),'gps');
});
test('C10 after long DR a kilometre-scale GPS error cannot reset progress', () => {
  const t=walk();
  for(let i=1;i<=300;i++)t.step(i*.7);
  for(let i=0;i<5;i++){
    const p=t.gps(210,1200);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
  }
  close(t.tracker.along,210);
  close(east(t.tracker.display.geo),0);
});
test('C11 [partial] stale observations do not advance', () => {
  const t = walk();
  t.gps(3);
  const along = t.tracker.along;
  t.wait(60000);
  close(t.tracker.along, along);
});
test('C12 after confirmed GPS recovery weak fixes do not consume step increments', () => {
  const t=walk();
  for(let i=1;i<=20;i++)t.step(i*.7);
  for(let i=0;i<3;i++)t.gps(14);
  assert.equal(t.source(),'gps');
  for(let i=21;i<=30;i++){
    const p=t.step(i*.7,0,0,{...point(i*.7,16),accuracy:25});
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.drReroute,undefined);
  }
  close(t.tracker.along,21);
  assert.equal(t.source(),'dr');
});
test('D1 straight movement is matched', () => {
  const t = walk();
  for (const n of [0, 3, 6, 9]) t.gps(n);
  assert.equal(t.tracker.display.matched, true);
});
test('D2 [partial] directed steps actually traverse a right angle bend', () => {
  const t=walk(v19,[[0],[10],[10,70]]);
  for(let i=1;i<=14;i++)t.step(i*.7);
  close(t.tracker.along,9.8);
  for(let i=1;i<=50;i++){
    const p=t.step(9.8,i*.7,90);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.arrived,false);
    if(i<3)close(t.tracker.along,9.8);
  }
  close(t.tracker.along,45,.35);
  close(east(t.tracker.display.geo),35,.35);
});
test('D3 approaching a turn without changing heading must not skip the next leg', () => {
  const t=walk(v19,[[0],[10],[10,70]]);
  for(let i=1;i<=14;i++)t.step(i*.7);
  close(t.tracker.along,9.8);
  for(let i=15;i<=20;i++){
    const p=t.step(i*.7,0,0);
    assert.equal(p.drReroute,undefined);
    assert.ok(t.tracker.along<=10.05);
    assert.equal(t.index(),0);
  }
});
test('D4 [partial] adjacent parallel legs remain ambiguous on resume', () => {
  const coords = line([[0,0],[30,0],[30,4],[0,4]]);
  assert.throws(() => resumeStepAt({ ...point(10,2), accuracy: 3 }, route, 0, coords));
});
test('D5 courtyard matching uses legal aligned travel without changing raw fix', () => {
  const steps=[{...route[0],routeM:0,courtyardUntilM:1},end];
  const t=walk({...v19,marker_snap_m:10},[[0],[500]],steps,openArea);
  for(let n=0;n<=36;n+=3)t.gps(n,8);
  assert.equal(t.tracker.display.matched,true);
  close(east(t.tracker.display.geo),0);
  close(east(t.tracker.walkTrustedPosition),8);
});
test('D6 marker cannot snap across a real narrow corridor wall', () => {
  const walls=[rectangle(-5,-1,510,1),rectangle(-5,1,510,4)];
  assert.equal(legalWalkableConnection(point(20),point(20,2),walls),false);
  const t=walk(v19,[[0],[500]],route,walls);
  for(let n=0;n<=20;n+=2)t.gps(n,0,1,1000);
  const before={...t.tracker.display.geo};
  for(let i=0;i<3;i++)t.gps(20,2,3);
  assert.deepEqual(t.tracker.display.geo,before);
});
test('D7 [partial] confirmed reverse movement can reduce progress', () => {
  const t = walk();
  for (const n of [0, 3, 6, 9, 12]) t.gps(n);
  for (let i = 0; i < 3; i++) t.gps(9);
  close(t.tracker.along, 9);
});
test('D8 valid moving GPS keeps priority when the phone points backward', () => {
  const t=walk();
  for(let i=1;i<=20;i++){
    t.gps(i*.6,0,3,100);
    const p=t.step(i*.7,0,180);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.rerouteFix,undefined);
  }
  close(t.tracker.along,12);
  assert.equal(t.source(),'gps');
});
test('D9 [partial] display remains separate from measured coordinates', () => {
  const t = walk();
  for (const n of [0, 3, 6]) t.gps(n, 2);
  close(east(t.tracker.snappedGeo), 2);
  close(east(t.tracker.display.geo), 0);
});
test('D10 [partial] return to line restores matching', () => {
  const t = walk();
  for (const n of [0, 3, 6]) t.gps(n, 7);
  for (const n of [6, 6, 6]) t.gps(n);
  assert.equal(t.tracker.display.matched, true);
});
test('D11 [partial] changing elapsed time alone preserves display position', () => {
  const t = walk();
  t.gps(3);
  const pos = { ...t.tracker.snappedGeo };
  t.wait(2000);
  assert.deepEqual(t.tracker.snappedGeo, pos);
});
test('D12 [partial] arrival requires proximity to actual endpoint', () => {
  const t = walk(v19, [[0],[22]]);
  for (const n of [0, 5, 10, 15, 20, 21]) assert.equal(t.gps(n, 4).arrived, false);
});
const requestOwner = () => {
  const state = { route: {}, floor: 0, mode: 'walk', pause: null, leg: 0 };
  return { state, owner: new RouteRequestOwner(() => ({ ...state })) };
};
test('E1 [partial] confirmed GPS departure authorizes a single active request', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  assert.ok(setNavigationPolicy(v19,1.2,{options_version:1,options:{...OPTION_DEFAULTS,reroute_samples:2,reroute_dwell_ms:1500}}));
  t.gps(0,10);
  assert.equal(t.gps(0,16).rerouteFix,undefined);
  const p=t.gps(0,18,3,1500);
  assert.ok(p.rerouteFix);
  const {owner}=requestOwner();
  const ticket=owner.begin('walking');
  assert.ok(ticket);
  assert.equal(owner.begin('walking'),null);
  assert.equal(owner.commit(ticket),true);
});
test('E2 one off-route GPS then return does not request replacement', () => {
  const t=walk();
  for(const n of [0,3,6,9,12])t.gps(n);
  assert.equal(t.gps(12,16,3,5000).rerouteFix,undefined);
  for(let i=0;i<3;i++){
    const p=t.gps(12,0);
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.drReroute,undefined);
  }
  close(t.tracker.along,12);
  close(east(t.tracker.display.geo),0);
});
test('E3 DR alone cannot reroute while uncertainty overlaps the route', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=42;i++){
    const p=t.step(0,i*.7,90);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.rerouteFix,undefined);
  }
  assert.equal(t.tracker.drDeparture,null);
});
test('E4 [partial] moving origin must remain compatible with response', () => {
  const a = { ...point(0), accuracy: 3, timestamp: 1000 };
  const b = { ...point(4), accuracy: 3, timestamp: 5000 };
  assert.ok(rerouteProgress(a, b, line([[0],[100]]), route, v19) > 0);
});
test('E5 [partial] confirmed GPS invalidates the current DR departure episode', () => {
  const t=walk(v19,[[0],[500]],route,openArea);
  for(let i=1;i<=53;i++)t.step(0,i*.7,90);
  const episode=t.tracker.drDeparture;
  assert.ok(episode);
  for(let i=0;i<2;i++)assert.equal(t.gps(2,0,3).walkingFix,undefined);
  assert.ok(t.gps(2,0,3).walkingFix);
  assert.equal(isCurrentDeparture(t.tracker,episode,true),false);
  assert.equal(t.source(),'gps');
});
test('E6 [partial] late cleanup cannot release a newer request', () => {
  const { owner } = requestOwner();
  const old = owner.begin('walking');
  owner.cancel();
  const next = owner.begin('qr');
  assert.equal(owner.release(old), false);
  assert.equal(owner.current, next);
});
test('E7 [partial] pending request leaves tracker free to advance and blocks another request', () => {
  const t=walk();
  const {owner}=requestOwner();
  const ticket=owner.begin('walking');
  for(let i=1;i<=20;i++)t.step(i*.7);
  close(t.tracker.along,14);
  assert.equal(owner.current,ticket);
  assert.equal(owner.begin('resume'),null);
  assert.equal(owner.cancel(),true);
  assert.equal(owner.commit(ticket),false);
  assert.ok(owner.begin('resume'));
});
test('E8 [partial] replacement route must preserve destination floor and legal origin', () => {
  const a={...point(0),accuracy:3,timestamp:1000,floor:0};
  const context={floor:0,routeFloor:0,destinationFloor:0,routeDestinationFloor:0,areas:[rectangle(-5,-5,510,1),rectangle(-5,1,510,8)]};
  assert.equal(rerouteProgress(a,a,line([[0],[100]]),route,v19,context),0);
  assert.equal(rerouteProgress(a,a,line([[0,2],[100,2]]),route,v19,context),null);
  assert.equal(rerouteProgress(a,a,line([[0],[100]]),route,v19,{...context,routeDestinationFloor:1}),null);
});
test('F1 [partial] DR uncertainty increases with distance', () => {
  const p = { ...v19, gps_enabled: false, drift_per_meter: .3 };
  assert.equal(stepUncertainty(10, 100, p), 40);
});
test('F2 [partial] invalid uncertainty cannot authorize a departure', () => {
  assert.equal(stepUncertainty(NaN, 100, v19), null);
});
test('F3 [partial] manual correction cannot use a distant origin', () => {
  const a = { ...point(0), accuracy: 3, timestamp: 1000 };
  assert.equal(rerouteProgress(a, a, line([[0,100],[100,100]]), route, v19), null);
});
test('F4 [partial] waiting preserves the last position', () => {
  const t = walk();
  t.gps(3);
  t.wait(30000);
  close(t.tracker.along, 3);
});
test('F5 [partial] resume rejects low-quality GPS', () => {
  assert.throws(() => resumeStepAt({ ...point(3), accuracy: 25 }, route, 0, line([[0],[100]])));
});
test('F6 [partial] paused state is scoped to the route and destination', () => {
  const map = new Map();
  const previous = globalThis.sessionStorage;
  globalThis.sessionStorage = { getItem: k => map.get(k) ?? null, setItem: (k,v) => map.set(k,v), removeItem: k => map.delete(k) };
  try {
    const key = pauseRouteKey('r', 'd', 'walk', 'both');
    savePausedNavigation({ key, step: 0, frame: {} });
    assert.ok(readPausedNavigation(key));
    assert.equal(readPausedNavigation(pauseRouteKey('other','d','walk','both')), null);
    savePausedNavigation(null);
    assert.equal(readPausedNavigation(key), null);
  } finally { globalThis.sessionStorage = previous; }
});
test('F7 [partial] explicit wrong floor GPS cannot update marker or progress', () => {
  const t=walk();
  for(const n of [0,3,6,9])t.gps(n);
  const before={...t.tracker.display.geo};
  for(let i=0;i<5;i++){
    const p=t.gps(20,0,3,2000,1);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.arrived,false);
    assert.deepEqual(t.tracker.display.geo,before);
  }
  close(t.tracker.along,9);
});
test('F8 [partial] floor transfer invalidates pending route ownership', () => {
  const { owner, state } = requestOwner();
  const ticket = owner.begin('resume');
  state.floor = 1;
  assert.equal(owner.commit(ticket), false);
});

test('B15 [partial] poor GPS cannot calibrate stride', () => {
  setNavigationPolicy(v19);
  const dr=new drService.constructor();
  dr._headingAt=Date.now();
  dr.heading=0;
  const start=Date.now();
  dr._calibrateStride(point(0),dr.options.calibration_max_accuracy_m+1,start);
  assert.equal(dr._calibration,null);
  for(let i=0;i<3;i++){
    dr.stepCount=i*30;
    dr._calibrateStride(point(i*21),1,start+i*15000);
  }
  assert.equal(dr.calibrated,true);
  close(dr.stepLengthMeters,.7,.01);
});


test('F5: paused walking requires independent consistent accurate fixes', () => {
  const evidence = walkingResumeEvidence(100000);
  const fix = (n, timestamp, accuracy = 3) => ({ ...point(n), timestamp, accuracy });
  evidence.push(fix(9, 100000), 0);
  assert.equal(evidence.read(100000).confirmed, null);
  evidence.push(fix(9, 101000), 0);
  evidence.push(fix(9, 101000), 0);
  evidence.push(fix(9, 102000, 25), 0);
  evidence.push(fix(9, 103000), 0);
  evidence.push(fix(9, 104000), 0);
  assert.equal(evidence.read(104000).confirmed, null);
  evidence.push(fix(9, 105000), 0);
  assert.equal(evidence.read(105000).confirmed.timestamp, 105000);
  assert.equal(evidence.read(120000).confirmed, null);
});

test('F5: paused walking rejects inconsistent positions and floor changes', () => {
  const evidence = walkingResumeEvidence(100000);
  for (const [n, ts, floor] of [[1,101000,0],[50,102000,0],[50,103000,1]]) {
    evidence.push({ ...point(n), timestamp: ts, accuracy: 3 }, floor);
  }
  assert.equal(evidence.read(103000).confirmed, null);
});

test('E8: replacement must keep the selected destination and floor', () => {
  const destination = { coordinates: [point(100).lat, point(100).lng], floor: 0,
    door: { accessId: 7, selectedAreaId: 12 } };
  const geo = n => ({ geometry: { type: 'LineString', coordinates: line([[0], [n]]) }, properties: { floor: 0 } });
  const steps = [{ type: 'stepStart', floor: 0 }, { type: 'stepArriveDestination', floor: 0 }];
  assert.equal(matchesWalkingDestination(geo(100), steps, destination, v19), true);
  assert.equal(matchesWalkingDestination(geo(200), steps, destination, v19), false);
  assert.equal(matchesWalkingDestination(geo(100), [...steps.slice(0,1), { ...steps[1], floor: 1 }], destination, v19), false);
  assert.equal(matchesWalkingDestination({ ...geo(100), properties: { floor: 0, destination: { accessId: 8, areaId: 12 } } }, steps, destination, v19), false);
  assert.equal(matchesWalkingDestination({ ...geo(100), properties: { floor: 0, nearbyDestination: {} } }, steps, destination, v19), false);
});

test('C11: request review only when the trusted reference and both sources expire', () => {
  const trusted = { timestamp: 100000 };
  assert.equal(walkingSourcesExpired(trusted, 120000, null, 130000, 15000), false);
  assert.equal(walkingSourcesExpired(trusted, null, 125000, 130000, 15000), false);
  assert.equal(walkingSourcesExpired(trusted, 105000, 106000, 130000, 15000), true);
  assert.equal(walkingSourcesExpired(null, null, null, 130000, 15000), false);
});

test('F5: walking resume watcher releases resources on confirmation and abort', async () => {
  let onFix, cleared = [];
  const geo = { watchPosition(fn) { onFix = fn; return 0; }, clearWatch(id) { cleared.push(id); } };
  const controller = new AbortController();
  const promise = getWalkingResumePosition(controller.signal, 0, geo);
  const now = Date.now();
  const send = timestamp => onFix({ timestamp, coords: { latitude: lat, longitude: lng, accuracy: 3 } });
  send(now + 1);
  send(now + 1);
  send(now + 2);
  send(now + 3);
  assert.equal((await promise).accuracy, 3);
  assert.deepEqual(cleared, [0]);
  const canceled = new AbortController();
  const pending = getWalkingResumePosition(canceled.signal, 0, geo);
  canceled.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(cleared, [0, 0]);
});

test('E8: private area may use its reported nearby entrance without changing identity', () => {
  const geo = { geometry: { type: 'LineString', coordinates: line([[0], [100]]) },
    properties: { floor: 0, nearbyDestination: { areaId: 12 } } };
  const steps = [{ floor: 0 }];
  const privateArea = { privateArea: true, areaId: 12, floor: 0 };
  assert.equal(matchesWalkingDestination(geo, steps, privateArea, v19), true);
  assert.equal(matchesWalkingDestination(geo, steps, { ...privateArea, areaId: 13 }, v19), false);
});

test('A11: repeated old GPS observations cannot move the tracker', () => {
  const t = walk();
  t.gps(3);
  const along = t.tracker.along;
  const stamp = t.tracker.walkGpsTimestamp;
  for (let i = 0; i < 10; i++) t.wait(1000);
  assert.equal(t.tracker.walkGpsTimestamp, stamp);
  close(t.tracker.along, along);
});

test('A8: stationary GPS near a walking user cannot override step progress', () => {
  const t = walk(v19, [[0], [500]], route, openArea);
  for (let i = 1; i <= 30; i++) {
    t.step(i * .7, 0, 0, { ...point(0), accuracy: 3 });
  }
  assert.ok(t.tracker.along > 15);
  assert.equal(t.source(), 'dr');
  assert.equal(t.tracker.drDeparture, null);
});

test('B14: GPS disabled and unavailable GPS both permit valid directed steps', () => {
  const results = [true, false].map(gps_enabled => {
    const t = walk({ ...v19, gps_enabled }, [[0], [500]], route, openArea);
    for (let i = 1; i <= 20; i++) t.step(i * .7);
    return t.tracker.along;
  });
  assert.ok(results.every(n => n > 10));
  close(results[0], results[1], .1);
});

for (const offset of [-3, 0, 3]) {
  test('C1-C3: recovery confirms a fresh track before changing progress, offset=' + offset, () => {
    const t = walk(v19, [[0], [500]], route, openArea);
    for (let i = 1; i <= 20; i++) t.step(i * .7);
    const before = t.tracker.along;
    for (let i = 0; i < 2; i++) {
      assert.equal(t.gps(14 + offset).walkingFix, undefined);
      close(t.tracker.along, before);
    }
    assert.ok(t.gps(14 + offset).walkingFix);
    close(t.tracker.along, 14 + offset);
  });
}

test('C5: recovery updates the step on the same segment after a long outage', () => {
  const steps = [
    { type: 'stepStart', fromM: 0, segmentId: 1, floor: 0 },
    { type: 'stepGoStraight', fromM: .1, segmentId: 1, floor: 0 },
    { type: 'stepGoStraight', fromM: .2, segmentId: 1, floor: 0 },
    { ...end, segmentId: 1 }
  ];
  const t = walk(v19, [[0], [500]], steps, openArea);
  for (let n = 0; n <= 120; n += 3) t.gps(n);
  t.wait(90000);
  for (let i = 0; i < 3; i++) t.gps(60);
  close(t.tracker.along, 60);
  assert.ok(t.index() >= 1);
});

test('D4: crossing return legs cannot resolve from one accurate fix', () => {
  const coordinates = line([[0,0],[30,0],[30,4],[0,4]]);
  for (const e of [1.5, 2, 2.5])
    assert.throws(() => resumeStepAt({ ...point(10,e), accuracy: 3 }, route, 0, coordinates));
});

test('D9-D10: display geometry does not mutate the measurement or route', () => {
  setNavigationPolicy(v19);
  const coordinates = line([[0],[100]]);
  const raw = { ...point(30, 2), accuracy: 3 };
  const before = structuredClone({ coordinates, raw });
  const result = walkingDisplay({ raw, coordinates, routeM: .3, steps: route, segmentId: 1, now: 100000 });
  assert.equal(result.matched, true);
  close(east(result.geo), 0);
  assert.deepEqual({ coordinates, raw }, before);
  const detached = walkingDisplay({ raw, coordinates, routeM: .3, steps: route, segmentId: 1, now: 100000, detached: true });
  assert.equal(detached.matched, false);
  assert.deepEqual(detached.geo, { lat: raw.lat, lng: raw.lng });
});

test('D12: a nearby endpoint on the other side of a wall cannot announce arrival', () => {
  const t = walk(v19, [[0],[22]], route, [rectangle(-10,-2,25,2)]);
  for (const n of [0, 3, 6, 9, 12, 15, 18, 21]) {
    const result = t.gps(n, 5);
    assert.equal(result.arrived, false);
  }
});

test('A8: lateral GPS jitter around the start yields to sustained steps without rerouting', () => {
  const t = walk(v19, [[0], [500]], route, openArea);
  t.gps(0);
  for (let i=1; i<=12; i++) {
    const p = t.step(i*.7, 0, 0, { ...point(0, i % 2 ? .9 : 0), accuracy: 3 });
    assert.equal(p.rerouteFix, undefined);
    assert.equal(p.drReroute, undefined);
    if (i===4) assert.ok(t.tracker.along > 2);
  }
  assert.equal(t.source(), 'dr');
  assert.ok(t.tracker.along > 7);
  for (let i=0; i<3; i++) t.gps(9);
  assert.equal(t.source(), 'gps');
});

test('A8: slow forward GPS progress stays authoritative despite small lateral noise', () => {
  const t = walk(v19, [[0], [500]], route, openArea);
  t.gps(0);
  for (let i=1; i<=12; i++) t.step(i*.7, 0, 0, { ...point(i*.4, i%2 ? .9 : 0), accuracy: 3 });
  assert.equal(t.source(), 'gps');
  close(t.tracker.along, 4.8);
});

test('A8: accumulated startup steps cannot cross a closed wall', () => {
  const t = walk(v19, [[0],[500]], route, [rectangle(-10,-5,1.3,5), rectangle(1.6,-5,500,5)]);
  t.gps(0);
  for (let i=1; i<=8; i++) {
    const p = t.step(i*.7, 0, 0, { ...point(0), accuracy: 3 });
    assert.ok(t.tracker.along <= 1.3);
    assert.equal(p.drReroute, undefined);
    assert.equal(p.arrived, false);
  }
});

test('C11: duplicate, intermittent and expired measurements do not rearm the prompt', () => {
  let run = reviewRecovery(null, 1000, 2000);
  run = reviewRecovery(run, 1000, 2000);
  assert.equal(run.samples, 1);
  run = reviewRecovery(run, 4000, 2000);
  assert.equal(run.samples, 1);
  assert.equal(reviewRecovery(run, undefined, 2000), null);
  for (const t of [4500, 5000]) run = reviewRecovery(run, t, 2000);
  assert.equal(run.samples, 3);
  assert.equal(walkingSourcesExpired({timestamp: 1000}, 2000, 3000, 5001, 2000), true);
  assert.equal(walkingSourcesExpired({timestamp: 1000}, 2000, 3000, 5000, 2000), false);
});
