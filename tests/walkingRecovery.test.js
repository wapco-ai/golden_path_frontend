import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy, getNavigationPolicy } from '../src/services/navigationPolicy.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { stepUncertainty, isCurrentDeparture } from '../src/utils/walkingRecovery.js';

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
