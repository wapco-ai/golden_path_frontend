import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy, getNavigationPolicy } from '../src/services/navigationPolicy.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { normalizeWalkableAreas, withDoorGrants, localWalkableGeometry } from '../src/utils/walkableDr.js';
import { stepUncertainty, isCurrentDeparture, walkingRoutePoint, walkingMarker, validWalkingOrigin, walkingDestinationPresence, trackDestinationPresence, trackNearbyDestination, trackDismissedDrArrival } from '../src/utils/walkingRecovery.js';
import { resolveNavigationFrame } from '../src/utils/rngNavigation.js';

const policy = { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true, manual_accuracy_m: 10,
  gps_progress_accuracy_m: 10, gps_max_accuracy_m: 30, reroute_gps_accuracy_m: 10,
  reroute_distance_m: 15, route_window_m: 6, warning_uncertainty_m: 100, drift_per_meter: 0.3 };
beforeEach(() => assert.equal(setNavigationPolicy(policy), true));

function trip(withGps = true) {
  const tracker = new NavigationProgressTracker();
  const lat = 36.287, lng = 59.615;
  const point = (north, east = 0) => ({ lat: lat + north / 111195, lng: lng + east / (111195 * Math.cos(lat * Math.PI / 180)) });
  const coordinates = [[lng, lat], [lng, point(120).lat]];
  const steps = [{ type: 'stepStart', routeM: 0, floor: 0 }, { type: 'stepArriveDestination', routeM: 1, floor: 0 }];
  let now = 100000, distance = 0, stepTimestamp = null, dr = null, fix = null;
  const anchor = { lat, lng, accuracy: 10, timestamp: now };
  const emit = () => tracker.update({ coordinates, steps, currentStep: 0, context: 'walk|0', mode: 'walk', now, floor: 0,
    measurement: withGps ? null : dr, gpsWalk: withGps ? { anchor, fix, dr, distance, stepTimestamp } : null });
  emit();
  return { tracker, emit,
    gps(north, east, accuracy, ms = 1600) {
      now += ms;
      fix = { ...point(north, east), timestamp: now, accuracy };
      return emit();
    },
    step(north, east, heading, trusted = true) {
      now += 600;
      distance += 0.7;
      stepTimestamp = now;
      dr = { ...point(north, east), heading, trusted, accuracy: withGps ? 10 + distance * 0.3 : 10, source: 'dead_reckoning',
        positionTimestamp: now, timestamp: now, distanceSinceAnchor: distance };
      return emit();
    }
  };
}

test('manual origin with GPS 1200 m away: 20 diagonal steps move beyond the old window', () => {
  const t = trip();
  for (let i = 1; i <= 20; i++) {
    t.gps(0, 1200, 3, 10);
    const meters = i * 0.7 / Math.sqrt(2);
    const p = t.step(meters, meters, 45);
    assert.equal(p.drReroute, undefined);
    assert.equal(p.rerouteFix, undefined);
  }
  assert.ok(Math.abs(t.tracker.along - 9.9) < 0.05);
  assert.equal(t.tracker.walkTrustedPosition.accuracy, 10);
});

for (const gps of [true, false]) {
  test('perpendicular movement exceeds tolerance and starts one DR episode, gps_enabled=' + gps, () => {
    assert.equal(setNavigationPolicy({ ...policy, gps_enabled: gps }), true);
    const t = trip(gps);
    for (let i = 1; i <= 51; i++) assert.equal(t.step(0, i * .7, 90).drReroute, undefined);
    const crossed = t.step(0, 36.4, 90);
    assert.ok(crossed.drReroute);
    assert.equal(crossed.rerouteFix, undefined);
    assert.equal(crossed.arrived, false);
    assert.equal(t.tracker.along, 0);
    const episode = t.tracker.drDeparture;
    assert.equal(t.emit().drReroute, undefined);
    t.step(0, 37.1, 90);
    assert.ok(isCurrentDeparture(t.tracker, episode, true));
    assert.ok(episode.latest.lng > crossed.drReroute.lng);
    t.step(0, 14.8, 270);
    assert.equal(isCurrentDeparture(t.tracker, episode, true), false);
  });
}

test('a confirmed GPS fix wins over a pending DR reroute', () => {
  const t = trip();
  for (let i = 1; i <= 53; i++) t.step(0, i * 0.7, 90);
  const old = t.tracker.drDeparture;
  assert.ok(old);
  for (let i = 0; i < 2; i++) assert.equal(t.gps(2, 0, 3).walkingFix, undefined);
  assert.ok(t.gps(2, 0, 3).walkingFix);
  assert.equal(isCurrentDeparture(t.tracker, old, true), false);
  assert.equal(t.tracker.walkEstimated, false);
  assert.equal(t.step(3, 18, 90).drReroute, undefined);
});

test('missing heading, invalid anchor and repeated samples cannot initiate routing', () => {
  const t = trip();
  for (let i = 0; i < 6; i++) {
    assert.equal(t.step(i, 22, null).drReroute, undefined);
    assert.equal(t.step(i, 22, 90, false).drReroute, undefined);
  }
  assert.equal(t.tracker.drDeparture, null);
});

test('precision gating and dwell for GPS rerouting are independent of DR', () => {
  const t = trip();
  t.gps(1, 16, 11);
  for (let i = 0; i < 2; i++) assert.equal(t.gps(1, 16, 3).rerouteFix, undefined);
  const p = t.gps(1, 16, 3);
  assert.ok(p.rerouteFix);
  assert.equal(p.drReroute, undefined);
  assert.equal(t.tracker.walkingPositionSource(p.rerouteFix.timestamp, true), 'gps');
});

test('uncertainty includes the reference once and never uses lateral distance', () => {
  assert.equal(stepUncertainty(25, 50, policy), 25);
  assert.equal(stepUncertainty(10, 300, { ...policy, gps_enabled: false }), 100);
  assert.equal(stepUncertainty(null, 300, policy), null);
  assert.equal(getNavigationPolicy().warning_uncertainty_m, 100);
});

test('DR drift overlapping the route corridor cannot authorize rerouting', () => {
  for (const gps of [true, false]) {
    setNavigationPolicy({ ...policy, gps_enabled: gps });
    const t = trip(gps);
    for (let i = 1; i <= 42; i++) assert.equal(t.step(0, i * .7, 90).drReroute, undefined);
    assert.equal(t.tracker.drDeparture, null);
  }
});

test('diagonal departure waits until the uncertainty circle clears the route corridor', () => {
  setNavigationPolicy({ ...policy, warning_uncertainty_m: 29.5 });
  const t = trip();
  for (let i = 1; i <= 87; i++) {
    const meters = i * .7 / Math.sqrt(2);
    assert.equal(t.step(meters, meters, 45).drReroute, undefined);
  }
  const meters = 88 * .7 / Math.sqrt(2);
  assert.ok(t.step(meters, meters, 45).drReroute);
  assert.ok(stepUncertainty(10 + 89 * .7 * .3, 0, getNavigationPolicy()) < 29.5);
  assert.ok(stepUncertainty(10 + 93 * .7 * .3, 0, getNavigationPolicy()) >= 29.5);
});

const xy = (x,y) => [59.615+x/89700,36.287+y/111195];
const point = (x,y=0) => ({lng:xy(x,y)[0],lat:xy(x,y)[1]});
const rect = (w,e,s=-5,n=5) => [xy(w,s),xy(e,s),xy(e,n),xy(w,n),xy(w,s)];
const route = { properties:{floor:0}, geometry:{type:'LineString',coordinates:[xy(0,0),xy(0,5)]} };
const step = {type:'stepStart',floor:0};
const grant = {doorId:7,accessId:9,floor:0,fromAreaId:1,toAreaId:2,point:xy(3,0)};
const adjacent = (...doors) => normalizeWalkableAreas({floor:0,doors,areas:[
  {type:'Polygon',areaId:1,coordinates:[rect(-5,3)]},
  {type:'Polygon',areaId:2,coordinates:[rect(3,25)]}
]});
const anchor = walkingRoutePoint(route,step,0,0);
const sample = {...point(18),floor:0,timestamp:100000,accuracy:3};
const eligible = (areas,fix=sample,episode={},door) => validWalkingOrigin(fix,anchor,0,areas,episode,door,100000);

test('missing, mismatched and private display retain the active leg independently of raw DR', () => {
  const geo = point(8);
  const input = {step,routeCoordinates:route.geometry.coordinates,walking:true,isRoutingActive:true,
    isDrActive:true,drPosition:geo,drTimestamp:100000,now:100000,liveRouteM:0,sessionFloor:0};
  for (const display of [null,{routeM:.5,geo},{routeM:0,geo},{routeM:0,geo:{...point(1),floor:1}}]) {
    const frame = resolveNavigationFrame({...input,display});
    assert.deepEqual(frame.geo,geo);
    assert.deepEqual(walkingMarker(frame,route,step,0,adjacent()),anchor);
    assert.deepEqual(walkingMarker(frame,route,step,0,null),anchor);
    assert.equal(walkingMarker(frame,route,step,1,adjacent()),null);
  }
  assert.equal(walkingRoutePoint({...route,properties:{floor:0,instructionOnly:true}},step,0,0),null);
  assert.equal(walkingRoutePoint(route,{...step,floor:1},0,0),null);
  assert.equal(walkingRoutePoint(route,{...step,floor:1},1,0),null);
});

test('both endpoints need unambiguous ownership and a connection to the active graph in the travel direction', () => {
  const areas = adjacent(grant);
  assert.ok(eligible(areas));
  assert.ok(eligible(areas,{...sample,...point(2)}));
  assert.equal(eligible(areas,{...sample,...point(3)}),false);
  assert.equal(eligible(adjacent()),false);
  assert.equal(eligible(adjacent({...grant,fromAreaId:2,toAreaId:1})),false);
  assert.equal(eligible(adjacent({...grant,floor:1})),false);
  assert.equal(eligible(areas,{...sample,floor:1}),false);
  const hole = normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',coordinates:[rect(-5,25),rect(1,2,-1,1)]}
  ]});
  assert.equal(eligible(hole),false);
  assert.deepEqual(walkingMarker({floor:0,routeM:0,markerGeo:sample},route,step,0,hole),anchor);
});

test('expired, local, leased, pending review and replaced door evidence never authorize a POST', () => {
  const areas = adjacent(grant);
  for (const unavailable of [null,[],localWalkableGeometry(areas,0),withDoorGrants(areas,0,[grant],true)]) {
    assert.equal(eligible(unavailable),false);
  }
  assert.equal(eligible(areas,{...sample,timestamp:0}),false);
  assert.equal(eligible(areas,sample,{requiresReview:true}),false);
  assert.equal(eligible(adjacent(grant),sample,{viaDoor:true},{areas}),false);
  assert.ok(eligible(areas,sample,{viaDoor:true},{areas}));
});

test('exact public destination evidence is independent of route progress and fails closed', () => {
  const destination = {coordinates:[36.288,59.615],floor:0};
  const route = {properties:{}};
  const square = [[59.614,36.287],[59.616,36.287],[59.616,36.289],[59.614,36.289],[59.614,36.287]];
  const hole = [[59.61499,36.28799],[59.61501,36.28799],[59.61501,36.28801],[59.61499,36.28801],[59.61499,36.28799]];
  const geometry = (coordinates,floor=0)=>normalizeWalkableAreas({
    floor,areas:[{type:'Polygon',areaId:1,coordinates}],doors:[]
  });
  const live = geometry([square]);
  const now = 100000;
  const fix = {lat:36.288,lng:59.615,accuracy:2,timestamp:now-750,floor:0};
  const check = (point=fix, goal=destination, areas=live, mode='gps', graph=route) =>
    walkingDestinationPresence(point,goal,graph,0,areas,{...policy,arrival_radius_m:5},now,mode);
  assert.equal(check(),true);
  assert.equal(check({...fix,accuracy:12}),false);
  assert.equal(check({...fix,accuracy:15},destination,live,'gps-approach'),true);
  assert.equal(check({...fix,accuracy:15,floor:1},destination,live,'gps-approach'),false);
  assert.equal(check({...fix,accuracy:15},destination,geometry([square,hole]),'gps-approach'),false);
  const split = normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(-20,0,-20,150)]},
    {type:'Polygon',areaId:2,coordinates:[rect(0,20,-20,150)]}
  ]});
  assert.equal(check({...fix,lng:59.615-6/89500}, {...destination,coordinates:[36.288,59.615+2/89500]},
    split,'gps-approach'),false);
  assert.equal(check({...fix,accuracy:15},destination,withDoorGrants(live,0,[],true),'gps-approach'),false);
  assert.equal(check({...fix,lat:36.288+3/111195,accuracy:3}),false);
  const overlapping = {properties:{segments:[{
    floor:1,kind:'walk',geometry:{coordinates:[[59.615,36.287],[59.615,36.289]]}
  }]}};
  assert.equal(check(fix,destination,live,'gps',overlapping),false);
  assert.equal(check({...fix,accuracy:15},destination,live,'gps-approach',overlapping),false);
  assert.equal(check({...fix,floor:1}),false);
  assert.equal(check(fix,{...destination,floor:1}),false);
  assert.equal(check(fix,{...destination,privateArea:true}),false);
  assert.equal(check(fix,destination,geometry([square,hole])),false);
  assert.equal(check(fix,destination,localWalkableGeometry(live,0)),false);
  assert.equal(check(fix,destination,live,'gps',{properties:{nearbyDestination:{}}}),false);
  const nearby = {properties:{nearbyDestination:{}}};
  assert.equal(check(fix,destination,live,'gps-nearby-finish',nearby),true);
  assert.equal(check(fix,destination,live,'gps-nearby-finish',
    {properties:{...nearby.properties,...overlapping.properties}}),false);
  assert.equal(check(fix,destination,geometry([square,hole]),'gps-nearby-finish',nearby),false);
  assert.equal(check({...fix,verified:true,qrCode:'arrival'},{...destination,qrCode:'other'},live,'qr'),false);
  assert.equal(check({...fix,verified:true,qrCode:'arrival'},{...destination,qrCode:'arrival'},live,'qr'),true);
  assert.equal(check({...fix,trusted:false},destination,live,'dr'),false);
  const settings = {...policy,arrival_samples:2,arrival_dwell_ms:500};
  const first = trackDestinationPresence(null,fix,settings);
  assert.equal(first.confirmed,false);
  assert.equal(trackDestinationPresence(first,fix,settings).confirmed,false);
  assert.equal(trackDestinationPresence(first,{...fix,timestamp:now},settings).confirmed,true);
});

test('offset weak GPS needs sustained overlap and measured approach', () => {
  const destination = {coordinates:[0,0],floor:0};
  const p = {...policy,arrival_radius_m:5};
  const run = (offsets,accuracy=15) => {
    let evidence;
    for (const [i,meters] of offsets.entries()) {
      const fix = {lat:meters/111195,lng:0,timestamp:100000+i*1100,accuracy,floor:0};
      evidence = trackNearbyDestination(evidence,fix,destination,p,false);
      assert.equal(trackNearbyDestination(evidence,fix,destination,p,false),evidence);
    }
    return evidence;
  };
  assert.equal(run([14,13,1,1,1,1,1]).confirmed,false);
  assert.equal(run([12,12,12,12,12,12]).confirmed,false);
  assert.equal(run([18,16,14,12,10,8,6,8,10,12]).confirmed,false);
  assert.equal(run([19,18,17,16,16,16,16]).confirmed,false);
  assert.equal(run([19,17,15,13,11,10,10]).confirmed,false);
  for (const [accuracy,offset] of [[8,6],[12,8],[15,10],[15,12]]) {
    assert.equal(run([19,17,15,13,11,9,7].filter(n=>n>offset)
      .concat([offset,offset,offset,offset]),accuracy).confirmed,true);
  }
});

test('a rejected DR arrival needs an observed exit and a later verified return', () => {
  let rejection = {timestamp:1000,distance:6.5,exited:false};
  const advance = (distance,timestamp,verified=false) => {
    rejection = trackDismissedDrArrival(rejection,{distance,timestamp},5,verified);
    return rejection;
  };
  for (const [index,distance] of [7.2,7.9,8.6,4].entries()) {
    assert.equal(advance(distance,1100+index*100,true).exited,false);
  }
  assert.equal(advance(12,1400).exited,false,'a repeated timestamp cannot establish exit');
  assert.equal(advance(12,1500).exited,true);
  assert.equal(advance(4,1600).exited,true,'return requires valid arrival geometry');
  assert.equal(advance(4,1700,true),null);
});
