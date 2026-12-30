import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';
setNavigationPolicy({ ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true });
import test from 'node:test';
import assert from 'node:assert/strict';
import { getResumePosition, pauseRouteKey, readPausedNavigation, savePausedNavigation, resumeStepAt, backgroundResumeStation, backgroundEstimatedResume } from '../src/utils/rngPause.js';

import { normalizeWalkableAreas } from '../src/utils/walkableDr.js';

const coordinates = [[59.615, 36.287], [59.615, 36.288], [59.615, 36.289]];
const steps = [{ fromM: 0, coordinates: coordinates.slice(0, 2) },
  { fromM: 0.5, coordinates: coordinates.slice(1) }];

test('resume follows the measured position forward or backward, and rejects off-route positions', () => {
  assert.equal(resumeStepAt({ lat: 36.2884, lng: 59.615 }, steps, 0, coordinates), 1);
  assert.equal(resumeStepAt({ lat: 36.2872, lng: 59.615 }, steps, 1, coordinates), 0);
  assert.equal(resumeStepAt({ lat: 36.2884, lng: 59.617 }, steps, 0, coordinates), null);
});

test('QR resume applies QR uncertainty independently of the GPS progression gate', () => {
  try {
    for (const qr_accuracy_m of [1, 5]) {
      setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY, qr_accuracy_m, gps_enabled: true,
        gps_progress_accuracy_m: 1, gps_arrival_accuracy_m: 1});
      const fix = {lat: 36.2872, lng: 59.615};
      assert.equal(resumeStepAt({...fix, fromQr: true}, steps, 0, coordinates), 0);
      assert.throws(() => resumeStepAt({...fix, accuracy: 2}, steps, 0, coordinates), /location/);
      const hairpin = [[59.615, 36.287], [59.615, 36.288], [59.61508, 36.288], [59.61508, 36.287]];
      const resume = () => resumeStepAt({...fix, fromQr: true}, steps, 0, hairpin);
      if (qr_accuracy_m === 1) assert.equal(resume(), 0);
      else assert.throws(resume, /location/);
    }
  } finally { setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY, gps_enabled: true}); }
});

test('resume never skips a floor-change confirmation', () => {
  const floorSteps = [...steps, { type: 'stepChangeFloor', fromM: 1, segmentId: 1,
    coordinates: [coordinates.at(-1)], toFloor: 1 }];
  assert.equal(resumeStepAt({ lat: 36.289, lng: 59.615 }, floorSteps, 2, coordinates), 2);
});

test('a pause is restored only for its route, destination and travel preferences', () => {
  const values = new Map();
  globalThis.sessionStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key) };
  const key = pauseRouteKey(coordinates, { id: 42 }, 'walking', 'female');
  const pause = { key, step: 1, frame: { geo: { lat: 36.288, lng: 59.615 } } };
  savePausedNavigation(pause);
  assert.deepEqual(readPausedNavigation(key), pause);
  assert.equal(readPausedNavigation(pauseRouteKey(coordinates, { id: 43 }, 'walking', 'female')), null);
  assert.equal(readPausedNavigation(pauseRouteKey(coordinates, { id: 42 }, 'wheelchair', 'female')), null);
  savePausedNavigation(null);
  assert.equal(readPausedNavigation(key), null);
  delete globalThis.sessionStorage;
});

test('fresh GPS is required and requested without accepting cached measurements', async () => {
  const controller = new AbortController();
  const fakeGps = (age = 0, accuracy = 5) => ({ getCurrentPosition(success, _error, options) {
    assert.equal(options.maximumAge, 0);
    assert.equal(options.timeout, 10000);
    success({ timestamp: Date.now() - age, coords: { latitude: 36.288, longitude: 59.615, accuracy } });
  } });
  assert.equal((await getResumePosition(controller.signal, fakeGps())).lat, 36.288);
  await assert.rejects(getResumePosition(controller.signal, fakeGps(60000)), /location/);
  await assert.rejects(getResumePosition(controller.signal, fakeGps(0, 60)), /location/);
  await assert.rejects(getResumePosition(controller.signal, null), /location/);
});

test('abort cancels a pending position and ignores its later callback', async () => {
  const controller = new AbortController();
  let success;
  const pending = getResumePosition(controller.signal, { getCurrentPosition(callback) { success = callback; } });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  success({ timestamp: Date.now(), coords: { latitude: 36.288, longitude: 59.615, accuracy: 5 } });
});

test('unresponsive position provider times out instead of leaving resume permanently busy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = getResumePosition(new AbortController().signal, { getCurrentPosition() {} });
  const rejected = assert.rejects(pending, /location/);
  t.mock.timers.tick(11000);
  await rejected;
});

test('automatic continuation needs a fresh same-floor reference connected to the public walking leg', () => {
  const startedAt = 100000;
  const now = startedAt+2000;
  const step = {type:'stepStart',floor:0,segmentId:1};
  const paused = {startedAt,frame:{floor:0,routeM:.25}};
  const fix = {lat:36.288,lng:59.615,accuracy:3,timestamp:now-50,floor:0};
  const area = (minLat,maxLat,minLng,maxLng) => [
    [minLng,minLat],[maxLng,minLat],[maxLng,maxLat],[minLng,maxLat],[minLng,minLat]
  ];
  const shell = area(36.286,36.290,59.614,59.616);
  const hole = area(36.28765,36.28775,59.6149,59.6151);
  const geometry = (...rings) => normalizeWalkableAreas({floor:0,
    areas:[{areaId:1,type:'Polygon',coordinates:rings}]});
  const route = {type:'Feature',geometry:{type:'LineString',coordinates},properties:{floor:0}};
  const snapshot = {areas:geometry(shell),live:true};
  const verify = (point=fix, access=snapshot, graph=route, active=step) =>
    backgroundResumeStation(point,paused,active,graph,coordinates,access,[active],now);
  assert.ok(Math.abs(verify() - .5) < .001);
  assert.ok(Math.abs(verify(fix,{areas:snapshot.areas,leased:true}) - .5) < .001);
  assert.equal(verify(fix,{areas:snapshot.areas}),null);
  assert.equal(verify({...fix,floor:1}),null);
  assert.equal(verify({...fix,timestamp:startedAt}),null);
  assert.equal(verify(fix,{live:true,areas:geometry(shell,hole)}),null);
  assert.equal(verify(fix,snapshot,route,{...step,type:'stepChangeFloor'}),null);
  const door = {type:'stepPassDoor',floor:0,segmentId:1,routeM:.4};
  assert.equal(verify(fix,snapshot,{...route,properties:{floor:0,doorPassages:[door]}}),null);
  const multi = { ...route, properties:{floor:0,multifloor:true,segments:[
    { ...route,kind:'walk',floor:0,id:1 },{ ...route,kind:'walk',floor:1,id:2 }
  ]}};
  assert.equal(verify(fix,snapshot,multi),null);
  assert.ok(Math.abs(verify({...fix,fromQr:true},snapshot,multi) - .5) < .001);
});

test('estimated unlock widens uncertainty and requires a single legal, access-free interval', () => {
  const startedAt = 100000;
  const point = {lat:36.288,lng:59.615};
  const paused = {reason:'background',startedAt,frame:{floor:0,routeM:.5,markerMatched:true},
    dr:{geo:point,accuracy:3,distance:25,routeM:.5}};
  const step = {type:'stepGoStraight',floor:0};
  const route = {type:'Feature',geometry:{type:'LineString',coordinates},properties:{floor:0}};
  const geometry = (...rings) => normalizeWalkableAreas({floor:0,
    areas:[{areaId:1,type:'Polygon',coordinates:rings}]});
  const ring = (west,east,south,north) => [[west,south],[east,south],[east,north],[west,north],[west,south]];
  const shell = ring(59.614,59.616,36.286,36.290);
  const hole = ring(59.6149,59.6151,36.28802,36.28804);
  const snapshot = {areas:geometry(shell),live:true};
  const at = startedAt + 2000;
  const check = (pause=paused, active=step, graph=route, access=snapshot, end=at) =>
    backgroundEstimatedResume(pause,active,graph,coordinates,access,[active],end);
  assert.equal(check(),9);
  assert.equal(check({...paused,reason:'manual'}),null);
  assert.equal(check(paused,step,route,{areas:snapshot.areas}),null);
  assert.equal(check(paused,step,route,snapshot,startedAt+6000),null);
  assert.equal(check(paused,{...step,type:'stepChangeFloor'}),null);
  assert.equal(check(paused,step,route,{live:true,areas:geometry(shell,hole)}),null);
  assert.equal(check(paused,step,{...route,properties:{floor:0,doorPassages:[
    {type:'stepPassDoor',floor:0,routeM:.51}
  ]}}),null);
});
