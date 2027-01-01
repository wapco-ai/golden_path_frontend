import { test, expect } from '@playwright/test';
import { installQrCamera, presentQr, code } from './qrCamera.js';
import geojsonvt from 'geojson-vt';
import vtpbf from 'vt-pbf';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';
import { GPS_OPTIONS } from '../../src/utils/locationQuality.js';

import { OPTION_DEFAULTS, OPTIONS_VERSION } from '../../src/services/navigationOptions.js';

const arrivalMessage = 'شما به مقصد رسیدید.';

async function setup(page, length = 40, observeMap = false, stepTest = false, nearby = null, multifloor = false, gpsOrigin = false, destinationPoiId = null, gpsEnabled = false, entrance = null, visualRoute = null, limits = {}, failFirstAreas = false, navDebug = false, preparation = {}) {
  await page.clock.install();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(({ length, stepTest, nearby, multifloor, gpsOrigin, destinationPoiId, entrance, visualRoute, passages, routeShape }) => {
    const [lat, lng] = entrance?.coordinates ?? [36.287, 59.615];
    const middle = stepTest ? 0.15 : 0.5;
    const coordinates = [[lng, lat], [lng, lat + length * middle / 111195], [lng, lat + length / 111195]];
    const meters = value => value / 111195;
    const lowerLength = 12;
    const lower = [[59.615, 36.287], [59.615, 36.287 + meters(lowerLength)]];
    const escalator = multifloor === 'escalator';
    const exit = escalator ? [59.615, lower[1][1] + meters(8)] : lower[1];
    const upper = [exit, [exit[0], exit[1] + meters(length)]];
    const state = { origin: { name: 'مبدأ', coordinates: [lat, lng], floor: 0,
      ...(gpsOrigin && { source: 'gps', accuracy: 5, timestamp: Date.now() }),
      ...(entrance && { name: entrance.name, source: 'qr' }) },
      destination: { name: 'مقصد', coordinates: [coordinates[2][1], lng], floor: 0, ...(destinationPoiId && { poiId: destinationPoiId }) },
      routeGeo: { type: 'Feature', geometry: { type: 'LineString', coordinates },
        properties: { floor: 0, distanceMeters: length, durationSeconds: length,
          ...(nearby ? { nearbyDestination: { coordinates: [coordinates[2][1], 59.615], floor: 0, label: nearby.label } } : {}) } },
      routeSteps: coordinates.map(([lon, lat], i) => ({ type: i === 0 ? 'stepStart' : i === 2 ? 'stepArriveDestination' : 'stepGoStraight',
        routeM: [0, middle, 1][i], coord: { lon, lat },
        instruction: i === 2 && nearby ? nearby.instruction : `مرحله ${i + 1}` })),
      alternativeRoutes: [], transportMode: 'walk', gender: 'female' };
    if (passages) state.routeGeo.properties.doorPassages = passages;
    if (routeShape) {
      const points = routeShape.map(([north,east])=>[lng + meters(east) / Math.cos(lat * Math.PI / 180),lat + meters(north)]);
      state.routeGeo.geometry.coordinates = points;
      state.destination.coordinates = [...points.at(-1)].reverse();
      state.routeSteps = [state.routeSteps[0], {...state.routeSteps.at(-1),
        coord:{lon:points.at(-1)[0],lat:points.at(-1)[1]}}];
    }
    if (visualRoute) {
      const north = meters(20);
      const east = north / Math.cos(lat * Math.PI / 180);
      const points = [[lng, lat], [lng, lat + north], [lng + east, lat + north], [lng + east, lat + 2 * north]];
      state.routeGeo.geometry.coordinates = points;
      state.destination.coordinates = [...points.at(-1)].reverse();
      state.routeSteps = points.map(([lon, lat], i) => ({
        type: ['stepStart', 'stepTurnRight', 'stepTurnLeft', 'stepArriveDestination'][i],
        coord: { lon, lat }, routeM: i / 3,
        instruction: ['شروع حرکت', visualRoute, 'به چپ بپیچید.', 'پایان مسیر'][i],
      }));
    }
    if (visualRoute === 'bend-after-step') {
      state.routeSteps = [state.routeSteps[0], { type: 'stepGoStraight', coord: { lon: lng, lat: lat + meters(6) },
        routeM: 0.1, instruction: '۶ متر به سمت ورودی حرکت کنید.' }, state.routeSteps.at(-1)];
    }
    if (['gradual', 'close-bends', 'first-bend', 'short-exit', 'long-left', 'long-right'].includes(visualRoute)) {
      const curve = visualRoute === 'long-left' ? [[49, 107], [26, 110]]
        : visualRoute === 'long-right' ? [[0, 107], [90, 110]]
        : visualRoute === 'gradual' ? [[0, 10], [22, 10], [44, 10], [66, 10]]
        : visualRoute === 'short-exit' ? [[0, 9], [24, 0.5], [24, 20.5]]
        : visualRoute === 'first-bend' ? [[0, 9], [24, 21]] : [[0, 10], [90, 1], [0, 25]];
      const points = [[lng, lat]];
      for (const [heading, distance] of curve) {
        const angle = heading * Math.PI / 180;
        const [x, y] = points.at(-1);
        points.push([x + meters(distance * Math.sin(angle)) / Math.cos(y * Math.PI / 180),
          y + meters(distance * Math.cos(angle))]);
      }
      state.routeGeo.geometry.coordinates = points;
      state.destination.coordinates = [...points.at(-1)].reverse();
      state.routeSteps = [state.routeSteps[0], { ...state.routeSteps.at(-1), coord: { lon: points.at(-1)[0], lat: points.at(-1)[1] } }];
    }
    if (visualRoute === 'final-bends') {
      state.routeSteps = [state.routeSteps[0], state.routeSteps.at(-1)];
    }
    if (multifloor) {
      const point = ([lon, lat]) => ({ lon, lat });
      state.routeGeo = { type: 'Feature', geometry: { type: 'MultiLineString', coordinates: [lower, upper] },
        properties: { multifloor: true, floor: 0, distanceMeters: lowerLength + length, durationSeconds: lowerLength + length, segments: [
          { id: 0, kind: 'walk', floor: 0, geometry: { type: 'LineString', coordinates: lower }, duration_s: lowerLength, distance_m: lowerLength },
          { id: 1, kind: escalator ? 'escalator' : 'lift', floor: 0, fromFloor: 0, toFloor: 1,
            fromPoint: lower[1], toPoint: exit, geometry: null, duration_s: 10, distance_m: 0 },
          { id: 2, kind: 'walk', floor: 1, geometry: { type: 'LineString', coordinates: upper }, duration_s: length, distance_m: length }] } };
      state.destination = { ...state.destination, floor: 1, coordinates: [upper[1][1], upper[1][0]] };
      state.routeSteps = [
        { type: 'stepStart', routeM: 0, floor: 0, segmentId: 0, coord: point(lower[0]), instruction: 'مرحله 1' },
        { type: 'stepChangeFloor', floor: 0, fromFloor: 0, toFloor: 1, segmentId: 1,
          coord: point(lower[1]), endCoord: point(upper[0]), coordinates: [lower[1], exit].map(([lng, lat]) => [lat, lng]),
          instruction: 'به طبقه ۱ بروید.' },
        { type: 'stepStart', routeM: 0, floor: 1, segmentId: 2, coord: point(upper[0]), instruction: 'حرکت در طبقهٔ مقصد' },
        { type: 'stepGoStraight', routeM: 0.75, floor: 1, segmentId: 2,
          coord: point([upper[0][0], upper[0][1] + meters(length * 0.75)]), instruction: 'مرحله 3' },
        { type: 'stepArriveDestination', routeM: 1, floor: 1, segmentId: 2, coord: point(upper[1]) }];
    }
    if (entrance) {
      const qr = { qrLat: lat, qrLng: lng, qrId: entrance.id, qrFloor: 0,
        qrCapturedAt: Date.now(), qrVerified: `${lat}|${lng}|${entrance.id}` };
      for (const [key, value] of Object.entries(qr)) sessionStorage.setItem(key, String(value));
    }
    localStorage.setItem('route-storage', JSON.stringify({ state, version: 1 }));
    for (const [key, value] of Object.entries(state)) sessionStorage.setItem(key, JSON.stringify(value));
    sessionStorage.setItem('haramCurrentFloor', '0');
    sessionStorage.setItem('rngQrCorrectionHintSeen', '1');
    window.gpsCalls = 0;
    window.activeGpsWatches = 0;
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition() { window.gpsCalls++; },
      watchPosition(success, error) {
        window.gpsCalls++;
        window.activeGpsWatches++;
        window.onGps = success;
        window.onGpsError = error;
        return 1;
      },
      clearWatch() { window.activeGpsWatches--; window.onGps = null; }
    } });
    window.sendWalkingGps = (meters, accuracy, east = 0) => window.onGps({
      timestamp: Date.now(),
      coords: { latitude: lat + meters / 111195, longitude: lng + east / (111195 * Math.cos(lat * Math.PI / 180)), accuracy }
    });
    window.motionPermissionRequests = 0;
    window.DeviceMotionEvent = class extends Event {
      static requestPermission() {
        window.motionPermissionRequests++;
        return Promise.resolve('granted');
      }
    };
    window.DeviceOrientationEvent = class extends Event {};
    window.motionTime = 1000;
    window.compass = bearing => {
      const heading = new Event('deviceorientationabsolute');
      Object.assign(heading, { alpha: (360 - bearing) % 360, absolute: true });
      window.dispatchEvent(heading);
    };
    window.walkCycle = (withHeading = true, paced = false, idle = false) => {
      if (withHeading) window.compass(0);
      const emitMotion = z => {
        const motion = new Event('devicemotion');
        Object.defineProperty(motion, 'timeStamp', { value: window.motionTime });
        Object.assign(motion, { accelerationIncludingGravity: { x: 0, y: 0, z }, acceleration: null,
          rotationRate: { alpha: 0, beta: 0, gamma: 0 } });
        window.motionTime += 50;
        window.dispatchEvent(motion);
      };
      [9.8, 9.8, 10.5, 12.4, 13, 11, 9.6, 9.2, 9.7, 9.8, 9.8, 9.8].forEach((z, i) => {
        const acceleration = idle ? 9.8 : z;
        if (paced) setTimeout(() => emitMotion(acceleration), i * 50);
        else emitMotion(acceleration);
      });
    };
  }, { length, stepTest, nearby, multifloor, gpsOrigin, destinationPoiId, entrance, visualRoute, passages:preparation.passages, routeShape:preparation.routeShape });
  await page.route('**/api/v1/**', route => route.fulfill({ json: { status: 'NO_MATCH', data: [], features: [] } }));
  // These synthetic routes model an open walkable courtyard. Echo the
  // requested floor/gender/snapshot so the real geometry client is exercised.
  const [lat, lng] = entrance?.coordinates ?? [36.287, 59.615];
  const margin = Math.max(0.005, length / 50000);
  let failedAreas = false;
  await page.route('**/api/v1/routing/walkable-areas?*', async route => {
    if (failFirstAreas && !failedAreas) {
      failedAreas = true;
      return route.abort('failed');
    }
    const { searchParams } = new URL(route.request().url());
    await preparation.onRequest?.(searchParams);
    return route.fulfill({ json: {
      ...preparation.access?.(searchParams),
      floor: Number(searchParams.get('floor')), gender: searchParams.get('gender'),
      snapshot: searchParams.get('snapshot'),
      areas: preparation.areas?.() ?? [{ type: 'Polygon', coordinates: [[
        [lng-margin, lat-margin], [lng+margin, lat-margin],
        [lng+margin, lat+margin], [lng-margin, lat+margin], [lng-margin, lat-margin]
      ]] }]
    } });
  });
  await page.route('**/api/v1/navigation-settings', route => route.fulfill({ json: {
    policy: { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: gpsEnabled, ...limits }, version: 1, walk_speed_mps: 1.2
  } }));
  await page.context().route('**/tiles/**', route => route.fulfill({ status: 204 }));
  await page.route('**/tms/**', route => route.fulfill({ status: 204 }));
  if (observeMap) {
    await page.goto(stepTest ? '/?step-test=1#/' : '/#/');
    await page.evaluate(async () => {
      const source = await (await fetch('/src/components/map/RouteMap.jsx')).text();
      const modulePath = source.match(/["']([^"']*\/maplibre-gl\.js\?[^"']+)["']/)?.[1];
      const { default: maplibre } = await import(modulePath);
      const easeTo = maplibre.Map.prototype.easeTo;
      maplibre.Map.prototype.easeTo = function (...args) {
        window.rngMap = this;
        return easeTo.apply(this, args);
      };
    });
    await page.evaluate(() => { window.location.hash = '#/rng'; });
  } else {
    await page.goto(navDebug ? '/?step-test=1&nav-debug=1#/rng' : stepTest ? '/?step-test=1#/rng' : '/#/rng');
  }
  if (entrance?.freezeClock) {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  }
  if (preparation.previewOnly) return;
  await startPreview(page, gpsEnabled, entrance);
}

async function startPreview(page, gpsEnabled = false, entrance = null) {
  await page.locator('.start-routing-button').click();
  const presence = page.locator('.nav-decision[data-kind="start"] .nav-primary');
  // A silent GPS watch has the full start window before the manual prompt.
  if (gpsEnabled && !entrance && !(await presence.isVisible())) await page.clock.fastForward(5000);
  await expect(presence.or(page.locator('.routing-page[data-navigation-mode="live"]'))).toBeVisible();
  if (await presence.isVisible()) await presence.click();
  await expect(page.getByRole('button', { name: 'توقف موقت', exact: true })).toBeVisible();
}
async function confirmEstimatedArrival(page) {
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  const dialog = page.locator('.nav-decision[data-kind="arrival"]');
  await expect(dialog).toBeVisible();
  await dialog.locator('.nav-primary').click();
}

async function walk(page, count, bearing = 0) {
  for (let i = 0; i < count; i++) {
    await page.clock.fastForward(600);
    await page.evaluate(heading => {
      if (heading !== null) window.compass(heading);
      window.walkCycle(false);
    }, bearing);
    await page.clock.runFor(20);
  }
}

async function mockEngineeringAreas(page, ranges) {
  const area = (from, to, covered) => ({
    type: 'Feature', properties: { is_covered: covered, appearance_class: 'public' },
    geometry: { type: 'Polygon', coordinates: [[
      [59.6149, 36.287 + from / 111195], [59.6151, 36.287 + from / 111195],
      [59.6151, 36.287 + to / 111195], [59.6149, 36.287 + to / 111195],
      [59.6149, 36.287 + from / 111195]
    ]] }
  });
  const tiles = geojsonvt({ type: 'FeatureCollection', features: ranges.map(range => area(...range)) }, { maxZoom: 22 });
  await page.route('**/tiles/public.fn_public_engineering_map_mvt/**', route => {
    const url = new URL(route.request().url());
    const [z, x, y] = url.pathname.slice(0, -4).split('/').slice(-3).map(Number);
    const tile = url.searchParams.get('p_floor') === '0' && tiles.getTile(z, x, y);
    return tile ? route.fulfill({ contentType: 'application/x-protobuf',
      body: Buffer.from(vtpbf.fromGeojsonVt({ engineering_areas: tile }, { version: 2 })) })
      : route.fulfill({ status: 204 });
  });
}

test('live navigation changes map only after crossing a covered area boundary', async ({ page }) => {
  await mockEngineeringAreas(page, [[-10, 5, false], [5, 9, true], [11, 13, true], [13, 30, false]]);
  await page.addInitScript(() => sessionStorage.setItem('selectedMapType', 'simple'));
  await setup(page, 60, true, true, null, false, true, null, true, null, 'final-bends',
    { route_window_m: 6, gps_progress_accuracy_m: 10, reroute_distance_m: 15 });
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 2000)));
  const satellite = 'mbtiles-satellite', engineering = 'engineering-map';
  // Establish a stable GPS track before checking the first doorway.
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.sendWalkingGps(0, 3));
    await page.clock.runFor(1000);
  }
  for (const [meters, style] of [[0, satellite], [5.3, satellite], [8, engineering], [10, engineering],
    [13.3, engineering], [16, satellite]]) {
    await page.clock.runFor(1900);
    await page.evaluate(n => window.sendWalkingGps(n, 3), meters);
    await page.clock.runFor(650);
    await expect.poll(() => page.evaluate(() => {
      const map = window.rngMap;
      const line = map.getSource('remaining-route')?.serialize().data.geometry.coordinates;
      return [map.getStyle()?.name, line && Math.round((line[0][1] - 36.287) * 111195 * 10) / 10];
    }), { message: `walking at ${meters} metres` }).toEqual([style, meters]);
    await expect.poll(() => visibleRouteArrows(page)).toContain('right');
    if (meters === 8) {
      // Reproduce the route source finishing after the turn source on remount.
      await page.evaluate(() => {
        window.rngMap.moveLayer('remaining-route-line');
        window.rngMap.moveLayer('remaining-route-border');
      });
    }
    await page.clock.runFor(250);
    await expect.poll(() => page.evaluate(() => window.rngMap.getStyle().layers
      .map(layer => layer.id).filter(id => id.startsWith('remaining-route-'))))
      .toEqual(['remaining-route-line', 'remaining-route-border', 'remaining-route-turn-outline',
        'remaining-route-turn-head-outline', 'remaining-route-turn-arrow', 'remaining-route-turn-head']);
  }
  expect(await page.evaluate(() => sessionStorage.getItem('selectedMapType'))).toBe('simple');
});

test('an indoor start without GPS uses engineering tiles and keeps them during pause', async ({ page }) => {
  await mockEngineeringAreas(page, [[-15, 20, true]]);
  await setup(page, 40, true);
  const style = () => page.evaluate(() => window.rngMap?.isStyleLoaded() && window.rngMap.getStyle().name);
  await expect.poll(style).toBe('engineering-map');
  await expect.poll(() => page.evaluate(() => window.rngMap.getStyle().sources['engineering-areas']?.tiles[0]))
    .toContain('p_floor=0');
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ادامه مسیر', exact: true })).toBeVisible();
  await page.clock.runFor(500);
  expect(await style()).toBe('engineering-map');
});

test('matched walking marker follows the purple line during motion and a bend, then releases a lateral fix', async ({ page }) => {
  test.setTimeout(120000);
  await setup(page, 60, true, true, null, false, true, null, true, null, 'final-bends',
    { route_window_m: 6, gps_progress_accuracy_m: 10, reroute_distance_m: 15 });
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 2000)));
  const gps = (n, e) => page.evaluate(([n, e]) => window.sendWalkingGps(n, 3, e), [n, e]);
  const offset = () => page.evaluate(() => {
    const map = window.rngMap;
    const start = map.getSource('remaining-route').serialize().data.geometry.coordinates[0];
    const p = map.project(start);
    const canvas = map.getCanvas().getBoundingClientRect();
    const marker = document.querySelector('[data-navigation-marker="active"]').getBoundingClientRect();
    return { px: Math.hypot(marker.x + marker.width / 2 - canvas.x - p.x,
      marker.y + marker.height / 2 - canvas.y - p.y),
      north: (start[1] - 36.287) * 111195,
      east: (start[0] - 59.615) * 111195 * Math.cos(36.287 * Math.PI / 180) };
  });
  const samples = [];
  for (const [n, e] of [[0, 3], [7, 3], [15, 3], [20, 6], [23, 12]]) {
    await page.clock.runFor(1900);
    await gps(n, e);
    for (const ms of [95, 105, 230]) {
      await page.clock.runFor(ms);
      const sample = await offset();
      samples.push(sample.px);
      expect(sample.px, JSON.stringify(sample)).toBeLessThanOrEqual(3);
      expect(Math.min(Math.abs(sample.east), Math.abs(sample.north - 20))).toBeLessThan(.05);
    }
  }
  expect((await offset()).east).toBeCloseTo(12, 1);
  for (const pitch of [0, 60]) {
    await page.locator('.modal-toggle3').click();
    await page.clock.runFor(600);
    await page.evaluate(pitch => window.rngMap.jumpTo({ pitch, bearing: 128 }), pitch);
    await page.clock.runFor(100);
    samples.push((await offset()).px);
  }
  expect(Math.max(...samples)).toBeLessThanOrEqual(3);
  console.log('Marker alignment, frames and maximum CSS pixels', samples.length, Math.max(...samples));
  await page.clock.runFor(2000);
  await gps(27, 12);
  await page.clock.runFor(90);
  const detaching = (await offset()).px;
  await page.clock.runFor(500);
  const midway = (await offset()).px;
  expect(midway).toBeGreaterThan(3);
  await page.clock.runFor(1300);
  const detached = (await offset()).px;
  expect(detaching).toBeLessThan(midway);
  expect(midway).toBeLessThan(detached);
  // The existing recovery policy requires three coherent fixes.
  for (let i = 0; i < 2; i++) {
    await gps(20, 12);
    await page.clock.runFor(600);
    expect((await offset()).px).toBeCloseTo(detached, 0);
  }
  await gps(20, 12);
  await page.clock.runFor(150);
  const returning = (await offset()).px;
  expect(returning).toBeGreaterThan(3);
  expect(returning).toBeLessThan(detached);
  await page.clock.runFor(1800);
  expect((await offset()).px).toBeLessThanOrEqual(3);
});

test('a 5km GPS discrepancy and modest compass drift offer confirmation at the end of a manual walk', async ({ page }) => {
  test.setTimeout(120000);
  await setup(page, 60, false, true, null, false, false, null, true, null, null, {
    warning_uncertainty_m: 100, arrival_radius_m: 5, route_window_m: 6,
    reroute_distance_m: 15, gps_progress_accuracy_m: 10, step_length_m: .7
  });
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  for (let i = 0; i < 17; i++) {
    await page.evaluate(() => window.sendWalkingGps(0, 3, 5000));
    await walk(page, 5, 7);
  }
  await walk(page, 2, 7);
  await confirmEstimatedArrival(page);
});

test('S5: GPS recovers on the active leg after an outage and two bends', async ({ page }) => {
  await setup(page, 60, false, true, null, false, true, null, true, null, 'final-bends');
  const progress = page.getByTestId('step-diagnostic-progress');
  const send = async (north, east) => {
    await page.clock.runFor(1600);
    await page.evaluate(([n,e]) => window.sendWalkingGps(n, 3, e), [north,east]);
    await page.clock.runFor(250);
  };
  for (let i=0;i<3;i++) await send(0,0);
  await expect(progress).toHaveText('0.0');
  await page.clock.fastForward(70000);
  for (let i=0;i<2;i++) {
    await send(30,20);
    await expect(progress).toHaveText('0.0');
  }
  await send(30,20);
  await expect(progress).toHaveText('50.0');
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
});

test('walking through weak and missing GPS keeps the guide moving and confirms GPS recovery and arrival', async ({ page }) => {
  test.setTimeout(90000);
  await setup(page, 46, true, false, null, false, true, null, true);
  // Keep the simulated GPS cadence independent of browser and machine load.
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 5000)));
  const state = page.locator('.routing-page');
  const image = page.locator('.live-landmark-image');
  const meters = () => page.evaluate(() => (window.rngMap.getCenter().lat - 36.287) * 111195);
  const markerOffset = position => page.evaluate(meters => {
    const map = window.rngMap;
    const projected = map.project([59.615, 36.287 + meters / 111195]);
    const canvas = map.getCanvas().getBoundingClientRect();
    const marker = document.querySelector('[data-navigation-marker="active"]').getBoundingClientRect();
    return Math.hypot(marker.x + marker.width / 2 - canvas.x - projected.x,
      marker.y + marker.height / 2 - canvas.y - projected.y);
  }, position);
  const sendGps = async (position, accuracy) => {
    await page.evaluate(([position, accuracy]) => window.sendWalkingGps(position, accuracy), [position, accuracy]);
    await page.clock.runFor(450);
  };
  await page.route('**/api/v1/landmark-view-image?*', route => {
    const lat = Number(new URL(route.request().url()).searchParams.get('geo[lat]'));
    const area = (lat - 36.287) * 111195 > 15 ? 'inner' : 'entry';
    return route.fulfill({ json: { status: 'MATCH', source: 'guidance_points',
      image: { url: `/walking-${area}.png` } } });
  });
  await page.route('**/walking-*.png', route => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6aQAAAAASUVORK5CYII=', 'base64')
  }));
  await sendGps(0, 3);
  await page.clock.runFor(2200);
  await expect(image).toHaveAttribute('src', /walking-entry/);
  for (let sample = 0; sample < 3; sample++) {
    await sendGps(-20000, 3);
    await page.clock.runFor(1500);
    expect(await meters()).toBeCloseTo(0, 1);
  }
  await sendGps(19, 18);
  expect(await meters()).toBeCloseTo(0, 1);
  await page.clock.fastForward(7000);
  expect(await meters()).toBeCloseTo(0, 1);
  await walk(page, 28);
  await page.clock.runFor(2200);
  const estimatedMeters = await meters();
  expect(estimatedMeters).toBeGreaterThan(18);
  expect(estimatedMeters).toBeLessThan(20);
  await expect(image).toHaveAttribute('src', /walking-inner/);
  await page.clock.fastForward(5500);
  await walk(page, 4, null);
  expect(await meters()).toBeCloseTo(estimatedMeters, 1);
  expect(await markerOffset(estimatedMeters)).toBeLessThan(3);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).not.toHaveText(arrivalMessage);

  await sendGps(10, 2);
  await sendGps(10, 2);
  expect(await meters()).toBeCloseTo(estimatedMeters, 1);
  await sendGps(10, 2);
  expect(await meters()).toBeCloseTo(10, 1);
  expect(await markerOffset(10)).toBeLessThan(3);
  await expect(state).toHaveAttribute('data-current-step', '0');
  await page.clock.runFor(2100);
  await expect(image).toHaveAttribute('src', /walking-entry/);

  await page.clock.runFor(2000);
  for (const position of [23, 31, 39]) {
    await sendGps(position, 3);
    expect(await meters()).toBeCloseTo(position, 1);
    await page.clock.fastForward(2500);
  }
  await sendGps(46, 2);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await page.clock.fastForward(650);
  await sendGps(46, 2);
  await expect(state).toHaveAttribute('data-navigation-mode', 'arrived');
});

test('Bab al-Reza QR walking in reverse with weak GPS and recovering without a premature reroute', async ({ page }) => {
  test.setTimeout(120000);
  const entrance = { id: '985', name: 'ورودی باب الرضا (ع)', coordinates: [36.285120129044, 59.613485450567005] };
  await setup(page, 40, true, true, null, false, false, null, true, entrance);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 2000)));
  const routing = page.locator('.routing-page');
  const requests = [];
  const [lat, lng] = entrance.coordinates;
  await page.route('**/api/v1/routing/route', async route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    const from = [body.origin.lon, body.origin.lat];
    const to = [body.destination.lon, body.destination.lat];
    await route.fulfill({ json: {
      geo: { type: 'Feature', geometry: { type: 'LineString', coordinates: [from, to] }, properties: { floor: 0 } },
      steps: [
        { type: 'stepStart', floor: 0, routeM: 0, coord: { lat: from[1], lon: from[0] } },
        { type: 'stepArriveDestination', floor: 0, routeM: 1, coord: { lat: to[1], lon: to[0] } }
      ]
    } });
  });
  const meters = () => page.evaluate(lat => (window.rngMap.getCenter().lat - lat) * 111195, lat);
  const sendGps = async (position, accuracy, east = 0) => {
    await page.evaluate(args => window.sendWalkingGps(...args), [position, accuracy, east]);
    await page.clock.runFor(1700);
  };
  await sendGps(-15, 18);
  await sendGps(-15, 35);
  expect(await meters()).toBeCloseTo(0, 1);
  await walk(page, 16, 180);
  await page.clock.runFor(2000);
  const reverseMeters = await meters();
  // The QR origin stays the start of the route, but the marker must follow
  // a sustained retreat on verified open ground even behind that origin.
  const estimatedMeters = await page.evaluate(async lat => {
    const { default: dr } = await import('/src/services/AdvancedDeadReckoningService.js');
    return (dr.geoPosition.lat - lat) * 111195;
  }, lat);
  expect(reverseMeters).toBeLessThan(-10);
  expect(reverseMeters).toBeCloseTo(estimatedMeters, 1);
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('0.0');
  await expect(page.locator('.nav-decision')).toHaveCount(0);
  await expect(routing).toHaveAttribute('data-current-step', '0');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  expect(requests).toHaveLength(0);

  await sendGps(2, 3);
  await sendGps(2, 3);
  expect(await meters()).toBeCloseTo(reverseMeters, 1);
  await sendGps(2, 3);
  expect(await meters()).toBeCloseTo(2, 1);
  expect(requests).toHaveLength(0);

  for (let i = 0; i < 3; i++) await sendGps(2, 3, 10);
  for (let i = 0; i < 3; i++) await sendGps(2, 7, 16);
  expect(requests).toHaveLength(0);
  await sendGps(2, 3, 16);
  await sendGps(2, 3, 16);
  expect(requests).toHaveLength(0);
  await sendGps(2, 3, 16);
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].origin.lat).toBeCloseTo(lat + 2 / 111195, 8);
  expect(requests[0].origin.lon).toBeGreaterThan(lng);
  expect(requests[0].maxAlternatives).toBe(0);
  expect(requests[0].origin.floor).toBe(0);
  expect(requests[0].destination).toMatchObject({ lat: lat + 40 / 111195, lon: lng, floor: 0 });
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin)?.source)).toBe('gps');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  console.log({ reverseMeters, recoveredMeters: 2, rerouteOrigin: requests[0].origin });
});

for (const state of ['prompt', 'denied']) {
  test(`QR walking reports missing location permission when browser state is ${state}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(state => {
      const permission = Object.assign(new EventTarget(), { state });
      navigator.permissions.query = async () => permission;
    }, state);
    await setup(page, 40, false, false, null, false, false, null, true, {
      id: '985', name: 'ورودی باب الرضا (ع)', coordinates: [36.285120129044, 59.613485450567005],
      freezeClock: true
    });
    const notice = page.locator('.rng-tracking-notice');
    const callsAtStart = await page.evaluate(() => window.gpsCalls);
    if (state === 'prompt') {
      await expect(notice).not.toContainText('مجوز دسترسی');
      await page.evaluate(() => window.onGpsError({ code: 1 }));
    }
    await expect(notice).toHaveText('مجوز دسترسی به موقعیت مکانی داده نشده است.');
    await expect(page.locator('.gps-offline-notification')).toHaveCount(0);
    await page.clock.runFor(4000);
    await walk(page, 5);
    await expect(notice).toHaveCount(0);
    expect(await page.evaluate(() => window.gpsCalls)).toBe(callsAtStart);
  });
}

test('QR walking shows one persistent source pill and short missing-position notices', async ({ page }) => {
  test.setTimeout(120000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const permission = Object.assign(new EventTarget(), { state: 'granted' });
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = async descriptor => descriptor.name === 'geolocation' ? permission : query(descriptor);
  });
  await setup(page, 40, false, false, null, false, false, null, true, {
    id: '985', name: 'ورودی باب الرضا (ع)', coordinates: [36.285120129044, 59.613485450567005],
    freezeClock: true
  });
  const map = page.locator('.map-section');
  const notice = map.locator('.rng-tracking-notice');
  const gps = (accuracy) => page.evaluate(accuracy => window.sendWalkingGps(2, accuracy), accuracy);
  const expectDismissal = async () => {
    await page.clock.runFor(3999);
    await expect(notice).toBeVisible();
    await page.clock.runFor(1);
    await expect(notice).toHaveCount(0);
  };

  await expect(notice).toContainText('نشانگر روی آخرین موقعیت می‌ماند.');
  const bounds = await map.boundingBox();
  const noticeBounds = await notice.boundingBox();
  expect(noticeBounds.y - bounds.y).toBeCloseTo(12, 0);
  expect(noticeBounds.x).toBeGreaterThan(bounds.x);
  expect(noticeBounds.x + noticeBounds.width).toBeLessThan(bounds.x + bounds.width);
  await gps(18);
  await expectDismissal();
  await gps(18);
  await page.clock.runFor(50);
  await expect(notice).toHaveCount(0);

  await walk(page, 5);
  const pill = map.locator('.rng-walk-pill');
  await expect(notice).toHaveCount(0);
  await expect(pill).toHaveAttribute('data-source', 'dr');
  await page.clock.runFor(4000);
  await expect(pill).toHaveText('تخمین با قدم‌ها');
  await walk(page, 2);
  for (let i = 0; i < 2; i++) {
    await gps(3);
    await page.clock.runFor(400);
    await expect(pill).toHaveAttribute('data-source', 'dr');
  }
  await gps(3);
  await expect(pill).toHaveText('موقعیت دقیق');
  await page.clock.runFor(4000);
  await expect(pill).toHaveCount(1);
  await expect(notice).toHaveCount(0);
});

test('destination image appears on final step only if route image is unavailable and on arrival', async ({ page }) => {
  await setup(page, 40, false, false, null, false, false, 951);
  await page.route('**/api/v1/landmark-places?*', route => route.fulfill({ json: {
    places: { landmarkPlaces: [{ id: '951', title: 'مقصد', image: '/destination-photo.png' }] }
  } }));
  await page.route('**/api/v1/landmark-view-image?*', route => route.fulfill({ json: {
    status: 'NO_MATCH', source: 'guidance_points', image: null
  } }));
  await page.route('**/destination-photo.png', route => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6aQAAAAASUVORK5CYII=', 'base64')
  }));
  await walk(page, 30);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-current-step', '1');
  await page.clock.runFor(2500);
  await expect(page.locator('.live-landmark-image')).toHaveAttribute('src', /destination-photo/);
  await walk(page, 28);
  await confirmEstimatedArrival(page);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.live-landmark-image')).toHaveAttribute('src', /destination-photo/);
});

test('after a call motion navigation retries denied permission and resumes the saved walking distance', async ({ page }) => {
  await setup(page, 40);
  await walk(page, 12);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const state = page.locator('.routing-page');
  await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('rngPausedNavigation')));
  expect(saved.dr.distance).toBeGreaterThan(0);
  await page.clock.fastForward(120000);
  const permissionRequests = () => page.evaluate(() => window.motionPermissionRequests);
  const beforeResume = await permissionRequests();
  await page.evaluate(() => {
    DeviceMotionEvent.requestPermission = () => {
      window.motionPermissionRequests++;
      return Promise.resolve('denied');
    };
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const retry = page.getByRole('button', { name: 'تلاش دوباره', exact: true });
  await expect(retry).toBeEnabled();
  await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
  expect(await permissionRequests()).toBe(beforeResume);
  await retry.click();
  expect(await permissionRequests()).toBe(beforeResume + 1);
  await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(page.getByRole('status').filter({ hasText: 'حسگر حرکت فعال نشد' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'اصلاح مسیر با QR' })).toBeVisible();
  await page.evaluate(() => {
    DeviceMotionEvent.requestPermission = () => {
      window.motionPermissionRequests++;
      return Promise.resolve('granted');
    };
  });
  await retry.click();
  expect(await permissionRequests()).toBe(beforeResume + 2);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await expect(state).toHaveAttribute('data-current-step', String(saved.step));
  await walk(page, 1);
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  const after = await page.evaluate(() => JSON.parse(sessionStorage.getItem('rngPausedNavigation')));
  expect(after.reason).toBeUndefined();
  expect(after.dr.distance - saved.dr.distance).toBeCloseTo(DEFAULT_NAVIGATION_POLICY.step_length_m);
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

test('a timed escalator changes the basemap after the transfer step without GPS or a tap', async ({ page }) => {
  const imageRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/landmark-view-image')) {
      imageRequests.push({ floor: Number(url.searchParams.get('floor')), lat: Number(url.searchParams.get('geo[lat]')) });
    }
  });
  await setup(page, 80, true, false, null, 'escalator');
  const state = page.locator('.routing-page');
  const instruction = page.locator('.instruction-text');
  const next = page.locator('.direction-icon-rng');
  const floor = () => page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'));
  const latitude = () => page.evaluate(() => window.rngMap?.getCenter().lat);
  const entryLat = 36.287 + 12 / 111195;
  const exitLat = entryLat + 8 / 111195;

  await walk(page, 17);
  await page.clock.fastForward(12000);
  await expect(state).toHaveAttribute('data-current-step', '0');
  await expect(next).toBeDisabled();
  expect(await floor()).toBe('0');

  await walk(page, 3); // Re-establish direction after the 12s pause.
  await expect(instruction).toContainText('در حال تغییر طبقه با پله‌برقی');
  await expect(next).toBeDisabled();
  await page.clock.runFor(380);
  expect(await latitude()).toBeCloseTo(entryLat, 7);
  await expect.poll(() => imageRequests.at(-1)?.lat).toBeCloseTo(entryLat, 7);
  expect(imageRequests.at(-1)?.floor).toBe(0);

  await page.clock.fastForward(3000);
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  const saved = await page.evaluate(() => sessionStorage.getItem('rngPausedNavigation'));
  await next.click();
  await expect(instruction).toContainText('حرکت در طبقهٔ مقصد');
  await page.clock.runFor(450);
  await expect.poll(() => imageRequests.at(-1)?.floor).toBe(1);
  expect(await latitude()).toBeCloseTo(exitLat, 7);
  await next.press('Enter');
  await next.press('Space');
  await expect(next).toBeDisabled();
  await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(state).toHaveAttribute('data-current-step', '1');
  expect(await page.evaluate(() => sessionStorage.getItem('rngPausedNavigation'))).toBe(saved);
  await page.clock.fastForward(20000);
  expect(await floor()).toBe('0');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'ادامه مسیر', exact: true }).click();
  await expect(instruction).toContainText('در حال تغییر طبقه با پله‌برقی');
  await page.clock.runFor(450);
  expect(await latitude()).toBeCloseTo(entryLat, 7);
  await page.clock.fastForward(1550);
  expect(await floor()).toBe('0');
  await page.clock.fastForward(8000);
  await expect(state).toHaveAttribute('data-current-step', '2');
  await page.clock.runFor(380);
  expect(await floor()).toBe('1');
  expect(await latitude()).toBeCloseTo(exitLat, 7);
  await expect.poll(() => imageRequests.at(-1)?.lat).toBeCloseTo(exitLat, 7);
  expect(imageRequests.at(-1)?.floor).toBe(1);
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

for (const count of [3, 16]) {
  test(`changing a same-floor step preserves the blind marker after ${count} lateral steps`, async ({ page }) => {
    await setup(page, 100, true);
    await walk(page, count, 90);
    await page.clock.runFor(2600);
    const mapCenter = () => page.evaluate(() => window.rngMap?.getCenter().toArray());
    const before = await mapCenter();
    const state = page.locator('.routing-page');
    await expect(state).toHaveAttribute('data-current-step', '0');
    await page.locator('.direction-icon-rng').click();
    await expect(state).toHaveAttribute('data-current-step', '1');
    await page.clock.runFor(380);
    const after = await mapCenter();
    expect(after[0]).toBeCloseTo(before[0], 8);
    expect(after[1]).toBeCloseTo(before[1], 8);
    await walk(page, 1, 90);
    await page.clock.runFor(800);
    const advanced = await mapCenter();
    // A same-floor instruction change preserves both the snap radius and
    // motion outside it. Crossing the radius must release the accumulated offset.
    const east = (advanced[0] - before[0]) * 111195 * Math.cos(before[1] * Math.PI / 180);
    const stride = DEFAULT_NAVIGATION_POLICY.step_length_m;
    const matched = (count + 1) * stride <= DEFAULT_NAVIGATION_POLICY.marker_snap_m;
    expect(east).toBeCloseTo(matched ? 0 : stride, 2);
    if (matched) {
      await walk(page, 4, 90);
      await page.clock.runFor(1600);
      const released = await mapCenter();
      expect((released[0] - before[0]) * 111195 * Math.cos(before[1] * Math.PI / 180)).toBeCloseTo((count + 5) * stride, 2);
    }
    expect(advanced[1]).toBeCloseTo(after[1], 7);
    await expect(state).toHaveAttribute('data-current-step', '1');
    expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
  });
}

test('Haram default ignores GPS and requires confirmation after actual motion events', async ({ page }) => {
  await setup(page);
  await walk(page, 58);
  await confirmEstimatedArrival(page);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
  await expect(page.getByTestId('step-diagnostics')).toHaveCount(0);
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

test('arrival marks the map with a green check in both panel states and clears on a new trip', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await setup(page, 47);
  await expect(page.locator('[data-navigation-marker="active"]')).toHaveCount(1);
  await walk(page, 68);
  await confirmEstimatedArrival(page);
  const marker = page.locator('[data-navigation-marker="arrived"]');
  await expect(marker).toHaveCount(1);
  await expect(marker).toHaveAttribute('aria-label', arrivalMessage);
  await expect(marker.locator('path[fill="#15803D"]')).toHaveCount(1);
  await expect(marker.locator('path[d="m5 12 4 4L19 6"]')).toHaveCount(1);
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
  await page.screenshot({ path: testInfo.outputPath('arrived-closed.png') });
  await page.locator('.modal-toggle3').click();
  await expect(marker).toBeVisible();
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
  await page.screenshot({ path: testInfo.outputPath('arrived-open.png') });
  await page.locator('.modal-toggle3').click();
  await expect(marker).toBeVisible();
  await page.locator('.start-routing-button').click();
  await expect(page).toHaveURL(/#\/mpb$/);
  await page.goto('/#/rng');
  await expect(page.locator('[data-navigation-marker="arrived"]')).toHaveCount(0);
});

for (const [scenario, heading] of [['three-degree bias', 3], ['five-degree bias', 5], ['missing heading', null]]) {
  test(`the 47 m endpoint handles ${scenario}`, async ({ page }) => {
    test.setTimeout(120000);
    await page.addInitScript(() => {
      window.spokenInstructions = [];
      HTMLMediaElement.prototype.play = async () => {};
    });
    await page.route('**/src/services/ttsService.js*', route => route.fulfill({
      contentType: 'application/javascript',
      body: 'export default { async fetchSpeech(text) { window.spokenInstructions.push(text); return new Blob(); } };',
    }));
    await setup(page, 47);
    const routing = page.locator('.routing-page');
    const qrButton = page.getByRole('button', { name: 'اصلاح مسیر با QR', exact: true });
    await walk(page, 67, heading);
    await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
    await expect(qrButton).toBeVisible();
    await walk(page, 1, heading);
    if (heading === null) {
      await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
      if (heading === null) await expect(routing).toHaveAttribute('data-current-step', '0');
      await expect(page.locator('.nav-decision')).toHaveCount(0);
      expect(await page.evaluate(text => window.spokenInstructions.includes(text), arrivalMessage)).toBe(false);
      return;
    }
    await confirmEstimatedArrival(page);
    await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
    await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
    await expect(page.locator('[data-navigation-marker="arrived"]')).toBeVisible();
    await expect(qrButton).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'توقف موقت', exact: true })).toHaveCount(0);
    await page.locator('.modal-toggle3').click();
    await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
    await page.clock.runFor(20000);
    await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
    const announcements = () => page.evaluate(text => window.spokenInstructions.filter(line => line === text), arrivalMessage);
    await expect.poll(announcements).toEqual([arrivalMessage]);
    expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
  });
}

test('a GPS-selected origin anchors walking DR without new GPS requests', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.permissions.query = async () => ({ state: 'denied' });
  });
  await setup(page, 40, false, false, null, false, true);
  await expect(page.locator('.gps-offline-notification')).toHaveCount(0);
  await walk(page, 58);
  await confirmEstimatedArrival(page);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'arrived');
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

test('the home map shows the requested device location without enabling GPS for routing', async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await context.grantPermissions(['geolocation']);
  await page.addInitScript(() => {
    sessionStorage.setItem('selectedMapType', 'base');
    window.gpsCalls = [];
    const geolocation = navigator.geolocation;
    for (const method of ['getCurrentPosition', 'watchPosition', 'clearWatch']) {
      const original = geolocation[method].bind(geolocation);
      geolocation[method] = (...args) => {
        window.gpsCalls.push(method);
        return original(...args);
      };
    }
  });
  const landmarkRequests = [];
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/navigation-settings')) {
      return route.fulfill({ json: { policy: DEFAULT_NAVIGATION_POLICY } });
    }
    if (url.pathname.endsWith('/qrcodes/invalid-qr')) {
      return route.fulfill({ status: 404, json: {} });
    }
    if (url.pathname.endsWith('/qrcodes/verified-qr')) {
      await new Promise(resolve => setTimeout(resolve, 5500));
      return route.fulfill({ json: { id: 'verified-qr', coordinates: [36.287, 59.615], floor: -1, title: 'QR' } });
    }
    if (url.pathname.endsWith('/landmark-places')) {
      landmarkRequests.push(url.searchParams);
      return route.fulfill({ json: { places: { landmarkPlaces: [] } } });
    }
    return route.fulfill({ json: { data: [], features: [] } });
  });
  await page.route('**/map-styles/**/style*.json', route => route.fulfill({ json: {
    version: 8, sources: {}, layers: [{ id: 'background', type: 'background' }]
  } }));
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));

  await page.goto('/#/mpb');
  const locate = page.locator('.map-gps-button');
  const marker = page.locator('.map-marker-origin');
  const canvas = page.locator('.maplibregl-canvas');
  await expect(locate).toBeVisible();
  await expect(canvas).toBeVisible();
  expect(await page.evaluate(() => window.gpsCalls)).toEqual([]);
  await expect(marker).toHaveCount(0);

  await context.setGeolocation({ latitude: 36.289, longitude: 59.617, accuracy: 12 });
  await locate.click();
  await expect(marker).toBeVisible();
  expect(await page.evaluate(() => window.gpsCalls)).toEqual(['getCurrentPosition', 'watchPosition']);
  expect(landmarkRequests.length).toBeGreaterThan(0);
  expect(landmarkRequests.every(params => !params.has('geo[lat]') && !params.has('geo[lng]'))).toBe(true);

  const markerX = async () => (await marker.boundingBox()).x;
  const centeredX = await markerX();
  const mapBounds = await canvas.boundingBox();
  const x = mapBounds.x + 105;
  const y = mapBounds.y + 145;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 65, y, { steps: 10 });
  await page.mouse.up();
  await expect.poll(markerX).toBeGreaterThan(centeredX + 25);
  // MapLibre zooms around the pointer. Anchor the zoom on the marker to
  // check that zooming does not re-enable follow mode or recenter the map.
  const pannedMarker = await marker.boundingBox();
  await page.mouse.move(pannedMarker.x + pannedMarker.width / 2, pannedMarker.y + pannedMarker.height / 2);
  await page.mouse.wheel(0, 180);
  await expect(locate).toHaveClass(/\bactive\b/);
  await expect(marker).toBeVisible();
  await expect.poll(markerX).toBeGreaterThan(centeredX + 25);
  expect(await page.evaluate(() => window.gpsCalls)).toEqual(['getCurrentPosition', 'watchPosition']);
  const afterPan = await markerX();
  await context.setGeolocation({ latitude: 36.289, longitude: 59.6171, accuracy: 12 });
  await expect.poll(markerX).toBeGreaterThan(afterPan + 2);

  await locate.click();
  await expect(marker).toHaveCount(0);
  expect(await page.evaluate(() => window.gpsCalls.at(-1))).toBe('clearWatch');

  await context.setGeolocation({ latitude: 36.289, longitude: 59.6171, accuracy: 12 });
  await locate.click();
  await expect(marker).toBeVisible();
  const qrLink = id => page.evaluate(code => { window.location.hash = '#/location?lat=1&lng=2&id=' + code; }, id);
  const invalidLookup = page.waitForResponse('**/qrcodes/invalid-qr?**');
  await qrLink('invalid-qr');
  await invalidLookup;
  await expect(page).toHaveURL(/#\/mpb$/);
  await expect(marker).toBeVisible();
  expect(await page.evaluate(() => window.gpsCalls.at(-1))).toBe('watchPosition');

  let finishLookup;
  const pendingLookup = new Promise(resolve => { finishLookup = resolve; });
  await page.route('**/qrcodes/cancelled-qr?**', async route => {
    await pendingLookup;
    await route.fulfill({ json: { id: 'cancelled-qr', coordinates: [36.288, 59.616], floor: 0 } }).catch(() => {});
  });
  try {
    const lookupStarted = page.waitForRequest('**/qrcodes/cancelled-qr?**');
    await qrLink('cancelled-qr');
    await lookupStarted;
    await expect(marker).toBeVisible();
    await page.evaluate(() => { window.location.hash = '#/mpb'; });
    await expect(page).toHaveURL(/#\/mpb$/);
  } finally {
    finishLookup();
  }
  await expect(marker).toBeVisible();
  expect(await page.evaluate(() => window.gpsCalls.at(-1))).toBe('watchPosition');

  await qrLink('verified-qr');
  await expect(locate).toHaveCount(0, { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => window.gpsCalls.at(-1))).toBe('clearWatch');
  expect(await page.evaluate(() => ['qrLat', 'qrLng', 'qrFloor'].map(key => sessionStorage.getItem(key))))
    .toEqual(['36.287', '59.615', '-1']);
  await page.evaluate(() => { window.location.hash = '#/mpb'; });
  await expect(marker).toBeVisible();
  await expect(locate).toHaveClass(/\binactive\b/);
});

test('the home map loads marker photos only as they enter the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(() => sessionStorage.setItem('selectedMapType', 'base'));
  await page.route('**/api/v1/**', route => {
    if (new URL(route.request().url()).pathname.endsWith('/landmark-places')) {
      return route.fulfill({ json: { places: { landmarkPlaces: [
        { id: 1, title: 'Visible photo', floor: 0, coordinates: [36.287, 59.6157], image: '/visible-marker.png' },
        { id: 2, title: 'Offscreen photo', floor: 0, coordinates: [36.5, 59.8], image: '/offscreen-marker.png' },
      ] } } });
    }
    return route.fulfill({ json: { data: [], features: [] } });
  });
  await page.route('**/map-styles/**/style*.json', route => route.fulfill({ json: {
    version: 8, sources: {}, layers: [{ id: 'background', type: 'background' }],
  } }));
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));

  await page.goto('/#/mpb');
  await expect(page.locator('.image-marker-content[aria-label="Visible photo"]')).toHaveAttribute('src', /visible-marker\.png$/);
  const offscreenPhoto = page.locator('.image-marker-content[aria-label="Offscreen photo"]');
  await expect(offscreenPhoto).toHaveCount(1);
  await expect(offscreenPhoto).not.toHaveAttribute('src', /./);
});

test('step-test counts sensor steps and distinguishes the final instruction from arrival', async ({ page }) => {
  await setup(page, 40, false, true);
  await expect(page.getByTestId('step-diagnostic-steps')).toHaveText('0');
  await walk(page, 2);
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('0.0');
  await walk(page, 1);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-current-step', '1');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۳۸ متر به سمت مقصد حرکت کنید.');
  await expect(page.getByTestId('step-diagnostic-samples')).toHaveText('36');
  await expect(page.getByTestId('step-diagnostic-steps')).toHaveText('3');
  await expect(page.getByTestId('step-diagnostic-distance')).toHaveText('2.1');
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('2.1');
  await expect(page.getByTestId('step-diagnostic-state')).toHaveText('فعال · 2');
});

test('live walking map holds its bearing without steps and manual-origin walking advances after a sparse compass update', async ({ page }) => {
  await setup(page, 40, true);
  const mapFrame = () => page.evaluate(() => {
    const map = window.rngMap;
    if (!map) return null;
    return {
      bearing: map.getBearing(),
      moving: map.isMoving(),
      latitude: map.getCenter().lat,
      remainingStart: map.getSource('remaining-route')?.serialize().data?.geometry?.coordinates?.[0]?.[1],
    };
  });
  await page.evaluate(() => window.walkCycle(false, true, true));
  await page.clock.runFor(650);
  await expect.poll(async () => (await mapFrame())?.moving, { timeout: 20000 }).toBe(false);
  const initial = await mapFrame();
  await page.evaluate(() => {
    window.compass(45);
    window.walkCycle(false, true, true);
  });
  await page.clock.runFor(650);
  const turned = await mapFrame();
  expect(turned.bearing).toBeCloseTo(initial.bearing, 1);
  expect(turned.latitude).toBeCloseTo(initial.latitude, 7);

  await page.evaluate(() => {
    window.compass(0);
    for (let i = 0; i < 15; i++) {
      setTimeout(() => window.walkCycle(false, true), i * 600);
    }
  });
  await page.clock.runFor(9350);
  const walked = await mapFrame();
  // At least 9 m. The first five seconds alone can account for less than 6 m.
  expect(walked.latitude - initial.latitude).toBeGreaterThan(9 / 111195);
  expect(walked.remainingStart - initial.latitude).toBeGreaterThan(9 / 111195);
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

async function recoveryTrip(page, limits = {}, delayFirst = null, failFirstAreas = false, navDebug = false, observeMap = false, preparation = {}) {
  const calls = [];
  await setup(page, 120, observeMap, !preparation.ordinary, null, false, false, null, true, null, null, {
    warning_uncertainty_m: 100, snap_distance_m: 10, gps_max_accuracy_m: 30,
    gps_progress_accuracy_m: 10, manual_accuracy_m: 10, reroute_distance_m: 15,
    route_window_m: 6, drift_per_meter: 0.3, ...limits
  }, failFirstAreas, navDebug, preparation);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  await page.route('**/api/v1/routing/route', async route => {
    const body = route.request().postDataJSON();
    calls.push(body);
    if (calls.length === 1 && delayFirst) await delayFirst;
    if (preparation.reply) return route.fulfill({json:preparation.reply(body)});
    const coordinates = [body.origin, body.destination].map(p => [p.lon, p.lat]);
    await route.fulfill({ json: {
      geo: { type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: { floor: 0 } },
      steps: coordinates.map(([lon, lat], index) => ({ type: index ? 'stepArriveDestination' : 'stepStart',
        floor: 0, routeM: index, coord: { lat, lon } }))
    } });
  });
  await page.evaluate(() => window.sendWalkingGps(0, 3, 1200));
  return calls;
}

test('parallel walking at 11m advances and the first confirmed crossing of 15m requests one route', async ({ page }) => {
  const calls = await recoveryTrip(page, { gps_progress_accuracy_m: 5 });
  const send = async (n, e) => {
    await page.clock.fastForward(1600);
    await page.evaluate(([n, e]) => window.sendWalkingGps(n, 3, e), [n, e]);
    await page.clock.runFor(90);
  };
  for (let n = 0; n <= 24; n += 3) await send(n, 11);
  const progress = page.getByTestId('step-diagnostic-progress');
  await expect(progress).toHaveText('24.0');
  await expect(page.locator('.instruction-text')).toHaveText('۹۶ متر به سمت مقصد حرکت کنید.');
  await send(26, 16);
  await send(28, 16);
  await expect(progress).toHaveText('24.0');
  expect(calls).toHaveLength(0);
  await send(30, 16);
  await expect.poll(() => calls.length).toBe(1);
  await page.clock.runFor(900);
  expect(calls).toHaveLength(1);
  expect(calls[0].maxAlternatives).toBe(0);
});

test('competing walking legs keep the existing review visible until independent GPS can reroute', async ({page})=>{
  const calls = await recoveryTrip(page, {}, null, false, false, false,
    {routeShape:[[0,0],[200,0],[200,44.26],[0,44.26]]});
  const nav = page.locator('.routing-page');
  await walk(page,6);
  await walk(page,32,90);
  await page.clock.runFor(1500);
  await expect(nav).toHaveAttribute('data-walk-sheet','confirm');
  expect(calls).toHaveLength(0);
  await page.clock.runFor(4000);
  await expect(nav).toHaveAttribute('data-walk-sheet','confirm');
  expect(calls).toHaveLength(0);

  const send = async (n)=>{
    await page.clock.runFor(1600);
    await page.evaluate(n=>window.sendWalkingGps(n,1.5,22.4),n);
  };
  await send(4.2);
  expect(calls).toHaveLength(0);
  for (const n of [5.6,7,8.4]) await send(n);
  await expect.poll(()=>calls.length).toBe(1);
  const expectedLon = 59.615 + 22.4 / (111195 * Math.cos(36.287 * Math.PI / 180));
  expect(calls[0].origin.lon).toBeCloseTo(expectedLon,7);
  expect(calls[0].origin.floor).toBe(0);
  expect(calls[0].destination).toMatchObject({lat:36.287,
    lon:59.615 + 44.26 / (111195 * Math.cos(36.287 * Math.PI / 180)),floor:0});
  await page.clock.runFor(1500);
  await expect(nav).toHaveAttribute('data-navigation-mode','live');
  expect(calls).toHaveLength(1);
});

test('S9 A5: a single plausible off-route GPS must not move the rendered marker', async ({ page }) => {
  await setup(page, 120, true, true, null, false, true, null, true, null, null,
    { gps_progress_accuracy_m: 10, reroute_gps_accuracy_m: 10, reroute_distance_m: 15 });
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 2000)));
  const calls = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/api/v1/routing/route')) calls.push(request);
  });
  const send = async (n, e, wait = 1600) => {
    await page.clock.runFor(wait);
    await page.evaluate(([n, e]) => window.sendWalkingGps(n, 3, e), [n, e]);
    await page.clock.runFor(450);
  };
  const markerOffset = () => page.evaluate(() => {
    const map = window.rngMap;
    const projected = map.project([59.615, 36.287 + 12 / 111195]);
    const canvas = map.getCanvas().getBoundingClientRect();
    const marker = document.querySelector('[data-navigation-marker="active"]').getBoundingClientRect();
    return Math.hypot(marker.x + marker.width / 2 - canvas.x - projected.x,
      marker.y + marker.height / 2 - canvas.y - projected.y);
  });
  for (const n of [0, 3, 6, 9, 12]) await send(n, 0);
  const progress = page.getByTestId('step-diagnostic-progress');
  await expect(progress).toHaveText('12.0');
  await page.clock.runFor(2500);
  expect(await markerOffset()).toBeLessThanOrEqual(3);
  await send(12, 16, 2000); // Last accepted GPS is about 5 seconds old.
  for (const time of [100, 500, 2200]) {
    await page.clock.runFor(time);
    expect(await markerOffset()).toBeLessThanOrEqual(3);
    await expect(progress).toHaveText('12.0');
    expect(calls).toHaveLength(0);
  }
  for (let i=0;i<3;i++) {
    await send(12, 0);
    expect(await markerOffset()).toBeLessThanOrEqual(3);
  }
  await expect(page.locator('.rng-walk-pill')).toHaveAttribute('data-source', 'gps');
  expect(calls).toHaveLength(0);
});

test('walk recovers after 26m of weak GPS and keeps moving through lateral jitter', async ({ page }) => {
  const calls = await recoveryTrip(page, { marker_snap_m: 10 });
  const send = async (n, e, accuracy) => {
    await page.clock.fastForward(900);
    await page.evaluate(([n, e, a]) => window.sendWalkingGps(n, a, e), [n, e, accuracy]);
    await page.clock.runFor(100);
  };
  const progress = page.getByTestId('step-diagnostic-progress');
  for (let n = 0; n <= 20; n += 2) await send(n, 0, 3);
  for (let n = 22; n <= 44; n += 2) await send(n, 0, 14);
  await expect(progress).toHaveText('20.0');
  for (let n = 46; n <= 50; n += 2) await send(n, 0, 3);
  await expect(progress).toHaveText('50.0');
  for (let n = 52; n <= 66; n += 2) await send(n, Math.min(11, n - 50), 4);
  for (let i = 1; i <= 16; i++) {
    await send(66 + i * 1.2, i % 2 ? 10.3 : 13, 4);
    if (i > 5) await expect(progress).toHaveText((66 + i * 1.2).toFixed(1));
  }
  expect(calls).toHaveLength(0);
});

test('walking arrow rotates with compass while stationary and compensates for map bearing', async ({ page }) => {
  await setup(page, 120, true, true, null, false, false, null, true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  const marker = page.locator('[data-navigation-marker="active"] > svg');
  for (const degrees of [0, 90, 180, 270, 350, 10]) {
    await page.evaluate(b => window.compass(b), degrees);
    await page.clock.runFor(250);
    await expect.poll(() => marker.evaluate(el => (parseFloat(el.style.transform.slice(7)) + 720) % 360)).toBe(degrees);
    expect(await page.evaluate(() => window.rngMap.getBearing())).toBeCloseTo(0);
  }
  await page.evaluate(() => window.rngMap.jumpTo({ bearing: 90 }));
  await page.clock.runFor(200);
  await expect.poll(() => marker.evaluate(el => (parseFloat(el.style.transform.slice(7)) + 720) % 360)).toBe(280);
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('0.0');
});

for (const retry of [false, true]) {
  test('late walking response follows latest GPS with bounded retry=' + retry, async ({ page }) => {
    let release;
    const delay = new Promise(resolve => { release = resolve; });
    const calls = await recoveryTrip(page, {}, delay);
    const send = async (n, e) => {
      await page.clock.fastForward(1450);
      await page.evaluate(([n, e]) => window.sendWalkingGps(n, 3, e), [n, e]);
      await page.clock.runFor(100);
    };
    for (let n = 0; n <= 20; n += 2) await send(n, 12);
    for (let n = 22; n <= 26; n += 2) await send(n, 16);
    await expect.poll(() => calls.length).toBe(1);
    for (let i = 1; i <= 4; i++) await send(26 + i * 2, retry ? 16 + i * 2 : 16);
    expect(calls).toHaveLength(1);
    release();
    const origin = () => page.evaluate(() => JSON.parse(sessionStorage.origin));
    await expect.poll(async () => (await origin()).source).toBe('gps');
    expect((await origin()).coordinates[0]).toBeCloseTo(36.287 + 34 / 111195, 8);
    expect(calls).toHaveLength(retry ? 2 : 1);
    expect(calls.every(r => r.maxAlternatives === 0)).toBe(true);
    if (retry) expect(calls[1].origin.lat).toBeCloseTo(36.287 + 34 / 111195, 8);
    else expect(Number(await page.getByTestId('step-diagnostic-progress').textContent())).toBeGreaterThan(7);
  });
}

test('S9 E6: return to the original route invalidates a delayed walking replacement', async ({ page }) => {
  let release;
  const delay = new Promise(resolve => { release = resolve; });
  const calls = await recoveryTrip(page, {}, delay);
  const send = async (n, e, wait=1450) => {
    await page.clock.fastForward(wait);
    await page.evaluate(([n, e]) => window.sendWalkingGps(n, 3, e), [n, e]);
    await page.clock.runFor(100);
  };
  const saved = () => page.evaluate(() => [sessionStorage.routeGeo, sessionStorage.routeSteps, sessionStorage.origin, sessionStorage.destination]);
  const before = await saved();
  try {
    for (let n=0;n<=20;n+=2) await send(n,12);
    for (let n=22;n<=26;n+=2) await send(n,16);
    await expect.poll(() => calls.length).toBe(1);
    // Allow time for the measured pedestrian to actually travel back to the line.
    await send(26,0,6000);
    await send(26,0);
    await send(26,0);
    await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('26.0');
    await expect(page.locator('.rng-walk-pill')).toHaveAttribute('data-source','gps');
    release();
    await page.clock.runFor(1500);
    expect(await saved()).toEqual(before);
    expect(calls).toHaveLength(1);
  } finally { release(); }
});

test('S7: pausing cancels the in-flight walking replacement and keeps the old route', async ({ page }) => {
  let release;
  const delay = new Promise(resolve => { release = resolve; });
  const calls = await recoveryTrip(page, {}, delay);
  const send = async (n, e) => {
    await page.clock.fastForward(1450);
    await page.evaluate(([n, e]) => window.sendWalkingGps(n, 3, e), [n, e]);
    await page.clock.runFor(100);
  };
  const snapshot = () => page.evaluate(() => [sessionStorage.routeGeo, sessionStorage.routeSteps, sessionStorage.origin]);
  const before = await snapshot();
  try {
    for (let n = 0; n <= 20; n += 2) await send(n, 12);
    for (let n = 22; n <= 26; n += 2) await send(n, 16);
    await expect.poll(() => calls.length).toBe(1);
    await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'paused');
    release();
    await page.clock.runFor(1500);
    expect(await snapshot()).toEqual(before);
    expect(calls).toHaveLength(1);
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'paused');
  } finally { release(); }
});

test('manual origin with distant GPS walks beyond 6m, reroutes once and retains drift', async ({ page }) => {
  test.setTimeout(120000);
  // The DR uncertainty circle must clear the 15 m departure corridor;
  // 31 diagonal steps only reach 15.3 m with >16 m of uncertainty.
  const calls = await recoveryTrip(page, { warning_uncertainty_m: 29.5 });
  const panel = page.locator('.rng-walk-sheet');
  await walk(page, 20, 45);
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('9.9');
  await expect(panel).toHaveCount(0);
  expect(calls).toHaveLength(0);
  await walk(page, 67, 45); // 87 steps: uncertainty still overlaps the corridor.
  expect(calls).toHaveLength(0);
  await expect(panel).toHaveCount(0);
  await walk(page, 1, 45); // 88 steps: the entire uncertainty circle clears it.
  await expect.poll(() => calls.length).toBe(1);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin).source)).toBe('dead_reckoning');
  expect(calls[0].origin.lon).toBeGreaterThan(59.61515);
  expect(calls[0].destination).toMatchObject({ lon: 59.615, floor: 0 });
  await expect(panel).toHaveCount(0);
  await walk(page, 5, 0);
  await expect(panel).toHaveAttribute('data-phase', 'confirm');
  const drState = () => page.evaluate(async () => {
    const { default: dr } = await import('/src/services/AdvancedDeadReckoningService.js');
    return [dr.anchorTimestamp, dr.positionAccuracy, dr.distanceSinceAnchor];
  });
  const beforeConfirm = await drState();
  expect(beforeConfirm[1]).toBeGreaterThanOrEqual(29.5);
  await panel.locator('.rng-sheet-main').click();
  expect(await drState()).toEqual(beforeConfirm);
  await walk(page, 4, 0);
  const afterConfirm = await drState();
  expect(afterConfirm[0]).toBe(beforeConfirm[0]);
  expect(afterConfirm[1]).toBeGreaterThan(beforeConfirm[1]);
  expect(afterConfirm[2]).toBeGreaterThan(beforeConfirm[2]);
  await expect(panel).toHaveCount(0);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  expect(calls).toHaveLength(1);
});

test('accumulated error offers one fix chooser and retains GPS, QR and map actions', async ({ page }) => {
  const calls = await recoveryTrip(page, { warning_uncertainty_m: 12 });
  const sheet = page.locator('.rng-walk-sheet');
  await walk(page, 9);
  await expect(sheet).toHaveCount(0);
  await walk(page, 2);
  await sheet.locator('.rng-sheet-secondary').click();
  await expect(sheet.locator('[data-method]')).toHaveCount(3);
  await sheet.locator('[data-method=qr]').click();
  await expect(page.locator('.rng-qr-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => { navigator.geolocation.getCurrentPosition = cb =>
    cb({ timestamp: Date.now(), coords: { latitude: 36.287, longitude: 59.615, accuracy: 18 } }); });
  await sheet.locator('[data-method=gps]').click();
  await expect(sheet.getByRole('alert')).toHaveCount(1);
  await sheet.locator('[data-method=map]').click();
  await expect(page.locator('.rng-map-pin')).toBeVisible();
  await sheet.locator('.rng-sheet-main').click();
  await expect(sheet).toHaveCount(0);
  expect(calls).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin).source)).toBe('manual');
  await expect(page.locator('.rng-qr-button').first()).toBeVisible();
});

test('pause and confirmed resume preserve the measured route discrepancy without GPS', async ({ page }) => {
  await setup(page, 100, false, true);
  await walk(page, 32, 90);
  const distance = page.getByTestId('step-diagnostic-routeDistance');
  const before = await distance.innerText();
  expect(Number(before)).toBeGreaterThan(20);
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'ادامه مسیر', exact: true }).click();
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  await expect(distance).toHaveText(before);
  await walk(page, 3);
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

test('pause and resume keep the map position, accept late sensor data, and require real arrival', async ({ page }) => {
  await setup(page, 40, true, true);
  await walk(page, 10);
  const state = page.locator('.routing-page');
  const pause = page.getByRole('button', { name: 'توقف موقت', exact: true });
  const resume = page.getByRole('button', { name: 'ادامه مسیر', exact: true });
  const steps = page.getByTestId('step-diagnostic-steps');
  const progress = page.getByTestId('step-diagnostic-progress');
  const mapState = () => page.evaluate(() => {
    const map = window.rngMap;
    return {
      bearing: map.getBearing(),
      remainingStart: map.getSource('remaining-route').serialize().data.geometry.coordinates[0][1],
    };
  });
  await expect(steps).toHaveText('10');
  await page.clock.runFor(350);
  const before = await mapState();
  const progressBefore = await progress.innerText();
  await pause.click();
  await walk(page, 2);
  await expect(steps).toHaveText('10');
  expect(await mapState()).toEqual(before);

  page.once('dialog', dialog => dialog.accept());
  await resume.click();
  await page.clock.runFor(11000);
  await expect(progress).toHaveText(progressBefore);
  expect((await mapState()).remainingStart).toBeCloseTo(before.remainingStart, 8);

  await page.evaluate(() => window.compass(45));
  await page.clock.runFor(650);
  // Rotating the phone without a step must not turn the walking camera.
  await expect.poll(async () => (await mapState()).bearing).toBeCloseTo(before.bearing, 1);
  await expect(steps).toHaveText('10');
  await walk(page, 1);
  await expect(steps).toHaveText('11');
  await expect(progress).toHaveText(progressBefore);
  await walk(page, 2);
  await page.clock.runFor(350);
  expect((await mapState()).remainingStart).toBeGreaterThan(before.remainingStart);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۳۱ متر به سمت مقصد حرکت کنید.');

  // Pause near the destination and complete the remaining steps after resuming.
  await walk(page, 37);
  await expect(steps).toHaveText('50');
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await pause.click();
  page.once('dialog', dialog => dialog.accept());
  await resume.click();
  await walk(page, 1);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await walk(page, 7);
  await confirmEstimatedArrival(page);
  await expect(state).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
  expect(await page.evaluate(() => [window.gpsCalls, window.motionPermissionRequests])).toEqual([0, 1]);
});

test('a nearby endpoint is named while walking and announces the accessible endpoint', async ({ page }) => {
  const instruction = 'به نزدیک‌ترین نقطهٔ قابل‌دسترسی به باب‌الجواد رسیدید.';
  await setup(page, 40, false, false, { label: { name: 'باب الجواد', kind: 'door', nearby: false }, instruction });
  await walk(page, 30);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۱۹ متر به سمت باب الجواد حرکت کنید.');
  await walk(page, 28);
  await confirmEstimatedArrival(page);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText('پایان مسیر: باب الجواد');
});

test('a nearby endpoint without a name or backend text still gets localized guidance and arrival', async ({ page }) => {
  await setup(page, 40, false, false, { label: null, instruction: '' });
  await walk(page, 30);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۱۹ متر تا انتهای مسیر ادامه دهید.');
  await walk(page, 28);
  await confirmEstimatedArrival(page);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText('پایان مسیر: نزدیک مقصد');
});

test('a multifloor final step is measured from the preceding walk step on the destination floor', async ({ page }) => {
  test.setTimeout(120000);
  await setup(page, 40, false, false, null, true);
  await walk(page, 18);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('[data-navigation-marker="arrived"]')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'))).toBe('0');
  // A normal lift is not a timed escalator, despite a duration in its route segment.
  await page.clock.fastForward(15000);
  expect(await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'))).toBe('0');
  await expect(routing).toHaveAttribute('data-current-step', '1');
  await page.getByRole('button', { name: 'تأیید رسیدن به طبقه مقصد' }).click();
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  expect(await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'))).toBe('1');
  await walk(page, 3, null);
  await expect(routing).toHaveAttribute('data-current-step', '2');
  await walk(page, 57);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('به سمت مقصد حرکت کنید.');
  await walk(page, 1);
  await confirmEstimatedArrival(page);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('[data-navigation-marker="arrived"]')).toHaveAttribute('aria-label', arrivalMessage);
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
});

test('a long final step reports its remaining distance before a reachable destination is announced', async ({ page }) => {
  await setup(page, 200, false, true);
  await walk(page, 50);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۱۶۵ متر به سمت مقصد حرکت کنید.');
  await expect(page.locator('.instruction-text')).not.toHaveText(arrivalMessage);
});

async function openAdminPanel(page, profile) {
  await page.addInitScript(() => {
    sessionStorage.setItem('gp_admin_access_token', 'browser-fixture-only');
  });
  await page.route('**/api/v1/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/admin/navigation-settings')) return route.fallback();
    if (pathname.endsWith('/floors')) return route.fulfill({ json: [{ floor: 0, label: 'همکف' }] });
    const json = pathname.endsWith('/admin/auth/me')
      ? { id: 1, permissions: [], ...profile }
      : { data: [], total: 0 };
    return route.fulfill({ json });
  });
  await page.goto('/#/admin');
  const accountMenu = page.locator('.sidebar-footer');
  await expect(accountMenu.getByText('حساب کاربری', { exact: true })).toBeVisible();
  return accountMenu;
}

test('dashboard administrator opens settings from the account menu and saves independent reroute limits', async ({ page }) => {
  let settings = { policy: DEFAULT_NAVIGATION_POLICY, version: 1, walk_speed_mps: 1.2 };
  let saved = null;
  await page.route('**/api/v1/admin/navigation-settings', async route => {
    const request = route.request();
    expect(request.headers().authorization).toBe('Bearer browser-fixture-only');
    if (request.method() === 'PUT') {
      saved = request.postDataJSON();
      settings = { ...saved, version: settings.version + 1 };
    }
    await route.fulfill({ json: settings });
  });

  const accountMenu = await openAdminPanel(page, {
    roles: ['super_dashboard_admin'], canManageNavigationSettings: true,
  });
  const settingsEntry = accountMenu.getByRole('button', { name: 'تنظیمات', exact: true });
  const form = page.locator('.settings-modal-container');
  await expect(form).toHaveCount(0);
  await settingsEntry.click();

  const limit = form.getByLabel('حد هشدار خطای تجمعی (متر)', { exact: true });
  const accuracy = form.getByLabel('حد خطای GPS برای مسیریابی مجدد (متر)', { exact: true });
  const distance = form.getByLabel('فاصله از مسیر برای مسیریابی مجدد (متر)', { exact: true });
  await expect(limit).toHaveValue('20');
  await expect(accuracy).toHaveValue('6');
  await expect(distance).toHaveValue('12');
  await limit.fill('25');
  await form.getByRole('button', { name: 'مسیر و رسیدن', exact: true }).click();
  const marker = form.locator('[name="marker_snap_m"]');
  await expect(marker).toHaveValue('5');
  await marker.fill('11');
  await expect(form.getByRole('button', { name: 'ذخیره', exact: true })).toBeDisabled();
  await marker.fill('8');
  await form.getByRole('button', { name: 'GPS و مسیریابی مجدد' }).click();
  const receive = form.locator('[name="gps_max_accuracy_m"]');
  await receive.fill('8');
  await accuracy.fill('9');
  await expect(form.getByRole('alert')).toContainText('مسیریابی مجدد');
  await expect(form.getByRole('button', { name: 'ذخیره', exact: true })).toBeDisabled();
  expect(saved).toBeNull();
  await receive.fill('25');
  await accuracy.fill('5');
  await distance.fill('15');
  await form.getByRole('button', { name: 'ذخیره', exact: true }).click();
  await expect(form.getByRole('status')).toContainText('ذخیره شد');
  expect(saved).toEqual({
    policy: { ...DEFAULT_NAVIGATION_POLICY, marker_snap_m: 8, warning_uncertainty_m: 25, reroute_gps_accuracy_m: 5, reroute_distance_m: 15 },
    version: 1,
    walk_speed_mps: 1.2,
  });

  await form.getByRole('button', { name: 'بستن', exact: true }).click();
  await expect(form).toHaveCount(0);
  await settingsEntry.click();
  await expect(limit).toHaveValue('25');
  await expect(marker).toHaveValue('8');
  await expect(accuracy).toHaveValue('5');
  await expect(distance).toHaveValue('15');
});

test('admin can calibrate only guidance rotation and reopen the saved value', async ({ page }) => {
  let settings = { policy: DEFAULT_NAVIGATION_POLICY, version: 1, walk_speed_mps: 1.2,
    options_version: OPTIONS_VERSION, options: OPTION_DEFAULTS };
  const writes = [];
  await page.route('**/api/v1/admin/navigation-settings', async route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      writes.push(body);
      settings = { ...body, version: settings.version + 1 };
    }
    await route.fulfill({ json: settings });
  });
  const menu = await openAdminPanel(page, { roles: ['super_dashboard_admin'], canManageNavigationSettings: true });
  const form = page.locator('.navigation-settings-form');
  const open = async () => {
    await menu.getByRole('button', { name: 'تنظیمات', exact: true }).click();
    await form.getByRole('button', { name: 'نقشه و تصویر' }).click();
  };
  await open();
  const field = form.getByLabel('چرخش شمال محلی تصاویر راهنما (درجه)', { exact: true });
  await expect(field).toHaveValue('49');
  await expect(field).toHaveAttribute('step', '0.01');
  await field.fill('49.001');
  await expect(form.locator('[type=submit]')).toBeDisabled();
  await field.fill('181');
  await expect(form.locator('[type=submit]')).toBeDisabled();
  await field.fill('49.02');
  await form.locator('[type=submit]').click();
  await expect(form.getByRole('status')).toContainText('ذخیره شد');
  expect(writes).toHaveLength(1);
  expect(writes[0].options).toEqual({ ...OPTION_DEFAULTS, guidance_local_north_offset_deg: 49.02 });
  expect(writes[0].policy).toEqual(DEFAULT_NAVIGATION_POLICY);
  await form.getByRole('button', { name: 'بستن', exact: true }).click();
  await expect(form).toHaveCount(0);
  await open();
  await expect(field).toHaveValue('49.02');
});

test('another dashboard administrator cannot open navigation settings from the account menu', async ({ page }) => {
  let settingsRequests = 0;
  await page.route('**/api/v1/admin/navigation-settings', route => {
    settingsRequests++;
    return route.fulfill({ status: 403 });
  });
  const accountMenu = await openAdminPanel(page, {
    roles: ['super_dashboard_admin'], canManageNavigationSettings: false,
  });
  await expect(accountMenu.getByRole('button', { name: 'تنظیمات', exact: true })).toHaveCount(0);
  await expect(page.locator('.settings-modal-container')).toHaveCount(0);
  expect(settingsRequests).toBe(0);
});


async function rngCamera(page) {
  await expect.poll(async () => {
    await page.clock.runFor(400);
    return page.evaluate(() => window.rngMap && !window.rngMap.isMoving());
  }).toBe(true);
  return page.evaluate(() => {
    const map = window.rngMap;
    const marker = document.querySelector('[data-navigation-marker="active"]').getBoundingClientRect();
    return {
      zoom: map.getZoom(), pitch: Math.round(map.getPitch()), bearing: map.getBearing(),
      center: map.getCenter().toArray(), floor: sessionStorage.haramCurrentFloor,
      marker: [marker.x + marker.width / 2, marker.y + marker.height / 2].map(Math.round)
    };
  });
}

// Read the displayed transform, rather than the intended navigation heading.
const compassBearing = page => page.locator('.rng-compass-icon').evaluate(icon => {
  const matrix = new DOMMatrixReadOnly(getComputedStyle(icon).transform);
  return (Math.atan2(matrix.b, matrix.a) * 180 / Math.PI + 360) % 360;
});

test('the compass needle shows geographic north through MapLibre rotations', async ({page}) => {
  await setup(page, 40, true, true);
  await rngCamera(page);
  const control = page.locator('.rng-map-controls button[aria-pressed]');
  for (const [bearing, north] of [[0,0],[90,270],[180,180],[270,90]]) {
    await page.evaluate(b => window.rngMap.jumpTo({bearing:b}), bearing);
    await expect.poll(() => compassBearing(page)).toBeCloseTo(north, 3);
    await expect(control).toHaveAttribute('aria-pressed','true');
  }
  await page.evaluate(() => window.rngMap.easeTo({bearing:45,duration:300}));
  await page.clock.runFor(450);
  await expect.poll(() => compassBearing(page)).toBeCloseTo(315, 3);
});

test.describe('RNG map controls', () => {
  test.use({ hasTouch: true });

  test('pitch and zoom preserve the navigation frame, pause, resume and full route return', async ({ page }) => {
    await setup(page, 217, true, false, null, false, false, null, false, null, 'long-left');
    let requests = 0;
    page.on('request', request => { if (request.url().endsWith('/routing/route')) requests++; });
    const controls = page.locator('.rng-map-controls');
    const view = controls.getByRole('button', { name: 'تغییر نمای نقشه' });
    const zoomIn = controls.getByRole('button', { name: 'بزرگ‌نمایی' });
    const zoomOut = controls.getByRole('button', { name: 'کوچک‌نمایی' });
    const state = page.locator('.routing-page');
    await expect(controls.locator('button')).toHaveCount(3);
    const start = await rngCamera(page);
    expect(start).toMatchObject({ pitch: 60, zoom: 20 });
    expect(start.bearing).toBeCloseTo(49, 0);
    await expect(view).toHaveAttribute('aria-pressed', 'true');
    await view.click();
    await expect(view).toHaveAttribute('aria-pressed', 'false');
    const flat = await rngCamera(page);
    expect(flat).toMatchObject({ pitch: 0, zoom: 20, marker: start.marker, floor: start.floor });
    expect(flat.bearing).toBeCloseTo(start.bearing);
    await expect.poll(() => compassBearing(page)).toBeCloseTo((360-flat.bearing)%360, 2);
    flat.center.forEach((value, i) => expect(value).toBeCloseTo(start.center[i], 7));
    await zoomIn.click();
    const zoomed = await rngCamera(page);
    expect(zoomed).toMatchObject({ pitch: 0, zoom: 21 });
    await expect.poll(() => compassBearing(page)).toBeCloseTo((360-zoomed.bearing)%360, 2);
    await zoomOut.click();
    await zoomOut.click();
    await view.click();
    expect(await rngCamera(page)).toMatchObject({ pitch: 60, zoom: 19 });
    await view.click();
    await walk(page, 7, 49);
    const moved = await rngCamera(page);
    expect(moved).toMatchObject({ pitch: 0, zoom: 19 });
    expect(moved.center[0]).toBeGreaterThan(start.center[0]);
    await expect(state).toHaveAttribute('data-navigation-mode', 'live');
    await expect(state).toHaveAttribute('data-current-step', '0');
    await page.locator('.rng-pause-button').click();
    await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
    expect(await rngCamera(page)).toMatchObject({ pitch: 0, zoom: 19 });
    await view.click();
    expect(await rngCamera(page)).toMatchObject({ pitch: 60, zoom: 19 });
    await page.locator('.info-toggle').click();
    await page.getByRole('button', { name: 'نمای کل مسیر' }).click();
    await expect(controls).toHaveCount(0);
    await page.clock.runFor(900);
    expect(await page.evaluate(() => window.rngMap.getZoom())).toBeLessThanOrEqual(16);
    await page.locator('.return-to-route-button2').click();
    await page.locator('.info-toggle').click();
    expect(await rngCamera(page)).toMatchObject({ pitch: 60, zoom: 19 });
    await view.click();
    await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.rngPausedNavigation)))
      .toMatchObject({ is3DView: false, navigationZoom: 19 });
    page.once('dialog', dialog => dialog.accept());
    await page.locator('.rng-pause-button').click();
    await expect(state).toHaveAttribute('data-navigation-mode', 'live');
    expect(await rngCamera(page)).toMatchObject({ pitch: 0, zoom: 19 });
    expect(requests).toBe(0);
  });

  test('a GPS reroute keeps the selected camera and follows the new origin', async ({ page }) => {
    const calls = await recoveryTrip(page, {}, null, false, false, true);
    await page.getByRole('button', { name: 'تغییر نمای نقشه' }).click();
    await page.getByRole('button', { name: 'کوچک‌نمایی' }).click();
    expect(await rngCamera(page)).toMatchObject({ pitch: 0, zoom: 19 });
    for (let north = 0; north <= 26; north += 2) {
      await page.clock.fastForward(1450);
      await page.evaluate(n => window.sendWalkingGps(n, 3, n > 20 ? 16 : 12), north);
      await page.clock.runFor(100);
    }
    await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin).source)).toBe('gps');
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
    expect(calls).toHaveLength(1);
    const moved = await rngCamera(page);
    expect(moved).toMatchObject({ pitch: 0, zoom: 19 });
    expect(moved.center[0]).toBeCloseTo(calls[0].origin.lon, 6);
    expect(moved.center[1]).toBeCloseTo(calls[0].origin.lat, 6);
  });

  test('manual correction uses its own camera and the replacement route restores the chosen view', async ({ page }) => {
    const calls = await recoveryTrip(page, { warning_uncertainty_m: 12 }, null, false, false, true);
    const controls = page.locator('.rng-map-controls');
    await controls.getByRole('button', { name: 'تغییر نمای نقشه' }).click();
    await controls.getByRole('button', { name: 'بزرگ‌نمایی' }).click();
    expect(await rngCamera(page)).toMatchObject({ pitch: 0, zoom: 21 });
    await walk(page, 11);
    const sheet = page.locator('.rng-walk-sheet');
    await sheet.locator('.rng-sheet-secondary').click();
    await sheet.locator('[data-method=map]').click();
    await expect(page.locator('.rng-map-pin')).toBeVisible();
    await expect(controls).toHaveCount(0);
    expect(await page.evaluate(() => {
      const map = window.rngMap;
      return [map.getZoom(), map.getPitch(), Math.abs(map.getBearing()), map.getPadding().top, map.dragPan.isEnabled()];
    })).toEqual([19, 0, 0, 0, true]);
    await page.locator('.map-container-rng canvas.maplibregl-canvas').click({ position: { x: 120, y: 120 } });
    await sheet.locator('.rng-sheet-main').click();
    await expect(sheet).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin).source)).toBe('manual');
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
    expect(calls).toHaveLength(1);
    expect(await rngCamera(page)).toMatchObject({ pitch: 0, zoom: 21 });
  });

  test('two-finger zoom stays centered and survives walking updates', async ({ page }) => {
    await setup(page, 80, true);
    const before = await rngCamera(page);
    const canvas = await page.locator('.map-container-rng canvas.maplibregl-canvas').boundingBox();
    const touch = await page.context().newCDPSession(page);
    for (const radius of [90, 75, 58, 45, 0]) {
      await touch.send('Input.dispatchTouchEvent', {
        type: radius === 90 ? 'touchStart' : radius ? 'touchMove' : 'touchEnd',
        touchPoints: radius ? [-1, 1].map(side => ({
          x: canvas.x + canvas.width / 2 + side * radius, y: canvas.y + canvas.height / 2 + side * (90 - radius) / 3
        })) : []
      });
      await page.clock.runFor(100);
    }
    const pinched = await rngCamera(page);
    expect(pinched.zoom).toBeLessThan(before.zoom - 0.4);
    await walk(page, 8);
    const moved = await rngCamera(page);
    expect(moved.center[1]).toBeGreaterThan(before.center[1]);
    expect(moved.zoom).toBeCloseTo(pinched.zoom, 4);
    expect(pinched.marker).toEqual(before.marker);
    expect(pinched.pitch).toBe(before.pitch);
    expect(pinched.bearing).toBeCloseTo(before.bearing);
  });

  test('controls stay between the guide photo and pause / QR in both panel states', async ({ page }) => {
    await setup(page, 80);
    await page.route('**/api/v1/landmark-view-image?*', route => route.fulfill({ json: {
      status: 'MATCH', source: 'guidance_points', image: { url: '/guide-photo.svg' }
    } }));
    await page.route('**/guide-photo.svg', route => route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>' }));
    await page.clock.runFor(2000);
    await expect(page.locator('.live-landmark-image')).toBeVisible();
    const controls = page.locator('.rng-map-controls');
    const check = () => expect.poll(() => controls.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const photo = document.querySelector('.live-image-container').getBoundingClientRect();
      const actions = document.querySelector('.rng-pause-actions').getBoundingClientRect();
      const { gap, visibility } = getComputedStyle(element);
      const targets = [...element.children].map(button => {
        const box = button.getBoundingClientRect();
        const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { square: box.width > 0 && box.width === box.height, hit: button.contains(center) };
      });
      // Measure from the controls after their top inset, and reserve the map controls' gap.
      const rowHeight = element.firstElementChild.getBoundingClientRect().height + parseFloat(gap);
      if (actions.top - bounds.top < rowHeight) {
        return element.dataset.layout === 'hidden' && visibility === 'hidden' && targets.every(target => !target.hit);
      }
      return visibility === 'visible' && bounds.top >= photo.bottom && bounds.bottom < actions.top && bounds.left < 20 &&
        targets.every(target => target.square && target.hit);
    })).toBe(true);
    await check();
    await page.locator('.rng-photo-size').click();
    await check();
    await page.locator('.info-toggle').click();
    await check();
    await page.setViewportSize({ width: 320, height: 640 });
    await check();
    await page.locator('.info-toggle').click();
    await expect(controls).toBeVisible();
    await check();
  });
});

test('RNG follows the user lower on the screen at zoom 20, including while paused and after resize', async ({ page }) => {
  await setup(page, 46, true);
  const markerPosition = () => page.evaluate(() => {
    const map = window.rngMap;
    if (!map || map.isMoving()) return null;
    const canvas = map.getCanvas().getBoundingClientRect();
    const marker = document.querySelector('[data-navigation-marker="active"]').getBoundingClientRect();
    return {
      zoom: map.getZoom(),
      relativeY: (marker.y + marker.height / 2 - canvas.y) / canvas.height,
      centerLat: map.getCenter().lat,
      height: canvas.height,
    };
  });

  async function checkCamera() {
    await expect.poll(async () => {
      await page.clock.runFor(400);
      const current = await markerPosition();
      if (!current) return null;
      return { zoom: current.zoom, lowerOnMap: current.relativeY >= 0.68 && current.relativeY <= 0.76 };
    }).toEqual({ zoom: 20, lowerOnMap: true });
    return markerPosition();
  }

  await page.route('**/api/v1/landmark-view-image?*', route => route.fulfill({ json: {
    status: 'MATCH', source: 'guidance_points', image: { url: '/camera-test.svg' }
  } }));
  await page.route('**/camera-test.svg', route => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>' }));
  await page.clock.runFor(2000);
  await expect(page.locator('.live-landmark-image')).toBeVisible();
  const start = await checkCamera();
  await walk(page, 9);
  const moved = await checkCamera();
  expect(moved.centerLat).toBeGreaterThan(start.centerLat);

  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  const paused = await checkCamera();
  expect(paused.centerLat).toBeCloseTo(moved.centerLat, 7);
  await page.locator('.rng-photo-size').click();
  const resized = await checkCamera();
  expect(resized.height).toBeLessThan(paused.height);
  expect(resized.centerLat).toBeCloseTo(paused.centerLat, 7);
});

test('RNG compact guide shows complete text and matching turn arrows on a mobile route', async ({ page }, testInfo) => {
  const instruction = 'از معبر عبوری باب الجواد و صحن به صحن پیامبر اعظم بروید.';
  await setup(page, 60, true, false, null, false, false, null, false, null, instruction);
  const panel = page.locator('.info-modal.closed');
  const current = page.locator('.routing-page');
  const start = await current.getAttribute('data-current-step');
  await expect(panel.locator('.instruction-text')).toHaveText(instruction);
  await expect(panel.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'right');
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 780 });
    const text = panel.locator('.instruction-text');
    const box = await text.boundingBox();
    expect(box.height).toBeGreaterThan(32);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(780);
    expect(await text.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    expect((await panel.boundingBox()).height).toBeLessThan(135);
    expect((await page.locator('.map-container-rng').boundingBox()).height).toBeGreaterThan(350);
  }
  await page.screenshot({ path: testInfo.outputPath('rng-guide.png') });
  await panel.locator('.rng-browse').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('li[aria-current="step"]')).toContainText(instruction);
  await expect(dialog.locator('li svg').nth(0)).toHaveAttribute('data-direction', 'right');
  await expect(dialog.locator('li svg').nth(1)).toHaveAttribute('data-direction', 'left');
  await page.screenshot({ path: testInfo.outputPath('rng-step-list.png') });
  await dialog.getByRole('button', { name: 'بستن' }).click();
  await expect(current).toHaveAttribute('data-current-step', start);
  for (const bearing of [0, 90]) {
    await page.evaluate(b => {
      const map = window.rngMap;
      const bend = map.getSource('remaining-route').serialize().data.geometry.coordinates[1];
      map.jumpTo({ bearing: b, pitch: 60, center: bend });
    }, bearing);
    await expect.poll(() => arrowAlignment(page, 'right', 1)).toEqual({ anchor: true, tip: true, width: true });
  }
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  await panel.locator('.direction-icon-rng').click();
  await expect(panel.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'left');
  await expect(current).toHaveAttribute('data-current-step', start);
});

async function visibleRouteArrows(page) {
  return page.evaluate(() => (window.rngMap?.getSource('remaining-route-turns')?.serialize().data.features ?? [])
    .filter(feature => feature.properties.part === 'head').map(feature => feature.properties.direction));
}

async function arrowAlignment(page, direction, vertex) {
  return page.evaluate(({ direction, vertex }) => {
    const map = window.rngMap;
    const source = map?.getSource('remaining-route-turns');
    const feature = source?.serialize().data.features.find(f => f.properties.part === 'head' && f.properties.direction === direction);
    const line = map?.getSource('remaining-route')?.serialize().data.geometry?.coordinates;
    if (!feature || !line?.[vertex + 1]) return null;
    const [shoulder, tip] = feature.geometry.coordinates[0].map(point => map.project(point));
    const shaft = source.serialize().data.features
      .filter(f => f.properties.part === 'shaft')
      .map(f => f.geometry.coordinates.map(point => map.project(point)))
      .find(([, bend]) => Math.hypot(bend.x - map.project(line[vertex]).x,
        bend.y - map.project(line[vertex]).y) < 1);
    if (!shaft) return null;
    const [start, bend] = shaft;
    const before = map.project(line[vertex - 1]);
    const at = map.project(line[vertex]), after = map.project(line[vertex + 1]);
    const dx = after.x - at.x, dy = after.y - at.y;
    const length = Math.hypot(dx, dy);
    const foot = ((tip.x - at.x) * dx + (tip.y - at.y) * dy) / length;
    const lateral = Math.abs((tip.x - at.x) * dy - (tip.y - at.y) * dx) / length;
    return {
      anchor: Math.hypot(bend.x - at.x, bend.y - at.y) < 1
        && Math.hypot(start.x - at.x, start.y - at.y) > 1
        && Math.abs((start.x - at.x) * (before.y - at.y) - (start.y - at.y) * (before.x - at.x))
          / Math.hypot(before.x - at.x, before.y - at.y) < 1,
      tip: foot > 1 && foot <= length + 1 && lateral < 1,
      width: Math.abs((shoulder.x - at.x) * dy - (shoulder.y - at.y) * dx) / length > 4
    };
  }, { direction, vertex });
}

for (const [route, incoming, outgoing] of [['long-left', 49, 26], ['long-right', 0, 90]]) {
  test(`turn arrow follows both long legs when the camera rotates past them (${route})`, async ({ page }) => {
    await setup(page, 217, true, false, null, false, false, null, false, null, route);
    await page.clock.runFor(600);
    const line = await page.evaluate(() => window.rngMap.getSource('remaining-route').serialize().data.geometry.coordinates);
    const [before, bend, after] = line;
    const approach = bend.map((v, i) => v + (before[i] - v) * 19 / 107);
    for (const [pitch, bearing, center] of [
      [60, incoming, approach], [60, outgoing + 180, bend], [45, incoming + 20, bend], [0, incoming, bend]
    ]) {
      await page.evaluate(view => window.rngMap.jumpTo(view), { pitch, bearing, center, zoom: 20 });
      await expect.poll(() => page.evaluate(({ before, bend, after }) => {
        const map = window.rngMap;
        const features = map.getSource('remaining-route-turns')?.serialize().data.features ?? [];
        const part = name => features.find(f => f.properties.part === name)?.geometry.coordinates;
        if (!part('shaft') || !part('head')) return null;
        const [start, anchor] = part('shaft');
        const [left, tip, right] = part('head')[0];
        // Check the side of the bend on the ground. A distant endpoint can project
        // onto the opposite ray even though a screen collinearity check passes.
        const follows = (point, end) => (point[0] - bend[0]) * (end[0] - bend[0])
          + (point[1] - bend[1]) * (end[1] - bend[1]) > 0;
        const pixels = (a, b) => Math.round(map.project(a).dist(map.project(b)) * 10) / 10;
        return { incoming: follows(start, before), outgoing: follows(tip, after),
          anchor: pixels(anchor, bend), tail: pixels(start, bend), tip: pixels(bend, tip), width: pixels(left, right) };
      }, { before, bend, after }), { message: `pitch ${pitch}, bearing ${bearing}` })
        .toEqual({ incoming: true, outgoing: true, anchor: 0, tail: 12, tip: 19, width: 14 });
    }
    expect(await page.evaluate(() => window.rngMap.getSource('remaining-route').serialize().data.geometry.coordinates)).toEqual(line);
  });
}

test('final walk shows the next bend and clears passed turns without announcing arrival', async ({ page }) => {
  await setup(page, 60, true, false, null, false, false, null, false, null, 'final-bends');
  const panel = page.locator('.current-guide');
  const action = panel.locator('.rng-action');
  const step = await page.locator('.routing-page').getAttribute('data-current-step');
  await expect.poll(() => visibleRouteArrows(page)).toContain('right');
  await expect(panel.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'right');
  await expect(action).toHaveText('۲۰ متر دیگر، پیچ به راست');
  await panel.locator('.rng-browse').click();
  await expect(page.getByRole('dialog')).toContainText('پیچ به راست، سپس پیچ به چپ');
  await page.getByRole('dialog').getByRole('button', { name: 'بستن' }).click();
  await expect(panel.locator('.instruction-text')).toHaveText('۶۰ متر به سمت مقصد حرکت کنید.');
  await walk(page, 30, 0);
  await expect(action).toContainText('متر دیگر، پیچ به چپ');
  await expect(panel.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'left');
  // Face the second leg: its bend was outside the narrow viewport while facing north.
  await page.evaluate(() => window.rngMap.jumpTo({ bearing: 90 }));
  await expect.poll(() => visibleRouteArrows(page)).toEqual(['left']);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-current-step', step);
  await walk(page, 30, 90);
  await expect.poll(() => visibleRouteArrows(page)).toEqual([]);
  await expect(action).toHaveText('مسیر را ادامه دهید.');
  await expect(panel.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'up');
  await expect(panel.locator('.instruction-text')).not.toHaveText(arrivalMessage);
});

test('gradual bend has one shared panel and map arrow anchored on the projected curve', async ({ page }) => {
  await setup(page, 40, true, false, null, false, false, null, false, null, 'gradual');
  await expect.poll(() => visibleRouteArrows(page)).toEqual(['right']);
  await expect(page.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'right');
  await expect(page.locator('.rng-action')).toHaveText('۲۰ متر دیگر، پیچ به راست');
  await expect.poll(() => arrowAlignment(page, 'right', 2)).toEqual({ anchor: true, tip: true, width: true });
});

test('only the next of two close bends is shown even when zoomed in', async ({ page }) => {
  await setup(page, 36, true, false, null, false, false, null, false, null, 'close-bends');
  await page.clock.runFor(500);
  for (const bearing of [0, 90]) {
    await page.evaluate(b => window.rngMap.jumpTo({ bearing: b, pitch: 60 }), bearing);
    await expect.poll(() => visibleRouteArrows(page)).toEqual(['right']);
  }
  await page.evaluate(() => window.rngMap.jumpTo({ zoom: 22, pitch: 0, bearing: 0,
    center: window.rngMap.getSource('remaining-route').serialize().data.geometry.coordinates[1] }));
  await expect.poll(() => visibleRouteArrows(page)).toEqual(['right']);
  await page.evaluate(() => window.rngMap.jumpTo({ zoom: 20, pitch: 60 }));
  const panel = page.locator('.direction-icon-rng svg');
  for (let i = 0; i < 24 && await panel.getAttribute('data-direction') === 'right'; i++) {
    await walk(page, 1, 0);
  }
  await expect(panel).toHaveAttribute('data-direction', 'left');
  await expect.poll(() => visibleRouteArrows(page)).toEqual(['left']);
});

test('first 24 degree bend is drawn on the route before and during pause', async ({ page }) => {
  await setup(page, 30, true, false, null, false, false, null, false, null, 'first-bend');
  const panel = page.locator('.direction-icon-rng svg');
  await expect(panel).toHaveAttribute('data-direction', 'bend-right');
  await expect.poll(() => visibleRouteArrows(page)).toEqual(['bend-right']);
  await expect.poll(() => page.evaluate(() => {
    const map = window.rngMap;
    const source = map.getSource('remaining-route-turns');
    const features = source.serialize().data.features;
    const arrow = features.find(feature => feature.properties.part === 'head');
    const shaft = features.find(feature => feature.properties.part === 'shaft');
    if (!arrow || !shaft) return false;
    const outline = features.find(feature => feature.properties.part === 'outline');
    if (arrow.geometry.type !== 'Polygon' || shaft.geometry.type !== 'LineString' || !outline || features.length !== 3) return false;
    const [wing, tip, otherWing] = arrow.geometry.coordinates[0].map(point => map.project(point));
    const headCenter = [(wing.x + tip.x + otherWing.x) / 3, (wing.y + tip.y + otherWing.y) / 3];
    const [start, bend] = shaft.geometry.coordinates.map(point => map.project(point));
    const shaftCenter = [(start.x + bend.x) / 2, (start.y + bend.y) / 2];
    const [, outlineTip] = outline.geometry.coordinates[0].map(point => map.project(point));
    const outlineEdge = [(outlineTip.x + tip.x) / 2, (outlineTip.y + tip.y) / 2];
    return map.queryRenderedFeatures(headCenter, { layers: ['remaining-route-turn-head'] }).length > 0
      && map.queryRenderedFeatures(outlineEdge, { layers: ['remaining-route-turn-head-outline'] }).length > 0
      && map.queryRenderedFeatures(shaftCenter, { layers: ['remaining-route-turn-arrow'] }).length > 0;
  })).toBe(true);
  await expect.poll(() => arrowAlignment(page, 'bend-right', 1)).toEqual({ anchor: true, tip: true, width: true });
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  await expect(page.getByRole('button', { name: 'ادامه مسیر', exact: true })).toBeVisible();
  await expect(page.getByText('راهنمای مسیر متوقف است', { exact: true })).toHaveCount(0);
  await expect.poll(() => arrowAlignment(page, 'bend-right', 1)).toEqual({ anchor: true, tip: true, width: true });
});

test('solid turn head continues along the route past a short first exit segment', async ({ page }) => {
  await setup(page, 30, true, false, null, false, false, null, false, null, 'short-exit');
  await expect.poll(() => page.evaluate(() => {
    const map = window.rngMap;
    const head = map.getSource('remaining-route-turns')?.serialize().data.features
      .find(feature => feature.properties.part === 'head');
    const line = map.getSource('remaining-route')?.serialize().data.geometry?.coordinates;
    if (!head || !line || line.length < 4) return false;
    const [, tip] = head.geometry.coordinates[0].map(point => map.project(point));
    const start = map.project(line[1]), join = map.project(line[2]), end = map.project(line[3]);
    const dx = end.x - join.x, dy = end.y - join.y;
    const length = Math.hypot(dx, dy);
    const along = ((tip.x - join.x) * dx + (tip.y - join.y) * dy) / length;
    const lateral = Math.abs((tip.x - join.x) * dy - (tip.y - join.y) * dx) / length;
    return along > 1 && lateral < 1 && Math.hypot(tip.x - start.x, tip.y - start.y) > 15;
  })).toBe(true);
});

test('nearby bend beyond the six metre step stays in both guides', async ({ page }) => {
  await setup(page, 60, true, false, null, false, false, null, false, null, 'bend-after-step');
  const panel = page.locator('.current-guide');
  await expect(panel.locator('.instruction-text')).toHaveText('۶ متر به سمت ورودی حرکت کنید.');
  await expect(panel.locator('.rng-action')).toHaveText('۲۰ متر دیگر، پیچ به راست');
  await expect(panel.locator('.direction-icon-rng svg')).toHaveAttribute('data-direction', 'right');
  await expect.poll(() => visibleRouteArrows(page)).toContain('right');
});

test('both RNG panel states open one step list and map preview returns to the same session', async ({ page }, testInfo) => {
  await setup(page, 60, true, false, null, false, false, null, false, null, 'وارد صحن شوید.');
  const rng = page.locator('.routing-page');
  const panel = rng.locator('.info-modal');
  const trigger = rng.getByRole('button', { name: 'گام‌های مسیر', exact: true });
  const list = rng.getByRole('dialog');
  await expect.poll(() => page.evaluate(() => Boolean(window.rngMap))).toBe(true);
  await page.evaluate(() => {
    window.rngSession = document.querySelector('.routing-page');
    const prototype = Object.getPrototypeOf(window.rngMap);
    const addSource = prototype.addSource;
    prototype.addSource = function (id, ...args) {
      if (id === 'rng-preview-step') window.stepPreviewMap = this;
      return addSource.call(this, id, ...args);
    };
  });

  await expect(panel).toHaveClass(/closed/);
  await expect(trigger).toHaveCount(1);
  await trigger.click();
  await expect(list).toBeVisible();
  await list.getByRole('button', { name: 'بستن', exact: true }).click();
  await panel.locator('.info-toggle').click();
  await expect(panel).toHaveClass(/open/);
  await expect(trigger).toHaveCount(1);
  await expect(panel.locator('.rng-browse')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'نمای کل مسیر', exact: true })).toBeVisible();
  await panel.locator('.direction-icon-rng').click();
  await expect(rng).toHaveAttribute('data-current-step', '1');
  await trigger.click();
  await expect(list).toBeVisible();

  const active = await list.locator('li[aria-current="step"] > div').evaluate(el => el.firstChild.textContent);
  await list.getByRole('button', { name: 'پیش‌نمایش گام‌ها روی نقشه', exact: true }).click();
  const preview = page.locator('.rng-preview-page');
  const selectedLine = () => page.evaluate(() => window.stepPreviewMap?.getSource('rng-preview-step')
    ?.serialize().data.features.find(feature => feature.geometry.type === 'LineString')?.geometry.coordinates);
  await expect(page).toHaveURL(/#\/rop$/);
  await expect(rng).toBeHidden();
  await expect(preview.locator('.rng-preview-step-number')).toHaveText('گام ۲');
  await expect(preview.locator('.rng-preview-instruction strong')).toHaveText(active);
  await expect.poll(selectedLine).toBeTruthy();
  expect(await page.evaluate(() => [window.stepPreviewMap.getPaintProperty('rng-preview-step-line', 'line-color'),
    window.stepPreviewMap.getPaintProperty('rng-preview-route-line', 'line-color')])).toEqual(['#7436cc', '#8398aa']);
  await page.screenshot({ path: testInfo.outputPath('step-map-preview.png') });
  const second = await selectedLine();
  await preview.getByRole('button', { name: 'گام قبلی', exact: true }).click();
  await expect(preview.locator('.rng-preview-step-number')).toHaveText('گام ۱');
  await expect(preview.getByRole('button', { name: 'گام قبلی', exact: true })).toBeDisabled();
  await expect.poll(selectedLine).not.toEqual(second);
  await preview.getByRole('button', { name: 'گام بعدی', exact: true }).click();
  await expect.poll(selectedLine).toEqual(second);
  await preview.getByRole('button', { name: 'بازگشت', exact: true }).click();
  await expect(page).toHaveURL(/#\/rng$/);
  await expect(list).toBeVisible();
  await expect(rng).toHaveAttribute('data-current-step', '1');
  expect(await rng.evaluate(el => el === window.rngSession)).toBe(true);
});

test('step map preview browses a floor transfer without changing the live route floor', async ({ page }) => {
  await setup(page, 40, false, false, null, true);
  const rng = page.locator('.routing-page');
  const originalFloor = await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'));
  await rng.getByRole('button', { name: 'گام‌های مسیر', exact: true }).click();
  await rng.getByRole('button', { name: 'پیش‌نمایش گام‌ها روی نقشه', exact: true }).click();
  const preview = page.locator('.rng-preview-page');
  const floor = preview.locator('.rng-preview-floor');
  await expect(floor).toContainText('همکف');
  const next = preview.getByRole('button', { name: 'گام بعدی', exact: true });
  await next.click();
  await expect(preview.locator('.rng-preview-instruction strong')).toHaveText('به طبقه ۱ بروید.');
  await next.click();
  await expect(preview.locator('.rng-preview-instruction strong')).toHaveText('حرکت در طبقهٔ مقصد');
  await expect(floor).toHaveText('طبقه ۱');
  expect(await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'))).toBe(originalFloor);
  await preview.getByRole('button', { name: 'بازگشت', exact: true }).click();
  await expect(rng.getByRole('dialog')).toBeVisible();
});

test('settings help covers every field and preserves edits across tabs and sizes', async ({ page }) => {
  const writes = [];
  await page.route('**/api/v1/admin/navigation-settings', route => {
    if (route.request().method() !== 'GET') writes.push(route.request().method());
    return route.fulfill({ json: { policy: DEFAULT_NAVIGATION_POLICY, version: 1, walk_speed_mps: 1.2 } });
  });
  const menu = await openAdminPanel(page, { roles: ['super_dashboard_admin'], canManageNavigationSettings: true });
  await menu.getByRole('button', { name: 'تنظیمات', exact: true }).click();
  const form = page.locator('.navigation-settings-form');
  const tabs = form.locator('.ns-tabs button');
  await expect(tabs).toHaveCount(3);
  const buttons = form.locator('.ns-label button:visible');
  let count = 0;
  for (const tab of await tabs.all()) {
    await tab.click();
    const rows = await form.locator('.ns-field:visible').evaluateAll(nodes =>
      new Set(nodes.map(node => node.offsetTop)).size);
    expect(rows).toBe(3);
    for (const button of await buttons.all()) {
      await button.click();
      await expect(form.locator('.ns-help p')).not.toBeEmpty();
      count++;
    }
  }
  expect(count).toBe(21);
  await tabs.first().click();
  await form.locator('[name=warning_uncertainty_m]').fill('10');
  await tabs.nth(1).click();
  await expect(form.locator('[type=submit]')).toBeDisabled();
  await form.locator('[name=snap_distance_m]').fill('9');
  await expect(form.locator('[type=submit]')).toBeEnabled();
  await tabs.first().click();
  const speed = form.locator('[name=walk_speed_mps]');
  await speed.fill('4');
  await tabs.nth(1).click();
  await form.locator('[type=submit]').click();
  await expect(speed).toBeFocused();
  await speed.fill('1.2');
  for (const width of [768, 360]) {
    await page.setViewportSize({ width, height: 640 });
    await buttons.last().click();
    await expect(form.locator('[type=submit]')).toBeInViewport();
    expect(await form.locator('.ns-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  expect(writes).toEqual([]);
});


test('walk through a right-angle bend while the estimate is short of the vertex', async ({ page }) => {
  await setup(page, 60, true, true, null, false, false, null, true, null, 'final-bends',
    { gps_max_accuracy_m: 30, gps_progress_accuracy_m: 10, route_window_m: 6, reroute_distance_m: 15 });
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  await page.evaluate(() => window.sendWalkingGps(0, 3, 1200));
  const progress = page.getByTestId('step-diagnostic-progress');
  await walk(page, 28);
  await expect(progress).toHaveText('19.6');
  expect((await rngCamera(page)).bearing).toBeCloseTo(0, 0);
  await walk(page, 14, 90);
  expect(Number(await progress.textContent())).toBeCloseTo(29.8, 0);
  expect((await rngCamera(page)).bearing).toBeCloseTo(90, 0);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
});

test('repeating accurate coordinates give way to walking and GPS regains priority on motion', async ({ page }) => {
  await setup(page, 100, false, true, null, false, false, null, true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  for (let i = 0; i < 20; i++) {
    await page.evaluate(() => window.sendWalkingGps(0, 3));
    await page.clock.runFor(50);
    await walk(page, 1);
  }
  const progress = page.getByTestId('step-diagnostic-progress');
  expect(Number(await progress.textContent())).toBeGreaterThan(7);
  await expect(page.locator('.rng-walk-pill')).toHaveAttribute('data-source', 'dr');
  for (let i = 0; i < 3; i++) {
    await page.clock.runFor(1100);
    await page.evaluate(() => window.sendWalkingGps(14, 3));
  }
  await expect(page.locator('.rng-walk-pill')).toHaveAttribute('data-source', 'gps');
  await expect(progress).toHaveText('14.0');
});

test('after a call a GPS walk retains the original reference for steps without a new fix', async ({ page }) => {
  await setup(page, 80, false, true, null, false, false, null, true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  await page.evaluate(() => window.sendWalkingGps(2, 3));
  await page.clock.runFor(1000);
  const progress = page.getByTestId('step-diagnostic-progress');
  await expect(progress).toHaveText('2.0');
  const hide = hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { value, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  await hide(true);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'paused');
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.rngPausedNavigation));
  await page.clock.fastForward(30000);
  const gpsCalls = await page.evaluate(() => window.gpsCalls);
  await hide(false);
  const pauseButton = page.locator('.rng-pause-button');
  await expect(pauseButton).toHaveAttribute('aria-busy', 'true');
  await page.evaluate(timestamp => window.onGps({ timestamp,
    coords: { latitude: 36.287 + 2/111195, longitude: 59.615, accuracy: 3 }
  }), saved.dr.anchorTimestamp);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(progress).toHaveText('2.0');
  // The clock is paused, so advance through the foreground acquisition deadline.
  await page.clock.fastForward(GPS_OPTIONS.timeout + 1000);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(pauseButton).toHaveAttribute('aria-busy', 'false');
  expect(await page.evaluate(() => window.gpsCalls)).toBe(gpsCalls);
  await page.getByRole('button', { name: 'تلاش دوباره', exact: true }).click();
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  await walk(page, 10);
  // Wait for the tenth sensor event to reach the DOM, with the exact distance.
  await expect(progress).toHaveText('9.0');
  await hide(true);
  const second = await page.evaluate(() => JSON.parse(sessionStorage.rngPausedNavigation));
  expect(second.dr.anchorTimestamp).toBe(saved.dr.anchorTimestamp);
  expect(second.dr.accuracy).toBeGreaterThan(saved.dr.accuracy);
});

for (const scenario of ['distant', 'weak', 'missing', 'gps-lost', 'fresh', 'expired']) {
  test(`manual pause with GPS enabled restores walking safely - ${scenario}`, async ({ page }) => {
    const calls = await recoveryTrip(page);
    const state = page.locator('.routing-page');
    const progress = page.getByTestId('step-diagnostic-progress');
    const gps = async (n, accuracy, east = 0) => {
      await page.clock.runFor(1000);
      await page.evaluate(args => window.sendWalkingGps(...args), [n, accuracy, east]);
      await page.clock.runFor(100);
    };
    if (scenario === 'gps-lost') {
      for (let i = 0; i < 3; i++) await gps(7, 3);
    } else await walk(page, 10);
    await expect(progress).toHaveText('7.0');
    const pause = page.getByRole('button', { name: 'توقف موقت', exact: true });
    await pause.click();
    const saved = () => page.evaluate(() => JSON.parse(sessionStorage.rngPausedNavigation));
    const before = await saved();
    await page.clock.fastForward(scenario === 'expired' ? 1001000 : 8000);
    if (scenario === 'distant') await gps(0, 3, 1200);
    if (scenario === 'weak') await gps(7, 18);
    if (scenario === 'fresh') for (let i = 0; i < 3; i++) await gps(9, 3);
    await page.evaluate(expired => {
      navigator.geolocation.getCurrentPosition = (_ok, fail) => fail({code: 2});
      if (expired) navigator.geolocation.watchPosition = (_ok, fail) => { fail({code: 2}); return 2; };
    }, scenario === 'expired');
    await page.getByRole('button', { name: 'ادامه مسیر', exact: true }).click();
    await page.clock.runFor(250);
    if (scenario === 'expired') {
      await expect(page.getByText(/موقعیت تازه در دسترس نیست/)).toBeVisible();
      await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
      return;
    }
    await expect(state).toHaveAttribute('data-navigation-mode', 'live', { timeout: 3000 });
    await expect(page.getByText(/موقعیت تازه در دسترس نیست/)).toHaveCount(0);
    if (scenario === 'fresh') {
      await expect(progress).toHaveText('9.0');
      return;
    }
    await expect(progress).toHaveText('7.0');
    await walk(page, 10);
    await expect(progress).toHaveText('14.0');
    await pause.click();
    const after = await saved();
    expect(after.dr.anchorTimestamp).toBe(before.dr.anchorTimestamp);
    expect(after.dr.distance - before.dr.distance).toBeCloseTo(7);
    expect(after.dr.accuracy).toBeGreaterThan(before.dr.accuracy);
    expect(calls).toHaveLength(0);
    await page.getByRole('button', { name: 'ادامه مسیر', exact: true }).click();
    for (let i = 0; i < 3; i++) await gps(15, 3);
    await expect(progress).toHaveText('15.0');
    await expect(page.locator('.rng-walk-pill')).toHaveAttribute('data-source', 'gps');
  });
}

test('C11: expired walking sources request position review', async ({ page }) => {
  await setup(page, 120, false, true, null, false, true, null, true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.sendWalkingGps(0, 3));
    await page.clock.runFor(1100);
  }
  const progress = page.getByTestId('step-diagnostic-progress');
  const before = await progress.textContent();
  await page.clock.runFor(25000);
  await expect(page.locator('.rng-walk-sheet')).toHaveAttribute('data-phase', 'confirm');
  await expect(progress).toHaveText(before);
  const sheet = page.locator('.rng-walk-sheet');
  await sheet.locator('.rng-sheet-main').click();
  // Three samples recover the GPS track, but only the last is accepted.
  for (let i=0; i<3; i++) {
    await page.evaluate(() => window.sendWalkingGps(1, 3));
    await page.clock.runFor(1000);
  }
  await expect(progress).toHaveText('1.0');
  await page.clock.fastForward(20000);
  await page.clock.runFor(1500);
  await expect(sheet).toHaveCount(0);
  for (let i=0; i<6; i++) {
    await page.evaluate(n => window.sendWalkingGps(n, 3), 2+i);
    await page.clock.runFor(1100);
  }
  await expect(progress).toHaveText('7.0');
  await page.clock.fastForward(20000);
  await page.clock.runFor(1500);
  await expect(sheet).toHaveAttribute('data-phase', 'confirm');
});

test('E8: a replacement ending at a different destination is rejected', async ({ page }) => {
  await recoveryTrip(page, { gps_progress_accuracy_m: 5 });
  let requests = 0;
  await page.route('**/api/v1/routing/route', async route => {
    const body = route.request().postDataJSON();
    requests++;
    const coordinates = [[body.origin.lon, body.origin.lat],
      [body.destination.lon + 0.001, body.destination.lat]];
    await route.fulfill({ json: {
      geo: { type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: { floor: 0 } },
      steps: coordinates.map(([lon, lat], index) => ({ type: index ? 'stepArriveDestination' : 'stepStart',
        floor: 0, routeM: index, coord: { lat, lon } }))
    } });
  });
  const snapshot = () => page.evaluate(() => [sessionStorage.routeGeo, sessionStorage.routeSteps, sessionStorage.destination]);
  const before = await snapshot();
  const send = async (n, east) => {
    await page.clock.runFor(1600);
    await page.evaluate(([n, east]) => window.sendWalkingGps(n, 3, east), [n, east]);
    await page.clock.runFor(100);
  };
  for (let n = 0; n <= 24; n += 3) await send(n, 11);
  for (const n of [26, 28, 30]) await send(n, 16);
  await expect.poll(() => requests).toBeGreaterThan(0);
  await page.clock.runFor(1000);
  expect(await snapshot()).toEqual(before);
});

test('compass bursts and repeated GPS at the start allow directed steps without a render loop', async ({ page }) => {
  const errors = [];
  page.on('console', message => {
    if (message.text().includes('Maximum update depth exceeded')) errors.push(message.text());
  });
  await setup(page, 120, true, true, null, false, true, null, true);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1200)));
  for (let i=0; i<3; i++) {
    await page.evaluate(() => window.sendWalkingGps(0, 3));
    await page.clock.runFor(1000);
  }
  for (let i=0; i<8; i++) {
    await page.evaluate(() => {
      for (let j=0; j<30; j++) window.compass(j%2);
      window.compass(0);
      window.walkCycle(false);
    });
    await page.clock.runFor(600);
  }
  expect(Number(await page.getByTestId('step-diagnostic-progress').textContent())).toBeGreaterThan(3);
  await expect(page.locator('.rng-walk-sheet')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('DR retries a lost walkable snapshot, follows a retreat and reroutes once on real departure', async ({page}) => {
  test.setTimeout(120000);
  const responses = [];
  page.on('response', r => {
    if (r.url().includes('/routing/walkable-areas?')) responses.push(r.status());
  });
  const diagnostics = new Set();
  page.on('console', message => {
    const line=message.text();
    if(line.startsWith('[GP-NAV] ')) diagnostics.add(JSON.parse(line.slice('[GP-NAV] '.length)).event);
  });
  const calls = await recoveryTrip(page, {}, null, true, true);
  await page.clock.runFor(2500);
  await expect.poll(() => responses).toContain(200);
  const progress = page.getByTestId('step-diagnostic-progress');
  await walk(page, 20);
  await expect(progress).toHaveText('14.0');
  await walk(page, 6, 145);
  await expect.poll(async () => Number(await progress.textContent())).toBeLessThan(11);
  expect(calls).toHaveLength(0);
  await walk(page, 60, 90);
  await expect.poll(() => calls.length).toBe(1);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin).source)).toBe('dead_reckoning');
  expect(calls[0].origin.lon).toBeGreaterThan(59.6152);
  await expect.poll(() => ['geometry.failed','geometry.ready','sensor.event','walking.decision',
    'dr.departureBlocked','dr.departureEligible','reroute.request','reroute.response','reroute.committed']
    .filter(event => !diagnostics.has(event))).toEqual([]);
});

test('steady departure on live ground triggers one DR request despite accumulated drift', async ({page})=>{
  test.setTimeout(120000);
  const calls=await recoveryTrip(page,{drift_per_meter:.5});
  await walk(page,40,90);
  expect(calls).toHaveLength(0);
  // 47.6 m lateral, 33.8 m uncertainty: the absolute gap is still below 15 m.
  await walk(page,28,90);
  await expect.poll(()=>calls.length).toBe(1);
  await expect.poll(()=>page.evaluate(()=>JSON.parse(sessionStorage.origin).source)).toBe('dead_reckoning');
  expect(calls[0].origin.lon).toBeGreaterThan(59.6154);
});


function preparationStatuses(page) {
  const statuses = [];
  page.on('console', message => {
    const line = message.text();
    if (!line.startsWith('[GP-NAV] ')) return;
    const event = JSON.parse(line.slice('[GP-NAV] '.length));
    if (event.event === 'geometry.preparation') statuses.push(event.status);
  });
  return statuses;
}

const internetWarning = 'اینترنت قطع شده است. ممکن است راهنمایی و اصلاح مسیر محدود شود.';

test('route preview prepares geometry silently and activation reuses the same snapshot', async ({page}) => {
  let requests = 0;
  const statuses = preparationStatuses(page);
  await setup(page, 40, false, false, null, false, false, null, false, null,
    null, {}, false, true, {previewOnly:true,onRequest:()=>{requests++;}});
  await expect.poll(()=>statuses.at(-1)).toBe('ready');
  await expect(page.locator('#rng-geometry-status')).toHaveCount(0);
  await expect(page.locator('.start-routing-button')).toHaveText('شروع مسیریابی');
  expect(requests).toBe(1);
  await startPreview(page);
  await expect(page.locator('#rng-geometry-status')).toHaveCount(0);
  await expect(page.getByText(internetWarning,{exact:true})).toHaveCount(0);
  expect(requests).toBe(1);
  await walk(page, 5);
  expect(requests).toBe(1);
});

test('a slow geometry request neither changes the start button nor blocks a valid start', async ({page}) => {
  let requests = 0, release;
  const gate = new Promise(resolve=>{release=resolve;});
  const statuses = preparationStatuses(page);
  try {
    await setup(page, 40, false, false, null, false, false, null, false, null,
      null, {}, false, true, {previewOnly:true,onRequest:async()=>{requests++;await gate;}});
    await expect.poll(()=>requests).toBe(1);
    await expect.poll(()=>statuses.at(-1)).toBe('preparing');
    await expect(page.locator('#rng-geometry-status')).toHaveCount(0);
    await expect(page.locator('.start-routing-button')).toHaveText('شروع مسیریابی');
    await startPreview(page);
    await expect(page.getByText(internetWarning,{exact:true})).toHaveCount(0);
    await expect(page.locator('#rng-geometry-status')).toHaveCount(0);
    expect(requests).toBe(1);
    release();
    await expect.poll(()=>statuses.at(-1)).toBe('ready');
    expect(requests).toBe(1);
  } finally { release(); }
});

for (const replaceRoute of [false, true]) {
  test(`start feedback stays visible through ${replaceRoute ? 'GPS route replacement' : 'warm route access'}`, async ({page}, testInfo) => {
    const stages = [];
    page.on('console', message => {
      if (!message.text().startsWith('[GP-NAV] ')) return;
      const entry = JSON.parse(message.text().slice(9));
      if (entry.event === 'navigation.start') stages.push([entry.stage, entry.elapsedMs]);
    });
    let accessCount = 0, routeCount = 0, geometryCount = 0, releaseAccess, releaseRoute, releaseGeometry;
    const access = new Promise(resolve => { releaseAccess = resolve; });
    const replacement = new Promise(resolve => { releaseRoute = resolve; });
    const newGeometry = new Promise(resolve => { releaseGeometry = resolve; });
    await page.addInitScript(() => {
      navigator.permissions.query = async () => Object.assign(new EventTarget(), {state:'granted'});
    });
    try {
      const statuses = preparationStatuses(page);
      await setup(page, 80, false, true, null, false, false, null, true, null, null, {route_window_m:6}, false, true, {
        previewOnly:true, onRequest:async () => {
          geometryCount++;
          if (replaceRoute && geometryCount === 2) await newGeometry;
        }
      });
      await expect.poll(() => statuses.at(-1)).toBe('ready');
      await page.route('**/api/v1/routing/start-access?*', async route => {
        accessCount++;
        await access;
        return route.fulfill({json:{direct:true}});
      });
      await page.route('**/api/v1/routing/route', async route => {
        routeCount++;
        const {origin,destination} = route.request().postDataJSON();
        const coordinates = [origin,destination].map(point => [point.lon,point.lat]);
        const [from, to] = coordinates;
        const passage = {type:'stepPassDoor', floor:0, doorId:101, accessId:201, fromAreaId:1, toAreaId:2,
          routeM:.5, coord:{lon:from[0],lat:(from[1]+to[1])/2}};
        await replacement;
        return route.fulfill({json:{
          geo:{type:'Feature',geometry:{type:'LineString',coordinates},
            properties:{floor:0,doorPassages:[passage]}},
          steps:[{type:'stepStart',floor:0,routeM:0,coord:{lon:from[0],lat:from[1]}},
            passage,{type:'stepArriveDestination',floor:0,routeM:1,coord:{lon:to[0],lat:to[1]}}]
        }});
      });
      const start = page.locator('.start-routing-button');
      const nav = page.locator('.routing-page');
      await start.press('Enter');
      await expect(start).toBeDisabled();
      await expect(start).toHaveAttribute('aria-busy','true');
      await expect(start).toHaveText('در حال شروع…');
      await expect(start.locator('.start-routing-spinner')).toBeVisible();
      await expect(nav).toHaveAttribute('data-navigation-mode','preview');
      await start.evaluate(button => { button.click(); button.click(); });
      for (let i=0; i<3; i++) {
        await page.clock.runFor(50);
        await page.evaluate(meters => window.sendWalkingGps(meters,3), replaceRoute ? 4 : .2);
      }
      await expect.poll(() => accessCount).toBe(1);
      await expect(start).toBeDisabled();
      // Send repeat clicks at the moment the control changes from Start to End.
      await page.evaluate(() => {
        const button = document.querySelector('.start-routing-button');
        window.startRepeatClicks = 0;
        const observer = new MutationObserver(() => {
          if (button.disabled || !button.classList.contains('stop-routing')) return;
          observer.disconnect();
          button.click();
          button.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:2}));
          window.startRepeatClicks = 2;
        });
        observer.observe(button,{attributes:true});
      });
      releaseAccess();
      if (replaceRoute) {
        await expect.poll(() => routeCount).toBe(1);
        await expect(start).toBeDisabled();
        releaseRoute();
        await expect.poll(() => geometryCount).toBe(2);
        await expect(start).toBeDisabled();
        await expect(nav).toHaveAttribute('data-navigation-mode','preview');
        releaseGeometry();
      }
      await expect(nav).toHaveAttribute('data-navigation-mode','live');
      expect(await page.evaluate(() => window.startRepeatClicks)).toBe(2);
      await expect(start).toBeEnabled();
      await expect(start).not.toHaveAttribute('aria-busy','true');
      await expect.poll(() => stages.map(([stage]) => stage)).toContain('active');
      expect(stages.filter(([stage]) => stage === 'active')).toHaveLength(1);
      expect(stages.map(([stage]) => stage)).toEqual(replaceRoute
        ? ['intent','feedback','gps-ready','access-ready','replacement-ready','geometry-wait','active']
        : ['intent','feedback','gps-ready','access-ready','active']);
      expect(geometryCount).toBe(replaceRoute ? 2 : 1);
      expect(routeCount).toBe(replaceRoute ? 1 : 0);
      expect(accessCount).toBe(1);
      expect(await page.evaluate(() => window.motionPermissionRequests)).toBe(1);
      await testInfo.attach('start-timing.json',{body:JSON.stringify(stages),contentType:'application/json'});
      await page.clock.fastForward(600);
      if (!(await start.isVisible())) await page.locator('.modal-toggle3').click();
      await start.click();
      await expect(page).toHaveURL(/#\/mpb$/);
    } finally {
      releaseAccess();
      releaseRoute();
      releaseGeometry();
    }
  });
}

test('weak GPS restores the existing start confirmation and feedback is localized', async ({page}) => {
  await page.addInitScript(() => {
    navigator.permissions.query = async () => Object.assign(new EventTarget(), {state:'granted'});
  });
  await setup(page, 80, false, true, null, false, false, null, true, null, null, {}, false, true, {previewOnly:true});
  const start = page.locator('.start-routing-button');
  await start.press('Enter');
  const messages = {
    en:['Starting…','Starting navigation…'],
    ar:['جارٍ البدء…','جارٍ بدء الملاحة…'],
    ur:['آغاز…','نیویگیشن شروع ہو رہی ہے…'],
    fa:['در حال شروع…','در حال شروع مسیریابی…']
  };
  for (const [language, [label, announcement]] of Object.entries(messages)) {
    await page.evaluate(async lang => {
      const {useLangStore} = await import('/src/store/langStore.js');
      useLangStore.getState().setLanguage(lang);
    }, language);
    await expect(start).toHaveText(label);
    await expect(page.locator('.start-routing-announcement')).toHaveText(announcement);
    await expect(start).toBeDisabled();
  }
  for (let i=0; i<3; i++) {
    await page.clock.runFor(50);
    await page.evaluate(() => window.sendWalkingGps(0,15));
  }
  await page.clock.fastForward(5000);
  const dialog = page.locator('.nav-decision[data-kind="start"]');
  await expect(dialog).toBeVisible();
  await expect(start).toBeEnabled();
  await expect(start).not.toHaveAttribute('aria-busy','true');
  await dialog.locator('.nav-extra').click();
  await expect(dialog).toHaveCount(0);
  await expect(start).toHaveText('شروع مسیریابی');
});

for (const [language, idle, waiting] of [
  ['fa','شروع مسیریابی','در حال شروع…'],
  ['ar','بدء المسار','جارٍ البدء…'],
  ['ur','روٹنگ شروع کریں','آغاز…'],
  ['en','Start navigation','Starting…']
]) {
  test(`single-line start button keeps the controls in place (${language})`, async ({page}, testInfo) => {
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.addInitScript(() => {
      navigator.permissions.query = async () => Object.assign(new EventTarget(), {state:'granted'});
    });
    await setup(page,80,false,false,null,false,false,null,true,null,null,{},false,false,{previewOnly:true});
    await page.evaluate(async lang => {
      const {useLangStore} = await import('/src/store/langStore.js');
      useLangStore.getState().setLanguage(lang);
    },language);
    const start = page.locator('.start-routing-button');
    const controls = page.locator('.bottom-controls');
    await expect(start).toHaveText(idle);
    await page.evaluate(() => document.fonts.ready.then(() => null));

    const widths = [320,360,390,430,1280];
    const measure = width => start.evaluate((button, width) => {
      const row = button.closest('.bottom-controls');
      const boxes = [button,row,row.querySelector('.emergency-button'),row.querySelector('.sound-button')]
        .map(element => {
          const {x,y,width,height} = element.getBoundingClientRect();
          return [x,y,width,height];
        });
      const text = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      const lines = [];
      while (text.nextNode()) {
        if (!text.currentNode.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(text.currentNode);
        lines.push(...range.getClientRects());
      }
      const spinner = button.querySelector('.start-routing-spinner')?.getBoundingClientRect();
      const {left,right} = button.getBoundingClientRect();
      const fits = [...lines,...(spinner ? [spinner] : [])]
        .every(rect => rect.left >= left && rect.right <= right && rect.left >= 0 && rect.right <= width);
      return {boxes,lines:lines.length,fits};
    },width);
    const capture = async (width, state) => {
      await page.setViewportSize({width,height:width === 1280 ? 800 : 780});
      const options = {path:testInfo.outputPath(`${language}-${width}-${state}.png`),animations:'disabled'};
      if (language === 'fa' && width === 360) await page.screenshot(options);
      else await controls.screenshot(options);
      return measure(width);
    };

    const before = {};
    for (const width of widths) before[width] = await capture(width,'idle');
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 100)));
    await start.press('Enter');
    await expect(start).toBeDisabled();
    await expect(start).toHaveAttribute('aria-busy','true');
    const after = {};
    for (const width of widths) after[width] = await capture(width,'pending');
    await testInfo.attach('start-button-measurements.json',{
      body:JSON.stringify({language,before,after},null,2),contentType:'application/json'
    });

    await expect(start).toHaveText(waiting);
    await expect(start.locator('.start-routing-spinner')).toBeVisible();
    for (const width of widths) {
      for (const [name, state] of [['idle',before[width]],['pending',after[width]]]) {
        const context = `${language} ${name} at ${width}px`;
        expect(state.lines,context).toBe(1);
        expect(state.fits,context).toBe(true);
      }
      before[width].boxes.forEach((box,i) => box.forEach((value,j) => {
        expect(Math.abs(after[width].boxes[i][j] - value),`${language} at ${width}px, box ${i}, axis ${j}`)
          .toBeLessThan(.5);
      }));
    }
  });
}

test('changing the selected gender discards the old preview readiness without changing the layout', async ({page}) => {
  const requested = [];
  const statuses = preparationStatuses(page);
  let release;
  const gate = new Promise(resolve=>{release=resolve;});
  try {
    await setup(page, 40, false, false, null, false, false, null, false, null,
      null, {}, false, true, {previewOnly:true,onRequest:async params=>{
        requested.push(params.get('gender'));
        if(params.get('gender')==='male') await gate;
      }});
    await expect.poll(()=>statuses.at(-1)).toBe('ready');
    await page.evaluate(async()=>{
      const {useRouteStore}=await import('/src/store/routeStore.js');
      useRouteStore.setState({gender:'male'});
    });
    await expect.poll(()=>requested).toEqual(['female','male']);
    await expect.poll(()=>statuses.at(-1)).toBe('preparing');
    await expect(page.locator('#rng-geometry-status')).toHaveCount(0);
    await expect(page.locator('.start-routing-button')).toHaveText('شروع مسیریابی');
    release();
    await expect.poll(()=>statuses.at(-1)).toBe('ready');
  } finally { release(); }
});

test('internet loss is warned once per outage during navigation, including an offline start', async ({page}) => {
  const statuses = preparationStatuses(page);
  await setup(page, 40, false, false, null, false, false, null, false, null,
    null, {}, false, true, {previewOnly:true});
  await expect.poll(()=>statuses.at(-1)).toBe('ready');
  const notice = page.getByText(internetWarning,{exact:true});
  try {
    await page.context().setOffline(true);
    await expect.poll(()=>page.evaluate(()=>navigator.onLine)).toBe(false);
    await expect(notice).toHaveCount(0);
    await startPreview(page);
    await expect(notice).toBeVisible();
    await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
    await expect(notice).toHaveCount(1);
    await page.context().setOffline(false);
    await expect(notice).toHaveCount(0);
    await page.context().setOffline(true);
    await expect(notice).toBeVisible();
    await expect(page.locator('#rng-geometry-status')).toHaveCount(0);
  } finally {
    await page.context().setOffline(false);
  }
});

const corridor = (west, east) => {
  const x = e => 59.615 + e / (111195 * Math.cos(36.287 * Math.PI / 180));
  return { type: 'Polygon', coordinates: [[[x(west),36.286], [x(east),36.286],
    [x(east),36.289], [x(west),36.289], [x(west),36.286]]] };
};

async function readWalkingMarker(page) {
  await page.clock.runFor(1500);
  return page.evaluate(() => {
    const map = window.rngMap;
    const rect = document.querySelector('[data-navigation-marker="active"]').getBoundingClientRect();
    const canvas = map.getCanvas().getBoundingClientRect();
    const { lng, lat } = map.unproject([rect.x + rect.width / 2 - canvas.x, rect.y + rect.height / 2 - canvas.y]);
    return { east:(lng - 59.615) * 111195 * Math.cos(36.287 * Math.PI/180), north:(lat - 36.287) * 111195 };
  });
}

async function walkingSample(page, n, e) {
  await page.clock.fastForward(1450);
  await page.evaluate(([n,e]) => window.sendWalkingGps(n, 3, e), [n,e]);
  await page.clock.runFor(100);
}

test('ordinary RNG isolates missing and stale display from a private raw estimate', async ({page}) => {
  const calls = await recoveryTrip(page, {}, null, false, false, true, {
    ordinary:true, areas:() => [corridor(-5, 3)]
  });
  for (let n=0;n<=12;n+=2) await walkingSample(page,n,0);
  expect((await readWalkingMarker(page)).north).toBeCloseTo(12, 0);
  // Fault at the tracker/view boundary. Keep the actual rendering, progress
  // calculation, sensor callbacks and route request pipeline intact.
  await page.evaluate(async () => {
    const { NavigationProgressTracker } = await import('/src/utils/navigationProgressTracker.js');
    const original = NavigationProgressTracker.prototype.update;
    NavigationProgressTracker.prototype.update = function(input) {
      const result = original.call(this,input);
      const raw = {lat:36.287 + 12/111195, lng:59.615 + 8/(111195*Math.cos(36.287*Math.PI/180))};
      this.snappedGeo = raw;
      this.display = window.fault === 'missing' ? null : {geo:raw, matched:false,
        routeM:window.fault === 'stale' ? this.routeM + .1 : this.routeM};
      window.rawEstimate = raw;
      return result;
    };
  });
  for (const fault of ['missing','stale','outside']) {
    await page.evaluate(f => { window.fault = f; },fault);
    await walkingSample(page,12,8);
    const marker = await readWalkingMarker(page);
    const raw = await page.evaluate(() => window.rawEstimate);
    expect(raw.lng).toBeGreaterThan(corridor(-5,3).coordinates[0][1][0]);
    console.log({fault, raw, marker, posts:calls.length});
    expect.soft(Math.abs(marker.east)).toBeLessThan(3);
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  }
  expect(calls).toHaveLength(0);
});

test('ordinary RNG checks current access before retrying a delayed public detour', async ({page}) => {
  test.setTimeout(120000);
  await installQrCamera(page);
  let release, closed = false;
  const delay = new Promise(resolve => { release = resolve; });
  const calls = await recoveryTrip(page, {}, delay, false, false, true, {
    ordinary:true, areas:() => closed ? [corridor(-5,18),corridor(19,40)] : [corridor(-5,40)]
  });
  try {
    for(let n=0;n<=20;n+=2) await walkingSample(page,n,12);
    for(let n=22;n<=26;n+=2) await walkingSample(page,n,16);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].destination.lat).toBeCloseTo(36.287+120/111195,8);
    expect(calls[0].origin.lon).toBeCloseTo(corridor(-5,16).coordinates[0][1][0],8);
    for(let i=1;i<=4;i++) await walkingSample(page,26+i*2,16+i*2);
    closed = true;
    const renewed = page.waitForResponse('**/routing/walkable-areas?*');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await (await renewed).finished();
    await page.clock.runFor(300);
  } finally { release(); }
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  await expect(page.locator('.rng-walk-pill')).toHaveAttribute('data-source', /failed|updated/);
  const marker = await readWalkingMarker(page);
  console.log({marker, posts:calls.map(c=>c.origin)});
  expect(calls).toHaveLength(1);
  expect(marker.east).toBeLessThan(18);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.origin).source)).not.toBe('gps');

  // Recover the same trip using a real decoded canvas frame. Only the
  // verified record may replace the origin, never the coordinates in the URL.
  await page.clock.resume();
  const lookup = `**/api/v1/qrcodes/${code}?*`;
  await page.route(lookup, route => route.fulfill({ status:404, json:{} }), {times:1});
  await presentQr(page, page.locator('.rng-qr-button').first());
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('ثبت نشده');
  expect(calls).toHaveLength(1);
  const anchor = {id:code, floor:0, coordinates:[36.287 + 40/111195,59.615], title:'مبدأ'};
  await page.route(lookup, route => route.fulfill({json:anchor}));
  await presentQr(page, page.getByRole('button',{name:'تلاش دوباره'}));
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  expect(calls).toHaveLength(2);
  expect(calls[1].origin).toMatchObject({lat:anchor.coordinates[0],lon:anchor.coordinates[1],floor:0});
  expect(calls[1].destination).toEqual(calls[0].destination);
  expect(await page.evaluate(() => JSON.parse(sessionStorage.origin).source)).toBe('qr');
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()+1000)));
  for (let n=40;n<=48;n+=2) await walkingSample(page,n,0);
  const resumed = await readWalkingMarker(page);
  console.log({resumed, qrOrigin:calls[1].origin});
  expect(resumed.north).toBeGreaterThan(44);
  expect(Math.abs(resumed.east)).toBeLessThan(1);
  expect(calls).toHaveLength(2);
});

test('ordinary RNG holds a DR departure marked for review before the first POST', async ({page}) => {
  test.setTimeout(120000);
  const calls = await recoveryTrip(page, {}, null, false, false, true, {ordinary:true});
  // Inject the review flag only. Ordinary RNG does not enable the lab EKF.
  await page.evaluate(async () => {
    const { NavigationProgressTracker } = await import('/src/utils/navigationProgressTracker.js');
    const original = NavigationProgressTracker.prototype.update;
    NavigationProgressTracker.prototype.update = function(input) {
      const result = original.call(this,input);
      if (result.drReroute) {
        this.drDeparture.requiresReview = true;
        window.reviewedPoint = result.drReroute;
      }
      return result;
    };
  });
  await walk(page,60,90);
  const raw = await page.evaluate(() => window.reviewedPoint);
  expect(raw.lng).toBeGreaterThan(59.615);
  const marker = await readWalkingMarker(page);
  console.log({raw,marker,posts:calls.map(c=>c.origin)});
  expect(calls).toHaveLength(0);
  expect(Math.abs(marker.east)).toBeLessThan(1);
});

test('ordinary RNG confines real DR drift to the public corridor', async ({page}) => {
  const calls = await recoveryTrip(page, {}, null, false, false, true, {
    ordinary:true, areas:() => [corridor(-5,3)]
  });
  await page.evaluate(async () => {
    const { NavigationProgressTracker } = await import('/src/utils/navigationProgressTracker.js');
    const original = NavigationProgressTracker.prototype.update;
    NavigationProgressTracker.prototype.update = function(input) {
      if (input.gpsWalk?.dr) window.rawDr = input.gpsWalk.dr;
      return original.call(this,input);
    };
  });
  await walk(page,24,90);
  const marker = await readWalkingMarker(page);
  const raw = await page.evaluate(() => window.rawDr);
  console.log({raw,marker,posts:calls.length});
  expect(raw.lng).toBeGreaterThan(corridor(-5,3).coordinates[0][1][0]);
  expect(marker.east).toBeLessThanOrEqual(3);
  expect(calls).toHaveLength(0);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
});

for (const allowed of [true, false]) {
  test('ordered indoor doors update the live basemap only on authorized steps, allowed='+allowed, async ({page})=>{
    const latitude = n => 36.287 + n/111195;
    const cuts = [-5, 14.2, 18.3, 130];
    const areas = cuts.slice(1).map((end,i) => ({
      type:'Polygon', areaId:i+1, coordinates:[[
        [59.61499,latitude(cuts[i])],[59.61501,latitude(cuts[i])],
        [59.61501,latitude(end)],[59.61499,latitude(end)],[59.61499,latitude(cuts[i])]
      ]]
    }));
    const passages = cuts.slice(1,3).map((n,i)=>({
      type:'stepPassDoor',floor:0,doorId:101+i,accessId:201+i,fromAreaId:i+1,toAreaId:i+2,
      routeM:n/120,coord:{lon:59.615,lat:latitude(n)}
    }));
    const grants = passages.map(p=>({...p,offline:true,bidirectional:true}));
    const layout = JSON.stringify({areas,points:passages.map(p=>[p.accessId,[p.coord.lon,p.coord.lat]])});
    await mockEngineeringAreas(page,[[-5,14.2,false],[14.2,18.3,true],[18.3,130,false]]);
    const snapshots = [];
    const calls = await recoveryTrip(page,{},null,false,false,true,{
      ordinary:true, passages, access:params=>{
        const issuedAt=Number(params.get('snapshot').split('-')[0]);
        snapshots.push(issuedAt);
        return {mode:'walk',protocol:'walk-v1',issuedAt,expiresAt:issuedAt+60000,
          layoutVersion:'a'.repeat(64),layout,doors:allowed ? grants : grants.slice(1)};
      }
    });
    const style = () => page.evaluate(()=>window.rngMap?.getStyle()?.name);
    await expect.poll(style).toBe('mbtiles-satellite');
    // Load the route once. Block all refreshes, even the periodic watcher.
    expect(snapshots.length).toBeGreaterThan(0);
    const initial = snapshots.length;
    const attempts = [];
    await page.route('**/api/v1/routing/walkable-areas?*',route=>{
      const params = new URL(route.request().url()).searchParams;
      attempts.push(Number(params.get('snapshot').split('-')[0]));
      return route.abort('internetdisconnected');
    });
    await page.context().setOffline(true);
    await expect.poll(()=>page.evaluate(()=>navigator.onLine)).toBe(false);
    await walk(page, 23, 8);
    const inside = await readWalkingMarker(page);
    expect(Math.abs(inside.east)).toBeLessThan(1);
    if (allowed) {
      expect(inside.north).toBeGreaterThan(15);
      expect(inside.north).toBeLessThan(18);
    } else expect(inside.north).toBeLessThanOrEqual(14.2);
    await expect.poll(style).toBe(allowed ? 'engineering-map' : 'mbtiles-satellite');
    await page.evaluate(() => window.rngMap.jumpTo({bearing:90}));
    await expect.poll(() => compassBearing(page)).toBeCloseTo(270, 3);
    await walk(page, 7, 8);
    const outside = await readWalkingMarker(page);
    if (allowed) expect(outside.north).toBeGreaterThan(19.1);
    else expect(outside.north).toBeLessThanOrEqual(14.2);
    await expect.poll(style).toBe('mbtiles-satellite');
    await page.evaluate(() => window.rngMap.jumpTo({bearing:270}));
    await expect.poll(() => compassBearing(page)).toBeCloseTo(90, 3);
    expect(snapshots).toHaveLength(initial);
    // Only the normal watcher can initiate a refresh, with backoff on failure.
    if (attempts.length) expect(attempts[0]-snapshots.at(-1)).toBeGreaterThanOrEqual(15000);
    for (let i=1;i<attempts.length;i++) expect(attempts[i]-attempts[i-1]).toBeGreaterThanOrEqual(1000);
    expect(calls).toHaveLength(0);
  });
}

test('walking off centre through a measured portal consumes only the planned access',async ({page})=>{
  const events = [];
  page.on('console',msg=>{
    const line=msg.text();
    if (line.startsWith('[GP-NAV] ')) events.push(JSON.parse(line.slice('[GP-NAV] '.length)));
  });
  const xy=(x,y)=>[59.615+x/(111195*Math.cos(36.287*Math.PI/180)),36.287+y/111195];
  const areas=[[-5,10],[10,125]].map(([s,n],i)=>({type:'Polygon',areaId:i+1,
    coordinates:[[xy(-10,s),xy(10,s),xy(10,n),xy(-10,n),xy(-10,s)]]}));
  const [lon,lat]=xy(0,10);
  const passage={type:'stepPassDoor',floor:0,doorId:101,accessId:201,fromAreaId:1,toAreaId:2,
    routeM:10/120,coord:{lon,lat}};
  const grant={...passage,bidirectional:false,offline:true};
  const layout=JSON.stringify({areas,points:[[201,[lon,lat]]],
    openings:[[201,[xy(-4,10),xy(4,10)],'measured_verified']]});
  const calls=await recoveryTrip(page,{},null,false,true,false,{
    passages:[passage],access:params=>{
      const issuedAt=Number(params.get('snapshot').split('-')[0]);
      return {mode:'walk',protocol:'walk-v1',issuedAt,expiresAt:issuedAt+60000,
        layoutVersion:'b'.repeat(64),layout,doors:[grant]};
    }
  });
  await walk(page,5,90);
  await walk(page,18,0);
  const passes=events.filter(e=>e.event==='door.accepted');
  expect(passes.map(e=>e.accessId)).toEqual([201]);
  const step=events.find(e=>e.event==='geometry.step' && e.reason==='ordered-opening');
  expect(step).toBeTruthy();
  const offset=(step.result.geo.lng-lon)*111195*Math.cos(36.287*Math.PI/180);
  expect(offset).toBeGreaterThan(2);
  expect(offset).toBeLessThanOrEqual(4);
  expect(calls).toHaveLength(0);
});

test('a registered public branch replaces the walking route once and continues to the same destination',async ({page})=>{
  const scale=111195*Math.cos(36.287*Math.PI/180);
  const xy=(x,y)=>[59.615+x/scale,36.287+y/111195];
  const areas=[[-5,60],[60,125]].map(([s,n],i)=>({type:'Polygon',areaId:i+1,
    coordinates:[[xy(-5,s),xy(35,s),xy(35,n),xy(-5,n),xy(-5,s)]]}));
  const [lon,lat]=xy(0,60);
  const door={type:'stepPassDoor',floor:0,doorId:80,accessId:90,fromAreaId:1,toAreaId:2,
    routeM:.5,coord:{lon,lat}};
  const events=[];
  page.on('console',msg=>{
    const line=msg.text();
    if (line.startsWith('[GP-NAV] ')) events.push(JSON.parse(line.slice(9)).event);
  });
  // The mock graph has an eastbound edge at 9.1 m. Refuse arbitrary
  // points even inside the public polygon. The return leg rejoins at 40 m.
  const calls=await recoveryTrip(page,{},null,false,true,false,{
    areas:()=>areas,passages:[door],access:()=>({doors:[{...door,point:[lon,lat],bidirectional:false}]}),
    reply:({origin})=>{
      const x=(origin.lon-59.615)*scale, y=(origin.lat-36.287)*111195;
      if (origin.floor!==0 || Math.abs(y-9.1)>.15 || x<0 || x>30) return {status:'NO_MATCH'};
      const coordinates=[xy(x,9.1),xy(30,9.1),xy(30,40),xy(0,40),xy(0,60),xy(0,120)];
      const total=30-x+30.9+30+80;
      return {geo:{type:'Feature',geometry:{type:'LineString',coordinates},
        properties:{floor:0,doorPassages:[{...door,routeM:(total-60)/total}]}},
        steps:[coordinates[0],coordinates.at(-1)].map(([lon,lat],i)=>({
          type:i?'stepArriveDestination':'stepStart',routeM:i,floor:0,coord:{lon,lat}}))};
    }
  });
  await walk(page,13,7);
  await walk(page,25,90);
  expect(calls).toHaveLength(0);
  await walk(page,10,90);
  await expect.poll(()=>events.filter(e=>e==='reroute.committed').length).toBe(1);
  expect(calls).toHaveLength(1);
  expect(calls[0].origin.floor).toBe(0);
  expect(calls[0].destination.lat).toBeCloseTo(xy(0,120)[1],8);
  expect(calls[0].destination.lon).toBeCloseTo(xy(0,120)[0],8);
  const progress=page.getByTestId('step-diagnostic-progress');
  const atInstall=Number(await progress.textContent());
  await walk(page,5,90);
  expect(Number(await progress.textContent())).toBeGreaterThan(atInstall+2);
  expect(calls).toHaveLength(1);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
});

test('eight-second conditional walk-v1 refresh stays live and cancelled responses stay discarded',async ({page})=>{
  await page.clock.install();
  await page.goto('/src/services/walkableAreasService.js');
  await page.clock.pauseAt(new Date(await page.evaluate(()=>Date.now()+2000)));
  const requests=[];
  let release;
  await page.route('**/routing/walkable-areas?*',async route=>{
    const q=new URL(route.request().url()).searchParams;
    const issuedAt=Number(q.get('snapshot').split('-')[0])-3600000;
    requests.push(q.has('accessVersion'));
    if(requests.length>1)await new Promise(resolve=>{release=resolve;});
    await route.fulfill({json:{protocol:'walk-v1',mode:'walk',floor:0,gender:'male',
      issuedAt,expiresAt:issuedAt,snapshot:q.get('snapshot'),layoutVersion:'a'.repeat(64),
      accessVersion:'b'.repeat(64),layout:q.has('layoutVersion')?null:
        JSON.stringify({areas:[{...corridor(-5,30),areaId:1}],points:[]}),doors:q.has('accessVersion')?null:[]}});
  });
  await page.evaluate(async ()=>{
    const {createWalkableTrip}=await import('/src/services/walkableAreasService.js');
    const key={};
    const trip=createWalkableTrip(key,'male');
    window.readTrip=()=>trip.read(0,'male',key);
    window.closeTrip=()=>trip.close();
    trip.watch(0);
  });
  const liveAt=()=>page.evaluate(()=>window.readTrip()?.live && window.readTrip().at);
  await expect.poll(liveAt).toBeTruthy();
  const initial=await liveAt();
  await page.clock.runFor(15000);
  await expect.poll(()=>requests.length).toBe(2);
  await page.clock.runFor(8000);
  release();
  await expect.poll(liveAt).toBe(initial+15000);
  expect(requests).toEqual([false,true]);
  await page.clock.runFor(7000);
  await expect.poll(()=>requests.length).toBe(3);
  await page.evaluate(()=>window.closeTrip());
  release();
  await page.clock.runFor(30000);
  expect(await liveAt()).toBeFalsy();
  expect(requests).toHaveLength(3);
});

for (const variant of [0, 60, "cancel", "hidden", "timeout"]) {
  const offlineSeconds = variant === 60 ? 60 : 0;
  test(`ordered walking waits for scoped geometry and resumes with a valid lease (${variant})`, async ({page}) => {
    const y = n => 36.287 + n/111195;
    const areas = [[-5,20],[20,120]].map(([lo,hi],i) => ({
      type:'Polygon', areaId:i+1, coordinates:[[
        [59.6149,y(lo)],[59.6151,y(lo)],[59.6151,y(hi)],[59.6149,y(hi)],[59.6149,y(lo)]
      ]]
    }));
    const passage = {type:'stepPassDoor', floor:0, doorId:101, accessId:201, fromAreaId:1, toAreaId:2,
      routeM:.2, coord:{lon:59.615,lat:y(20)}};
    const layout = JSON.stringify({areas,points:[[201,[59.615,y(20)]]]});
    const requests = [];
    let offlineTtl = 0;
    let release;
    let blocked = variant === 60 ? Promise.resolve() : new Promise(resolve => { release = resolve; });
    release ??= () => {};
    const statuses = preparationStatuses(page);
    let ready = 0;
    page.on('console',message => {
      const line = message.text();
      if (line.startsWith('[GP-NAV] ') && JSON.parse(line.slice(9)).event === 'geometry.ready') ready++;
    });
    try {
      await setup(page,100,false,true,null,false,false,null,false,null,null,{},false,true,{
        previewOnly:true, passages:[passage],
        onRequest:async params => { requests.push(Number(params.get('snapshot').split('-')[0])); await blocked; },
        access:params => {
          const issuedAt = Number(params.get('snapshot').split('-')[0]);
          return {mode:'walk',protocol:'walk-v1',issuedAt,expiresAt:issuedAt+offlineTtl*1000,
            layoutVersion:'a'.repeat(64),layout,doors:[{...passage,bidirectional:false,offline:true}]};
        }
      });
      const state = page.locator('.routing-page');
      const confirm = page.locator('.nav-decision[data-kind="start"] .nav-primary');
      const pause = page.getByRole('button',{name:'توقف موقت',exact:true});
      const resume = page.getByRole('button',{name:'ادامه مسیر',exact:true});
      const progress = page.getByTestId('step-diagnostic-progress');
      const routePosts = [];
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/routing/route')) routePosts.push(request);
      });
      await page.evaluate(() => {
        window.startPermissionGestures = [];
        DeviceMotionEvent.requestPermission = () => {
          window.startPermissionGestures.push(navigator.userActivation.isActive);
          return Promise.resolve('granted');
        };
      });
      if (variant === 60) {
        await expect.poll(() => statuses.at(-1)).toBe('ready');
        offlineTtl = offlineSeconds;
        blocked = new Promise(resolve => { release = resolve; });
        const beforeRecreation = requests.length;
        const beforePreparation = statuses.length;
        await page.evaluate(async () => {
          const {useRouteStore} = await import('/src/store/routeStore.js');
          useRouteStore.setState(state => ({routeSteps: [...state.routeSteps]}));
        });
        await expect.poll(() => requests.length).toBeGreaterThan(beforeRecreation);
        await expect.poll(() => statuses.slice(beforePreparation)).toContain('preparing');
      }
      const start = page.locator('.start-routing-button');
      await start.click();
      await confirm.click();
      await expect(start).toBeDisabled();
      await expect(start).toHaveAttribute('aria-busy','true');
      expect(await page.evaluate(() => window.startPermissionGestures)).toEqual([true]);
      await walk(page,4);
      await expect(state).not.toHaveAttribute('data-navigation-mode','live');
      expect(requests.length).toBeGreaterThan(0);
      if (variant === 'cancel') {
        await page.evaluate(async () => {
          const {useRouteStore} = await import('/src/store/routeStore.js');
          useRouteStore.setState({gender:'male'});
        });
        release();
        await expect.poll(() => statuses.at(-1)).toBe('ready');
        await walk(page,4);
        await expect(state).not.toHaveAttribute('data-navigation-mode','live');
        await expect(start).toBeEnabled();
        expect(routePosts).toHaveLength(0);
        return;
      }
      if (variant === 'hidden' || variant === 'timeout') {
        if (variant === 'hidden') {
          await page.evaluate(() => {
            Object.defineProperty(document,'hidden',{configurable:true,value:true});
            document.dispatchEvent(new Event('visibilitychange'));
          });
        } else {
          await page.clock.fastForward(26000);
        }
        await expect(start).toBeEnabled();
        await expect(start).not.toHaveAttribute('aria-busy','true');
        if (variant === 'hidden') await page.evaluate(() => {
          delete document.hidden;
          document.dispatchEvent(new Event('visibilitychange'));
        });
        release();
        await expect.poll(() => statuses.at(-1)).toBe('ready');
        await walk(page,4);
        await expect(state).not.toHaveAttribute('data-navigation-mode','live');
        expect(routePosts).toHaveLength(0);
        return;
      }
      release();
      await expect.poll(() => statuses.at(-1)).toBe('ready');
      await expect(pause).toBeVisible();
      expect(await page.evaluate(() => window.startPermissionGestures)).toEqual([true]);
      expect(routePosts).toHaveLength(0);
      await walk(page,5);
      const before = Number(await progress.innerText());
      expect(before).toBeGreaterThan(0);
      const requestsBeforePause = requests.length;
      await pause.click();
      await page.evaluate(() => {
        Object.defineProperty(navigator,'onLine',{configurable:true,value:false});
        window.dispatchEvent(new Event('offline'));
      });
      if (requests.length > requestsBeforePause) {
        expect(requests[requestsBeforePause] - requests[requestsBeforePause-1]).toBeGreaterThanOrEqual(15000);
      }
      if (!offlineSeconds) {
        await resume.click();
        await walk(page,4);
        await expect(state).toHaveAttribute('data-navigation-mode','paused');
        expect(Number(await progress.innerText())).toBeCloseTo(before,1);
        blocked = new Promise(resolve => { release = resolve; });
        const beforeReconnect = requests.length;
        const readyBefore = ready;
        await page.evaluate(() => {
          delete navigator.onLine;
          window.dispatchEvent(new Event('online'));
        });
        await expect.poll(() => requests.length).toBeGreaterThan(beforeReconnect);
        await walk(page,4);
        await expect(state).toHaveAttribute('data-navigation-mode','paused');
        release();
        await expect.poll(() => statuses.at(-1)).toBe('ready');
        await expect.poll(() => ready).toBeGreaterThan(readyBefore);
      }
      const requestsBeforeResume = requests.length;
      page.once('dialog', dialog => dialog.accept());
      await resume.or(page.getByRole('button',{name:'تلاش دوباره',exact:true})).click();
      await expect(state).toHaveAttribute('data-navigation-mode','live');
      expect(Number(await progress.innerText())).toBeCloseTo(before,1);
      await walk(page,4);
      expect(Number(await progress.innerText())-before).toBeCloseTo(2.8,1);
      if (requests.length > requestsBeforeResume) {
        expect(requests[requestsBeforeResume] - requests[requestsBeforeResume-1]).toBeGreaterThanOrEqual(15000);
      }
    } finally { release(); }
  });
}

test('a DR reroute keeps its seed through an intervening render of the old route', async ({page})=>{
  test.setTimeout(120000);
  const calls = await recoveryTrip(page,{},null,false,false,false,{ordinary:true});
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.evaluate(async () => {
    const {useRouteStore} = await import('/src/store/routeStore.js');
    const write = useRouteStore.setState;
    const oldRoute = useRouteStore.getState().routeGeo;
    useRouteStore.setState = (update,...args) => {
      if (update?.origin?.source === 'dead_reckoning' && update.routeGeo !== oldRoute) {
        window.releaseReplacement = () => {
          useRouteStore.setState = write;
          write(update,...args);
        };
        return;
      }
      return write(update,...args);
    };
  });
  await walk(page,56,90);
  await expect.poll(()=>calls.length).toBe(1);
  await expect.poll(()=>page.evaluate(()=>Boolean(window.releaseReplacement))).toBe(true);
  // Keep the current Routing component on the old store value through its
  // clock and motion effects before delivering the replacement.
  await page.clock.runFor(1250);
  await page.evaluate(()=>window.releaseReplacement());
  await expect.poll(()=>page.evaluate(async ()=>{
    const {useRouteStore} = await import('/src/store/routeStore.js');
    return useRouteStore.getState().origin?.source;
  })).toBe('dead_reckoning');
  const heading = await page.evaluate(async ()=>{
    const {useRouteStore} = await import('/src/store/routeStore.js');
    const {bearingAtRouteM} = await import('/src/utils/rngNavigation.js');
    return bearingAtRouteM(useRouteStore.getState().routeGeo.geometry.coordinates,0);
  });
  let traveled = 0;
  page.on('console',message=>{
    const line = message.text();
    if (!line.startsWith('[GP-NAV] ')) return;
    const event = JSON.parse(line.slice('[GP-NAV] '.length));
    if (event.event === 'walking.decision') traveled = event.along;
  });
  await page.clock.runFor(1100);
  await walk(page,46,heading);
  await expect.poll(()=>traveled).toBeGreaterThan(30);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  await expect(page.locator('.nav-decision[data-kind="arrival"]')).toHaveCount(0);
  expect(calls).toHaveLength(1);
  expect(calls[0].destination).toMatchObject({lat:36.287+120/111195,lon:59.615,floor:0});
  expect(calls[0].origin.floor).toBe(0);
  expect(errors).toEqual([]);
});

test.describe('Android manual walking field checks',()=>{
  test.use({isMobile:true,hasTouch:true, userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'});

  test('manual walking retains one GPS watch and steps remain usable after denial',async({page})=>{
    await page.addInitScript(()=>{
      const status = Object.assign(new EventTarget(),{state:'prompt'});
      navigator.permissions.query = async ()=>status;
    });
    await setup(page,80,false,true,null,false,false,null,true,null,null,{},false,false,{previewOnly:true});
    const watches = () => page.evaluate(()=>window.activeGpsWatches);
    await expect.poll(watches).toBe(1);
    const gpsCalls = await page.evaluate(()=>window.gpsCalls);
    await page.locator('.start-routing-button').click();
    await page.evaluate(()=>window.onGpsError({code:1}));
    await page.clock.fastForward(5100);
    await page.locator('.nav-decision[data-kind="start"] .nav-primary').click();
    await walk(page,5);
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
    await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('3.5');
    expect(await watches()).toBe(1);
    expect(await page.evaluate(()=>window.gpsCalls)).toBe(gpsCalls);
  });

  test('fresh GPS at the exact public destination completes a walk from an earlier instruction',async({page})=>{
    await page.addInitScript(()=>{
      const status = Object.assign(new EventTarget(),{state:'granted'});
      navigator.permissions.query = async ()=>status;
    });
    const blockedOriginalPassage = {type:'stepPassDoor',doorId:7,accessId:8,fromAreaId:1,toAreaId:2,
      floor:0,routeM:.25,coord:{lat:36.287+20/111195,lon:59.615}};
    await setup(page,80,false,true,null,false,false,null,true,null,null,{},false,false,{
      passages:[blockedOriginalPassage]
    });
    const nav = page.locator('.routing-page');
    const progress = page.getByTestId('step-diagnostic-progress');
    const ordinaryStep = await nav.getAttribute('data-current-step');
    const gpsCalls = await page.evaluate(()=>window.gpsCalls);
    expect(Number(await progress.textContent())).toBeLessThan(5);
    await page.evaluate(()=>window.sendWalkingGps(80,2));
    await page.clock.runFor(200);
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await expect(nav).toHaveAttribute('data-current-step',ordinaryStep);
    await page.clock.runFor(650);
    await page.evaluate(()=>window.sendWalkingGps(80,2));
    await expect(nav).toHaveAttribute('data-navigation-mode','arrived');
    expect(await page.evaluate(()=>window.activeGpsWatches)).toBe(1);
    expect(await page.evaluate(()=>window.gpsCalls)).toBe(gpsCalls);
  });
  test('precise arrival remains independent during a detour in the final nine metres',async({page})=>{
    await setup(page,80,false,true,null,false,false,null,true,null,null,{arrival_radius_m:5,gps_arrival_accuracy_m:4});
    const nav = page.locator('.routing-page');
    await page.clock.pauseAt(new Date(await page.evaluate(()=>Date.now()+1000)));
    const gps = async (n,east=0)=>{
      await page.clock.fastForward(3100);
      await page.evaluate(([n,east])=>window.sendWalkingGps(n,3,east),[n,east]);
      await page.clock.runFor(100);
    };
    for(const n of [0,8,16,24,32,40,48,56,64,70]) await gps(n);
    for(const [north,east] of [[71,3],[75,3],[78,2]]) {
      await gps(north,east);
      await expect(nav).toHaveAttribute('data-navigation-mode','live');
    }
    await gps(80);
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await gps(80);
    await expect(nav).toHaveAttribute('data-navigation-mode','arrived');
  });

  for (const [accuracy,offset] of [[8,6],[12,8],[15,10],[15,12]]) {
    test(`GPS accuracy ${accuracy} m requests confirmation with its centre ${offset} m from the destination`,async({page})=>{
      await setup(page,40,false,true,null,false,false,null,true,null,null,{arrival_radius_m:5,gps_arrival_accuracy_m:4});
      const nav = page.locator('.routing-page');
      const question = page.locator('.nav-decision[data-kind="arrival"]');
      const gps = async (n,quality=accuracy)=>{
        await page.clock.runFor(1100);
        await page.evaluate(([n,quality])=>window.sendWalkingGps(n,quality),[n,quality]);
      };
      const centre = 40-offset;
      await expect(nav).toHaveAttribute('data-navigation-mode','live');
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()+1000)));
      for(let n=21;n<centre;n+=2) await gps(n);
      await expect(question).toHaveCount(0);
      for(let i=0;i<4;i++) await gps(centre);
      await expect(question).toBeVisible();
      await expect(nav).toHaveAttribute('data-navigation-mode','live');
      if (offset===12) {
        await question.locator('.nav-secondary').click();
        for(let i=0;i<4;i++) await gps(centre,2);
        await expect(question).toHaveCount(0);
        await expect(nav).toHaveAttribute('data-navigation-mode','live');
        for(const n of [25,22,21,23,25,27,centre,centre,centre,centre]) await gps(n);
        await expect(question).toBeVisible();
      }
      await question.locator('.nav-primary').click();
      await expect(nav).toHaveAttribute('data-navigation-mode','arrived');
      if (offset===12) {
        const end = page.getByRole('button',{name:'پایان و بستن سفر'});
        if (!await end.isVisible()) await page.locator('.info-toggle').click();
        await end.click();
        await expect(page).toHaveURL(/#\/mpb$/);
        const final = await page.evaluate(()=>history.state.usr.finishedTrip);
        expect(final).toMatchObject({floor:0,accuracy});
        expect(final.coordinates).toEqual([36.287+centre/111195,59.615]);
      }
    });
  }

  test('two precise GPS jumps do not arrive without plausible travel',async({page})=>{
    await setup(page,80,false,true,null,false,false,null,true,null,null,{arrival_radius_m:5,gps_arrival_accuracy_m:4});
    await page.clock.pauseAt(new Date(await page.evaluate(()=>Date.now()+1000)));
    const nav = page.locator('.routing-page');
    const gps = async (n)=>{
      await page.clock.runFor(1100);
      await page.evaluate(n=>window.sendWalkingGps(n,3),n);
    };
    await gps(0);
    await gps(1);
    for(let i=0;i<2;i++) await gps(80);
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await expect(page.locator('.nav-decision[data-kind="arrival"]')).toHaveCount(0);
  });

  test('DR near the exact public destination waits for deliberate arrival confirmation',async({page})=>{
    const passage = {type:'stepPassDoor',doorId:7,accessId:8,fromAreaId:1,toAreaId:2,
      floor:0,routeM:1/3,coord:{lat:36.287+8/111195,lon:59.615}};
    await setup(page,24,false,true,null,false,false,null,false,null,null,{},false,false,{passages:[passage]});
    const nav = page.locator('.routing-page');
    const arrival = page.locator('.nav-decision[data-kind="arrival"]');
    await walk(page,31);
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await expect(arrival).toBeVisible();
    await page.clock.runFor(2100);
    await expect(arrival).toBeVisible();
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await arrival.locator('.nav-secondary').click();
    await walk(page,11,180);
    await expect(arrival).toHaveCount(0);
    await walk(page,12);
    await expect(arrival).toBeVisible();
    await arrival.locator('.nav-primary').click();
    await expect(nav).toHaveAttribute('data-navigation-mode','arrived');
  });

  for (const revoked of [false,true]) {
    test(`a measured public branch ${revoked ? 'cannot reroute after revocation' : 'can reroute after unchanged revalidation'}`,async({page})=>{
      const seam = 1.2;
      const gate = {doorId:42,accessId:81,floor:0,fromAreaId:1,toAreaId:2,bidirectional:false,offline:false,
        point:[corridor(-5,seam).coordinates[0][1][0],36.287+8.4/111195]};
      const areas = [{...corridor(-5,seam),areaId:1},{...corridor(seam,55),areaId:2}];
      const layout = JSON.stringify({areas,points:[[gate.accessId,gate.point]]});
      const layoutVersion = 'a'.repeat(64);
      const accessVersion = 'b'.repeat(64);
      let revokeAccess = false;
      const events = [];
      page.on('console',message=>{
        const line = message.text();
        if (line.startsWith('[GP-NAV] ')) events.push(JSON.parse(line.slice(9)));
      });
      const freshSnapshots = () => events.filter(event=>event.event==='geometry.source' && event.source==='live').length;
      const calls = await recoveryTrip(page,{},null,false,true,false,{
        access:params=>{
          const currentAccessVersion = revokeAccess ? 'c'.repeat(64) : accessVersion;
          const knownLayout = params.get('layoutVersion') === layoutVersion;
          const unchanged = knownLayout && params.get('accessVersion') === currentAccessVersion;
          const issuedAt = Number(params.get('snapshot').split('-')[0]);
          return {mode:'walk',protocol:'walk-v1',issuedAt,expiresAt:issuedAt,layoutVersion,
            layout:knownLayout ? null : layout,accessVersion:currentAccessVersion,
            doors:unchanged ? null : revokeAccess ? [] : [gate]};
        }
      });
      await expect.poll(freshSnapshots).toBeGreaterThan(0);
      const refreshAccess = async () => {
        const before = freshSnapshots();
        await page.evaluate(()=>window.dispatchEvent(new Event('online')));
        await expect.poll(freshSnapshots).toBeGreaterThan(before);
      };
      // Start with a full refresh interval in virtual time; deliberately
      // revalidate again only after observing the alternate crossing.
      await refreshAccess();
      await walk(page,12);
      await walk(page,6,90);
      expect(calls).toHaveLength(0);
      expect(events.some(event=>event.event==='dr.crossing' && event.alternate && event.accessId===gate.accessId)).toBe(true);
      revokeAccess = revoked;
      await refreshAccess();
      const snapshot = events.filter(event=>event.event==='geometry.ready').at(-1);
      expect(snapshot).toMatchObject({layoutReused:true,accessRevalidated:!revoked,grants:revoked ? 0 : 1});
      for (let i=0;i<6 && !calls.length;i++) await walk(page,1,90);
      if (revoked) {
        expect(calls).toHaveLength(0);
      } else {
        await expect.poll(()=>calls.length).toBe(1);
        const east = (calls[0].origin.lon-59.615)*111195*Math.cos(36.287*Math.PI/180);
        expect(east).toBeGreaterThan(5);
        expect(east).toBeLessThan(9);
        expect(calls[0].destination).toMatchObject({lat:36.287+120/111195,lon:59.615,floor:0});
        await expect.poll(()=>page.evaluate(()=>JSON.parse(sessionStorage.origin).source)).toBe('dead_reckoning');
      }
      await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
      expect(calls).toHaveLength(revoked ? 0 : 1);
    });
  }

  test('seven steps out into one open public area cannot distinguish a departure from a return',async({page})=>{
    const calls = await recoveryTrip(page,{},null,false,false,false,{
      areas:()=>[{...corridor(-5,55),areaId:1}],
      access:()=>({doors:[]})
    });
    await walk(page,12);
    await walk(page,7,90);
    expect(calls).toHaveLength(0);
    await walk(page,7,270);
    await walk(page,3);
    expect(calls).toHaveLength(0);
    await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  });

  test('focus restores a background walk after fresh GPS while a manual pause stays put',async({page})=>{
    await page.addInitScript(()=>{
      const status = Object.assign(new EventTarget(),{state:'granted'});
      navigator.permissions.query = async ()=>status;
    });
    await setup(page,80,false,true,null,false,false,null,true);
    const nav = page.locator('.routing-page');
    const gpsCalls = await page.evaluate(()=>window.gpsCalls);
    await walk(page,8);
    await page.evaluate(()=>{
      Object.defineProperty(document,'hidden',{value:true,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(nav).toHaveAttribute('data-navigation-mode','paused');
    await page.evaluate(()=>{
      Object.defineProperty(document,'hidden',{value:false,configurable:true});
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.locator('.rng-pause-button')).toHaveAttribute('aria-busy','true');
    for (let i=0;i<3;i++) {
      await page.clock.runFor(600);
      await page.evaluate(()=>window.sendWalkingGps(7,2));
    }
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('7.0');
    await page.getByRole('button',{name:'توقف موقت',exact:true}).click();
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(nav).toHaveAttribute('data-navigation-mode','paused');
    expect(await page.evaluate(()=>window.activeGpsWatches)).toBe(1);
    expect(await page.evaluate(()=>window.gpsCalls)).toBe(gpsCalls);
  });
});
