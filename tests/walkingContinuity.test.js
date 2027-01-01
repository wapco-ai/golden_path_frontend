import { withDoorGrants, localWalkableGeometry, planWalkingRejoin, normalizeWalkableAreas, legalWalkableConnection, auditWalkingLeg, certifiedRouteDoors } from '../src/utils/walkableDr.js';
import { STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';
import { projectPointOnRoute, resolveNavigationFrame } from '../src/utils/rngNavigation.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { resumeStepAt } from '../src/utils/rngPause.js';

import { OPTION_DEFAULTS } from '../src/services/navigationOptions.js';
import { walkingDisplay, walkingReturnLine } from '../src/utils/walkingDisplay.js';
import { sameWalkingDeparture, rerouteProgress } from '../src/utils/walkingRecovery.js';

const v19 = { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true, manual_accuracy_m: 10, qr_accuracy_m: 3,
  gps_progress_accuracy_m: 10, gps_max_accuracy_m: 30, reroute_gps_accuracy_m: 10,
  gps_arrival_accuracy_m: 4, arrival_radius_m: 5, reroute_distance_m: 15, route_window_m: 6,
  snap_distance_m: 50, warning_uncertainty_m: 100 };
const lat = 36.287, lng = 59.615;
const point = (n, e = 0) => ({ lat: lat + n / 111195, lng: lng + e / (111195 * Math.cos(lat * Math.PI / 180)) });
const line = points => points.map(([n, e]) => [point(n, e).lng, point(n, e).lat]);
const north = geo => (geo.lat - lat) * 111195;
const east = geo => (geo.lng - lng) * 111195 * Math.cos(lat * Math.PI / 180);
const close = (actual, expected, tolerance = .05) => assert.ok(Math.abs(actual - expected) < tolerance,
  `expected ${expected}, got ${actual}`);
const end = { type: 'stepArriveDestination', fromM: 1, segmentId: 1, floor: 0 };
const route = [{ type: 'stepStart', fromM: 0, segmentId: 1, floor: 0 }, end];

function walk(policy = v19, shape = [[0], [500]], steps = route, walkableAreas, doorPassages) {
  assert.ok(setNavigationPolicy(policy));
  const tracker = new NavigationProgressTracker();
  const coordinates = line(shape);
  let now = 100000, distance = 0, stepTimestamp = null, dr = null, fix = null, index = 0;
  const anchor = { lat, lng, accuracy: policy.manual_accuracy_m, timestamp: now };
  if (!policy.gps_enabled) tracker.snappedGeo = { lat, lng };
  function update() {
    const result = tracker.update({ coordinates, steps, currentStep: index, context: 'walk|0', mode: 'walk', now,
      floor: 0, walkableAreas, doorPassages, measurement: policy.gps_enabled ? null : dr,
      gpsWalk: policy.gps_enabled ? { anchor, trustedAnchor: anchor, fix, dr, distance, stepTimestamp } : null });
    index = result.nextStep;
    return result;
  }
  update();
  return { tracker, source: () => tracker.walkingPositionSource(now, true), index: () => index,
    gps(n, e = 0, accuracy = 3, dt = 1600, floor) {
      now += dt;
      fix = { ...point(n, e), timestamp: now, accuracy, floor };
      return update();
    },
    step(n, e = 0, heading = 0, gps = null, dt = 600, processingDelay = 0) {
      now += dt;
      distance += .7;
      stepTimestamp = now;
      dr = { ...point(n, e), heading, trusted: true, accuracy: anchor.accuracy + distance * .3, source: 'dead_reckoning',
        positionTimestamp: now, timestamp: now, distanceSinceAnchor: distance };
      if (gps) fix = { ...gps, timestamp: now };
      now += processingDelay;
      return update();
    },
    setAreas(areas) { walkableAreas = areas; return update(); },
    wait(ms) { now += ms; return update(); }
  };
}

test('151357: the displayed point never substitutes for the measured position at a door', () => {
  const t = walk(v19, [[0], [22]]);
  for (const n of [0, 5, 10, 15, 20, 21, 21]) assert.equal(t.gps(n, 4, 3).arrived, false);
  assert.equal(t.tracker.display.matched, true);
  close(east(t.tracker.display.geo), 0);
  close(east(t.tracker.walkTrustedPosition), 4);
  close(east(t.tracker.snappedGeo), 4);
  assert.equal(t.gps(22, 4, 3).arrived, false);
  assert.equal(t.gps(22, 0, 3).arrived, false);
  assert.equal(t.gps(22, 0, 3).arrived, true);
});

test('walking through an unlisted live door updates position before confirmed rerouting', () => {
  const areas = [[-4, 4.2], [4.2, 34]].map(([lo, hi], i) => ({
    type: 'Polygon', areaId: i + 1,
    coordinates: [line([[-5, lo], [-5, hi], [100, hi], [100, lo], [-5, lo]])]
  }));
  const door = { doorId: 40, accessId: 70, floor: 0, fromAreaId: 1, toAreaId: 2, point: line([[0, 4.2]])[0] };
  for (const [grants, allowed] of [[[], false], [[{ ...door, fromAreaId: 2, toAreaId: 1 }], false], [[door], true]]) {
    const snapshot = normalizeWalkableAreas({ floor: 0, doors: grants, areas });
    const gps = walk({ ...v19, marker_snap_m: 10 }, [[0], [100]], route, snapshot, []);
    for (let i = 0; i < 4; i++) gps.gps(0, 2, 1);
    for (let i = 0; i < 4; i++) gps.gps(0, 6, 1);
    assert.equal(east(gps.tracker.walkTrustedPosition) > 4.25, allowed);
    assert.equal(east(gps.tracker.display.geo) > 4.25, allowed);
    for (const offset of [9, 12, 14]) assert.equal(gps.gps(0, offset, 1).rerouteFix, undefined);
    let rerouted = false;
    for (let i = 0; i < 4; i++) rerouted ||= Boolean(gps.gps(0, 18, 1).rerouteFix);
    assert.equal(rerouted, allowed);

    const dr = walk({ ...v19, gps_enabled: false, manual_accuracy_m: 1, drift_per_meter: .05, marker_snap_m: 10 },
      [[0], [100]], route, snapshot, []);
    let departure = null;
    for (let i = 1; i <= 42; i++) {
      const progress = dr.step(0, .7 * i, 90);
      if (progress.drReroute) departure ??= .7*i;
      if (i * .7 < 9.2) assert.equal(progress.drReroute, undefined);
    }
    assert.equal(east(dr.tracker.drGeometryPosition) > 4.25, allowed);
    if (allowed) assert.ok(departure >= 9.2 && departure < 12);
    else assert.equal(departure,null);
  }
});

test('152222: a single backward fix cannot jump from 50 m remaining to 57 m', () => {
  const t = walk(v19, [[0], [70]]);
  for (const n of [0, 5, 10, 15, 20]) t.gps(n);
  assert.equal(t.gps(13).walkingFix, undefined);
  close(t.tracker.along, 20);
  for (const n of [21, 21, 21]) t.gps(n);
  close(t.tracker.along, 21);
  for (const n of [13, 12, 11]) t.gps(n);
  close(t.tracker.along, 11);
  close(t.tracker.display.heading, 180);
});

test('154210: lateral fixes hold progress, fresh directed steps recover before GPS returns', () => {
  const t = walk();
  for (let i = 0; i < 3; i++) t.gps(0, 13);
  assert.equal(t.source(), 'waiting');
  assert.equal(t.tracker.display.reason, 'outside');
  for (let i = 0; i < 120; i++) t.wait(1000);
  close(t.tracker.along, 0);
  for (let i = 1; i <= 3; i++) t.step(.7 * i, 1, 0);
  close(t.tracker.along, 2.1);
  assert.equal(t.source(), 'dr');
  const held = t.tracker.display;
  t.wait(2000);
  assert.equal(t.tracker.display, held);
  for (let i = 1; i <= 3; i++) t.gps(4, 1);
  assert.equal(t.source(), 'gps');
  close(t.tracker.along, 4);
});

test('marker tolerance never changes progress, source, route departure or the stored fix', () => {
  for (const marker_snap_m of [2, 5, 10]) {
    const t = walk({ ...v19, marker_snap_m });
    for (const n of [0, 4, 8]) t.gps(n, 4);
    close(t.tracker.along, 8);
    close(east(t.tracker.walkFix), 4);
    close(east(t.tracker.display.geo), marker_snap_m === 2 ? 4 : 0);
    t.gps(11, 7);
    assert.equal(t.tracker.display.matched, marker_snap_m >= 7);
    close(east(t.tracker.display.geo), marker_snap_m >= 7 ? 0 : 7);
    close(t.tracker.along, 11);
    for (let i = 0; i < 2; i++) assert.equal(t.gps(11, 16).rerouteFix, undefined);
    assert.ok(t.gps(11, 16).rerouteFix);
    assert.equal(t.tracker.display.reason, 'detached');
    t.tracker.reset();
    assert.equal(t.tracker.display, null);
  }
});

test('one configured radius applies at the start, bends and end without a courtyard or course', () => {
  setNavigationPolicy({ ...v19, marker_snap_m: 10 });
  const display = overrides => walkingDisplay({ coordinates: line([[0], [60]]), routeM: .5,
    raw: point(30, 8), ...overrides });
  for (const n of [0,6,30,54,60]) {
    for (const offset of [8,10,10.01,11]) {
      const result = display({ routeM:n/60, raw:point(n,offset) });
      assert.equal(result.matched, offset<=10);
      close(east(result.geo), offset<=10 ? 0 : offset);
    }
  }
  assert.equal(display({coordinates:line([[0],[30],[30,30]]), raw:point(30,-7)}).matched,true);
  assert.equal(display({ coordinates: line([[0], [60], [60, 8], [0, 8]]),
    raw: point(30, 4), routeM: 30 / 128 }).reason, 'ambiguous');
});

test('a change of departure source inside the same cooldown does not issue another request', () => {
  const last = { ...point(0, 16), estimated: true, floor: 0, timestamp: 1000 };
  const gps = { ...point(1, 17), timestamp: 4100 };
  assert.equal(sameWalkingDeparture(last, gps, 0, 15, 8000), true);
  assert.equal(sameWalkingDeparture(last, gps, -1, 15, 8000), false);
  assert.equal(sameWalkingDeparture(last, { ...gps, timestamp: 9000 }, 0, 15, 8000), false);
  assert.equal(sameWalkingDeparture(null, gps, 0, 15, 8000), false);
  assert.equal(sameWalkingDeparture(last, { ...gps, ...point(50, 16) }, 0, 15, 8000), false);
});

for (const policy of [DEFAULT_NAVIGATION_POLICY, v19]) {
  const name = policy.gps_enabled ? 'GPS fallback' : 'step only';
  for (const sign of [-1, 1]) {
    test(`${name} turns inside one instruction even 20 cm before a right-angle bend (${sign})`, () => {
      const t = walk(policy, [[0], [10], [10, 70 * sign]]);
      for (let i = 1; i <= 14; i++) t.step(.7 * i);
      close(t.tracker.along, 9.8);
      for (let i = 1; i <= 50; i++) {
        const p = t.step(9.8, sign * i * .7, sign === 1 ? 90 : 270);
        assert.equal(p.drReroute, undefined);
        assert.equal(p.arrived, false);
        if (i < 3) close(t.tracker.along, 9.8);
      }
      close(t.tracker.along, 45, .35);
      close(east(t.tracker.snappedGeo), sign * 35, .35);
      assert.equal(t.source(), 'dr');
    });
  }

  test(`${name} never cuts across a hairpin or a remote turn`, () => {
    for (const shape of [[[0], [10], [10, 2], [0, 2]], [[0], [22], [22, 100]]]) {
      const t = walk(policy, shape);
      for (let i = 1; i <= 14; i++) t.step(.7 * i);
      for (let i = 1; i <= 4; i++) t.step(9.8, .7 * i, 90);
      assert.ok(t.tracker.along <= (shape.length === 4 ? 12.05 : 9.85));
      assert.equal(t.index(), 0);
    }
  });

  test(`${name} tolerates small compass oscillation but rejects erratic samples`, () => {
    for (const spread of [30, 31, 100]) {
      const t = walk(policy);
      let n = 0, e = 0;
      for (let i = 0; i < 20; i++) {
        const h = (i % 2 ? 1 : -1) * spread / 2;
        n += .7 * Math.cos(h * Math.PI / 180);
        e += .7 * Math.sin(h * Math.PI / 180);
        t.step(n, e, (360 + h) % 360);
      }
      if (spread === 100) close(t.tracker.along, 0);
      else assert.ok(t.tracker.along > 13);
    }
  });

  test(`${name} backtracks on the same leg after sustained movement only`, () => {
    const t = walk(policy);
    for (let i = 1; i <= 50; i++) t.step(.7 * i);
    for (let i = 1; i <= 30; i++) {
      const p = t.step(35 - i * .7, 0, 180);
      if (i <= 2) close(t.tracker.along, 35);
      assert.equal(p.drReroute, undefined);
      assert.equal(p.arrived, false);
    }
    close(t.tracker.along, 14);
    close(north(t.tracker.snappedGeo), 14);
  });
}

test('weak off-route GPS processed together with a step never eats the step', () => {
  for (const error of [11, 20, 30]) {
    const t = walk();
    for (let i = 1; i <= 20; i++) {
      const p = t.step(.7 * i, 0, 0, { ...point(.7 * i, 16), accuracy: error });
      assert.equal(p.rerouteFix, undefined);
    }
    close(t.tracker.along, 14);
  }
});

test('a repeating GPS coordinate yields to confirmed steps and recovers on real movement', () => {
  const t = walk();
  t.gps(0);
  for (let i = 1; i <= 20; i++) {
    t.gps(0, 0, 3, 10);
    t.step(.7 * i);
    if (i <= 3) close(t.tracker.along, 0);
    if (i === 4) close(t.tracker.along, 2.8);
  }
  assert.equal(t.source(), 'dr');
  assert.ok(t.tracker.along > 7);
  for (let i = 0; i < 2; i++) assert.equal(t.gps(14).walkingFix, undefined);
  assert.ok(t.gps(14).walkingFix);
  close(t.tracker.along, 14);
});

test('good moving GPS keeps priority; repeated time ticks and bad heading do not simulate movement', () => {
  const t = walk();
  for (let i = 1; i <= 20; i++) {
    assert.ok(t.gps(i * .6, 0, 3, 100).walkingFix);
    t.step(i * .7);
    t.wait(10);
  }
  close(t.tracker.along, 12);
  assert.equal(t.source(), 'gps');
  for (let i = 0; i < 20; i++) {
    t.gps(12, 0, 3, 100);
    t.step(14 + .7 * i, 0, null);
  }
  close(t.tracker.along, 12);
  assert.equal(t.source(), 'gps');
});

test('parallel walking uses the configured departure boundary independently of GPS accuracy', () => {
  for (const limit of [12, 15, 18]) {
    for (const gps_progress_accuracy_m of [5, 10]) {
      const t = walk({ ...v19, gps_progress_accuracy_m, reroute_distance_m: limit });
      for (let n = 0; n <= 50; n += 2) {
        const p = t.gps(n, limit - .01, 3);
        assert.equal(p.rerouteFix, undefined);
        if (n >= 8) close(t.tracker.along, n);
      }
      assert.equal(t.tracker.display.matched, false);
      for (let n = 52; n <= 56; n += 2) {
        const p = t.gps(n, limit + .1, 3);
        assert.equal(Boolean(p.rerouteFix), n === 56);
        close(t.tracker.along, 50);
      }
    }
  }
});

test('11 m GPS track advances through a normal instruction and holds on weak fixes', () => {
  const steps = [route[0], { ...route[0], fromM: .5 }, end];
  const t = walk({ ...v19, gps_progress_accuracy_m: 5 }, [[0], [60]], steps);
  for (let n = 0; n <= 32; n += 2) t.gps(n, 11, 3);
  close(t.tracker.along, 32);
  assert.equal(t.index(), 1);
  assert.equal(t.gps(34, 11, 6).walkingFix, undefined);
  close(t.tracker.along, 32);
  assert.equal(resumeStepAt({ ...point(32, 11), accuracy: 3 }, steps, 0, line([[0], [60]])), 1);
});

test('display consistent lateral GPS without changing progress or issuing a premature reroute', () => {
  const t = walk();
  for (let i = 0; i < 4; i++) {
    const p = t.gps(0, 13);
    assert.equal(p.rerouteFix, undefined);
    assert.equal(p.walkingFix, undefined);
    assert.equal(p.arrived, false);
  }
  close(east(t.tracker.snappedGeo), 13);
  close(t.tracker.along, 0);
  assert.equal(t.gps(0, 16).rerouteFix, undefined);
  assert.equal(t.gps(0, 16).rerouteFix, undefined);
  assert.ok(t.gps(0, 16).rerouteFix);
});

test('GPS recovery after 210 m of verified step progress still rejects a distant point', () => {
  const t = walk();
  for (let i = 1; i <= 300; i++) t.step(.7 * i);
  for (let i = 0; i < 5; i++) {
    const p = t.gps(210, 1200);
    assert.equal(p.walkingFix ?? p.rerouteFix, undefined);
  }
  for (let i = 0; i < 2; i++) assert.equal(t.gps(210).walkingFix, undefined);
  assert.ok(t.gps(210).walkingFix);
  assert.equal(t.source(), 'gps');
});

test('resuming a straight route is invariant to collinear vertices, unlike two parallel legs', () => {
  setNavigationPolicy(v19);
  for (const accuracy of [8, 9, 10]) {
    for (const points of [[[0], [40]], [[0], [10], [20], [30], [40]]]) {
      assert.equal(resumeStepAt({ ...point(3), accuracy }, route, 0, line(points)), 0);
    }
    assert.throws(() => resumeStepAt({ ...point(3), accuracy }, route, 0,
      line([[0], [40], [40, 4], [0, 4]])), /location/);
  }
});

for (const policy of [DEFAULT_NAVIGATION_POLICY, v19]) {
  const name = policy.gps_enabled ? 'GPS fallback' : 'step only';
  test(`${name} reverse progress cannot cross a transfer boundary`, () => {
    const steps = [route[0], { type: 'stepGoStraight', fromM: .25, segmentId: 1, floor: 0 }, end];
    const t = walk(policy, [[0], [60]], steps);
    for (let i = 1; i <= 30; i++) t.step(.7 * i);
    assert.equal(t.index(), 1);
    for (let i = 1; i <= 15; i++) t.step(21 - .7 * i, 0, 180);
    assert.equal(t.index(), 0);
    close(t.tracker.along, 10.5);
    const tracker = new NavigationProgressTracker();
    const previousFloor = [{ type: 'stepChangeFloor', segmentId: 0, floor: -1 }, ...steps];
    assert.equal(tracker.backtrack({ geo: point(10), alongDistanceM: 10, routeM: 1/6 }, previousFloor, 2, line([[0], [60]])).nextStep, 1);
    assert.equal(tracker.backtrack({ geo: point(0), alongDistanceM: 0, routeM: 0 },
      previousFloor, 1, line([[0], [60]])).nextStep, 1);
  });

  test(`${name} does not match an empty leg on a different floor`, () => {
    const transfer = { type: 'stepChangeFloor', fromM: 1, floor: 0, segmentId: 2, toFloor: 1 };
    const arrival = { ...end, floor: 1, segmentId: 3 };
    const t = walk(policy, [[0], [0]], [route[0], transfer, arrival]);
    const p = t.step(.7);
    assert.equal(p.nextStep, 1);
    assert.equal(p.arrived, false);
    assert.equal(t.step(1.4).nextStep, 1);
    const other = walk(policy, [[0], [0]], [{ ...route[0], floor: -1 }, transfer, arrival]);
    assert.equal(other.step(.7).nextStep, 0);
  });

  test(`${name} short gyro bridge cannot extend beyond five metres or survive a gyro gap`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100000 });
    setNavigationPolicy(policy);
    const { default: singleton } = await import('../src/services/AdvancedDeadReckoningService.js');
    const dr = new singleton.constructor();
    dr._startSensors = async () => {};
    await dr.start(point(0));
    dr._handleOrientation({ type: 'deviceorientationabsolute', alpha: 0 });
    for (let i = 1; i <= 100; i++) {
      t.mock.timers.tick(100);
      dr._handleMotion({ rotationRate: { alpha: 0, beta: 0, gamma: 0 },
        accelerationIncludingGravity: { x: 0, y: 0, z: 9.8 } });
      if (i > 50 && i % 5 === 0) dr._processStep();
    }
    close(north(dr.geoPosition), 4.9);
    assert.equal(dr.positionTimestamp, null);
    dr._handleOrientation({ type: 'deviceorientationabsolute', alpha: 0 });
    dr._processStep();
    close(north(dr.geoPosition), 5.6);
    t.mock.timers.tick(5100);
    dr._processStep();
    assert.equal(dr.positionTimestamp, null);
    dr.stop();
  });
}

test('repeating stale samples alone cannot start GPS recovery or override an established marker', () => {
  const t = walk();
  for (let i = 0; i < 10; i++) {
    t.gps(0);
    for (let j = 0; j < 5; j++) t.wait(40);
    assert.equal(t.source(), 'gps');
  }
  close(t.tracker.along, 0);
  for (let i = 1; i <= 5; i++) t.gps(2, 12, 14);
  close(east(t.tracker.snappedGeo), 0);
});

test('confirmation of a lateral GPS position cannot authorize arrival or replace an unrelated route', () => {
  const t = walk(v19, [[0], [50]]);
  for (let i = 0; i < 6; i++) {
    const p = t.gps(48, 13);
    assert.equal(p.arrived, false);
    assert.equal(p.lateralFix, undefined);
  }
  close(east(t.tracker.snappedGeo), 0);
  assert.equal(t.index(), 0);
});

test('corroborating steps and consistent fixes recover a missed bend outside the initial window', () => {
  const shape = [[0], [15], [15, 80]];
  const t = walk(v19, shape);
  for (let i = 1; i <= 14; i++) t.step(.7 * i);
  for (let i = 1; i <= 50; i++) t.step(9.8, .7 * i, 90);
  close(t.tracker.along, 9.8);
  assert.equal(t.gps(9.8, 35).walkingFix, undefined);
  assert.equal(t.gps(9.8, 35).walkingFix, undefined);
  assert.ok(t.gps(9.8, 35).walkingFix);
  close(t.tracker.along, 50);
  const still = walk(v19, shape);
  for (let i = 0; i < 10; i++) assert.equal(still.gps(9.8, 35).walkingFix, undefined);
  close(still.tracker.along, 0);
});

test('GPS departure accuracy remains independent when its threshold exceeds the step-progress threshold', () => {
  const t = walk({ ...v19, gps_progress_accuracy_m: 6 });
  for (let i = 0; i < 2; i++) assert.equal(t.gps(0, 17, 8).rerouteFix, undefined);
  assert.ok(t.gps(0, 17, 8).rerouteFix);
});

test('alternating lateral points cannot move the marker on an inconsistent track', () => {
  const t = walk();
  for (let i = 0; i < 6; i++) assert.equal(t.gps(0, i % 2 ? 13 : -13).lateralFix, undefined);
  close(east(t.tracker.snappedGeo), 0);
});

test('a stale heading cannot take a bend or start a reroute on gyro alone', () => {
  const t = walk(v19, [[0], [10], [10, 70]]);
  for (let i = 1; i <= 14; i++) t.step(.7 * i);
  for (let i = 0; i < 10; i++) {
    const accepted = t.tracker.acceptStep({ ...point(9.8, 25), trusted: true, bridged: true }, 0,
      110000 + i * 500, line([[0], [10], [10, 70]]), 110000 + i * 500, v19, .7);
    assert.equal(accepted, null);
    assert.equal(t.tracker.observeDrDeparture({ ...point(9.8, 25), trusted: true, bridged: true },
      90, line([[0], [10], [10, 70]]), v19, 110000 + i * 500), null);
  }
  close(t.tracker.along, 9.8);
});

test('a forward GPS track recovers after a gap larger than 21 m, without crossing doors or return legs', () => {
  for (const kind of ['straight', 'door', 'parallel', 'turn']) {
    const shape = kind === 'parallel' ? [[0], [100], [100, 2], [0, 2]]
      : kind === 'turn' ? [[0], [30], [30, 70]] : [[0], [100]];
    const steps = kind === 'door' ? [route[0], { ...route[0], type: 'stepPassDoor', fromM: .32 }, end] : route;
    const t = walk(v19, shape, steps);
    for (let n = 0; n <= 20; n += 2) t.gps(n, 0, 1, 1000);
    for (let n = 22; n <= 44; n += 2) t.gps(n, 0, 14, 1000);
    for (let n = 46; n <= 50; n += 2) {
      const reading = kind === 'turn' ? t.gps(30, n - 30, 3, 1000) : t.gps(n, 0, 3, 1000);
      assert.equal(Boolean(reading.walkingFix), ['straight', 'turn'].includes(kind) && n === 50, kind);
    }
    close(t.tracker.along, ['straight', 'turn'].includes(kind) ? 50 : 20);
  }
});

test('parallel walking with 10.3–13 m lateral GPS oscillation does not freeze or jump', () => {
  const t = walk({ ...v19, marker_snap_m: 10 });
  for (let i = 0; i <= 20; i++) {
    const p = t.gps(i * 1.2, i < 8 ? 11 : i % 2 ? 10.3 : 13, 4, 1000);
    if (i >= 7) close(t.tracker.along, i * 1.2);
    assert.equal(p.rerouteFix, undefined);
  }
  assert.equal(t.tracker.display.matched, false);
});

test('stable GPS uses the same tolerance near gates and in courtyards without moving the raw fix', () => {
  const t = walk({ ...v19, marker_snap_m: 10 }, [[0], [60]]);
  for (let i = 0; i <= 30; i += 2) t.gps(i, 7, 3, 1000);
  assert.equal(t.tracker.display.reason, 'matched');
  close(east(t.tracker.display.geo), 0);
  close(east(t.tracker.snappedGeo), 7);
  const display = (steps, wasMatched = true, offset = 11) => walkingDisplay({
    coordinates: line([[0], [60]]), routeM: .5, raw: { ...point(30, offset), accuracy: 3 },
    now: 10000, trend: { timestamp: 10000, heading: 0, parallel: true, recent: [{offset: 10}, {offset}] },
    segmentId: 1, wasMatched, steps
  });
  const yard = [{ routeM: 0, courtyardUntilM: 1, segmentId: 1 }];
  assert.equal(display(yard).matched, false);
  assert.equal(display(yard, false).matched, false);
  assert.equal(display(yard, true, 14).matched, false);
  assert.equal(display([]).matched, false);
  assert.equal(display([{type: 'stepPassDoor', routeM: .6, segmentId: 1}], true, 9).matched, true);
});

test('two-sample departure respects dwell, outward trend, quality and return to the corridor', () => {
  const t = walk();
  assert.ok(setNavigationPolicy(v19, 1.2, { options_version: 1, options: {
    ...OPTION_DEFAULTS, reroute_samples: 2, reroute_dwell_ms: 1500
  }}));
  t.gps(0, 10);
  assert.equal(t.gps(0, 16, 3).rerouteFix, undefined);
  assert.equal(t.gps(0, 17, 3, 1400).rerouteFix, undefined);
  t.gps(0, 14);
  assert.equal(t.gps(0, 16, 8).rerouteFix, undefined);
  assert.equal(t.gps(0, 17, 8, 1500).rerouteFix, undefined);
  t.gps(0, 14);
  assert.equal(t.gps(0, 16, 3).rerouteFix, undefined);
  assert.ok(t.gps(0, 18, 3, 1500).rerouteFix);
});

test('late route responses preserve ongoing progress and refuse a stale sideways origin', () => {
  const origin = { ...point(0), timestamp: 1000, accuracy: 3 };
  const latest = { ...point(4.8), timestamp: 5000, accuracy: 3 };
  const coords = line([[0], [100]]);
  close(rerouteProgress(origin, latest, coords, route, v19) * 100, 4.8);
  assert.equal(rerouteProgress(origin, { ...latest, ...point(0, 4.8) }, coords, route, v19), null);
  assert.equal(rerouteProgress(origin, latest, coords,
    [route[0], { ...route[0], type: 'stepPassDoor', routeM: .03 }], v19), null);
});

test('dotted return uses a directed alternative on the same floor, preserving its bends', () => {
  setNavigationPolicy(v19);
  const marker = line([[0, 11]])[0], remaining = line([[0], [50]]);
  const link = line([[0, 11], [4, 11], [4], [15], [50]]);
  const alt = coordinates => ({ geo: { properties: { floor: 0 }, geometry: { type: 'LineString', coordinates } } });
  assert.equal(walkingReturnLine(marker, remaining, [], 0), null);
  assert.equal(walkingReturnLine(marker, remaining, [alt(link)], -1), null);
  assert.equal(walkingReturnLine(marker, remaining, [alt([...link].reverse())], 0), null);
  const path = walkingReturnLine(marker, remaining, [alt(link)], 0);
  assert.ok(path && path.length >= 3);
  assert.deepEqual(path[1], link[1]);
});

test('long GPS outage admits forward and backward recovery only after three fresh fixes', () => {
  for (const [from, to] of [[20, 250], [250, 20]]) {
    const t = walk();
    for (let n = 0; n <= from; n += 2) t.gps(n, 0, 3, 1000);
    close(t.tracker.along, from);
    t.wait(90000);
    for (let i = 0; i < 2; i++) {
      assert.equal(t.gps(to).walkingFix, undefined);
      close(t.tracker.along, from);
    }
    assert.ok(t.gps(to).walkingFix);
    close(t.tracker.along, to);
  }
});

test('S5: GPS returns around two bends within the elapsed network budget', () => {
  const shape = [[0,0], [100,0], [100,50], [200,50]];
  const t = walk(v19, shape, route, null);
  for (let n = 0; n <= 20; n += 2) t.gps(n, 0, 3, 1000);
  t.wait(70000);
  for (let i = 0; i < 2; i++) {
    assert.equal(t.gps(150,50).walkingFix, undefined);
    close(t.tracker.along,20);
    t.wait(100); // Same GPS timestamp is not an independent sample.
  }
  const recovered = t.gps(150,50);
  assert.ok(recovered.walkingFix);
  assert.equal(recovered.arrived,false);
  close(t.tracker.along,200,.1);
});

test('S5: a short chord cannot skip a long U-shaped network detour', () => {
  const t = walk(v19, [[0,0],[150,0],[150,20],[0,20],[0,80]], route, null);
  for (let i=0;i<3;i++) t.gps(0,0,3,1000);
  t.wait(60000);
  for (let i=0;i<3;i++) {
    const p=t.gps(0,60,3);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
  }
  close(t.tracker.along,0);
});

test('S5: GPS recovery cannot snap from an adjacent room through a wall', () => {
  const polygon=(west,east)=>[line([[-5,west],[-5,east],[300,east],[300,west],[-5,west]])];
  const areas=[polygon(-5,1),polygon(1,8)];
  const t=walk(v19,[[0],[250]],route,areas);
  for(let n=0;n<=20;n+=2)t.gps(n,0,1,1000);
  t.wait(70000);
  for(let i=0;i<3;i++)assert.equal(t.gps(150,2,3).walkingFix,undefined);
  close(t.tracker.along,20);
  for(let i=0;i<2;i++)assert.equal(t.gps(150,0,3).walkingFix,undefined);
  assert.ok(t.gps(150,0,3).walkingFix);
  close(t.tracker.along,150);
});

test('duration budget cannot jump to an unreachable route point', () => {
  const t = walk();
  for (let n = 0; n <= 20; n += 2) t.gps(n, 0, 3, 1000);
  t.wait(9000);
  for (let i = 0; i < 3; i++) assert.equal(t.gps(250).walkingFix, undefined);
  close(t.tracker.along, 20);
});


test('stationary position cannot authorize a displaced replacement route origin', () => {
  const origin = { ...point(0), timestamp: 1000, accuracy: 3 };
  assert.equal(rerouteProgress(origin, origin, line([[0], [100]]), route, v19), 0);
  assert.equal(rerouteProgress(origin, origin, line([[20], [100]]), route, v19), null);
});

test('S6: GPS recovery crosses only a certified door within the elapsed budget', () => {
  const polygon=(south,north)=>[line([[south,-5],[south,5],[north,5],[north,-5],[south,-5]])];
  const grant={doorId:42,accessId:7,fromAreaId:1,toAreaId:2,floor:0,bidirectional:false,point:[lng,point(50).lat]};
  const areas=normalizeWalkableAreas({floor:0,doors:[grant],areas:[polygon(-5,50),polygon(50,300)]
    .map((coordinates,i)=>({type:'Polygon',coordinates,areaId:i+1}))});
  const door={...grant,type:'stepPassDoor',fromM:.2,routeM:.2,segmentId:1,floor:0,doorId:42,coord:{lat:point(50).lat,lon:lng}};
  for (const authorized of [false,true]) {
    const t=walk(v19,[[0],[250]],[route[0],{...door,doorId:authorized?42:null},end],areas);
    for(let n=0;n<=20;n+=2)t.gps(n,0,1,1000);
    t.wait(70000);
    for(let i=0;i<2;i++)assert.equal(t.gps(150,0,3).walkingFix,undefined);
    const recovered=t.gps(150,0,3);
    assert.equal(Boolean(recovered.walkingFix),authorized);
    close(t.tracker.along,authorized?150:20);
    assert.equal(recovered.arrived,false);
  }
});

test('S6: explicit wrong-floor GPS cannot update progress or departure',()=>{
  setNavigationPolicy(v19);
  const tracker=new NavigationProgressTracker();
  const anchor={...point(0),accuracy:3,timestamp:100000,floor:0};
  const coordinates=line([[0],[100]]);
  const emit=(fix,now)=>tracker.update({coordinates,steps:route,currentStep:0,context:'floor0',mode:'walk',floor:0,now,
    gpsWalk:{anchor,trustedAnchor:anchor,fix,distance:0}});
  emit(null,100000);
  for(let i=1;i<=5;i++){
    const p=emit({...point(20),timestamp:100000+2000*i,accuracy:3,floor:1},100000+2000*i);
    assert.equal(p.walkingFix,undefined);
    assert.equal(p.rerouteFix,undefined);
    assert.equal(p.arrived,false);
  }
  close(tracker.along,0);
});

test('S6: replacement routes must preserve floor, legal origin connector and current access',()=>{
  const polygon=(west,east)=>[line([[-5,west],[-5,east],[100,east],[100,west],[-5,west]])];
  const areas=[polygon(-5,1),polygon(1,8)];
  const origin={...point(0),timestamp:1000,accuracy:3,floor:0};
  const context={floor:0,routeFloor:0,destinationFloor:0,routeDestinationFloor:0,areas};
  assert.equal(rerouteProgress(origin,origin,line([[0],[100]]),route,v19,context),0);
  assert.equal(rerouteProgress(origin,origin,line([[0,2],[100,2]]),route,v19,context),null);
  assert.equal(rerouteProgress(origin,origin,line([[0],[100]]),route,v19,{...context,routeFloor:1}),null);
  assert.equal(rerouteProgress(origin,origin,line([[0],[100]]),route,v19,{...context,routeDestinationFloor:1}),null);
  assert.equal(rerouteProgress(origin,origin,line([[0],[100]]),route,v19,{...context,areas:[]}),null);
  assert.equal(rerouteProgress(origin,origin,line([[0,.5],[100,.5]]),route,v19,{...context,areas:null}),null);
});

test('GPS recovery after a DR passage does not require crossing the consumed door again',()=>{
  const grant={doorId:42,accessId:7,fromAreaId:1,toAreaId:2,floor:0,bidirectional:false,point:[lng,point(10).lat]};
  const areas=normalizeWalkableAreas({floor:0,doors:[grant],areas:[[-5,10],[10,300]]
    .map(([a,b],i)=>({type:'Polygon',areaId:i+1,coordinates:[line([[a,-5],[a,5],[b,5],[b,-5],[a,-5]])]}))});
  const door={...grant,type:'stepPassDoor',fromM:.04,routeM:.04,segmentId:1,coord:{lat:point(10).lat,lon:lng}};
  const t=walk(v19,[[0],[250]],[route[0],door,end],areas);
  for(let i=1;i<=20;i++) t.step(.7*i);
  assert.equal(t.tracker.passedDoors,1);
  const fixes=[14,15,16,17].map(n=>t.gps(n,0,1));
  assert.ok(fixes.some(result=>result.walkingFix));
  assert.equal(t.tracker.passedDoors,1);
  for(let i=0;i<4;i++)assert.ok(!t.gps(7,0,1).walkingFix);
});

const corridorPolicy = { ...v19, marker_snap_m: 10 };
function corridor(authorized = true, policy = corridorPolicy, width = 18) {
  // The GPS and DR fixtures exercise offsets of 8 and 3.5 metres.
  const grant = {doorId:42,accessId:7,fromAreaId:1,toAreaId:2,floor:0,point:[lng,point(10).lat]};
  if (width) grant.opening={accessId:7,provenance:'measured_verified',endpoints:line([[10,-width/2],[10,width/2]])};
  const areas = normalizeWalkableAreas({floor:0,doors:authorized ? [grant] : [],areas:[[-5,10],[10,105]]
    .map(([a,b],i)=>({type:'Polygon',areaId:i+1,coordinates:[line([[a,-15],[a,25],[b,25],[b,-15],[a,-15]])]}))});
  const door = {...grant,type:'stepPassDoor',fromM:.1,routeM:.1,segmentId:1,coord:{lat:point(10).lat,lon:lng}};
  return walk(policy,[[0],[100]],[route[0],door,end],areas);
}

test('GPS crosses a granted corridor at 8m offset, preserving the fix and enforcing the configured limit', () => {
  for (const [authorized, radius] of [[true,10],[false,10],[true,6]]) {
    const t = corridor(authorized,{...corridorPolicy,marker_snap_m:radius});
    for (let n=0;n<=20;n+=2) {
      const result=t.gps(n,8,3);
      assert.equal(result.rerouteFix,undefined);
    }
    const allowed = authorized && radius===10;
    assert.equal(t.tracker.passedDoors,Number(allowed));
    close(t.tracker.along,allowed ? 20 : 8);
    close(east(t.tracker.walkTrustedPosition),8);
    close(east(t.tracker.display.geo),radius===10 ? 0 : 8);
  }
});

for (const gps_enabled of [true,false]) {
  test('independent DR track crosses only the authorized door and still detects departure, GPS='+gps_enabled,()=>{
    for (const authorized of [true,false]) {
      const t=corridor(authorized,{...corridorPolicy,gps_enabled,drift_per_meter:.05,manual_accuracy_m:1});
      for(let i=1;i<=5;i++) t.step(0,.7*i,90);
      for(let i=1;i<=20;i++) t.step(.7*i,3.5);
      assert.equal(t.tracker.passedDoors,Number(authorized));
      if (!authorized) {
        assert.ok(t.tracker.along<=10.01);
        continue;
      }
      close(t.tracker.along,14);
      close(east(t.tracker.display.geo),0);
      close(east(t.tracker.drGeometryPosition),3.5);
      for (let i=1;i<=11;i++) {
        assert.equal(t.step(14,3.5+i*.7,90).drReroute,undefined);
        if (i>=3) assert.equal(t.tracker.display.matched,3.5+i*.7<=10);
      }
      close(east(t.tracker.display.geo),11.2);
    }
  });
}

test('GPS release and confirmed rerouting use separate inclusive boundaries',()=>{
  const t = walk(corridorPolicy);
  for (const n of [0,2,4,6,8]) t.gps(n);
  for (const x of [10,10.1,15,15.1]) {
    for(let i=0;i<3;i++) {
      const p=t.gps(8,x,3,2000);
      assert.equal(Boolean(p.rerouteFix),x>15 && i===2);
    }
    close(east(t.tracker.display.geo),x<=10 ? 0 : x);
    close(t.tracker.along,8);
  }
});

test('a blocked DR track retains motion along the route and rejoins the sensor beyond the obstacle',()=>{
  const areas=normalizeWalkableAreas({floor:0,areas:[{type:'Polygon',areaId:1,coordinates:[
    line([[-5,-5],[-5,25],[105,25],[105,-5],[-5,-5]]),
    line([[5,1],[5,4],[8,4],[8,1],[5,1]])
  ]}]});
  const t=walk(corridorPolicy,[[0],[100]],route,areas);
  for(let i=1;i<=4;i++) t.step(0,.7*i,90);
  for(let i=1;i<=20;i++) {
    const p=t.step(.7*i,2.8);
    assert.equal(p.drReroute,undefined);
    if(i===8) {
      assert.equal(p.preserveDr,true);
      close(east(t.tracker.display.geo),0);
      close(east(t.tracker.unmatchedDr),2.8);
    }
  }
  close(t.tracker.along,14);
  close(east(t.tracker.drGeometryPosition),2.8);
  assert.equal(t.tracker.unmatchedDr,null);
});

test('a turn inside the configured corridor follows the outgoing leg after stable headings',()=>{
  const t=walk(corridorPolicy,[[0],[20],[20,70]]);
  for(let i=1;i<=19;i++) t.step(i*.7);
  for(let i=1;i<=12;i++) t.step(13.3,i*.7,90);
  close(t.tracker.along,28.4);
  close(east(t.tracker.display.geo),8.4);
  close(north(t.tracker.display.geo),20);
});

test('DR and GPS use closely spaced doors omitted from the instructions and stop if a grant is withdrawn', () => {
  for (const [first, hidden, following] of [[24.15, 26.11, 33.02], [29.06, 33.98, 44.49]]) {
    const cuts = [-5, first, hidden, following, 105];
    const passages = [first, hidden, following].map((n, i) => ({
      type: 'stepPassDoor', doorId: 40 + i, accessId: 70 + i, floor: 0, segmentId: 1,
      fromAreaId: i + 1, toAreaId: i + 2, routeM: n / 100, coord: { lat: point(n).lat, lon: lng }
    }));
    const geometry = cuts.slice(1).map((b, i) => ({ type: 'Polygon', areaId: i + 1,
      coordinates: [line([[cuts[i], -5], [cuts[i], 5], [b, 5], [b, -5], [cuts[i], -5]])] }));
    for (const revoked of [false, true]) {
      const grants = passages.filter((_, i) => !revoked || i !== 1)
        .map(p => ({ ...p, point: [p.coord.lon, p.coord.lat] }));
      const areas = normalizeWalkableAreas({ floor: 0, doors: grants, areas: geometry });
      for (const source of ['dr', 'gps']) {
        const t = walk({ ...corridorPolicy, gps_enabled: source === 'gps' }, [[0], [100]],
          [route[0], passages[0], passages[2], end], areas, passages);
        for (let n = 0; n < 50; n += .7) {
          if (source === 'dr') t.step(n + .7);
          else t.gps(n, 0, 1, 1000);
        }
        assert.equal(t.tracker.passedDoors, revoked ? 1 : 3, source);
        assert.ok(revoked ? t.tracker.along <= hidden + .01 : t.tracker.along >= 49, source);
      }
    }
  }
});

// Field regression: 14:20:26, 40 steady strides, 53.87 m lateral distance
// and 60.33 m accumulated uncertainty. Reconstruct the course in open space.
const liveGround = (eastLimit=110) => normalizeWalkableAreas({floor:0, doors:[], areas:[
  {type:'Polygon',areaId:1,coordinates:[line([[-10,-10],[-10,eastLimit],[260,eastLimit],[260,-10],[-10,-10]])]}
]});

// Dec 23: sensor times relative to the last GPS fix, on a straight open leg.
// In the first trip a timer ran between steps 41 and 42. Insert the same
// race in the second trip and vary delivery without changing sensor times.
for (const [trip, times, tick] of [
  ['17:50', [89, 698, 1318, 1911, 2513], 2434],
  ['17:55', [317, 906, 1510, 2113], 2050]
]) {
  for (const schedule of ['steps only', 'timer', 'delayed step']) {
    test(`GPS to DR ${trip}: keep every directed stride exactly once (${schedule})`, () => {
      const t = walk(v19, [[0], [100]], route, liveGround());
      t.gps(0);
      let elapsed = 0;
      for (const [i, at] of times.slice(0, -1).entries()) {
        const delay = schedule === 'delayed step' && i === times.length - 2 ? tick - at : 0;
        t.step((i + 1) * .7, 0, 0, null, at - elapsed, delay);
        elapsed = at + delay;
      }
      if (schedule === 'timer') {
        t.wait(tick - elapsed);
        t.wait(0);
        elapsed = tick;
      }
      assert.equal(t.source(), 'gps');
      close(t.tracker.along, 0);
      const expected = times.length * .7;
      t.step(expected, 0, 0, null, times.at(-1) - elapsed);
      assert.equal(t.source(), 'dr');
      close(t.tracker.along, expected);
      close(north(t.tracker.drGeometryPosition), expected);
      t.wait(0);
      t.wait(100);
      close(t.tracker.along, expected);
      t.step(expected + .7);
      close(t.tracker.along, expected + .7);
    });
  }
}

test('moving GPS supersedes pending strides even after a timer crosses the freeze threshold', () => {
  const t = walk(v19, [[0], [100]], route, liveGround());
  t.gps(0);
  for (let i = 1; i <= 3; i++) t.step(i * .7);
  t.wait(250);
  assert.ok(t.gps(2.1, 0, 3, 10).walkingFix);
  t.step(2.8);
  assert.equal(t.source(), 'gps');
  close(t.tracker.along, 2.1);
});

for (const gps_enabled of [true,false]) {
  test('sustained legal departure retains full uncertainty, GPS='+gps_enabled,()=>{
    const policy={...corridorPolicy,gps_enabled};
    setNavigationPolicy(policy);
    const tracker=new NavigationProgressTracker();
    const areas=liveGround(), coordinates=line([[0],[240]]);
    const now=100000;
    const start=point(100,25.87);
    tracker.reset(100/240,139.77);
    tracker.snappedGeo=start;
    tracker.walkDistance=139.77;
    let first=null;
    for(let i=1;i<=40;i++) {
      const timestamp=now+i*200, distance=139.77+i*.7;
      const dr={...point(100,25.87+i*.7),trusted:true,heading:90,timestamp,positionTimestamp:timestamp,
        accuracy:gps_enabled?10+distance*.3:10,distanceSinceAnchor:distance,source:'dead_reckoning'};
      const p=tracker.update({coordinates,steps:route,currentStep:0,context:'field',mode:'walk',floor:0,
        now:timestamp,walkableAreas:areas,measurement:gps_enabled?null:dr,
        gpsWalk:gps_enabled?{distance,dr,stepTimestamp:timestamp}:null});
      if (p.drReroute) first??=i;
      if (i===40) {
        assert.ok(p.drReroute);
        close(east(p.drReroute),53.87);
        close(p.drReroute.accuracy,60.33);
        assert.equal(p.arrived,false);
      }
    }
    assert.ok(first>15);
  });

  test('a valid translated course beyond a wall and live exit can reroute, GPS='+gps_enabled,()=>{
    for (const allowed of [false,true]) {
      const door={doorId:40,accessId:70,floor:0,fromAreaId:1,toAreaId:2,point:line([[.98,4.2]])[0]};
      const areas=normalizeWalkableAreas({floor:0,doors:allowed?[door]:[],areas:[[-110,4.2],[4.2,80]]
        .map(([l,h],i)=>({type:'Polygon',areaId:i+1,coordinates:[line([[-5,l],[-5,h],[1,h],[1,l],[-5,l]])]}))});
      const t=walk({...corridorPolicy,gps_enabled},[[0,0],[0,-100]],route,areas,[]);
      for(let i=1;i<=20;i++) assert.equal(t.step(.7*i,0,0).drReroute,undefined);
      let requested=false;
      for(let i=1;i<=100;i++){
        const p=t.step(14,i*.7,90);
        if (p.drReroute) {
          requested=true;
          assert.ok(east(p.drReroute)>15);
          assert.ok(north(p.drReroute)<1);
          assert.ok(p.preserveDr);
        }
      }
      assert.equal(requested,allowed);
      assert.equal(t.tracker.passedDoors,0);
    }
  });
}

test('ambiguous parallel legs request review without a speculative route',()=>{
  const t=walk(corridorPolicy,[[0],[200],[200,40],[0,40]],route,liveGround());
  let review=false;
  for(let i=1;i<=29;i++) assert.equal(t.step(0,i*.7,90).drReroute,undefined);
  for(let i=1;i<=40;i++) {
    assert.equal(t.step(i*.7,20.3,0).drReroute,undefined);
    review ||= t.tracker.reviewDeparture;
  }
  assert.equal(review,true);
  for(let i=1;i<=29;i++) assert.equal(t.step(28,20.3-i*.7,270).drReroute,undefined);
  assert.equal(t.tracker.drEvidence,null);
  assert.equal(t.tracker.reviewDeparture,false);
});

test('a short sustained departure between two equally plausible legs keeps position review available', () => {
  const snapshot = liveGround();
  const t = walk(corridorPolicy, [[0], [200], [200, 44.26], [0, 44.26]], route, snapshot);
  const check = result => {
    assert.equal(result.drReroute, undefined);
    assert.equal(result.rerouteFix, undefined);
    assert.equal(result.arrived, false);
  };
  for (let i = 1; i <= 6; i++) check(t.step(i * .7));
  for (let i = 1; i <= 32; i++) check(t.step(4.2, i * .7, 90));
  check(t.wait(1500));
  assert.equal(t.tracker.needsWalkingReview, true);
  check(t.wait(4000));
  assert.equal(t.tracker.needsWalkingReview, true);
  for (let i = 1; i <= 32; i++) check(t.step(4.2, 22.4 - i * .7, 270));
  assert.equal(t.tracker.needsWalkingReview, false);
});

test('departure review cannot survive lost access or authorize a wrong-floor GPS request', () => {
  const snapshot = liveGround();
  for (const invalidate of [
    t=>t.setAreas(null),
    t=>t.setAreas(withDoorGrants(snapshot, 0, [], true)),
    t=>t.gps(4.2,22.4,1.5,1600,1)
  ]) {
    const t = walk(corridorPolicy, [[0], [200], [200, 44.26], [0, 44.26]], route, snapshot);
    for (let i = 1; i <= 6; i++) t.step(i * .7);
    for (let i = 1; i <= 32; i++) t.step(4.2, i * .7, 90);
    assert.equal(t.tracker.needsWalkingReview, true);
    const result = invalidate(t);
    assert.equal(t.tracker.needsWalkingReview, false);
    assert.equal(result.rerouteFix, undefined);
    assert.equal(result.drReroute, undefined);
  }
});

test('late accurate GPS cannot replace the missing trusted connection across a wall', () => {
  const elbow = normalizeWalkableAreas({floor:0,doors:[],areas:[{
    type:'Polygon',areaId:1,
    coordinates:[line([[-5,-4],[-5,4],[6,4],[6,27],[12,27],[12,-4],[-5,-4]])]
  }]});
  const t = walk(corridorPolicy, [[0], [100]], route, elbow, []);
  t.gps(0,0,1.5);
  for (let i = 1; i <= 12; i++) t.step(i * .7);
  for (let i = 1; i <= 32; i++) t.step(8.4,i * .7,90);
  const fix = point(8.4,22.4);
  assert.equal(legalWalkableConnection(fix,fix,elbow),true);
  assert.equal(legalWalkableConnection(t.tracker.drGeometryPosition,fix,elbow),true);
  assert.equal(legalWalkableConnection(t.tracker.walkTrustedPosition,fix,elbow),false);
  for (let i = 0; i < 4; i++) {
    const result = t.gps(8.4,22.4,1.5);
    assert.equal(result.rerouteFix,undefined);
    assert.equal(result.arrived,false);
  }
  assert.equal(t.tracker.walkDeparture,null);
});

test('alternate access to the same pair does not consume the planned door',()=>{
  const geometry=[[-10,10],[10,100]].map(([a,b],i)=>({type:'Polygon',areaId:i+1,
    coordinates:[line([[a,-5],[a,90],[b,90],[b,-5],[a,-5]])]}));
  const planned={type:'stepPassDoor',segmentId:1,doorId:1,accessId:2,floor:0,fromAreaId:1,toAreaId:2,
    routeM:.1,coord:{lon:lng,lat:point(10).lat}};
  const doors=[{...planned,point:line([[10,0]])[0]},
    {...planned,doorId:3,accessId:4,point:line([[10,7]])[0]}];
  const areas=normalizeWalkableAreas({floor:0,areas:geometry,doors});
  const t=walk(corridorPolicy,[[0],[100]],route,areas,[planned]);
  for(let i=1;i<=10;i++) t.step(0,.7*i,90);
  for(let i=1;i<=15;i++) t.step(i*.7,7,0);
  assert.equal(t.tracker.passedDoors,0);
  assert.equal(t.tracker.alternateCrossing,true);
  assert.equal(t.tracker.pendingDoor.accessId,2);
});

test('recent alternate door shortens confirmation only for the current snapshot',()=>{
  for (const refresh of [true,false]) {
    const geometry=[[-5,16.5],[16.5,80]].map(([lo,hi],i)=>({type:'Polygon',areaId:i+1,
      coordinates:[line([[-5,lo],[-5,hi],[100,hi],[100,lo],[-5,lo]])]}));
    const grant={doorId:40,accessId:70,floor:0,fromAreaId:1,toAreaId:2,point:line([[0,16.5]])[0]};
    const snapshot=doors=>normalizeWalkableAreas({floor:0,areas:geometry,doors});
    const areas=snapshot([grant]), revoked=snapshot([]);
    setNavigationPolicy(corridorPolicy);
    const tracker=new NavigationProgressTracker();
    const anchor={lat,lng,accuracy:10,timestamp:100000};
    let eligible=false;
    for(let i=0;i<=40;i++) {
      const now=100000+i*600;
      const dr={...point(0,i*.7),trusted:true,heading:90,timestamp:now,accuracy:10+i*.21};
      const p=tracker.update({coordinates:line([[0],[100]]),steps:route,currentStep:0,context:'walk',mode:'walk',floor:0,
        now,walkableAreas:refresh&&i>=26?revoked:areas,doorPassages:[],
        gpsWalk:{anchor,distance:i*.7,dr,stepTimestamp:now}});
      if (p.drReroute) {
        assert.ok(i>=30 && tracker.drDeparture.viaDoor);
        eligible=true;
      }
    }
    assert.equal(eligible,!refresh);
  }
});

test('high uncertainty and an interrupted course never authorize a speculative DR origin',()=>{
  for(const high of [true,false]){
    const t=walk({...corridorPolicy,warning_uncertainty_m:high?20:100,snap_distance_m:20},
      [[0],[200]],route,liveGround());
    for(let i=1;i<=65;i++){
      const n=high?i:i<=40?i:80-i;
      const p=t.step(0,n*.7,n===i?90:270);
      assert.equal(p.drReroute,undefined);
    }
    assert.equal(t.tracker.drDeparture,null);
  }
});

test('19:27 GPS reacquisition 5.51 m off line cannot rewind seven instructions',()=>{
  setNavigationPolicy(v19);
  const tracker=new NavigationProgressTracker();
  tracker.walkEstimated=true;
  tracker.along=145;
  tracker.routeM=.725;
  const steps=Array.from({length:9},(_,i)=>({...route[0],type:'stepPassDoor',fromM:i/10}));
  const p=tracker.applyWalkingFix({fix:{...point(150,5.51),timestamp:100000,accuracy:3},
    projection:{alongDistanceM:150,lateralDistanceM:5.51,routeM:.75,totalDistanceM:200},
    steps,currentStep:7,coordinates:line([[0],[200]]),total:200,policy:v19});
  assert.equal(p.nextStep,7);
});

const missedDoors=[10,20].map((n,i)=>({type:'stepPassDoor',segmentId:1,doorId:41+i,accessId:51+i,
  floor:0,fromAreaId:i+1,toAreaId:i+2,routeM:n/100,coord:{lon:lng,lat:point(n).lat},point:line([[n]])[0]}));
const missedGround=(doors,width=15)=>normalizeWalkableAreas({floor:0,doors,areas:[[-5,10],[10,20],[20,110]]
  .map(([s,n],i)=>({type:'Polygon',areaId:i+1,coordinates:[line([[s,-15],[s,i?width:15],[n,i?width:15],[n,-15],[s,-15]])]}))});

test('the first accumulated DR displacement cannot bypass an ungranted door', () => {
  const t = walk(v19, [[0], [100]], route, missedGround([]), missedDoors);
  for (const n of [0, 3, 6, 8]) t.gps(n);
  close(t.tracker.along, 8);
  for (let i = 1; i <= 3; i++) t.step(8 + i * .7);
  t.wait(250);
  t.step(10.8, 0, 0, null, 350);
  assert.equal(t.tracker.passedDoors, 0);
  assert.ok(t.tracker.along < 10);
  assert.ok(north(t.tracker.drGeometryPosition) < 10);
});

for (const mode of ['live','missing','reversed','revoked','near-seam','stale','wrong-access']) {
  test('GPS spanning two doors without a geometry outage: '+mode,()=>{
    setNavigationPolicy(corridorPolicy);
    const t=new NavigationProgressTracker(), coordinates=line([[0],[100]]);
    const areas=missedGround(missedDoors);
    const [first,second]=missedDoors;
    const restricted=missedGround(mode==='reversed'?[first,{...second,fromAreaId:3,toAreaId:2}]
      :mode==='wrong-access'?[first,{...second,accessId:93}]:[first]);
    let now=100000;
    const emit=(n,ground=areas,dt=1000)=>{
      now+=dt;
      const p=t.update({context:'live',coordinates,steps:route,currentStep:0,mode:'walk',floor:0,
        now,walkableAreas:ground,doorPassages:missedDoors,
        gpsWalk:{distance:0,fix:{...point(n),accuracy:3,timestamp:now}}});
      assert.equal(p.arrived,false);
      assert.equal(p.rerouteFix,undefined);
    };
    for(let i=0;i<10;i++)emit(i);
    emit(9.8);
    now+=10000;
    if(mode==='near-seam'){
      for(const n of [20.1,20.2,20.36])emit(n);
      close(t.along,9.8);
      assert.equal(t.passedDoors,0);
    }
    for(let i=22;i<=30;i++){
      const allowed=['live','near-seam','stale'].includes(mode) || (mode==='revoked' && i<24);
      emit(i,allowed?areas:restricted,mode==='stale' && i>22?0:1000);
      const confirmed=allowed && mode!=='stale' && i>=(mode==='near-seam'?23:24);
      assert.equal(t.passedDoors,confirmed?2:0);
      assert.equal(t.pendingDoor?.doorId,confirmed?undefined:41);
      close(t.along,confirmed?i:9.8);
    }
  });
}

test('18:51 GPS trace distances: repeated near-seam sample cannot authorize two doors',()=>{
  const gates=[38.14,46.54].map((n,i)=>({...missedDoors[i],routeM:n/100,point:line([[n]])[0],
    coord:{lon:lng,lat:point(n).lat}}));
  const ground=normalizeWalkableAreas({floor:0,doors:gates,
    areas:[[-5,38.14],[38.14,46.54],[46.54,110]].map(([a,b],i)=>({
      type:'Polygon',areaId:i+1,coordinates:[line([[a,-5],[a,5],[b,5],[b,-5],[a,-5]])]}))});
  const t=walk(corridorPolicy,[[0],[100]],route,ground,gates);
  for(let n=0;n<=32;n+=2)t.gps(n);
  t.gps(32.2,0,10);
  // Same longitudinal stations and timing as #494–519, straightened geometry.
  for(const [n,accuracy,ms] of [[46.9,9.5,13042],[46.9,9,45],[46.9,8.5,136],[48.3,8.5,1014]]){
    t.gps(n,0,accuracy,ms);
    close(t.tracker.along,32.2);
    assert.equal(t.tracker.passedDoors,0);
  }
  t.gps(49.7,0,9.5,1044);
  close(t.tracker.along,49.7);
  assert.equal(t.tracker.passedDoors,2);
  assert.equal(t.tracker.pendingDoor,undefined);
});

test('19:33 missing geometry at a door then moving GPS beyond two live accesses',()=>{
  for(const mode of ['live','missing','revoked','reversed']){
    setNavigationPolicy(v19);
    const allowed=mode==='live';
    const restricted=missedGround(mode==='reversed'
      ? [missedDoors[0],{...missedDoors[1],fromAreaId:3,toAreaId:2}] : missedDoors.slice(0,1));
    const t=new NavigationProgressTracker(), areas=missedGround(missedDoors);
    let now=100000;
    const emit=(n,ground)=>{
      now+=1000;
      return t.update({context:'timeout',coordinates:line([[0],[100]]),steps:route,currentStep:0,
        mode:'walk',floor:0,now,walkableAreas:ground,doorPassages:missedDoors,
        gpsWalk:{distance:0,fix:{...point(n),accuracy:3,timestamp:now}}});
    };
    for(let i=0;i<10;i++)emit(i,areas);
    emit(9.8,null);
    for(let i=11;i<=21;i++)emit(i,null);
    for(let i=22;i<=25;i++){
      const current=allowed || (mode==='revoked' && i<24) ? areas : restricted;
      const p=emit(i,current);
      assert.equal(p.arrived,false);
      if(i<24)assert.equal(t.passedDoors,0);
    }
    assert.equal(t.passedDoors,allowed?2:0);
    if(allowed)close(t.along,25);
    else assert.ok(t.along<10);
  }
});

test('19:27 sustained steps at a wall return toward the authorized entry only',()=>{
  for(const gps_enabled of [true,false]) for(const allowed of [false,true]){
    const areas=missedGround(allowed?missedDoors:[],1);
    const t=walk({...v19,gps_enabled,marker_snap_m:10},[[0],[100]],route,areas,missedDoors);
    for(let i=1;i<=14;i++)t.step(0,i*.674,90);
    let review=false, corrected=false;
    for(let i=1;i<=55;i++){
      const p=t.step(i*.7,9.436,0);
      if(t.tracker.stall?.count>=3 && east(t.tracker.drGeometryPosition)<9) corrected=true;
      review ||= t.tracker.reviewDeparture;
      assert.equal(p.arrived,false);
    }
    if(allowed){ assert.ok(corrected); assert.ok(t.tracker.passedDoors>=1); }
    else {assert.equal(t.tracker.passedDoors,0);assert.ok(review);}
  }
});

// 20:35:06. Rotate the logged course to north. The wall is synthetic:
// the field trace contains the offsets but no polygon vertices.
function pocketGround({sealed=false, portal=false, reverse=false, revoked=false}={}) {
  const ring=(a,b,c,d)=>line([[a,b],[a,d],[c,d],[c,b],[a,b]]);
  const hole=line([[92.5,.3],[92.5,.7],[93.76,.7],[93.76,3],[94,3],[94,.3],[92.5,.3]]);
  const areas=portal ? [[ring(0,-8,95,8)],[ring(95,-8,200,8)]]
    : [[ring(0,-8,200,8),sealed?ring(80,.3,110,.7):hole]];
  const grant={floor:0,doorId:500,accessId:501,point:line([[95]])[0],
    fromAreaId:reverse?2:1,toAreaId:reverse?1:2};
  return normalizeWalkableAreas({floor:0,doors:portal&&!revoked?[grant]:[],
    areas:areas.map((coordinates,i)=>({areaId:i+1,type:'Polygon',coordinates}))});
}

function stalledTrack(gps_enabled,shape=[[0],[200]]) {
  setNavigationPolicy({...corridorPolicy,gps_enabled});
  const t=new NavigationProgressTracker();
  const coordinates=line(shape);
  t.reset(91.941/200,93.8);
  t.walkDistance=93.8;
  t.drGeometryPosition=t.snappedGeo={...point(93.735,.985),wallSlide:true};
  let i=0;
  return {t,step(areas,heading=0,flags={}) {
    i++;
    const timestamp=100000+i*600, distance=93.8+i*.7;
    const dr={...point(93.735+i*.7,.985),trusted:true,heading,timestamp,positionTimestamp:timestamp,
      accuracy:gps_enabled?39.198+i*.21:11.058,distanceSinceAnchor:distance,source:'dead_reckoning',...flags};
    return t.update({coordinates,context:'between',mode:'walk',floor:0,steps:route,currentStep:0,
      walkableAreas:areas,doorPassages:[],now:timestamp,measurement:gps_enabled?null:dr,
      gpsWalk:gps_enabled?{distance,dr,stepTimestamp:timestamp}:null});
  }};
}

for(const gps of [true,false]) test('20:35 recovers between doors after two slides and follows 75 strides, GPS='+gps,()=>{
  const a=pocketGround(), {t,step}=stalledTrack(gps);
  let recovered=false;
  for(let i=1;i<=75;i++){
    const prev=t.drGeometryPosition;
    const p=step(a);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.arrived,false);
    const next=t.drGeometryPosition;
    if(next!==prev) {
      assert.ok(Math.hypot(north(next)-north(prev),east(next)-east(prev))<=.83);
      assert.ok(legalWalkableConnection(prev,next,a));
    }
    if(t.along>94) recovered=true;
  }
  assert.ok(recovered && t.along>142,'must leave the pocket and continue');
});

test('leg audit checks live access between route instructions, including reverse and revoked grants',()=>{
  const coords=line([[0],[200]]);
  for(const mode of ['live','reverse','revoked']){
    const areas=pocketGround({portal:true,reverse:mode==='reverse',revoked:mode==='revoked'});
    const doors=certifiedRouteDoors([],coords,1,0,areas,'between',undefined,true);
    const audit=auditWalkingLeg(coords,areas,doors,90.522,142.499);
    assert.equal(audit.ok,mode==='live');
    if(audit.ok)assert.equal(audit.passages[0].accessId,501);
    else assert.equal(audit.reason,'no-certified-door');
    assert.equal(auditWalkingLeg(coords,pocketGround(),doors,90,142).ok,false);
  }
});

test('a sealed wall never supplies a shortcut or reroute and prompts only once per continuous stall',ctx=>{
  const original=globalThis.window;
  const logs=[];
  ctx.mock.method(console,'info',line=>logs.push(JSON.parse(line.slice('[GP-NAV] '.length))));
  ctx.after(()=>{if(original===undefined)delete globalThis.window;else globalThis.window=original;});
  globalThis.window={location:{search:'?nav-debug=1'}};
  // Enclose the track east of the line, without a safe exit.
  const room=normalizeWalkableAreas({floor:0,areas:[{type:'Polygon',areaId:1,coordinates:[
    line([[0,-8],[0,8],[200,8],[200,-8],[0,-8]]),
    line([[80,.3],[80,.7],[93.76,.7],[93.76,3],[94,3],[94,.3],[80,.3]])]}]});
  const {t,step}=stalledTrack(true);
  let prompts=0;
  for(let i=0;i<75;i++){
    const p=step(room);
    if(t.reviewDeparture)prompts++;
    assert.ok(east(t.drGeometryPosition)>.7);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.arrived,false);
  }
  assert.equal(prompts,1);
  assert.ok(logs.filter(x=>x.event==='geometry.step').length<20,'repeated rejection should be bounded');
  assert.equal(logs.filter(x=>x.event==='dr.blockedRecovery'&&x.decision==='review').length,1);
  assert.equal(t.passedDoors,0);
  assert.equal(t.stall.plan,null);
});

test('new snapshot, low confidence, wrong heading or competing return cannot reuse a connector',()=>{
  for(const mode of ['snapshot','uncertain','heading','parallel','bridged']){
    const areas=pocketGround();
    const {t,step}=stalledTrack(true,mode==='parallel'?[[0],[99],[99,2],[0,2]]:undefined);
    for(let i=0;i<3;i++)step(areas);
    if(mode==='parallel'){assert.ok(!t.stall.plan);continue;}
    assert.ok(t.stall.plan);
    const next=mode==='snapshot'?pocketGround({sealed:true}):areas;
    const p=step(next,mode==='heading'?180:0,mode==='uncertain'?{accuracy:100}:mode==='bridged'?{bridged:true}:{});
    assert.ok(!t.stall?.plan);
    assert.equal(p.drReroute,undefined);
    assert.equal(p.arrived,false);
  }
});

// Approximate the field turn at step 204 on a rotated, synthetic leg.
// The unnamed connection at 96 m is deliberately absent from the guide.
test('20:35 a rejoin uses the current intermediate access before the next ordered door',()=>{
  const shape=[[0],[142.499],[142.499+57.501*Math.cos(.725),-57.501*Math.sin(.725)]];
  const coordinates=line(shape);
  const gates=[90.522,96,142.499].map((n,i)=>({
    type:'stepPassDoor',segmentId:1,doorId:[2000372,999,2000349][i],accessId:[50676,777,50653][i],
    floor:0,fromAreaId:[1001015,1000214,1000272][i],toAreaId:[1000214,1000272,1000120][i],
    routeM:n/200,coord:{lon:lng,lat:point(n).lat},point:line([[n]])[0]}));
  const rooms=[[-2,90.522],[90.522,96],[96,142.499],[142.499,220]].map(([a,b],i)=>({
    type:'Polygon',areaId:[1001015,1000214,1000272,1000120][i],
    coordinates:[line([[a,-60],[a,60],[b,60],[b,-60],[a,-60]])]}));
  rooms[1].coordinates.push(line([[92.5,.3],[92.5,.7],[93.76,.7],[93.76,3],[94,3],[94,.3],[92.5,.3]]));
  const ordered=[gates[0],gates[2]];
  const snapshot=doors=>normalizeWalkableAreas({floor:0,doors,areas:rooms});
  for(const revoked of [false,true]){
    const {t}=stalledTrack(true,shape);
    t.passedDoors=1;
    t.stall={since:98800,at:99400,heading:15.53,count:2,distance:1.24,raw:point(94.04,1.33)};
    let areas=snapshot(gates), n=93.735, e=.985;
    for(let i=135;i<=209;i++){
      if(i===140 || i===193)areas=snapshot(revoked?ordered:gates);
      const heading=i<204?0:i===204?335.746:318.453;
      n+=.70053*Math.cos(heading*Math.PI/180);
      e+=.70053*Math.sin(heading*Math.PI/180);
      const now=100000+(i-135)*600;
      const dr={...point(n,e),trusted:true,heading,timestamp:now,accuracy:39.408+(i-135)*.21};
      const p=t.update({coordinates,context:'between',mode:'walk',floor:0,steps:route,currentStep:0,
        walkableAreas:areas,doorPassages:ordered,now,gpsWalk:{distance:i*.7,dr,stepTimestamp:now}});
      assert.equal(p.arrived,false);
      assert.equal(p.drReroute,undefined);
      if(revoked)assert.ok(north(t.drGeometryPosition)<96.001);
    }
    assert.equal(t.passedDoors,revoked?1:2);
    if(!revoked)assert.ok(t.along>145);
  }
});

test('resume preserves crossed events only for the same ordered walk and refreshes the next grant',()=>{
  for (const mode of ['same','revoked','new','changed','back','restart']) {
    const t=new NavigationProgressTracker();
    const coordinates=line([[0],[100]]);
    const update=(context,doors,areas)=>t.update({context,coordinates,mode:'walk',floor:0,steps:route,
      currentStep:0,now:100000,gpsWalk:{distance:0},walkableAreas:areas,doorPassages:doors});
    setNavigationPolicy(v19);
    update('original',missedDoors,missedGround(missedDoors));
    t.passedDoors=1;
    t.reset(mode==='back' ? .04 : .15,0,mode!=='restart');
    update(mode==='new'?'new':'original',mode==='changed'?[{...missedDoors[0],accessId:95},missedDoors[1]]:missedDoors,
      missedGround(mode==='revoked'?[missedDoors[0]]:missedDoors));
    assert.equal(t.passedDoors,['same','revoked'].includes(mode)?1:0,mode);
    if(mode==='same'||mode==='revoked') {
      assert.equal(t.pendingDoor.doorId,42);
      assert.equal(t.liveDoor,mode==='same');
    }
  }
});

test('10 m GPS needs a verified approach and four stable seconds-spaced endpoint fixes',()=>{
  for(const mode of ['stable','lateral','outage','missing','poor','gap']){
    const t=walk(v19,[[0],[24]],route,mode==='missing'?undefined:liveGround());
    for(let n=0;n<24;n++)assert.equal(t.gps(n,0,10,1000).arrived,false);
    for(let i=0;i<4;i++){
      const p=t.gps(24,mode==='lateral'?2:0,mode==='poor'?11:mode==='outage'&&i===2?40:10,
        mode==='gap'&&i===2?4000:1000);
      assert.equal(p.arrived,mode==='stable'&&i===3,mode+' '+i);
    }
  }
});

test('parallel corridor rejoin requires the measured live passage and cannot reuse a revoked grant',()=>{
  const coords=line([[0],[100]]);
  const measured=projectPointOnRoute(line([[44]])[0],coords);
  const grant={doorId:77,accessId:78,fromAreaId:2,toAreaId:1,floor:0,point:line([[41,1]])[0]};
  const snapshot=doors=>normalizeWalkableAreas({floor:0,doors,areas:[[-5,1],[1,6]].map(([a,b],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[line([[0,a],[0,b],[100,b],[100,a],[0,a]])]}))});
  const areas=snapshot([grant]);
  const observed={areas,grant,a:point(40.9,1.3),b:point(41.1,.7),budget:.82};
  const plan=(a,o)=>planWalkingRejoin(point(40,1.5),measured,40,coords,a,
    certifiedRouteDoors([],coords,1,0,a,'walk',undefined,true),[],corridorPolicy,o);
  assert.equal(plan(areas,null),null);
  assert.equal(plan(snapshot([]),observed),null);
  assert.equal(plan(areas,{...observed,a:observed.b,b:observed.a}),null);
  assert.equal(plan(areas,observed)?.observed,observed);
});

test('a long measured stall may resume locally after geometry recovers without jumping ahead',()=>{
  const {step,t}=stalledTrack(true);
  const open=pocketGround();
  const blocked=normalizeWalkableAreas({floor:0,areas:[{type:"Polygon",areaId:1,coordinates:[
    line([[0,-8],[0,8],[200,8],[200,-8],[0,-8]]),
    line([[80,.3],[80,.7],[93.76,.7],[93.76,3],[94,3],[94,.3],[80,.3]])]}]});
  for(let i=0;i<32;i++)step(blocked);
  assert.ok(t.along<93);
  for(let i=0;i<12;i++){
    const prev=t.drGeometryPosition;
    const p=step(open);
    assert.ok(Math.hypot(north(t.drGeometryPosition)-north(prev),east(t.drGeometryPosition)-east(prev))<=.83);
    assert.equal(p.arrived,false);
  }
  assert.ok(t.along>95);
});

test('blocked motion review remains independent of the admin position expiry',()=>{
  const areas=normalizeWalkableAreas({floor:0,areas:[{type:'Polygon',areaId:1,coordinates:[
    line([[0,-8],[0,8],[200,8],[200,-8],[0,-8]]),
    line([[80,.3],[80,.7],[93.76,.7],[93.76,3],[94,3],[94,.3],[80,.3]])]}]});
  for(const age of [5000,30000]){
    const {step,t}=stalledTrack(true);
    assert.ok(setNavigationPolicy({...corridorPolicy,measurement_max_age_ms:age}));
    const prompts=[];
    for(let i=1;i<=38;i++){
      step(areas);
      if(t.reviewDeparture)prompts.push(i);
    }
    assert.deepEqual(prompts,[26]);
    assert.equal(t.needsWalkingReview,true);
    t.reset();
    assert.equal(t.needsWalkingReview,false);
  }
});

test('10 m GPS cannot complete a trip from repeated fixes without a measured approach',()=>{
  const t=walk(v19,[[0],[24]],route,liveGround());
  for(let i=0;i<10;i++)assert.equal(t.gps(24,0,10,1000).arrived,false);
});

test('a lagging guide is not lateral departure and cannot authorize a shortcut', () => {
  setNavigationPolicy(corridorPolicy);
  const coordinates = line([[0],[100]]);
  const args = { coordinates, raw: point(86.3,1.56), routeM: .644 };
  const held = walkingDisplay({ ...args, canProject: () => false });
  close(held.offsetM,1.56);
  assert.equal(held.reason,'geometry');
  assert.equal(held.matched,false);
  const shown = walkingDisplay({ ...args, canProject: () => true });
  assert.equal(shown.matched,true);
  close(north(shown.geo),86.3);
  close(east(shown.geo),0);
  close(shown.markerRouteM * 100,86.3);
  assert.equal(shown.routeM,args.routeM);
  assert.equal(walkingDisplay({ ...args, raw: point(86.3,11) }).reason,'outside');
  assert.equal(walkingDisplay({ ...args, raw: point(86.3,16) }).reason,'detached');
});

test('a noisy lateral GPS reading needs confirmation and the marker snaps back on return', () => {
  const t=walk(corridorPolicy,[[0],[100]],route,liveGround());
  for (const n of [0,2,4,6,8]) t.gps(n,8,3);
  assert.equal(t.tracker.display.matched,true);
  t.gps(8,10.5,3);
  assert.equal(t.tracker.display.matched,true);
  for (let i=0;i<3;i++) assert.equal(t.gps(8,11,3).rerouteFix,undefined);
  assert.equal(t.tracker.display.reason,'outside');
  for (let i=0;i<3;i++) assert.equal(t.gps(8,9,3).rerouteFix,undefined);
  assert.equal(t.tracker.display.matched,true);
  close(east(t.tracker.display.geo),0);
  close(east(t.tracker.walkTrustedPosition),9);
  close(t.tracker.along,8);
});

for (const gps_enabled of [false,true]) {
  test('DR returns across the marker radius before the new heading stabilizes, GPS='+gps_enabled, () => {
    const t=walk({...corridorPolicy,gps_enabled},[[0],[100]],route,liveGround());
    for(let i=1;i<=15;i++) assert.equal(t.step(0,i*.7,90).drReroute,undefined);
    assert.equal(t.tracker.display.reason,'outside');
    assert.equal(t.step(0,9.8,270).drReroute,undefined);
    assert.equal(t.tracker.display.matched,true);
    close(east(t.tracker.display.geo),0);
    close(east(t.tracker.drGeometryPosition),9.8);
    close(t.tracker.along,0);
  });
}

test('a returning DR marker can catch up on open ground but cannot skip a pending door', () => {
  const door = { type:'stepPassDoor',segmentId:1,doorId:10,accessId:20,floor:0,fromAreaId:1,toAreaId:2,
    routeM:.1,coord:{lon:lng,lat:point(10).lat} };
  for (const pending of [false,true]) {
    const t=walk({...corridorPolicy,gps_enabled:false},[[0],[100]],route,liveGround(),pending?[door]:[]);
    t.tracker.drGeometryPosition=point(22,10.5);
    t.tracker.display={matched:false,routeM:0,geo:point(22,10.5)};
    const result=t.step(22,9.8,270);
    assert.equal(result.arrived,false);
    assert.equal(result.drReroute,undefined);
    assert.equal(t.tracker.display.matched,!pending);
    close(east(t.tracker.display.geo),pending?9.8:0);
    close(north(t.tracker.display.geo),22);
    close(t.tracker.along,0);
    assert.equal(t.tracker.passedDoors,0);
  }
});

// 14:39:20. Seed the separate sensor and marker positions at step 222.
// Reconstruct the local access stub and a narrow wall (no polygon dump).
function turnDoorFixture(){
  const xy=[59.61667775178376,36.287698781557445];
  const coordinates=[[59.616540343130275,36.2875952834197],xy,
    [59.616678586,36.287699378],[59.616490908,36.287909493]];
  const m=projectPointOnRoute(xy,coordinates);
  const gate={type:'stepPassDoor',segmentId:1,floor:0,doorId:2000351,accessId:50655,
    fromAreaId:1000120,toAreaId:1001224,point:xy,coord:{lon:xy[0],lat:xy[1]},routeM:m.routeM};
  const rad=46.940735*Math.PI/180, c=Math.cos(rad), s=Math.sin(rad);
  const room=(areaId,a,b,left)=>({areaId,type:'Polygon',coordinates:[
    [[a,left],[a,4],[b,4],[b,left],[a,left]].map(([n,e])=>[
      xy[0]+(s*n+c*e)/(111195*Math.cos(xy[1]*Math.PI/180)),xy[1]+(c*n-s*e)/111195])]});
  const areas=[room(1000120,-20,-.05268,-.90341),room(1001224,-.05268,15,-80)];
  return {xy,coordinates,m,gate,areas};
}

function replayDoorTurn(mode='open',samples) {
  setNavigationPolicy(corridorPolicy);
  const {xy,coordinates,m,gate,areas}=turnDoorFixture();
  const snapshot=doors=>normalizeWalkableAreas({floor:0,doors,areas});
  let ground=snapshot(mode==='closed'?[]:mode==='reverse'?[{...gate,fromAreaId:1001224,toAreaId:1000120}]:[gate]);
  const t=new NavigationProgressTracker(), start=m.alongDistanceM-2.56581;
  t.reset(start/m.totalDistanceM,155.4);
  t.walkDistance=155.4;
  t.snappedGeo=t.drGeometryPosition={lat:36.28768637803666,lng:59.61665375557514};
  t.unmatchedDr={lat:36.28770872591315,lng:59.61667773376651,timestamp:1797851359929};
  const history=[];
  const times=[559,1173,1773,2393,2982,3574,4173,4797,5410];
  for(let i=0;i<(samples??times).length;i++){
    if(mode==='revoked' && i===3) ground=snapshot([]);
    const sample=samples?.[i];
    const now=sample?.stepTimestamp??(1797851360000+times[i]),distance=sample?.walkedDistance??(156.1+.7*i);
    const dr={lat:36.28771383863026+i*.0000051127173,lng:59.616673167007605-i*.000004566759,
      timestamp:now,positionTimestamp:now,accuracy:57.77178+.21*i,trusted:true,heading:324.246823,
      bridged:mode==='bridged',distanceSinceAnchor:distance,source:'dead_reckoning'};
    if(mode==='uncertain')dr.accuracy=101;
    if(sample) Object.assign(dr,sample.geoPosition,{heading:sample.heading,accuracy:sample.positionAccuracy});
    if (mode==='translated' && i>=7) {
      dr.heading=46.940735;
      dr.lat=36.28771383863026+6*.0000051127173+(i-6)*.00000429;
      dr.lng=59.616673167007605-6*.000004566759+(i-6)*.0000057;
    }
    const prev=t.drGeometryPosition;
    const p=t.update({coordinates,steps:route,currentStep:0,context:'turn',mode:'walk',floor:0,
      walkableAreas:ground,doorPassages:[gate],now,gpsWalk:{distance,dr,stepTimestamp:now}});
    assert.equal(p.arrived,false);
    assert.equal(p.drReroute,undefined);
    assert.equal(t.passedDoors,0);
    assert.ok(legalWalkableConnection(prev,t.drGeometryPosition,ground));
    history.push({n:223+i,left:m.alongDistanceM-t.along,decision:t.stall?.decision,review:t.reviewDeparture});
  }
  if(mode==='gps') {
    for(let i=1;i<=5;i++){
      const now=1797851365410+i*1200;
      const fix={timestamp:now,accuracy:1,lat:coordinates[2][1]+i*.0000073,lng:coordinates[2][0]-i*.0000065};
      t.update({coordinates,steps:route,currentStep:0,context:'turn',mode:'walk',floor:0,
        walkableAreas:ground,doorPassages:[gate],now,gpsWalk:{distance:161.7,fix}});
    }
    assert.equal(t.passedDoors,1);
    assert.ok(t.along>m.alongDistanceM);
  }
  return history;
}

test('14:39 door 50655: recover on the near side of the turn, never confirm from translated strides',()=>{
  const h=replayDoorTurn();
  close(h[0].left,2.56581);
  close(h[1].left,2.56581);
  assert.ok(h.at(-1).left<.3 && h.at(-1).left>.05268,JSON.stringify(h));
  assert.equal(h.filter(s=>s.review).length,1);
  assert.equal(h[2].decision,'turn-approach');
  assert.equal(h[5].decision,'verify-door');
  for(const mode of ['closed','reverse','bridged','uncertain'])close(replayDoorTurn(mode).at(-1).left,2.56581);
  replayDoorTurn('gps');
  replayDoorTurn('translated');
  const revoked=replayDoorTurn('revoked');
  close(revoked.at(-1).left,revoked[2].left);
});

for(const late of [false,true]) test('blocked '+(late?'late':'early')+' turn in an L corridor rejoins without cutting the corner',()=>{
  const ground=normalizeWalkableAreas({floor:0,doors:[],areas:[{type:'Polygon',areaId:1,coordinates:[
    line([[-2,-1],[-2,1],[9,1],[9,50],[11,50],[11,-1],[-2,-1]])]}]});
  const t=walk(corridorPolicy,[[0],[10],[10,45]],route,ground,[]);
  for(let i=1;i<=10;i++) t.step(i*.7,0,0);
  // Marker is behind the step track, or the heading changes after
  // the marker reaches the outer wall.
  t.tracker.unmatchedDr=point(10,0);
  if(late) {
    for(let i=1;i<=6;i++)t.step(10+.7*i,0,0);
    assert.ok(north(t.tracker.drGeometryPosition)<=11.001);
  }
  for(let i=1;i<=22;i++){
    const prev=t.tracker.drGeometryPosition;
    const p=t.step(late?14.2:10,i*.7,90);
    if (!late && i===2) assert.equal(t.tracker.stall?.decision,'rejoin');
    assert.ok(legalWalkableConnection(prev,t.tracker.drGeometryPosition,ground));
    assert.equal(p.drReroute,undefined);
    assert.equal(p.arrived,false);
  }
  assert.ok(t.tracker.along>17,'along='+t.tracker.along);
});

if(process.env.GP_TURN_LOG) test('field replay: all recorded steps from 223 to 299 at the reconstructed access',async()=>{
  const {readFileSync}=await import('node:fs');
  const samples=readFileSync(process.env.GP_TURN_LOG,'utf8').split(/\r?\n/)
    .filter(row=>row.includes('[GP-NAV] {') && row.includes('"type":"stepDetected"'))
    .map(row=>JSON.parse(row.slice(row.indexOf('{'),row.lastIndexOf('}')+1)))
    .filter(event=>event.stepCount>=223 && event.stepCount<=299);
  assert.deepEqual(samples.map(s=>s.stepCount),Array.from({length:77},(_,i)=>223+i));
  const h=replayDoorTurn('open',samples);
  assert.ok(h.at(-1).left<.3 && h.at(-1).left>.05268,JSON.stringify(h.slice(-2)));
  assert.equal(h.filter(s=>s.review).length,1);
});

// Start at the final turning point in the 18:53 trace. The incoming
// course is known here, unlike the cold-start 14:39 replay above.
function replayBlockedTurn({samples,mode='open',gps=true}={}) {
  setNavigationPolicy({...corridorPolicy,gps_enabled:gps});
  const {xy,coordinates,m,gate,areas}=turnDoorFixture();
  const ground=normalizeWalkableAreas({floor:0,doors:mode==='closed'?[]:[gate],areas});
  const t=new NavigationProgressTracker();
  t.reset((m.alongDistanceM-3.0217665)/m.totalDistanceM,98.7);
  t.walkDistance=98.7;
  t.snappedGeo=t.drGeometryPosition={lat:36.28768230356435,lng:59.6166532653141};
  const base=1797952990848;
  t.unmatchedDr={lat:36.2877018834259,lng:59.61668000230566,timestamp:base};
  t.displayCourse={timestamp:mode==='expired'?base-10000:base,heading:mode==='opposite'?244:37,samples:5};
  const history=[];
  function emit(dr,distance) {
    return t.update({coordinates,steps:route,currentStep:0,context:'turn',mode:'walk',floor:0,
      walkableAreas:ground,doorPassages:[gate],now:dr.timestamp,measurement:gps?null:dr,
      gpsWalk:gps?{distance,dr,stepTimestamp:dr.timestamp}:null});
  }
  for(let i=0;i<(samples?.length??7);i++){
    const sample=samples?.[i], now=sample?.stepTimestamp??(base+607+i*600);
    const distance=sample?.walkedDistance??(99.4+.7*i);
    const dr={lat:36.28770699614302+i*.0000051127173,lng:59.616675435547165-i*.000004566759,
      ...sample?.geoPosition,timestamp:now,positionTimestamp:now,accuracy:sample?.positionAccuracy??46.96,
      trusted:true,heading:sample?.heading??324.246823,bridged:mode==='gyro',
      distanceSinceAnchor:gps?(sample?.distanceSinceAnchor??distance):distance,source:'dead_reckoning'};
    if(mode==='uncertain')dr.accuracy=101;
    if(mode==='wrong-angle')dr.heading=275;
    const prev=t.drGeometryPosition;
    const p=emit(dr,distance);
    assert.equal(p.arrived,false);
    assert.equal(p.drReroute,undefined);
    assert.equal(t.passedDoors,0);
    assert.ok(legalWalkableConnection(prev,t.drGeometryPosition,ground));
    history.push({left:m.alongDistanceM-t.along,decision:t.stall?.decision,review:t.reviewDeparture});
  }
  if(mode==='proof'){
    // A separate physical step from the marker across the permitted seam.
    const now=base+5000;
    emit({lat:xy[1]+.0000028,lng:xy[0]+.0000037,timestamp:now,positionTimestamp:now,
      accuracy:10,trusted:true,heading:46.94,distanceSinceAnchor:104.3,source:'dead_reckoning'},104.3);
    assert.equal(t.passedDoors,1);
    assert.equal(t.pendingDoor,undefined);
  }
  return history;
}

for(const gps of [true,false]) test('matching turn corrects the first blocked stride without granting passage, GPS='+gps,()=>{
  const h=replayBlockedTurn({gps});
  // Step 142 was legal. Step 143 (#2113) is the first wall contact.
  assert.equal(h[0].decision,undefined);
  close(h[0].left,3.0217665);
  assert.equal(h[1].decision,'turn-approach');
  assert.ok(h[1].left<2.5 && h[1].left>=3.0217665-.71);
  assert.ok(h[2].left<h[1].left);
  assert.ok(h.at(-1).left<.3 && h.at(-1).left>.05268);
  assert.equal(h.filter(x=>x.review).length,1);
});

test('a fresh independent crossing after the turn consumes the door exactly once',()=>{
  replayBlockedTurn({mode:'proof'});
});

test('turn shortcut rejects stale, reversed or mismatched heading, gyro, low confidence and closed access',()=>{
  for(const mode of ['expired','opposite','wrong-angle','gyro','uncertain','closed']){
    const h=replayBlockedTurn({mode});
    close(h[0].left,3.0217665);
    assert.notEqual(h[1].decision,'turn-approach',mode);
  }
});

if(process.env.GP_BLOCKED_TURN_LOG) test('18:53 replay: correct immediately and never invent a crossing over 64 strides',async()=>{
  const {readFileSync}=await import('node:fs');
  const samples=readFileSync(process.env.GP_BLOCKED_TURN_LOG,'utf8').split(/\r?\n/)
    .filter(row=>row.includes('[GP-NAV] {') && row.includes('"type":"stepDetected"'))
    .map(row=>JSON.parse(row.slice(row.indexOf('{'),row.lastIndexOf('}')+1)))
    .filter(event=>event.seq>=2106 && event.stepCount>=142 && event.stepCount<=205);
  assert.deepEqual(samples.map(s=>s.stepCount),Array.from({length:64},(_,i)=>142+i));
  const h=replayBlockedTurn({samples});
  // Step 142 was legal. Step 143 (#2113) is the first wall contact.
  assert.equal(h[0].decision,undefined);
  close(h[0].left,3.0217665);
  assert.equal(h[1].decision,'turn-approach');
  assert.ok(h.at(-1).left<.3 && h.at(-1).left>.05268);
  assert.equal(h.filter(s=>s.review).length,1);
});

const localGround = () => localWalkableGeometry(normalizeWalkableAreas({floor:0,areas:[
  {type:'Polygon',areaId:1,coordinates:[line([[-10,-10],[-10,60],[510,60],[510,-10],[-10,-10]])]}
]}),0);

for (const gps_enabled of [true,false]) {
  test(`local geometry keeps 260 DR steps in a corridor with 80 cm offset, GPS policy=${gps_enabled}`,()=>{
    const sim=walk({...v19,gps_enabled},[[0],[400]],route,localGround(),[]);
    sim.tracker.snappedGeo=sim.tracker.drGeometryPosition=point(0,.8);
    for(let i=1;i<=260;i++){
      const progress=sim.step(i*.7,.8);
      assert.equal(progress.arrived,false);
      assert.ok(!progress.drReroute);
      if (i>=OPTION_DEFAULTS.heading_recovery_samples) close(sim.tracker.along,i*.7);
    }
    close(sim.tracker.along,182);
  });
}

test('local GPS can guide on the same floor but cannot certify arrival or a reroute',()=>{
  const sim=walk(v19,[[0],[22]],route,localGround(),[]);
  for (const n of [0,4,8,12,16,20,22,22,22,22,22,22]) assert.equal(sim.gps(n).arrived,false);
  close(sim.tracker.along,22);
  const departure=walk(v19,[[0],[100]],route,localGround(),[]);
  for(let i=0;i<14;i++) assert.ok(!departure.gps(0,i*3).rerouteFix);
});

test('offline polygon overlap cannot move GPS or DR beyond a pending route door',()=>{
  const gates = [{type:'stepPassDoor',segmentId:1,routeM:.1,floor:0,doorId:42,accessId:7,
    fromAreaId:1,toAreaId:2,coord:{lon:lng,lat:point(10).lat}}];
  for (const source of ['gps','dr','blind']) {
    const sim=walk({...v19,gps_enabled:source!=='blind'},[[0],[100]],route,localGround(),gates);
    for(let i=1;i<=26;i++) {
      const result=source==='gps' ? sim.gps(i*.7) : sim.step(i*.7);
      assert.equal(result.arrived,false);
      assert.equal(sim.tracker.passedDoors,0);
      assert.ok(sim.tracker.along<10,source+' guide step '+i);
      assert.ok(north(sim.tracker.snappedGeo)<10,source+' marker step '+i);
    }
    assert.ok(sim.tracker.along>8);
  }
});
for(const side of [-1,1]) test('live GPS across two doors, then DR hits the next bend, side='+side,()=>{
  const shape=[[0],[35.1],[35.1,40*side]], coords=line(shape);
  const gates=[10,20,35].map((n,i)=>({type:'stepPassDoor',segmentId:1,doorId:i+41,accessId:i+51,
    floor:0,fromAreaId:i+1,toAreaId:i+2,routeM:projectPointOnRoute(line([[n]])[0],coords).routeM,
    coord:{lon:lng,lat:point(n).lat},point:line([[n]])[0]}));
  const ground=normalizeWalkableAreas({floor:0,doors:gates,
    areas:[[-5,10,5],[10,20,5],[20,35,1],[35,45,45]].map(([a,b,w],i)=>({
      type:'Polygon',areaId:i+1,coordinates:[line([[a,-w],[a,w],[b,w],[b,-w],[a,-w]])]}))});
  const t=walk(corridorPolicy,shape,route,ground,gates);
  for(let i=0;i<10;i++) t.gps(i);
  t.gps(22,0,3,12000);
  for(let i=23;i<=30;i++) t.gps(i);
  assert.equal(t.tracker.passedDoors,2);
  assert.equal(t.tracker.pendingDoor.doorId,43);
  t.wait(16000);
  for(let i=1;i<=3;i++)t.step(30+.7*i);
  for(let i=1;i<=9;i++) {
    const prev=t.tracker.drGeometryPosition;
    const p=t.step(32.1,side*i*.7,side===1?90:270);
    assert.ok(legalWalkableConnection(prev,t.tracker.drGeometryPosition,ground));
    assert.equal(p.arrived,false);
    assert.equal(p.drReroute,undefined);
    assert.equal(t.tracker.passedDoors,2);
    if (i>=2 && i<=5) assert.ok(north(t.tracker.drGeometryPosition)>north(prev)+.04);
    if(i===1)assert.equal(t.tracker.stall,null);
    if(i===2)assert.equal(t.tracker.stall?.decision,'turn-approach');
  }
  assert.ok(t.tracker.along>34.6 && t.tracker.along<35);
});

// 19:04:22. Reconstruct the two adjacent rooms (no polygon dump in the
// trace). The incoming and outgoing bearings and both tracks are recorded.
function replayEarlyDoor(mode='open', recorded) {
  setNavigationPolicy(corridorPolicy);
  const xy=[59.61544023797121,36.28778801348379], angle=8.645605*Math.PI/180;
  const local=(n,e)=>[xy[0]+(Math.sin(angle)*n+Math.cos(angle)*e)/(111195*Math.cos(xy[1]*Math.PI/180)),
    xy[1]+(Math.cos(angle)*n-Math.sin(angle)*e)/111195];
  const turn=(123.68725-8.645605)*Math.PI/180;
  const coordinates=[local(-30.897,0),xy,local(40*Math.cos(turn),40*Math.sin(turn))];
  const m=projectPointOnRoute(xy,coordinates);
  const gate={type:'stepPassDoor',segmentId:1,doorId:2000426,accessId:50730,floor:0,
    fromAreaId:1000081,toAreaId:1000082,point:xy,coord:{lon:xy[0],lat:xy[1]},routeM:m.routeM};
  const seam=e=>local(-.68*e,e);
  const areas=[
    {type:'Polygon',areaId:gate.fromAreaId,coordinates:[[local(-35,-6),local(-35,5.4),seam(5.4),seam(-6),local(-35,-6)]]},
    {type:'Polygon',areaId:gate.toAreaId,coordinates:[[seam(-6),seam(42),local(10,42),local(10,-6),seam(-6)]]}
  ];
  const ground=normalizeWalkableAreas({floor:0,areas,doors:[gate]});
  const denied=normalizeWalkableAreas({floor:0,areas,doors:[]});
  const t=new NavigationProgressTracker();
  t.reset(26.7278/m.totalDistanceM,29.4);
  t.walkDistance=29.4;
  t.snappedGeo=t.drGeometryPosition={lat:36.28775116270072,lng:59.615432861204134};
  const base=1798040062167;
  t.unmatchedDr={lat:36.287790770288524,lng:59.6154260877,timestamp:base,trusted:true,heading:8.645605};
  t.displayCourse={timestamp:base,heading:8.645605,samples:4};
  const history=[];
  for(let i=0;i<(recorded?.length??12);i++){
    const s=recorded?.[i], now=s?.stepTimestamp??(base+600*(i+1)+(mode==='stale' && i>0?6000:0));
    const distance=s?.walkedDistance??(30.1+.7*i);
    const dr={lat:36.28778908466699-i*.000003494357,lng:59.61543361860334+i*.0000065034,
      ...s?.geoPosition,timestamp:now,positionTimestamp:now,accuracy:s?.positionAccuracy??19.03+.21*i,
      heading:s?.heading??(i?123.68725:105.519),trusted:true,distanceSinceAnchor:distance,source:'dead_reckoning'};
    if(mode==='gyro')dr.bridged=true;
    if(mode==='uncertain')dr.accuracy=105;
    if(mode==='wrong')dr.heading=270;
    const snapshot=mode==='closed'||(mode==='revoke'&&i>=3)?denied:ground;
    const prev=t.drGeometryPosition;
    const result=t.update({coordinates:coordinates.slice(),steps:route,currentStep:0,context:'19:04',mode:'walk',floor:0,
      walkableAreas:snapshot,doorPassages:[gate],now,gpsWalk:{distance,dr,stepTimestamp:now}});
    assert.equal(result.arrived,false);
    assert.equal(result.drReroute,undefined);
    assert.equal(t.passedDoors,0);
    assert.ok(legalWalkableConnection(prev,t.drGeometryPosition,snapshot));
    history.push({step:43+i,left:m.alongDistanceM-t.along,decision:t.stall?.decision,review:t.reviewDeparture});
    if(mode==='proof' && t.reviewDeparture){
      // Physical sample starts at the entrance and crosses the certified seam.
      const [lng,lat]=local(.5,0);
      const timestamp=now+600;
      const observed={...dr,lat,lng,heading:8.645605,timestamp,positionTimestamp:timestamp,distanceSinceAnchor:distance+.7};
      const input={coordinates,steps:route,currentStep:0,context:'19:04',mode:'walk',floor:0,
        walkableAreas:ground,doorPassages:[gate],now:timestamp,gpsWalk:{distance:distance+.7,dr:observed,stepTimestamp:timestamp}};
      t.update(input);
      t.update(input);
      assert.equal(t.passedDoors,1);
      assert.equal(t.turnIncoming,null);
      return history;
    }
  }
  assert.notEqual(mode,'proof','entrance was never reached');
  return history;
}

function checkEarlyDoor(h){
  close(h[0].left,4.169);
  assert.equal(h[1].decision,'turn-approach',JSON.stringify(h.slice(0,9)));
  for(let i=1;i<=6;i++)assert.ok(h[i].left<h[i-1].left && h[i-1].left-h[i].left<.71);
  assert.ok(h[7].left>.05 && h[7].left<.3,JSON.stringify(h));
  assert.equal(h.filter(x=>x.review).length,1);
  assert.ok(h.slice(7).every(x=>x.left>.05 && x.left<.3));
}

test('19:04 DR corrects the early turn before wall contact without claiming a crossing',()=>{
  checkEarlyDoor(replayEarlyDoor());
});

if(process.env.GP_EARLY_TURN_LOG) test('19:04 recorded steps 43–75 approach access 50730 safely',async()=>{
  const {readFileSync}=await import('node:fs');
  const samples=readFileSync(process.env.GP_EARLY_TURN_LOG,'utf8').split(/\r?\n/)
    .filter(row=>row.includes('[GP-NAV] {') && row.includes('"type":"stepDetected"'))
    .map(row=>JSON.parse(row.slice(row.indexOf('{'),row.lastIndexOf('}')+1)))
    .filter(x=>x.stepCount>=43 && x.stepCount<=75);
  assert.deepEqual(samples.map(x=>x.stepCount),Array.from({length:33},(_,i)=>i+43));
  checkEarlyDoor(replayEarlyDoor('open',samples));
});

test('19:04 reject unreliable turns and stop early approach after revocation',()=>{
  for(const mode of ['gyro','uncertain','wrong','closed']){
    const h=replayEarlyDoor(mode);
    assert.ok(h.every(x=>x.decision!=='turn-approach' && x.decision!=='verify-door'),mode);
  }
  const h=replayEarlyDoor('revoke');
  assert.equal(h[1].decision,'turn-approach');
  assert.ok(h.slice(3).every(x=>x.decision!=='turn-approach' && x.decision!=='verify-door'));
  close(replayEarlyDoor('stale')[1].left,4.169);
});

test('19:04 permit a fresh physical crossing after early approach exactly once',()=>{
  replayEarlyDoor('proof');
});

for(const gps of [true,false]) test('bounded longitudinal recovery on a translated straight, GPS='+gps,()=>{
  const t=new NavigationProgressTracker();
  setNavigationPolicy({...corridorPolicy,gps_enabled:gps});
  const ground=liveGround(), coordinates=line([[0],[100]]);
  t.reset(.1,10);
  t.walkDistance=10;
  t.snappedGeo=t.drGeometryPosition=point(10);
  t.unmatchedDr={...point(13),timestamp:100000,heading:0,trusted:true};
  t.displayCourse={timestamp:100000,heading:0,samples:4};
  t.walkHeading={...t.displayCourse,pending:0};
  for(let i=1;i<=8;i++){
    const now=100000+i*600, distance=10+i*.7;
    const dr={...point(13+i*.7),heading:0,timestamp:now,positionTimestamp:now,accuracy:10,
      source:'dead_reckoning',distanceSinceAnchor:distance,trusted:true};
    const input={coordinates,steps:route,currentStep:0,context:'lag',mode:'walk',floor:0,
      walkableAreas:ground,doorPassages:[],now,measurement:gps?null:dr,
      gpsWalk:gps?{distance,dr,stepTimestamp:now}:null};
    const result=t.update(input);
    assert.equal(result.arrived,false);
    assert.ok(!result.drReroute);
    close(t.along,10+i*.8);
    close(north(t.drGeometryPosition),10+i*.8);
    t.update(input);
    close(t.along,10+i*.8);
  }
});

test('residual DR lag cannot spend extra distance across a gate, on bad evidence or near arrival',()=>{
  setNavigationPolicy(corridorPolicy);
  const ground=liveGround(), coordinates=line([[0],[100]]);
  for(const mode of ['door','uncertain','bridged','stale','reverse','near-end','excess']){
    const t=new NavigationProgressTracker();
    const start=mode==='near-end'?92:10;
    t.reset();
    t.along=start;
    t.observationFloor=0;
    t.observationNow=101000;
    t.displayCourse={timestamp:100400,heading:0,samples:5};
    const last={...point(start+(mode==='excess'?8:3)),heading:0,timestamp:100400,trusted:true};
    const dr={...point(north(last)+.7),timestamp:101000,trusted:true,heading:0,accuracy:10};
    if(mode==='uncertain')dr.accuracy=101;
    if(mode==='stale')t.observationNow+=10000;
    if(mode==='bridged')dr.bridged=true;
    if(mode==='reverse')dr.heading=180;
    const result={geo:point(start+.7),corrected:false};
    t.closeRejoinGap(point(start),dr,last,result,.7,coordinates,ground,[],mode==='door'?[12]:[],corridorPolicy);
    assert.equal(result.corrected,false,mode);
    close(north(result.geo),start+.7);
  }
});

test('a long raw lead does not disqualify a short, legal connector after a heading reset',()=>{
  const {t,step}=stalledTrack(true);
  const open=pocketGround();
  const closed=normalizeWalkableAreas({floor:0,areas:[{type:'Polygon',areaId:1,coordinates:[
    line([[0,-8],[0,8],[200,8],[200,-8],[0,-8]]),
    line([[80,.3],[80,.7],[93.76,.7],[93.76,3],[94,3],[94,.3],[80,.3]])]}]});
  for(let i=0;i<35;i++)step(closed);
  const before=t.drGeometryPosition;
  step(closed,90);
  for(let i=0;i<5;i++){
    const prev=t.drGeometryPosition;
    const result=step(open);
    assert.ok(Math.hypot(north(t.drGeometryPosition)-north(prev),east(t.drGeometryPosition)-east(prev))<=.83);
    assert.equal(result.drReroute,undefined);
    assert.equal(result.arrived,false);
  }
  assert.ok(east(t.drGeometryPosition)<east(before),'local recovery can start without spending the raw lead');
});

test('blocked recovery uses the configured heading run, without an extra three-step minimum',()=>{
  for(const count of [2,5]){
    const {t,step}=stalledTrack(true);
    assert.ok(setNavigationPolicy(corridorPolicy,1.2,{options_version:1,options:{
      ...OPTION_DEFAULTS,heading_recovery_samples:count
    }}));
    const areas=pocketGround();
    for(let i=1;i<count;i++){
      step(areas);
      assert.ok(!t.stall?.plan);
    }
    step(areas);
    assert.ok(t.stall?.plan);
  }
});

test('verified outward course respects configured dwell and sample count with overlapping uncertainty',()=>{
  const policy={...corridorPolicy,step_length_m:1.1,drift_per_meter:.05,reroute_distance_m:3};
  const areas=liveGround();
  for(const [samples,dwell,expected] of [[2,1500,4],[6,1500,6],[2,3600,7]]){
    assert.ok(setNavigationPolicy(policy,1.2,{options_version:1,options:{
      ...OPTION_DEFAULTS,reroute_samples:samples,reroute_dwell_ms:dwell,heading_recovery_samples:2
    }}));
    const tracker=new NavigationProgressTracker();
    tracker.reset();
    const coordinates=line([[0],[100]]);
    for(let i=1;i<=expected;i++){
      const now=100000+i*600;
      const p={...point(10,3.2+(i-1)*1.1),trusted:true,heading:90,timestamp:now,accuracy:14+i*.055};
      tracker.geometrySample=p;
      tracker.validStride=true;
      const origin=tracker.observeDrDeparture(p,90,coordinates,policy,now,areas);
      assert.equal(Boolean(origin),i===expected);
      if(origin) assert.equal(origin.accuracy,p.accuracy);
    }
  }
});

test('resuming a translated step cannot spend two strides after a rejected heading',()=>{
  const {t,step}=stalledTrack(true);
  const a=pocketGround({sealed:true});
  for(let i=0;i<35;i++)step(a);
  step(a,90);
  const from=t.drGeometryPosition;
  step(pocketGround());
  assert.ok(Math.hypot(north(t.drGeometryPosition)-north(from),east(t.drGeometryPosition)-east(from))<=.83);
});


test('blind progress stays with a measured crossing when the directed endpoint falls short', () => {
  const t = corridor(true, {...corridorPolicy,gps_enabled:false});
  for (let i=1; i<=14; i++) t.step(i*.7);
  const {tracker} = t;
  tracker.along = 9.25;
  tracker.routeM = tracker.along/100;
  tracker.snappedGeo = point(tracker.along);
  tracker.drGeometryPosition = point(9.35);
  const before = tracker.along;
  t.step(10.05);
  assert.equal(tracker.passedDoors,1);
  assert.ok(tracker.along>10 && tracker.along-before<=.7+STRIDE_MARGIN_M);
  t.step(10.75);
  assert.ok(tracker.along>10.7);
});

test('a delayed guide follows the measured bend only on a fresh stride with a directional grant', () => {
  const grant = {doorId:42, accessId:7, fromAreaId:1, toAreaId:2, floor:0, point:[lng,point(5).lat]};
  const door = {...grant, type:'stepPassDoor', routeM:5/15, segmentId:1, coord:{lat:point(5).lat,lon:lng}};
  const areas = [[-5,5],[5,20]].map(([a,b],i) => ({
    type:'Polygon', areaId:i+1, coordinates:[line([[a,-5],[a,15],[b,15],[b,-5],[a,-5]])]
  }));
  const snapshot = doors => normalizeWalkableAreas({floor:0,doors,areas});
  const t = walk({...v19,gps_enabled:false}, [[0],[5],[11,8]], route, snapshot([]), [door]);
  for (let i=1;i<=7;i++) t.step(i*.7);
  t.step(5.36,.48,46);
  t.step(5.78,1.04,53);
  const held = t.tracker.along;
  assert.ok(held<5);
  t.setAreas(snapshot([{...grant,fromAreaId:2,toAreaId:1}]));
  t.step(6.2,1.6,53);
  assert.equal(t.tracker.passedDoors,0);
  t.setAreas(snapshot([grant]));
  assert.equal(t.tracker.passedDoors,0);
  assert.equal(t.tracker.along,held);
  t.step(6.62,2.16,53);
  assert.equal(t.tracker.passedDoors,1);
  assert.ok(t.tracker.along>5 && t.tracker.along-held<=.7+STRIDE_MARGIN_M);
});

test('ordered drift follows successive authorized intervals on live and cached public geometry',()=>{
  const cuts = [-5, 16.12, 18.26, 33.95, 110];
  const passages = cuts.slice(1,-1).map((n,i)=>({...missedDoors[0],accessId:81+i,doorId:91+i,
    fromAreaId:i+1,toAreaId:i+2,offline:true,routeM:n/100,point:line([[n]])[0],
    coord:{lon:lng,lat:point(n).lat}}));
  const polygons = cuts.slice(1).map((b,i)=>({type:'Polygon',areaId:i+1,
    coordinates:[line([[cuts[i],-5],[cuts[i],5],[b,5],[b,-5],[cuts[i],-5]])]}));
  const areas = normalizeWalkableAreas({floor:0,areas:polygons,doors:passages});
  for (const gps_enabled of [false,true]) for (const mode of ['live','lease','revoked','expired','wrong floor']) {
    const start = mode==='lease' ? withDoorGrants(areas,0,passages,true) : areas;
    const t = walk({...v19,gps_enabled},[[0],[100]],route,start,passages);
    let previous = 0;
    for (let i=1;i<=51;i++) {
      if (i===22) {
        if (mode==='revoked') t.setAreas(withDoorGrants(areas,0,passages.slice(1)));
        if (mode==='expired') t.setAreas(localWalkableGeometry(areas,0));
        if (mode==='wrong floor') t.setAreas(withDoorGrants(areas,1,passages));
      }
      const distance=i*.7, angle=8*Math.PI/180;
      const result=t.step(distance*Math.cos(angle),distance*Math.sin(angle),8);
      assert.ok(!result.arrived && !result.drReroute);
      if (mode==='live' || mode==='lease') {
        assert.equal(t.tracker.passedDoors,passages.filter(g=>g.routeM*100<=distance).length,mode);
        assert.ok(t.tracker.along-previous<=.7+STRIDE_MARGIN_M,mode);
        close(t.tracker.along,distance,.2);
        previous=t.tracker.along;
      } else {
        assert.equal(t.tracker.passedDoors,0,mode);
        assert.ok(t.tracker.along<cuts[1],mode);
      }
    }
  }
});

test('turning off the ordered leg before a door does not consume it or project further steps onto it',()=>{
  for (const gps_enabled of [false,true]) {
    const t = walk({...v19,gps_enabled},[[0],[100]],route,missedGround(missedDoors),missedDoors);
    for (let i=1;i<=14;i++) t.step(i*.7);
    assert.equal(t.tracker.passedDoors,0);
    for (let i=1;i<=8;i++) {
      const result=t.step(9.8,i*.7,90);
      assert.ok(!result.arrived && !result.drReroute);
      assert.equal(t.tracker.passedDoors,0);
      assert.ok(t.tracker.along<10);
    }
    assert.ok(east(t.tracker.drGeometryPosition)>5);
  }
});

test('an unknown opening cannot inherit wide GPS or step offsets from the route projection',()=>{
  const t=corridor(true,corridorPolicy,null);
  for(let n=0;n<=20;n+=2)t.gps(n,8,3);
  assert.equal(t.tracker.passedDoors,0);
  for(const gps_enabled of [true,false]){
    const track=corridor(true,{...corridorPolicy,gps_enabled},null);
    for(let i=1;i<=5;i++)track.step(0,.7*i,90);
    for(let i=1;i<=15;i++)track.step(.7*i,3.5);
    assert.equal(track.tracker.passedDoors,0);
  }
});

test('an offset stride consumes only an actual opening and only once in either walking mode',()=>{
  for (const gps_enabled of [true,false]) for (const [width,side,expected] of [
    [8,5,1],[.8,1,0],[null,2,1],[null,3,0]
  ]) {
    const t=corridor(true,{...corridorPolicy,gps_enabled},width);
    for (let i=1;i<=side;i++) t.step(0,.7*i,90);
    for (let i=1;i<=15;i++) {
      const p=t.step(i*.7,side*.7,0);
      assert.ok(!p.arrived && !p.drReroute);
      assert.equal(t.tracker.passedDoors,i<15?0:expected,JSON.stringify({gps_enabled,width,side,i}));
    }
    if (expected) {
      for (let i=16;i<=20;i++) t.step(i*.7,side*.7,0);
      assert.equal(t.tracker.passedDoors,1);
      close(east(t.tracker.drGeometryPosition),side*.7);
    }
  }
});

test('a balanced diagonal weave spends only longitudinal travel, once per fresh step',()=>{
  for (const gps_enabled of [true,false]) for (const bias of [0,7,-7]) {
    const t=walk({...v19,gps_enabled},[[0],[100]],route,missedGround(missedDoors),missedDoors);
    let n=0, e=0, along=0;
    for (const turn of [0,0,0,0,0,22,22,-22,-22,0,0,0,0,0,0,0]) {
      const angle=(turn+bias)*Math.PI/180;
      n+=.7*Math.cos(angle);
      e+=.7*Math.sin(angle);
      along+=.7*Math.cos(turn*Math.PI/180);
      const result=t.step(n,e,(turn+bias+360)%360);
      assert.ok(!result.arrived && !result.drReroute);
      close(t.tracker.along,along,.01);
      t.wait(30);
      close(t.tracker.along,along,.01);
      assert.equal(t.tracker.passedDoors,Number(along>10));
    }
  }
});

test('a mapped station preceding the shared boundary cannot prepay or cache a crossing',()=>{
  for (const revoked of [true,false]) {
    const doors=[{...missedDoors[0],routeM:.0975},missedDoors[1]];
    const t=walk(v19,[[0],[100]],route,missedGround(doors),doors);
    const angle=7*Math.PI/180;
    for (let i=1;i<=14;i++) t.step(i*.7*Math.cos(angle),i*.7*Math.sin(angle),7);
    close(t.tracker.along,9.8);
    assert.equal(t.tracker.passedDoors,0);
    if (revoked) t.setAreas(missedGround([]));
    t.step(10.5*Math.cos(angle),10.5*Math.sin(angle),7);
    assert.equal(t.tracker.passedDoors,Number(!revoked));
    if (revoked) assert.ok(t.tracker.along<10);
    else close(t.tracker.along,10.5);
  }
});

test('resume preserves the guide and the independent sensor without spending old distance',()=>{
  const t=walk(v19,[[0],[100]],route,missedGround(missedDoors),missedDoors);
  const tracker=t.tracker;
  tracker.reset(.056,5.6,true);
  tracker.walkEstimated=true;
  tracker.walkDistance=0;
  tracker.walkTrustedPosition={...point(0),accuracy:3,timestamp:90000};
  tracker.drGeometryPosition=point(5.55,1.1);
  tracker.snappedGeo=point(5.6);
  t.wait(1000);
  close(tracker.along,5.6);
  for(let i=1;i<=10;i++){
    const n=5.55+i*.7*Math.cos(7*Math.PI/180), e=1.1+i*.7*Math.sin(7*Math.PI/180);
    const result=t.step(n,e,7);
    assert.ok(!result.drReroute && !result.arrived && result.preserveDr);
    close(tracker.along,5.6+i*.7);
    close(east(tracker.unmatchedDr),e);
    assert.equal(tracker.passedDoors,Number(i>=7));
  }
});

test('translated lateral strides keep the ordered leg fixed and require a live connected departure',()=>{
  for(const mode of ['return','live','lease','wall']) {
    const end=mode==='wall'?4:45;
    const areas=normalizeWalkableAreas({floor:0,doors:missedDoors,areas:[[-5,10],[10,20],[20,110]]
      .map(([s,n],i)=>({type:'Polygon',areaId:i+1,coordinates:[line([[s,-5],[s,end],[n,end],[n,-5],[s,-5]])]}))});
    const t=walk(corridorPolicy,[[0],[100]],route,areas,missedDoors);
    let n=0,e=0;
    const stride=heading=>{
      n+=.7*Math.cos(heading*Math.PI/180);
      e+=.7*Math.sin(heading*Math.PI/180);
      return t.step(n,e,heading);
    };
    for(let i=0;i<13;i++) stride(7);
    if (mode==='lease') t.setAreas(withDoorGrants(areas,0,missedDoors.map(g=>({...g,offline:true})),true));
    const headings=mode==='return'?[90,90,90,90,90,270,270,270,270,270]:Array(36).fill(109);
    const episodes=new Set();
    for(const heading of headings){
      const p=stride(heading);
      if (p.drReroute) {
        assert.ok(east(p.drReroute)>15 && p.drReroute.accuracy>10);
        assert.ok(legalWalkableConnection(point(9.1),p.drReroute,areas));
        episodes.add(t.tracker.drDeparture);
      }
      assert.equal(t.tracker.passedDoors,0);
      assert.ok(!p.arrived);
      if(mode==='wall')assert.ok(east(t.tracker.display.geo)<=end+.01);
    }
    assert.equal(episodes.size,Number(mode==='live'),mode);
    if(mode==='live')assert.ok(east(t.tracker.display.geo)>23);
    if(mode==='return')close(east(t.tracker.display.geo),0,.15);
    if(mode==='live'||mode==='return')close(t.tracker.along,9.1);
  }
});

test('late geometry restores a drifting straight from a saved GPS walk without repeating distance', () => {
  const gate = { ...missedDoors[0], routeM: .32, coord: { lon: lng, lat: point(32).lat }, point: line([[32]])[0] };
  const rooms = [[-5,32],[32,105]].map(([lo,hi],i) => ({
    type: 'Polygon', areaId: i+1, coordinates: [line([[lo,-10],[lo,10],[hi,10],[hi,-10],[lo,-10]])]
  }));
  const areas = normalizeWalkableAreas({floor:0, areas:rooms, doors:[gate]});
  for (const bias of [-7, 7]) for (const mode of ['start','ready','resume','delayed','three','lease','denied','revoked','expired','wrong floor']) {
    const t = walk(corridorPolicy, [[0],[100]], route, null, [gate]);
    const tracker = t.tracker;
    const angle = bias * Math.PI / 180;
    const saved = mode === 'start' ? 0 : 8.4;
    const allowed = ['start','ready','resume','delayed','three','lease'].includes(mode);
    if (saved) {
      tracker.reset(saved * Math.cos(angle) / 100, saved, true);
      tracker.walkEstimated = true;
      tracker.walkDistance = 0;
      tracker.walkTrustedPosition = {...point(0), floor:0, accuracy:3, timestamp:90000};
      tracker.snappedGeo = tracker.drGeometryPosition = point(saved * Math.cos(angle), saved * Math.sin(angle));
      if (mode === 'ready') t.setAreas(areas);
      t.wait(200);
    }
    const first = ['three','lease','denied'].includes(mode) ? 4 : mode === 'delayed' ? 3 : saved ? 1 : 2;
    const grants = mode === 'denied' ? withDoorGrants(areas,0,[])
      : mode === 'lease' ? withDoorGrants(areas,0,[{...gate,offline:true}],true) : areas;
    let matched = false;
    for (let i=1; i<=50; i++) {
      if (mode !== 'ready' && i === first) t.setAreas(grants);
      if (i === 18 && mode === 'revoked') t.setAreas(withDoorGrants(areas,0,[]));
      if (i === 18 && mode === 'expired') t.setAreas(localWalkableGeometry(areas,0));
      if (i === 18 && mode === 'wrong floor') t.setAreas(withDoorGrants(areas,1,[gate]));
      const distance = saved + .7*i;
      const before = tracker.along;
      const result = t.step(distance*Math.cos(angle),distance*Math.sin(angle),(bias+360)%360);
      assert.ok(!result.arrived && !result.drReroute);
      if (i < first || mode === 'denied') assert.equal(tracker.routeStride, null);
      if (i < first && mode === 'three') {
        assert.equal(tracker.along, before);
        assert.ok(result.geometryCorrection && result.preserveDr);
      }
      assert.equal(tracker.passedDoors, Number(allowed && tracker.along > 32));
      if (!allowed) assert.ok(tracker.along < 32);
      if (tracker.routeStride) {
        assert.ok(tracker.along - before <= .7 + STRIDE_MARGIN_M);
        assert.ok(tracker.along <= distance + .01);
      }
      // The diagonal component is not forward credit. Until the handoff
      // to normal ordered motion, only the signed projection can be spent.
      if (tracker.routeStride && !matched) {
        const projected = distance * Math.cos(angle);
        assert.ok(tracker.along <= projected + .001);
        if (!tracker.routeStride.recovering) {
          close(tracker.along, projected, .01);
          matched = true;
        }
      }
      if (allowed && i === 30) {
        assert.ok(matched, mode);
        assert.ok(tracker.along >= distance * Math.cos(angle) - .01);
      }
      const station = tracker.along;
      t.wait(20);
      assert.equal(tracker.along, station);
    }
    assert.equal(tracker.passedDoors, Number(allowed));
  }
});

test('delayed geometry cannot turn a real lateral detour into straight-line credit', () => {
  const t = walk(corridorPolicy, [[0],[100]], route, null, missedDoors);
  t.setAreas(missedGround(missedDoors));
  for (let i=1; i<=5; i++) t.step(0,.7*i,90);
  for (let i=1; i<=15; i++) {
    t.step(.7*i,3.5,0);
    assert.equal(t.tracker.passedDoors,0);
    assert.equal(t.tracker.routeStride,null);
  }
});

test('a verified corrected stride turns only the camera when parallel legs make the marker ambiguous', () => {
  const shape = [[0], [20.3], [20.3,30], [11,30], [11,9]];
  const coordinates = line(shape);
  const areas = [[-10,26], [26,100]].map(([lo,hi],i) => ({
    type:'Polygon', areaId:i+1,
    coordinates:[line([[-10,lo], [-10,hi], [100,hi], [100,lo], [-10,lo]])]
  }));
  const access = point(20.3,26);
  const gate = { ...missedDoors[0], routeM:46.3/80.6, coord:{lon:access.lng,lat:access.lat}, point:[access.lng,access.lat] };
  const t = walk(v19, shape, route, normalizeWalkableAreas({floor:0,areas,doors:[gate]}), [gate]);
  const tracker = t.tracker;
  const frame = liveHeading => resolveNavigationFrame({
    step:route[0], routeCoordinates:coordinates, isRoutingActive:true, walking:true,
    sessionFloor:0, liveRouteM:tracker.routeM, display:tracker.display, liveHeading
  });
  for (let i=1;i<=29;i++) t.step(i*.7,0,0);
  for (let i=1;i<=5;i++) {
    const result = t.step(20.3+Math.min(i*.1,.434), .7*i, 90);
    close(tracker.along,20.3+.7*i);
    assert.equal(tracker.display.reason,'ambiguous');
    assert.equal(tracker.display.matched,false);
    assert.equal(tracker.validStride,false);
    assert.ok(tracker.geometryCorrection.correction > .09);
    assert.equal(tracker.passedDoors,0);
    assert.equal(result.drReroute,undefined);
    assert.equal(result.rerouteFix,undefined);
    assert.equal(result.arrived,false);
    close(tracker.display.heading,0);
    close(frame(90).mapHeading,i<3 ? 0 : 90);
    close(frame(90).markerHeading,90);
  }
  t.wait(600);
  close(frame(160).mapHeading,90);
  close(frame(160).markerGuideHeading,0);
  close(frame(160).markerHeading,160);
  for (const [offset, heading] of [[.62,68],[.434,112],[.62,68],[.434,112]]) {
    const east = (tracker.along-20.3)+.7;
    t.step(20.3+offset,east,heading);
    close(frame(heading).mapHeading,90);
  }
  // An actually detached display may hold the last camera heading.
  for (let i=0;i<4;i++) t.gps(40,8,2);
  assert.equal(tracker.display.matched,false);
  assert.notEqual(tracker.display.reason,'ambiguous');
  close(frame(0).mapHeading,90);
});

test('after a long bent walk two nearby granted openings accept the raw stride despite accumulated uncertainty', () => {
  const eastM = 9.8;
  const seams = [309.42,311.56];
  const shape = [[0],[140],[140,eastM],[355,eastM]];
  const gates = seams.map((n,i)=>{
    const anchor = point(n+.000041,eastM);
    return {...missedDoors[i],routeM:(n+eastM)/(355+eastM),
      coord:{lon:anchor.lng,lat:anchor.lat},point:[anchor.lng,anchor.lat],offline:true,bidirectional:false};
  });
  const areas = [
    {type:'Polygon',areaId:1,coordinates:[line([
      [-5,-5],[-5,15],[290,15],[290,eastM+1.298],[seams[0],eastM+1.298],
      [seams[0],eastM-1.298],[290,eastM-1.298],[290,-5],[-5,-5]
    ])]},
    ...[[seams[0],seams[1],1.298],[seams[1],358,1.575]].map(([lo,hi,width],i)=>({
      type:'Polygon',areaId:i+2,
      coordinates:[line([[lo,eastM-width],[lo,eastM+width],[hi,eastM+width],[hi,eastM-width],[lo,eastM-width]])]
    }))
  ];
  for (const allowSecond of [true,false]) {
    const snapshot = normalizeWalkableAreas({floor:0,areas,doors:allowSecond ? gates : gates.slice(0,1)});
    const t = walk(v19,shape,route,snapshot,gates);
    for (let i=1;i<=200;i++) t.step(.7*i,0);
    for (let i=1;i<=14;i++) t.step(140,.7*i,90);
    for (let i=1;i<=251;i++) {
      const n = 140 + .7*i;
      const offset = Math.min(1.024,Math.max(0,(n-296)*.09));
      const result = t.step(n,eastM+offset,0);
      assert.equal(result.arrived,false);
      assert.equal(result.drReroute,undefined);
      if (i === 243 || (allowSecond && i === 246)) {
        assert.ok(t.tracker.geometrySample?.accuracy > v19.warning_uncertainty_m);
        close(east(t.tracker.geometrySample),eastM+offset,.01);
      }
    }
    assert.equal(t.tracker.passedDoors,allowSecond ? 2 : 1);
    if (allowSecond) close(t.tracker.along,325.5,.1);
    else assert.ok(t.tracker.along<=seams[1]+eastM+.01);
  }
});

test('adjacent authorized openings keep guide motion independent of an off-axis legal stride and a wall slide', () => {
  const center = 9.8;
  const seams = [309.42,311.56];
  const shape = [[0],[140],[140,center],[355,center]];
  const gates = seams.map((n,i)=>{
    const anchor = point(n+.000041,center);
    return {...missedDoors[i],routeM:(n+center)/(355+center),
      coord:{lon:anchor.lng,lat:anchor.lat},point:[anchor.lng,anchor.lat],offline:true,bidirectional:false};
  });
  const surround = [
    {type:'Polygon',areaId:1,coordinates:[line([
      [-5,-5],[-5,15],[290,15],[290,center+1.298],[seams[0],center+1.298],
      [seams[0],center-1.298],[290,center-1.298],[290,-5],[-5,-5]
    ])]},
    ...[[seams[0],seams[1]],[seams[1],358]].map(([a,b],i)=>({
      type:'Polygon',areaId:i+2,
      coordinates:[line([[a,center-1.298],[a,center+1.298],[b,center+1.298],[b,center-1.298],[a,center-1.298]])]
    }))
  ];
  const hole = (a,b,l,r) => line([[a,center+l],[b,center+l],[b,center+r],[a,center+r],[a,center+l]]);
  surround[1].coordinates.push(hole(310.74,310.86,.35,.65),hole(311.16,311.44,.9,1.19));
  for (const mode of ['open','lease','revoked','reversed','expired','wrong floor']) {
    const live = (doors=snapshotGrants) => normalizeWalkableAreas({floor:0,areas:surround,doors});
    const snapshotGrants = mode === 'reversed' ? [gates[0],{...gates[1],fromAreaId:3,toAreaId:2}] : gates;
    const allowed = ['open','lease'].includes(mode);
    const start = mode==='lease' ? withDoorGrants(live(),0,snapshotGrants,true) : live();
    const t = walk(v19,shape,route,start,gates);
    for(let i=1;i<=200;i++) t.step(.7*i,0);
    for(let i=1;i<=14;i++) t.step(140,.7*i,90);
    for(let i=1;i<=299;i++){
      const n = 140 + .7*i;
      const offset = Math.min(1.024,Math.max(0,(n-296)*.09));
      if (i===244 && mode==='revoked') t.setAreas(live(gates.slice(0,1)));
      if (i===244 && mode==='expired') t.setAreas(localWalkableGeometry(live([]),0));
      if (i===244 && mode==='wrong floor') t.setAreas(withDoorGrants(live(),1,gates));
      const before = t.tracker.along;
      const result = t.step(n,center+offset,0);
      assert.equal(result.arrived,false);
      assert.equal(result.drReroute,undefined);
      if (allowed && i > 246) {
        assert.ok(t.tracker.along > before + .6, `${mode} stopped on step ${i}`);
        assert.ok(t.tracker.along - before <= .7 + STRIDE_MARGIN_M);
        assert.equal(t.tracker.reviewDeparture,false);
      }
      if (i===243) assert.equal(t.tracker.passedDoors,1);
      if (allowed && (i===244 || i===245)) {
        assert.ok(t.tracker.along>before+.6);
        assert.ok(t.tracker.along-before<=.7+STRIDE_MARGIN_M);
        assert.equal(t.tracker.passedDoors,1);
      }
    }
    assert.equal(t.tracker.passedDoors,allowed ? 2 : 1,mode);
    if (allowed) assert.ok(t.tracker.along>358,mode);
    else assert.ok(t.tracker.along<=seams[1]+center+.001);
  }
});

test('only a unique moving turn corrects a 5.5 m display offset without changing the sensor or granting a door', () => {
  const turn = 17.5, drift = 5.5;
  const outer = line([[-3,-2],[-3,6.7],[turn-1,6.7],[turn-1,39],[turn+3,39],[turn+3,-2],[-3,-2]]);
  const hole = line([[turn-.6,drift+.55],[turn+.6,drift+.55],
    [turn+.6,drift+4.2],[turn-.6,drift+4.2],[turn-.6,drift+.55]]);
  const leg = normalizeWalkableAreas({floor:0,doors:[],areas:[{type:'Polygon',areaId:1,coordinates:[outer,hole]}]});
  for (const mode of ['unique','parallel','stationary']) {
    const shape = mode==='parallel'
      ? [[0],[turn],[turn,22],[0,22],[0,2],[turn+1,2],[turn+1,39]]
      : [[0],[turn],[turn,35]];
    const t = walk(v19,shape,route,leg,[]);
    for (let i=1;i<=25;i++) {
      const offset = Math.min(drift,(i-1)*.25);
      t.step(i*.7,offset,0);
    }
    for (let i=1;i<=3;i++) {
      const result = t.step(turn,mode==='stationary' ? drift : drift+i*.7,90);
      assert.equal(result.drReroute,undefined);
      assert.equal(result.arrived,false);
      assert.equal(t.tracker.passedDoors,0);
      if (mode!=='unique') {
        assert.equal(t.tracker.routeSequence?.landmark,undefined);
      } else if (i===3) {
        assert.ok(t.tracker.routeSequence?.landmark);
        assert.equal(result.preserveDr,true);
        assert.equal(t.tracker.validStride,false);
        close(t.tracker.along,turn+2.1,.05);
        close(east(t.tracker.display.geo),2.1,.05);
        close(east(t.tracker.routeSequence.point)-east(t.tracker.display.geo),drift,.05);
      }
    }
  }
});

test('a post-turn gate continuation spends one stride with its current ordered grant only', () => {
  const coordinates = line([[0],[100]]);
  const gate = {type:'stepPassDoor',segmentId:1,floor:0,doorId:40,accessId:70,fromAreaId:1,toAreaId:2,
    routeM:.1,coord:{lon:lng,lat:point(10).lat}};
  const boxes = [[-5,10],[10,120]].map(([start,end],i)=>({
    type:'Polygon',areaId:i+1,coordinates:[line([[start,-5],[start,5],[end,5],[end,-5],[start,-5]])]
  }));
  const snapshot = normalizeWalkableAreas({floor:0,areas:boxes,doors:[{...gate,point:line([[10]])[0]}]});
  const stop = 9.999;
  const key = JSON.stringify([1,0,40,70,1,2,.1,lng,point(10).lat]);
  const sample = (n, timestamp) => ({...point(n,3),timestamp,heading:0,accuracy:30,trusted:true,floor:0});
  const acceptedAt = 101000;
  for (const mode of ['live','revoked','replaced','wrong-floor','immature']) {
    setNavigationPolicy(v19);
    const t = new NavigationProgressTracker();
    const ground = mode==='revoked' ? withDoorGrants(snapshot,0,[])
      : mode==='replaced' ? withDoorGrants(snapshot,0,[{...gate,point:line([[10]])[0]}]) : snapshot;
    const points = [7.4,8.1,8.8,9.5,10.2].map((n,i)=>sample(n,acceptedAt+i*600));
    const raw = mode==='wrong-floor' ? {...points[4],floor:1} : points[4];
    Object.assign(t,{context:'leg',observationFloor:0,observationNow:raw.timestamp,
      along:stop,routeM:stop/100,pendingDoor:gate,liveDoor:mode!=='revoked',routeDoors:[gate],displayBoundaries:[],
      routeSequence:{point:points[3],distance:2.1,steps:points.slice(1,mode==='immature'?3:4)
        .map((p,i)=>({from:points[i],point:p,length:.7,direction:0})),
      landmark:{along:12,end:30,gate:{key,from:stop,areas:snapshot,timestamp:acceptedAt}}}});
    const input = {coordinates,steps:route,currentStep:0,walkableAreas:ground,floor:0,mode:'walk',
      gpsWalk:{dr:raw,distance:2.8}};
    const output = t.alignRouteSequence(input,{arrived:false},stop,points[3].timestamp,raw.timestamp,true,false,100,0);
    assert.equal(t.passedDoors,mode==='live'?1:0,mode);
    if (mode==='live') {
      assert.ok(t.along > 10 && t.along-stop <= .7+STRIDE_MARGIN_M);
      assert.ok(output);
    } else assert.equal(output,null,mode);
  }
});

test('a legacy walking update holds safely when a fresh step lacks a DR point', () => {
  assert.ok(setNavigationPolicy(v19));
  const tracker = new NavigationProgressTracker();
  const now = 100000;
  const anchor = {...point(0),accuracy:3,timestamp:now};
  const input = {coordinates:line([[0],[100]]),steps:route,currentStep:0,
    context:'legacy-no-geometry',mode:'walking',floor:0};
  tracker.update({...input,now,gpsWalk:{anchor,trustedAnchor:anchor,distance:0}});
  const later = now+20000;
  const result = tracker.update({...input,now:later,
    gpsWalk:{anchor,trustedAnchor:anchor,distance:.7,stepTimestamp:later}});
  assert.equal(result.nextStep,0);
  assert.equal(result.arrived,false);
  assert.equal(result.drReroute,undefined);
  assert.equal(tracker.along,0);
  assert.equal(tracker.passedDoors,0);
});

test('a measured ordered opening advances the guide in the same update as the door', () => {
  const seam = 10.15;
  const shape = [[0,.24],[40,.24]];
  const gate = {type:'stepPassDoor',segmentId:1,floor:0,doorId:40,accessId:70,fromAreaId:1,toAreaId:2,
    routeM:seam/40,coord:{lon:lng,lat:point(seam).lat}};
  const rooms = [[-3,seam],[seam,45]].map(([lo,hi],i)=>({type:'Polygon',areaId:i+1,
    coordinates:[line([[lo,-3],[lo,3],[hi,3],[hi,-3],[lo,-3]])]}));
  const grant = {...gate,point:line([[seam,0]])[0],
    opening:{accessId:70,provenance:'measured_verified',endpoints:line([[seam,-.13],[seam,.13]])}};
  for (const mode of ['open','revoked','reverse','wrong-floor','outside-opening','separate-hole','adjacent-gates']) {
    const grants = mode==='revoked' ? [] : mode==='reverse' ? [{...grant,fromAreaId:2,toAreaId:1}] : [grant];
    const hole = line([[10.24,.19],[10.24,.29],[10.34,.29],[10.34,.19],[10.24,.19]]);
    const second = {...gate,accessId:71,doorId:41,fromAreaId:2,toAreaId:3,
      routeM:10.38/40,coord:{lon:lng,lat:point(10.65).lat}};
    const testRooms = mode==='separate-hole'
      ? [rooms[0],{...rooms[1],coordinates:[...rooms[1].coordinates,hole]}]
      : mode==='adjacent-gates' ? [rooms[0],...[[seam,10.65],[10.65,45]].map(([lo,hi],i)=>({
        type:'Polygon',areaId:i+2,coordinates:[line([[lo,-3],[lo,3],[hi,3],[hi,-3],[lo,-3]])]
      }))] : rooms;
    if (mode==='adjacent-gates') grants.push({...second,point:line([[10.65,0]])[0]});
    const ground = normalizeWalkableAreas({floor:mode==='wrong-floor'?1:0,areas:testRooms,doors:grants});
    const t = walk(v19,shape,route,ground,mode==='adjacent-gates'?[gate,second]:[gate]);
    const offset = mode==='outside-opening' ? .24 : 0;
    for (let i=1;i<=14;i++) t.step(i*.7,offset);
    const prior = t.tracker.along;
    const result = t.step(10.5,offset);
    assert.equal(t.tracker.passedDoors,['open','separate-hole','adjacent-gates'].includes(mode)?1:0,mode);
    assert.equal(result.drReroute,undefined,mode);
    assert.equal(result.arrived,false,mode);
    if (mode==='open') {
      assert.ok(t.tracker.along > seam && t.tracker.along-prior <= .7+STRIDE_MARGIN_M,mode);
      assert.ok(north(t.tracker.display.geo)>seam,mode);
      t.wait(0);
      assert.equal(t.tracker.passedDoors,1);
    } else if (mode==='separate-hole' || mode==='adjacent-gates') {
      assert.ok(t.tracker.along < (mode==='separate-hole'?10.24:10.38),mode);
      const stopped = t.tracker.along;
      t.wait(0);
      assert.equal(t.tracker.passedDoors,1,mode);
      assert.equal(t.tracker.along,stopped,mode);
    } else assert.ok(t.tracker.along<seam,mode);
  }
});

test('guarded post-turn continuation requires fresh raw corroboration and the same live opening', () => {
  const seam = 10.1;
  const gate = {type:'stepPassDoor',segmentId:1,floor:0,doorId:40,accessId:70,fromAreaId:1,toAreaId:2,
    routeM:seam/40,coord:{lon:lng,lat:point(seam).lat}};
  const rooms = [[-3,seam],[seam,45]].map(([lo,hi],i)=>({type:'Polygon',areaId:i+1,
    coordinates:[line([[lo,-3],[lo,3],[hi,3],[hi,-3],[lo,-3]])]}));
  const grant = {...gate,point:line([[seam]])[0]};
  const snapshot = normalizeWalkableAreas({floor:0,areas:rooms,doors:[grant]});
  const key = JSON.stringify([1,0,40,70,1,2,gate.routeM,lng,point(seam).lat]);
  for (const mode of ['verified','translation-only','new-snapshot','stale','different-course']) {
    const t = walk(v19,[[0],[40]],route,snapshot,[gate]);
    for(let i=1;i<=14;i++) t.step(i*.7);
    const raw = {...point(10.5,.48),timestamp:108400,heading:0,accuracy:13,trusted:true};
    Object.assign(t.tracker,{unmatchedDr:raw,turnDoorGuard:key,stall:{turnDoor:true,
      turnEntry:mode==='translation-only'?null:{areas:mode==='new-snapshot'?withDoorGrants(snapshot,0,[grant]):snapshot,point:raw}}});
    const result = t.step(11.2,.48,mode==='different-course'?90:0,null,mode==='stale'?6000:600);
    assert.equal(t.tracker.passedDoors,mode==='verified'?1:0,mode);
    assert.equal(result.drReroute,undefined,mode);
    assert.equal(result.arrived,false,mode);
    if (mode==='verified') {
      assert.ok(t.tracker.along > seam && t.tracker.along-9.8 <= .7+STRIDE_MARGIN_M);
      assert.equal(result.preserveDr,true);
      t.wait(0);
      assert.equal(t.tracker.passedDoors,1);
    }
  }
});
