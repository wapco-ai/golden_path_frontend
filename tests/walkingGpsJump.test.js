import test from 'node:test';
import assert from 'node:assert/strict';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';

test('walking rejects distant GPS fixes and accepts a plausible return after QR', () => {
  setNavigationPolicy({ ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true, reroute_gps_accuracy_m: 10, reroute_distance_m: 15 });
  const tracker = new NavigationProgressTracker();
  const anchor = { lat: 36.285120129044, lng: 59.613485450567, timestamp: 100000 };
  const coordinates = [[anchor.lng, anchor.lat], [anchor.lng, anchor.lat + 0.001]];
  const steps = [{ fromM: 0 }, { fromM: 1, type: 'stepArriveDestination' }];
  function sample(timestamp, lat) {
    return tracker.update({ now: timestamp, steps, currentStep: 0, coordinates, floor: 0, mode: 'walk', context: 'trip',
      gpsWalk: { anchor, trustedAnchor: anchor, distance: 0, fix: { lat, lng: anchor.lng, accuracy: 3, timestamp } } });
  }
  for (const timestamp of [102000, 103500, 105000, 400000]) {
    assert.equal(sample(timestamp, anchor.lat - 0.18).rerouteFix, undefined);
    assert.equal(tracker.snappedGeo.lat, anchor.lat);
  }
  for (const timestamp of [401000, 402500, 404000]) sample(timestamp, anchor.lat + 0.00002);
  assert.ok(tracker.walkFix);
  assert.equal(tracker.snappedGeo.lat, anchor.lat + 0.00002);
});
