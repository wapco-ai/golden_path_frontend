import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY as defaults, setNavigationPolicy, getNavigationPolicy,
  validNavigationPolicy, navigationPolicyIssue, navigationInputStep, loadNavigationPolicy, getWalkSpeedMps } from '../src/services/navigationPolicy.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import dr from '../src/services/AdvancedDeadReckoningService.js';
import { gpsMeasurement, observeGps } from '../src/utils/locationQuality.js';

import { routeTotals, routeDistanceMeters } from '../src/utils/routeSegments.js';
import { estimateTravelSeconds } from '../src/utils/routeDuration.js';
import { emergencyLocation } from '../src/utils/emergencyLocation.js';

const point = (m, offset = 0) => ({ lat: m / 111195, lng: offset / 111195 });
const coordinates = [[0, 0], [0, 50 / 111195]];
const steps = [{ fromM: 0 }, { fromM: 0.5 }, { fromM: 1, type: 'stepArriveDestination' }];
function feed(tracker, m, { currentStep = 0, heading = 0, offset = 0, ...extra } = {}) {
  const timestamp = extra.timestamp ?? 100000 + Math.round(m * 1000);
  return tracker.update({ measurement: { ...point(m, offset), heading, timestamp, positionTimestamp: timestamp,
    distanceSinceAnchor: m, source: 'dead_reckoning', ...extra },
    steps, currentStep, coordinates, floor: 0, context: 'trip|0', now: timestamp, mode: 'walk' });
}
test.beforeEach(() => setNavigationPolicy(defaults));

test('marker tolerance is independent of the progress window and defaults on old servers', () => {
  const { marker_snap_m, ...legacy } = defaults;
  assert.equal(marker_snap_m, 5);
  assert.equal(setNavigationPolicy({ ...legacy, route_window_m: 6 }), true);
  assert.equal(getNavigationPolicy().marker_snap_m, 5);
  assert.equal(setNavigationPolicy({ ...defaults, marker_snap_m: 10 }), true);
  assert.equal(getNavigationPolicy().route_window_m, 3);
  for (const n of [0, null, NaN, 10.1]) assert.equal(setNavigationPolicy({ ...defaults, marker_snap_m: n }), false);
});

test('default policy does not acquire or consume GPS, even with plausible accuracy', () => {
  observeGps({ getCurrentPosition() { assert.fail('GPS must not be acquired'); } }, () => assert.fail());
  assert.equal(dr.processGpsData(point(0), 1, Date.now()), false);
  const tracker = new NavigationProgressTracker();
  assert.equal(feed(tracker, 50, { source: 'gps', currentStep: 2 }).arrived, false);
});

test('invalid settings never replace a valid offline policy or enable GPS', async () => {
  const values = new Map();
  const storage = { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) };
  await loadNavigationPolicy({ storage, fetcher: async () => ({ ok: true, json: async () => ({ policy: { ...defaults, warning_uncertainty_m: 25 } }) }) });
  await loadNavigationPolicy({ storage, fetcher: async () => { throw new Error('offline'); } });
  assert.equal(getNavigationPolicy().warning_uncertainty_m, 25);
  await loadNavigationPolicy({ storage, fetcher: async () => ({ ok: true, json: async () => ({ policy: { gps_enabled: true } }) }) });
  assert.equal(getNavigationPolicy().gps_enabled, false);
  assert.equal(validNavigationPolicy({ ...defaults, snap_distance_m: 21 }), false);
  assert.equal(validNavigationPolicy({ ...defaults, arrival_samples: 2.5 }), false);
});

test('settings report the actual constraint and keep legacy decimal precision', () => {
  assert.equal(navigationPolicyIssue(defaults), null);
  for (const [field, value, reason] of [
    ['gps_enabled',1,'boolean'],['arrival_samples',2.5,'integer'],['step_length_m',.15,'range'],
    ['gps_arrival_accuracy_m',4,'dependency'],['reroute_gps_accuracy_m',10,'dependency']
  ]) {
    const policy = {...defaults, gps_max_accuracy_m: 6, gps_progress_accuracy_m: 3, [field]:value};
    assert.deepEqual(navigationPolicyIssue(policy), {field, reason});
    assert.equal(validNavigationPolicy(policy),false);
  }
  assert.equal(navigationInputStep('step_length_m',.7),.01);
  assert.equal(navigationInputStep('step_length_m',.735),'any');
  assert.equal(navigationInputStep('arrival_dwell_ms',500),1);
  assert.equal(navigationInputStep('arrival_dwell_ms',500.5),'any');
  assert.equal(navigationInputStep('arrival_samples',2.1),1);
  assert.equal(navigationInputStep('walk_speed_mps',1.2),.01);
});

test('reroute cannot be more permissive than acquisition and old settings keep their effective limit', () => {
  const limits = { ...defaults, gps_max_accuracy_m: 5, gps_progress_accuracy_m: 5, reroute_gps_accuracy_m: 10 };
  assert.equal(validNavigationPolicy(limits), false);
  assert.equal(validNavigationPolicy({ ...limits, reroute_gps_accuracy_m: 5 }), true);
  assert.equal(setNavigationPolicy(limits), true);
  assert.equal(getNavigationPolicy().reroute_gps_accuracy_m, 5);
  assert.equal(limits.reroute_gps_accuracy_m, 10);
});

test('aging, missing and corrupt offline snapshots cannot silently reactivate GPS', async () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const enabled = { ...defaults, gps_enabled: true };
  const offline = () => loadNavigationPolicy({ storage, fetcher: async () => { throw Error('offline'); } });
  await loadNavigationPolicy({ storage, fetcher: async () => ({ ok: true, json: async () => ({
    policy: enabled, version: 37, walk_speed_mps: 1.65
  }) }) });
  const [key, json] = [...values][0];
  const saved = JSON.parse(json);
  assert.equal(saved.version, 37);
  assert.equal((await offline()).gps_enabled, true);
  assert.equal(getWalkSpeedMps(), 1.65);
  for (const value of ['invalid', JSON.stringify(enabled), JSON.stringify({...saved, savedAt: Date.now() - 86400001}),
    JSON.stringify({...saved, savedAt: Date.now() + 60000}), JSON.stringify({...saved, walk_speed_mps: 0})]) {
    values.set(key, value);
    assert.equal((await offline()).gps_enabled, false);
    assert.equal(getWalkSpeedMps(), 1.2);
  }
});

test('changing measurement age affects GPS validity in both directions', () => {
  const sample = age => gpsMeasurement({timestamp: 40000 - age,
    coords: {latitude: 36.29, longitude: 59.61, accuracy: 3}}, null, 40000);
  setNavigationPolicy({...defaults, measurement_max_age_ms: 1000});
  assert.ok(sample(1000));
  assert.equal(sample(1001), null);
  setNavigationPolicy({...defaults, measurement_max_age_ms: 30000});
  assert.ok(sample(20000));
  assert.equal(sample(30001), null);
});

test('emergency GPS expires after the inclusive 15-second default without refreshing the fix', () => {
  setNavigationPolicy({...defaults, gps_enabled: true});
  const fix = {...point(1), accuracy: 20, timestamp: 100000, floor: 0};
  for (const source of ['walking', 'confirmed']) {
    const input = {[source]: fix, floor: 0};
    assert.deepEqual(emergencyLocation({...input, now: 115000}), {...fix, source: 'gps'});
    assert.equal(emergencyLocation({...input, now: 115001}), null);
  }
});

test('emergency payload keeps the most recent eligible fix and accepts a missing position', () => {
  setNavigationPolicy({...defaults, gps_enabled: true, gps_max_accuracy_m: 40});
  const now = 40000;
  const walking = {...point(1), accuracy: 30, timestamp: now};
  const estimated = {...point(2), accuracy: 4, timestamp: now - 1000};
  const confirmed = {...point(3), accuracy: 25, timestamp: now - 500};
  assert.equal(emergencyLocation({walking, now, floor: 0}), null);
  assert.equal(emergencyLocation({walking, estimated, now, floor: 0}).source, 'dead_reckoning');
  assert.deepEqual(emergencyLocation({walking, confirmed, estimated, now, floor: -1}), {...confirmed, source: 'gps', floor: -1});
  assert.equal(emergencyLocation({estimated: {...estimated, accuracy: 25.01}, now}), null);
  assert.equal(emergencyLocation({confirmed: {...confirmed, timestamp: 0}, now}), null);
  assert.equal(emergencyLocation({walking: {timestamp: now}, now}), null);
  assert.equal(emergencyLocation({confirmed: {...confirmed, floor: 1}, floor: 0, now}), null);
});

test('five motion peaks deliver five matching distance and timestamp samples under weak GPS', async t => {
  t.mock.timers.enable({apis:['Date'],now:100000});
  setNavigationPolicy({...defaults, gps_enabled:true, gps_max_accuracy_m:30, gps_progress_accuracy_m:10,
    qr_accuracy_m:3, manual_accuracy_m:10, route_window_m:6, reroute_gps_accuracy_m:10});
  const sensor = new dr.constructor();
  sensor._startSensors = async () => {};
  sensor._stopSensors = () => {};
  const anchor = {lat:36.287,lng:59.615,accuracy:10,timestamp:Date.now()};
  const tracker = new NavigationProgressTracker();
  const line = [[anchor.lng,anchor.lat],[anchor.lng,anchor.lat+60/111195]];
  const samples = [];
  const update = event => {
    const {stepTimestamp, walkedDistance, positionTimestamp, heading, geoPosition} = event;
    if (event.type === 'stepDetected') samples.push([stepTimestamp, Number(walkedDistance.toFixed(1))]);
    tracker.update({steps,coordinates:line,currentStep:0,context:'gps',mode:'walk',floor:0,now:Date.now(),
      gpsWalk:{anchor,trustedAnchor:anchor,fix:{...anchor,accuracy:18},stepTimestamp,distance:walkedDistance,
        dr:{...geoPosition,timestamp:positionTimestamp,heading}}});
  };
  const remove = sensor.addListener(update);
  await sensor.start({lat:anchor.lat,lng:anchor.lng}, {accuracy:10});
  for (let i=0;i<5;i++) {
    t.mock.timers.tick(600);
    sensor.orientationHandler({type:'deviceorientationabsolute',alpha:0});
    const peaks = [9.8,9.8,10.5,12.4,13,11,9.6,9.2,9.7,9.8,9.8,9.8];
    peaks.forEach((z,j) => sensor.motionHandler({accelerationIncludingGravity:{x:0,y:0,z},timeStamp:1000+600*i+50*j}));
  }
  remove();
  sensor.stop();
  assert.deepEqual(samples, [[100600,.7],[101200,1.4],[101800,2.1],[102400,2.8],[103000,3.5]]);
  assert.equal(tracker.along.toFixed(1),'3.5');
});

test('configured step length applies before calibration in both walking modes', async () => {
  const sensor = new dr.constructor();
  sensor._startSensors = async () => {};
  sensor._stopSensors = () => {};
  sensor.getHeading = () => 0;
  for (const gps_enabled of [true, false]) {
    assert.ok(setNavigationPolicy({...defaults, gps_enabled, step_length_m: .9}));
    await sensor.start({lat:36.29, lng:59.61}, {accuracy:2});
    for (let i=0; i<30; i++) sensor._processStep();
    assert.ok(Math.abs(sensor.walkedDistance - 27) < 1e-8);
    assert.ok(Math.abs(sensor.distanceSinceAnchor - 27) < 1e-8);
    sensor.stop();
  }
  sensor.calibrated = true;
  sensor.stepLengthMeters = .8;
  setNavigationPolicy({...defaults, gps_enabled:true, step_length_m:.9});
  await sensor.start({lat:36.29, lng:59.61}, {accuracy:2});
  assert.equal(sensor.stepLengthMeters, .8);
  sensor.stop();
});

test('route distances use meters on each floor, with no fabricated connection between lines', () => {
  const east = [[59.61,36.29], [59.611,36.29]];
  const north = [[59.62,36.29], [59.62,36.291]];
  const geo = {geometry:{type:'MultiLineString', coordinates:[east,north]}};
  assert.ok(Math.abs(routeDistanceMeters({geometry:{type:'LineString',coordinates:east}}) - 89.63) < .1);
  assert.ok(Math.abs(routeDistanceMeters({geometry:{type:'LineString',coordinates:north}}) - 111.19) < .1);
  assert.ok(Math.abs(routeDistanceMeters(geo) - 200.82) < .1);
  assert.equal(routeDistanceMeters({...geo, properties:{distanceMeters:0}}), 0);
});

test('travel estimates prefer explicit totals, then complete timings, then speed for the chosen mode', () => {
  const geo = {properties:{distanceMeters:360}};
  assert.equal(estimateTravelSeconds(360,'walk'), 300);
  assert.equal(setNavigationPolicy(defaults, 1.5), true);
  assert.equal(routeTotals({geo}, 'walking').durationSeconds, 240);
  assert.equal(routeTotals({geo}, 'wheelchair').durationSeconds, 360);
  assert.equal(routeTotals({geo}, 'electric-car').durationSeconds, 72);
  assert.equal(routeTotals({geo}, 'van').durationSeconds, 72);
  const steps = [{duration_s:120}, {span_duration_s:138}, {type:'stepArriveDestination'}];
  assert.equal(routeTotals({geo, steps}).durationSeconds, 258);
  assert.equal(routeTotals({geo, steps:[...steps,{}]}).durationSeconds, 240);
  assert.equal(routeTotals({geo, steps, durationSeconds:0}).durationSeconds, 0);
  assert.equal(routeTotals({geo, steps, durationSeconds:216}).durationSeconds, 216);
  assert.equal(routeTotals({geo:null}).durationSeconds, undefined);
});

test('consistent steps advance in sequence and require confirmation instead of automatic arrival', () => {
  const tracker = new NavigationProgressTracker();
  let currentStep = 0, arrived = false;
  for (let m = 0.7; m <= 51; m += 0.7) {
    const result = feed(tracker, m, { currentStep });
    currentStep = result.nextStep;
    if (result.arrived) { arrived = true; break; }
  }
  assert.equal(currentStep, 2);
  assert.equal(arrived, false);
  assert.equal(tracker.estimatedNear, true);
  assert.equal(tracker.routeM, 1);
  assert.ok(tracker.routeDistance < 0.7);
});

test('a discrepancy above 20 m never blocks progress or uses reported accuracy', () => {
  const tracker = new NavigationProgressTracker();
  feed(tracker, 0.2);
  feed(tracker, 0.4);
  feed(tracker, 0.7, { accuracy: 80 });
  assert.ok(tracker.routeDistance < 0.01);
  assert.equal(feed(tracker, 1.4, { offset: 22 }).arrived, false);
  assert.ok(Math.abs(tracker.routeDistance - 22) < 0.01);
  assert.ok(Math.abs(tracker.along - 1.4) < 0.01);
  feed(tracker, 2.1, { offset: 22, source: 'gps' });
  assert.ok(Math.abs(tracker.along - 1.4) < 0.01);
  feed(tracker, 2.8, { offset: 22 });
  assert.ok(Math.abs(tracker.along - 2.8) < 0.01);
  feed(tracker, 3.5, { offset: 0 });
  assert.ok(tracker.routeDistance < 0.01);
});

test('the tracked endpoint does not imply arrival with a large raw discrepancy', () => {
  const tracker = new NavigationProgressTracker();
  let currentStep = 0;
  for (let m = 0.7; m <= 50; m += 0.7) {
    const result = feed(tracker, m, { offset: 22, currentStep });
    currentStep = result.nextStep;
    assert.equal(result.arrived, false);
  }
  assert.equal(tracker.snappedGeo.lng, 0);
  assert.ok(tracker.routeDistance > 20);
  assert.ok(tracker.routeM < 1);
  assert.equal(feed(tracker, 50.4, { offset: 22, currentStep }).arrived, false);
  assert.equal(tracker.estimatedNear, false);
  assert.equal(tracker.routeM, 1);
});

test('the discrepancy projects onto the bounded section of a single long edge', () => {
  const tracker = new NavigationProgressTracker();
  feed(tracker, 0.35);
  feed(tracker, 0.7);
  feed(tracker, 45, { distanceSinceAnchor: 1.4, timestamp: 101400, positionTimestamp: 101400 });
  assert.ok(Math.abs(tracker.routeDistance - 40.6) < 0.01);
  assert.ok(Math.abs(tracker.along - 1.4) < 0.01);
});

test('a close return leg cannot move the marker to the end of a hairpin route', () => {
  const tracker = new NavigationProgressTracker();
  const line = [[0, 0], [0, 100 / 111195], [2 / 111195, 100 / 111195], [2 / 111195, 0]];
  const result = tracker.update({ measurement: { ...point(1, 2), accuracy: 10, heading: 0,
    timestamp: 100000, positionTimestamp: 100000, distanceSinceAnchor: 1, source: 'dead_reckoning' },
    steps, currentStep: 0, coordinates: line, context: 'hairpin', now: 100000 });
  assert.equal(result.arrived, false);
  assert.ok(tracker.routeM < 0.02);
});

test('floor changes and duplicate samples never auto-confirm arrival', () => {
  const tracker = new NavigationProgressTracker();
  const measurement = { ...point(0.7), accuracy: 2, heading: 0, timestamp: 100000, distanceSinceAnchor: 0.7, source: 'dead_reckoning' };
  const input = { measurement, steps: [{ type: 'stepChangeFloor' }, ...steps], currentStep: 0,
    coordinates, context: 'floor', now: 100000 };
  for (let i = 0; i < 5; i++) assert.deepEqual(tracker.update(input), { nextStep: 0, arrived: false });
});

test('missing heading freezes progress and preserves the last known discrepancy', () => {
  const tracker = new NavigationProgressTracker();
  feed(tracker, 0.7, { offset: 22 });
  const distance = tracker.routeDistance;
  assert.equal(feed(tracker, 49.9, { currentStep: 2, heading: null, positionTimestamp: null }).arrived, false);
  const result = feed(tracker, 50.6, { currentStep: 2, heading: null, positionTimestamp: null });
  assert.equal(result.arrived, false);
  assert.equal(tracker.routeM, 0);
  assert.equal(tracker.routeDistance, distance);
});

test('bounded sideways drift permits a single prompt only for trusted, aligned steps', () => {
  for (const [extra, expected] of [
    [{ offset: 4, trusted: true }, true],
    [{ offset: 7, trusted: true }, false],
    [{ offset: 4, trusted: true, bridged: true }, false],
    [{ offset: 4, trusted: true, heading: 40 }, false],
    [{ offset: 4 }, false],
  ]) {
    const tracker = new NavigationProgressTracker();
    let currentStep = 0, prompt = false;
    for (let m = 1; m <= 51; m++) {
      const progress = feed(tracker, m, { currentStep, ...extra });
      currentStep = progress.nextStep;
      assert.equal(progress.arrived, false);
      if (progress.askArrival) {
        assert.ok(m >= 49);
        assert.equal(prompt, false);
        prompt = true;
        tracker.dismissArrival();
      }
    }
    assert.equal(prompt, expected, JSON.stringify(extra));
  }
});

test('estimated arrival requires the final segment and destination floor', () => {
  for (const floor of [0, 1]) {
    const tracker = new NavigationProgressTracker();
    const update = m => tracker.update({
      measurement: { ...point(m), timestamp: m * 1000, positionTimestamp: m * 1000, heading: 0,
        distanceSinceAnchor: m, source: 'dead_reckoning' },
      steps: [{ ...steps[2], floor: 1 }], currentStep: 0, coordinates, floor, mode: 'walk',
      context: 'trip|1', now: m * 1000
    });
    let result;
    for (let m = 1; m <= 50; m++) result = update(m);
    assert.equal(result.arrived, false);
    assert.equal(Boolean(result.askArrival), floor === 1);
    tracker.dismissArrival();
    assert.equal(Boolean(update(51).askArrival), false);
  }
});

test('DR keeps the raw path and detected walking distance independent without a drift coefficient', async t => {
  const saved = { window: globalThis.window, motion: globalThis.DeviceMotionEvent };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.DeviceMotionEvent = {};
  t.after(() => { dr.stop(); globalThis.window = saved.window; globalThis.DeviceMotionEvent = saved.motion; });
  await dr.start(point(0), { accuracy: 2 });
  dr.anchorTimestamp = Date.now() - 120000;
  for (let i = 0; i < 100; i++) {
    dr.heading = 0; dr._headingAt = Date.now(); dr._processStep();
  }
  assert.ok(dr.distanceSinceAnchor > 69);
  assert.equal(dr.positionAccuracy, 2);
  assert.ok(Number.isFinite(dr.positionTimestamp));
  const raw = dr.geoPosition;
  const walked = dr.distanceSinceAnchor;
  dr._headingAt = null;
  dr._processStep();
  assert.equal(dr.positionAccuracy, 2);
  assert.deepEqual(dr.geoPosition, raw);
  assert.ok(Math.abs(dr.distanceSinceAnchor - walked - 0.7) < 0.001);
  assert.ok(Number.isFinite(dr.stepTimestamp));
  assert.equal(dr.positionTimestamp, null);
});

test('a steady gyro stream carries a known compass direction briefly and stops after an unconfirmed turn', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const saved = { window: globalThis.window, motion: globalThis.DeviceMotionEvent };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.DeviceMotionEvent = {};
  t.after(() => { dr.stop(); globalThis.window = saved.window; globalThis.DeviceMotionEvent = saved.motion; });
  await dr.start(point(0), { accuracy: 5 });

  const motion = (alpha = 0) => {
    t.mock.timers.tick(100);
    dr.motionHandler({
      accelerationIncludingGravity: { x: 0, y: 0, z: 9.8 },
      rotationRate: { alpha, beta: 0, gamma: 0 },
    });
  };
  motion();
  assert.equal(dr.getHeading(), null);
  dr.orientationHandler({ type: 'deviceorientationabsolute', alpha: 0 });
  for (let i = 0; i < 90; i++) motion();
  assert.equal(dr.getHeading(), 0);
  dr._processStep();
  assert.ok(dr.geoPosition.lat > 0);
  const lastPosition = dr.geoPosition;

  motion(90);
  motion(90);
  assert.equal(dr.getHeading(), null);
  dr._processStep();
  assert.deepEqual(dr.geoPosition, lastPosition);
  assert.equal(dr.positionTimestamp, null);

  dr.orientationHandler({ type: 'deviceorientationabsolute', alpha: 0 });
  for (let i = 0; i < 151; i++) motion();
  assert.equal(dr.getHeading(), null);
});

test('two distinct accepted observations confirm advancement for guidance area selection', () => {
  setNavigationPolicy({ ...defaults, gps_enabled: true });
  const tracker = new NavigationProgressTracker();
  const fix = (m, timestamp) => tracker.update({ measurement: { ...point(m), accuracy: 1, timestamp },
    steps, currentStep: 0, coordinates, context: 'trip|0', now: timestamp, mode: 'walk' });
  fix(2, 100000);
  fix(5, 101000);
  const previous = tracker.confirmedRouteM;
  fix(5, 101000);
  assert.equal(tracker.confirmedRouteM, previous);
  fix(2, 102000);
  assert.equal(tracker.confirmedRouteM, previous);
  fix(5, 103000);
  fix(6, 104000);
  assert.ok(tracker.confirmedRouteM > previous);
  fix(2, 105000);
  assert.ok(tracker.confirmedRouteM > previous);
  fix(2, 106000);
  assert.equal(tracker.confirmedRouteM, previous);
});
