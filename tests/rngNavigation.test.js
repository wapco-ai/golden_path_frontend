import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRouteMSegments, getLineDistanceMeters, haversineMeters, sliceLineByFraction } from '../src/utils/routeSegments.js';
import {
  getStepStartRouteM, getNavigationProgress, getStepPreview,
  nextDemoStep, resolveNavigationFrame
} from '../src/utils/rngNavigation.js';
import { startGuidanceImagePolling, guidanceTurn } from '../src/services/guidanceImagePolling.js';
import { fetchLandmarkViewImage, NAVIGATION_IMAGE_OPTIONS } from '../src/services/landmarkViewImageService.js';

const route = [[59.61, 36.28], [59.611, 36.28], [59.611, 36.282]];
const steps = buildRouteMSegments([
  { routeM: 0, type: 'stepStart' },
  { routeM: 0.3, type: 'stepPassDoor' },
  { routeM: 1, type: 'stepArrive' }
], route);
const pointAt = (m) => {
  const [lng, lat] = sliceLineByFraction(route, m, m)[0];
  return { lat, lng };
};
const frame = (extra = {}) => resolveNavigationFrame({
  step: steps[0], stepIndex: 0, routeCoordinates: route,
  userLocation: [10, 20], userHeading: 180, sessionFloor: 0, ...extra
});

test('segment fromM wins over endpoint routeM and no null-to-zero coercion', () => {
  assert.equal(getStepStartRouteM({ fromM: 0.3, routeM: 1 }, route), 0.3);
  assert.equal(getStepStartRouteM({ fromM: '0.3' }, route), 0.3);
  assert.equal(getStepStartRouteM({ fromM: null, routeM: null }, route), null);
  assert.equal(getStepStartRouteM({ fromM: 0 }, route), 0);
});

test('both expanded and collapsed panel previews use the selected step', () => {
  for (const stepIndex of [0, 1]) {
    const a = frame({ step: steps[stepIndex], stepIndex, isInfoModalOpen: true });
    const b = frame({ step: steps[stepIndex], stepIndex, isInfoModalOpen: false });
    assert.deepEqual(a, b);
    assert.deepEqual(a.geo, getStepPreview(steps[stepIndex], route, stepIndex).geo);
    assert.equal(a.mode, 'preview');
    assert.notEqual(a.heading, 180);
  }
});

test('real movement uses changing DR position, not fixed step origin', () => {
  const first = frame({ isRoutingActive: true, isDrActive: true, drPosition: pointAt(0.1) });
  const second = frame({ isRoutingActive: true, isDrActive: true, drPosition: pointAt(0.2) });
  assert.deepEqual(second.geo, pointAt(0.2));
  assert.notDeepEqual(first.geo, second.geo);
  assert.equal(first.heading, second.heading);
  assert.equal(second.mode, 'live');
});

test('guidance follows the current leg through a bend within one walking step', () => {
  const step = { fromM: 0, toM: 1, coordinates: route };
  const live = (m) => frame({ step, isRoutingActive: true, isDrActive: true,
    drPosition: pointAt(m), liveRouteM: m, liveHeading: 180 });
  assert.ok(Math.abs(live(0.1).heading - 90) < 1);
  assert.equal(live(0.1).heading, live(0.2).heading);
  const afterTurn = live(0.8);
  assert.equal(afterTurn.heading, 0);
  assert.equal(afterTurn.mapHeading, 180);
});

test('live GPS is used when a valid DR position is unavailable', () => {
  const f = frame({ isRoutingActive: true, isDrActive: true, drPosition: null });
  assert.deepEqual(f.geo, { lat: 10, lng: 20 });
});

test('demo isolates the selected frame from GPS and active DR', () => {
  const extra = { isDemoMode: true, isRoutingActive: true, isDrActive: true, drPosition: pointAt(0.9) };
  const result = frame(extra);
  assert.deepEqual(result.geo, getStepPreview(steps[0], route, 0).geo);
  assert.equal(result.mode, 'demo');
});

test('demo can advance to last step, wrap, and preview a single step', () => {
  assert.equal(nextDemoStep(0, 2), 1);
  assert.equal(nextDemoStep(1, 2), 0);
  assert.equal(nextDemoStep(0, 1), 0);
  assert.equal(nextDemoStep(0, 0), 0);
});

test('unequal two-step route advances at 30%, not the route endpoint', () => {
  assert.equal(steps.length, 2);
  assert.equal(getNavigationProgress(pointAt(0.1), steps, 0, route).nextStep, 0);
  assert.equal(getNavigationProgress(pointAt(0.35), steps, 0, route).nextStep, 1);
});

test('a point far away from the route cannot advance the step', () => {
  assert.equal(getNavigationProgress({ lat: 37, lng: 60 }, steps, 0, route).nextStep, 0);
});

test('the final segment remains active until arrival at the endpoint', () => {
  assert.equal(getNavigationProgress(pointAt(0.8), steps, 1, route).arrived, false);
  assert.equal(getNavigationProgress(pointAt(1), steps, 1, route).arrived, true);
  const result = frame({ step: steps[1], stepIndex: 1, hasArrived: true });
  assert.deepEqual(result.geo, pointAt(1));
  assert.equal(result.routeM, 1);
});

test('floor is preserved including floor zero and negative floors', () => {
  assert.equal(frame({ step: { ...steps[0], floor: -1 } }).floor, -1);
  assert.equal(frame({ step: { ...steps[0], floor: 0 }, sessionFloor: -1 }).floor, 0);
  assert.equal(frame({ step: { ...steps[0], floor: null }, sessionFloor: -1 }).floor, -1);
});

test('navigation calculations do not modify the route or its geometry', () => {
  const before = JSON.stringify({ route, steps });
  frame({ step: steps[1], stepIndex: 1 });
  getNavigationProgress(pointAt(0.4), steps, 0, route);
  assert.equal(JSON.stringify({ route, steps }), before);
});

test('degenerate step heading is not fabricated as north', () => {
  const step = { coordinates: [[59, 36], [59, 36]] };
  assert.equal(getStepPreview(step, route).heading, null);
});

test('endpoint instruction uses its event position and local outgoing tangent', () => {
  const curved = [[59.61, 36.28], [59.611, 36.28], [59.611, 36.28], [59.611, 36.282]];
  const boundary = 0.1;
  const step = { fromM: 0, toM: boundary, previewAt: 'end' };
  const result = getStepPreview(step, curved);
  const expected = sliceLineByFraction(curved, boundary, boundary)[0];
  assert.deepEqual(result.geo, { lng: expected[0], lat: expected[1] });
  assert.equal(result.routeM, boundary);
  assert.ok(Math.abs(result.heading - 90) < 1);
  const bendM = haversineMeters(curved[0], curved[1]) / getLineDistanceMeters(curved);
  const bend = getStepPreview({ fromM: 0, toM: bendM, previewAt: 'end' }, curved);
  assert.ok(bend.heading < 1 || bend.heading > 359);
  const last = getStepPreview({ fromM: boundary, toM: 1, previewAt: 'end' }, curved);
  assert.deepEqual(last.geo, { lng: 59.611, lat: 36.282 });
  assert.ok(last.heading < 1 || last.heading > 359);
});

test('endpoint previews do not move live progress or react to sensor headings', () => {
  const step = { ...steps[0], previewAt: 'end' };
  const preview = frame({ step, userHeading: 120 });
  assert.equal(preview.routeM, step.toM);
  const live = frame({ step, isRoutingActive: true, isDrActive: true, drPosition: pointAt(0.1) });
  assert.ok(Math.abs(live.routeM - 0.1) < 0.001);
  const transfer = { type: 'stepChangeFloor', coordinates: [[59.61, 36.28], [59.61, 36.28]] };
  assert.equal(frame({ step: transfer, userHeading: 123 }).heading, null);
});

test('same-floor stair previews and guidance use the entrance while live navigation follows the full segment', () => {
  const stair = { type: 'stepUseStairs', routeM: 0.2, endRouteM: 0.5, floor: -1 };
  const [segment, arrival] = buildRouteMSegments([
    { type: 'stepStart', routeM: 0 },
    stair,
    { type: 'stepArriveDestination', routeM: 1 }
  ], route);
  const step = { ...segment, routeStep: segment.step, previewAt: 'end' };

  const preview = frame({ step });
  assert.deepEqual(preview.geo, pointAt(stair.routeM));
  assert.equal(preview.routeM, stair.routeM);
  assert.equal(preview.floor, -1);
  assert.ok(Math.abs(preview.heading - 90) < 1);
  assert.deepEqual(frame({ step, isRoutingActive: true, isDemoMode: true }).geo, preview.geo);
  assert.deepEqual(getStepPreview(step, route).coordinates.at(-1),
    sliceLineByFraction(route, stair.endRouteM, stair.endRouteM)[0]);

  const livePosition = pointAt(0.4);
  const live = frame({ step, isRoutingActive: true, isDrActive: true, drPosition: livePosition });
  assert.deepEqual(live.geo, livePosition);
  assert.ok(Math.abs(live.routeM - 0.4) < 0.001);
  assert.equal(getNavigationProgress(livePosition, [step, arrival], 0, route).nextStep, 0);
  assert.equal(getNavigationProgress(pointAt(stair.endRouteM), [step, arrival], 0, route).nextStep, 1);
});

const input = { geo: { lat: 36.28, lng: 59.61 }, heading: 90, floor: 0, source: 'guidance_points' };

test('image service requests guidance-only and normalizes the image URL', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(new URL(url).searchParams.get('source'), 'guidance_points');
    return { ok: true, json: async () => ({ source: 'guidance_points', image: { url: '/storage/a.jpg' } }) };
  });
  const data = await fetchLandmarkViewImage(input);
  assert.equal(data.image.url, 'http://localhost:8080/storage/a.jpg');
});

test('a source-unaware old backend cannot silently display a POI image', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ poi_id: 22, image: { url: '/poi.jpg' } }) }));
  await assert.rejects(fetchLandmarkViewImage(input), /Update the backend first/);
});

test('guidance NO_MATCH is valid and auto consumers keep their existing behavior', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => ({
    ok: true,
    json: async () => new URL(url).searchParams.has('source')
      ? { source: 'guidance_points', status: 'NO_MATCH', image: null }
      : { poi_id: 22, image: { url: '/poi.jpg' } }
  }));
  assert.equal((await fetchLandmarkViewImage(input)).image, null);
  assert.equal((await fetchLandmarkViewImage({ ...input, source: 'auto' })).poi_id, 22);
});

const flush = async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); };
const fakeClock = () => {
  let id = 0;
  const timers = new Map();
  return {
    timers,
    schedule: (callback, ms) => { timers.set(++id, { callback, ms }); return id; },
    cancel: (key) => timers.delete(key),
    fire: (ms) => {
      const [key, task] = [...timers.entries()].find(([, value]) => value.ms === ms);
      timers.delete(key); task.callback();
    }
  };
};

test('polling reads latest location without overlaps or sensor-triggered aborts', async () => {
  const clock = fakeClock();
  const calls = [];
  const results = [];
  let current = input;
  let resolve;
  const stop = startGuidanceImagePolling({
    ...clock, readRequest: () => current,
    fetchImage: (request) => { calls.push(request); return new Promise((done) => { resolve = done; }); },
    onResult: (data) => results.push(data), onError: assert.fail, onLoading: () => {},
  });
  current = { ...input, geo: { lat: 36.281, lng: 59.612 } };
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  resolve({ source: 'guidance_points', image: null }); await flush();
  clock.fire(1500);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].geo, current.geo);
  stop();
  assert.equal(calls[1].signal.aborted, true);
  resolve({ image: 'stale response' }); await flush();
  assert.equal(results.length, 1);
  assert.equal(clock.timers.size, 0);
});

test('live guidance revalidates the last image, clears on NO_MATCH and ignores small turns across north', async t => {
  assert.equal(guidanceTurn(359, 1), false);
  assert.equal(guidanceTurn(1, 346), true);
  assert.equal(guidanceTurn(null, 0), true);
  const clock = fakeClock();
  const ids = [];
  t.mock.method(globalThis, 'fetch', async url => {
    ids.push(new URL(url).searchParams.get('previous_image_id'));
    return { ok: true, json: async () => ({
      source: 'guidance_points', status: ids.length === 1 ? 'OK' : 'NO_MATCH',
      image: ids.length === 1 ? { id: 1443, url: '/storage/1443.jpg' } : null
    }) };
  });
  const stop = startGuidanceImagePolling({
    ...clock, readRequest: () => input, fetchImage: fetchLandmarkViewImage,
    onResult: () => {}, onError: assert.fail, onLoading: () => {}
  });
  await flush();
  clock.fire(1500); await flush();
  clock.fire(1500); await flush();
  stop();
  await fetchLandmarkViewImage({ ...input, source: 'auto', previousImageId: 1443 });
  assert.deepEqual(ids, [null, '1443', null, null]);
});

test('request failure clears through onError and polling can recover', async () => {
  const clock = fakeClock();
  const errors = [];
  let attempts = 0;
  const results = [];
  const stop = startGuidanceImagePolling({
    ...clock, readRequest: () => input,
    fetchImage: async () => { if (++attempts === 1) throw new Error('offline'); return { image: null }; },
    onError: (error) => errors.push(error.message), onResult: (data) => results.push(data), onLoading: () => {},
  });
  await flush(); assert.deepEqual(errors, ['offline']);
  clock.fire(1500); await flush();
  assert.equal(results.length, 1);
  stop();
});

test('a preview request settles without scheduling another lookup', async () => {
  const clock = fakeClock();
  const results = [];
  const stop = startGuidanceImagePolling({
    ...clock, repeat: false, readRequest: () => input,
    fetchImage: async () => ({ status: 'NO_MATCH', image: null }),
    onResult: (data) => results.push(data), onError: assert.fail, onLoading: () => {},
  });
  await flush();
  assert.deepEqual(results, [{ status: 'NO_MATCH', image: null }]);
  assert.equal(clock.timers.size, 0);
  stop();
});

// Read the actual RNG call site: service defaults alone did not catch the
// page's explicit 45-degree override. No database or live network is used.
const rngImageOptions = () => {
  const source = readFileSync(new URL('../src/pages/Routing.jsx', import.meta.url), 'utf8');
  const call = source.match(/useGuidanceImage\(\{([\s\S]*?)\}, guidanceContextKey, /);
  assert.ok(call, 'The RNG image request must be wired to the shared navigation frame');
  assert.match(call[1], /geo: navigationFrame\.geo/);
  assert.match(call[1], /heading: effectiveHeading/);
  assert.match(call[1], /floor: navigationFrame\.floor/);
  assert.match(call[1], /\.\.\.NAVIGATION_IMAGE_OPTIONS/);
  return NAVIGATION_IMAGE_OPTIONS;
};

test('RNG uses a 60-degree request FOV for the reported diagonal-heading case', () => {
  const options = rngImageOptions();
  assert.deepEqual(options, { fov: 60 });
  const imageFov = 60;
  const difference = Math.abs(90 - 62.318348205083794);
  assert.ok(difference > Math.min(imageFov, 45) / 2);
  assert.ok(difference <= Math.min(imageFov, options.fov) / 2);
});

test('RNG FOV reaches the image request without changing position, heading or source', async (t) => {
  const heading = 62.318348205083794;
  const options = rngImageOptions();
  t.mock.method(globalThis, 'fetch', async (url) => {
    const params = new URL(url).searchParams;
    assert.equal(params.get('fov'), '60');
    assert.equal(params.has('max_distance'), false);
    assert.equal(params.get('scope_geo[lat]'), '36.2');
    assert.equal(params.get('source'), 'guidance_points');
    assert.equal(Number(params.get('heading')), heading);
    assert.equal(Number(params.get('geo[lat]')), input.geo.lat);
    assert.equal(Number(params.get('geo[lng]')), input.geo.lng);
    assert.equal(params.get('floor'), '0');
    return { ok: true, json: async () => ({
      status: 'OK', source: 'guidance_points',
      image: { id: 31, url: '/storage/test-guidance.jpg' }
    }) };
  });
  const result = await fetchLandmarkViewImage({ ...input, ...options, heading, scopeGeo: { lat: 36.2, lng: 59.6 } });
  assert.equal(result.image.id, 31);
  assert.equal(result.status, 'OK');
});

test('only an active matched walk can overlay the measured point, including after a floor transfer', () => {
  const geo = pointAt(.32);
  const marker = pointAt(.3);
  const live = { step: { ...steps[0], floor: 1 }, sessionFloor: 1, walking: true,
    isRoutingActive: true, gpsTimestamp: 10000, now: 10000, userLocation: [geo.lat, geo.lng],
    liveHeading: 123, liveRouteM: .3, display: { geo: marker, matched: true, heading: 90, routeM: .3 } };
  assert.deepEqual(frame(live).geo, geo);
  assert.deepEqual(frame(live).markerGeo, marker);
  assert.equal(frame(live).mapHeading, 90);
  for (const change of [{ isDemoMode: true }, { hasArrived: true }, { sessionFloor: 0 },
    { liveRouteM: .4 }, { walking: false }, { isRoutingActive: false }]) {
    assert.equal(frame({ ...live, ...change }).markerGeo, undefined);
  }
});

test('live guidance uses confirmed progress for area membership independently of camera position', () => {
  const geo = pointAt(0.35);
  const input = { isRoutingActive: true, confirmedRouteM: 0.3, gpsTimestamp: 12345, now: 12345,
    userLocation: [geo.lat, geo.lng] };
  assert.deepEqual(frame(input).scopeGeo, pointAt(0.3));
  assert.deepEqual(frame(input).geo, geo);
  assert.equal(frame({ ...input, isDemoMode: true }).scopeGeo, null);
});
