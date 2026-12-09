import { test, expect } from '@playwright/test';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';

const arrivalMessage = 'شما به مقصد رسیدید.';

async function setup(page, length = 40, observeMap = false, stepTest = false, nearby = null, multifloor = false, gpsOrigin = false, destinationPoiId = null, gpsEnabled = false, entrance = null) {
  await page.clock.install();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(({ length, stepTest, nearby, multifloor, gpsOrigin, destinationPoiId, entrance }) => {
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
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition() { window.gpsCalls++; },
      watchPosition(success) { window.gpsCalls++; window.onGps = success; return 1; },
      clearWatch() { window.onGps = null; }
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
  }, { length, stepTest, nearby, multifloor, gpsOrigin, destinationPoiId, entrance });
  await page.route('**/api/v1/**', route => route.fulfill({ json: { status: 'NO_MATCH', data: [], features: [] } }));
  await page.route('**/api/v1/navigation-settings', route => route.fulfill({ json: {
    policy: { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: gpsEnabled }, version: 1, walk_speed_mps: 1.2
  } }));
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));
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
    await page.goto(stepTest ? '/?step-test=1#/rng' : '/#/rng');
  }
  if (entrance?.freezeClock) {
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  }
  await page.locator('.start-routing-button').click();
  await expect(page.getByRole('button', { name: 'توقف موقت', exact: true })).toBeVisible();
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
  expect(reverseMeters).toBeLessThan(-9);
  expect(reverseMeters).toBeGreaterThan(-12);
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
  expect(requests[0].origin.floor).toBe(0);
  expect(requests[0].destination).toMatchObject({ lat: lat + 40 / 111195, lon: lng, floor: 0 });
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.origin)?.source)).toBe('gps');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  console.log({ reverseMeters, recoveredMeters: 2, rerouteOrigin: requests[0].origin });
});

test('QR walking tracking notices appear above the map once per transition for four seconds', async ({ page }) => {
  test.setTimeout(120000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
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
  await expect(notice).toContainText('موقعیت شما با قدم‌ها و قطب‌نما تخمین زده می‌شود.');
  await page.clock.runFor(4000);
  await expect(notice).toHaveCount(0);
  await walk(page, 2);
  await expect(notice).toHaveCount(0);

  for (let i = 0; i < 2; i++) {
    await gps(3);
    await page.clock.runFor(400);
    await expect(notice).toHaveCount(0);
  }
  await gps(3);
  await expect(notice).toHaveText(/ردیابی با GPS دوباره فعال شد/);
  await expectDismissal();
  await gps(3);
  await page.clock.runFor(50);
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
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    DeviceMotionEvent.requestPermission = () => Promise.resolve('denied');
  });
  await page.getByRole('button', { name: 'ادامه از محل توقف' }).click();
  await expect(state).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(page.getByRole('status').filter({ hasText: 'حسگر حرکت فعال نشد' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'اصلاح مسیر با QR' })).toBeVisible();
  await page.evaluate(() => { DeviceMotionEvent.requestPermission = () => Promise.resolve('granted'); });
  await page.getByRole('button', { name: 'تلاش دوباره', exact: true }).click();
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await expect(state).toHaveAttribute('data-current-step', String(saved.step));
  await walk(page, 1);
  await page.getByRole('button', { name: 'توقف موقت', exact: true }).click();
  const after = await page.evaluate(() => JSON.parse(sessionStorage.getItem('rngPausedNavigation')));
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

  await walk(page, 1);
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

test('changing a same-floor step keeps the blind marker on the route with a drifting DR estimate', async ({ page }) => {
  await setup(page, 100, true);
  await walk(page, 16, 90);
  await page.clock.runFor(380);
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
  await page.clock.runFor(380);
  const advanced = await mapCenter();
  expect(advanced[0]).toBeCloseTo(before[0], 8);
  expect(advanced[1] - after[1]).toBeCloseTo(0.7 / 111195, 7);
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

test('Haram default ignores GPS and reaches the destination using actual motion events without scanning', async ({ page }) => {
  await setup(page);
  await walk(page, 58);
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

for (const [scenario, heading] of [['five-degree bias', 5], ['missing heading', null]]) {
  test(`the 47 m endpoint completes navigation with ${scenario}`, async ({ page }) => {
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
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-current-step', '1');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۳۴ متر به سمت مقصد حرکت کنید.');
  await expect(page.getByTestId('step-diagnostic-samples')).toHaveText('24');
  await expect(page.getByTestId('step-diagnostic-steps')).toHaveText('2');
  await expect(page.getByTestId('step-diagnostic-distance')).toHaveText('1.4');
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('1.4');
  await expect(page.getByTestId('step-diagnostic-state')).toHaveText('فعال · 2');
});

test('live map rotates without steps and manual-origin walking advances after a sparse compass update', async ({ page }) => {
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
  expect(turned.bearing).toBeCloseTo(45, 1);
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

test('route discrepancy briefly opens a separate warning and keeps the QR badge tappable', async ({ page }) => {
  await setup(page, 30, false, true);
  const warning = page.getByTestId('navigation-warning');
  const badge = page.getByRole('button', { name: 'نمایش هشدار فاصله از مسیر' });
  const qr = page.getByRole('button', { name: 'اصلاح مسیر با QR', exact: true });
  await walk(page, 8, 90);
  await expect(warning).toHaveCount(0);
  await expect(badge).toHaveCount(0);
  await walk(page, 16, 90);
  const state = page.locator('.routing-page');
  const progress = page.getByTestId('step-diagnostic-progress');
  await expect(warning).toHaveText(/QR/);
  await expect(badge).toHaveAttribute('aria-expanded', 'true');
  const messageBounds = await warning.boundingBox();
  const headerBounds = await page.locator('.fixed-header-icons').boundingBox();
  const mapBounds = await page.locator('.map-container-rng').boundingBox();
  expect(messageBounds.y).toBeGreaterThanOrEqual(headerBounds.y + headerBounds.height - 1);
  expect(messageBounds.y + messageBounds.height).toBeLessThanOrEqual(mapBounds.y);
  await expect(progress).toHaveText('16.8');
  await page.clock.fastForward(4100);
  await expect(warning).toHaveCount(0);
  await expect(badge).toHaveAttribute('aria-expanded', 'false');

  await walk(page, 8, 0);
  await expect(progress).toHaveText('22.4');
  await expect(warning).toHaveCount(0);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await expect(state).toHaveAttribute('data-current-step', '1');
  for (const panel of ['closed', 'open']) {
    await expect(page.locator(`.info-modal.${panel}`)).toBeVisible();
    await expect(badge).toBeVisible();
    await expect(qr).toBeVisible();
    const gap = await badge.evaluate(element => element.parentElement.querySelector('.rng-qr-button')
      .getBoundingClientRect().top - element.getBoundingClientRect().bottom);
    expect(gap).toBeGreaterThanOrEqual(0);
    await expect(page.getByRole('button', { name: 'توقف موقت', exact: true })).toBeVisible();
    if (panel === 'closed') {
      await page.locator('.expand-button').click();
      await page.clock.runFor(400);
    }
  }

  const instruction = page.locator('.instruction-text');
  const instructionLayout = () => instruction.evaluate(element =>
    [element.offsetTop, element.offsetLeft, element.offsetHeight, element.offsetWidth]);
  const layoutBefore = await instructionLayout();
  await badge.click();
  await expect(warning).toBeVisible();
  expect(await instructionLayout()).toEqual(layoutBefore);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await qr.click();
  await expect(page.getByRole('dialog', { name: 'اصلاح مسیر با QR' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.clock.fastForward(4100);
  await expect(warning).toHaveCount(0);
  await expect(badge).toBeVisible();

  await walk(page, 18, 0);
  await expect(badge).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(state).toHaveAttribute('data-navigation-mode', 'arrived');
  expect(await page.evaluate(() => window.gpsCalls)).toBe(0);
});

test('pause and confirmed resume preserve the measured route discrepancy without GPS', async ({ page }) => {
  await setup(page, 100, false, true);
  await walk(page, 26, 90);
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
  await expect.poll(async () => (await mapState()).bearing).toBeCloseTo(45, 1);
  await expect(steps).toHaveText('10');
  await walk(page, 1);
  await expect(steps).toHaveText('11');
  expect((await mapState()).remainingStart).toBeGreaterThan(before.remainingStart);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۳۴ متر به سمت مقصد حرکت کنید.');

  // Pause near the destination and complete the remaining steps after resuming.
  await walk(page, 42);
  await expect(steps).toHaveText('53');
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await pause.click();
  page.once('dialog', dialog => dialog.accept());
  await resume.click();
  await walk(page, 1);
  await expect(state).toHaveAttribute('data-navigation-mode', 'live');
  await walk(page, 4);
  await expect(state).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
  expect(await page.evaluate(() => [window.gpsCalls, window.motionPermissionRequests])).toEqual([0, 1]);
});

test('a nearby endpoint is named while walking and uses the common arrival message', async ({ page }) => {
  const instruction = 'به نزدیک‌ترین نقطهٔ قابل‌دسترسی به باب‌الجواد رسیدید.';
  await setup(page, 40, false, false, { label: { name: 'باب الجواد', kind: 'door', nearby: false }, instruction });
  await walk(page, 30);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۲۰ متر به سمت باب الجواد حرکت کنید.');
  await walk(page, 28);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
});

test('a nearby endpoint without a name or backend text still gets localized guidance and arrival', async ({ page }) => {
  await setup(page, 40, false, false, { label: null, instruction: '' });
  await walk(page, 30);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۲۰ متر تا انتهای مسیر ادامه دهید.');
  await walk(page, 28);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
});

test('a multifloor final step is measured from the preceding walk step on the destination floor', async ({ page }) => {
  test.setTimeout(120000);
  await setup(page, 40, false, false, null, true);
  await walk(page, 18);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('[data-navigation-marker="arrived"]')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'))).toBe('0');
  await page.getByRole('button', { name: 'تأیید رسیدن به طبقه مقصد' }).click();
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  expect(await page.evaluate(() => sessionStorage.getItem('haramCurrentFloor'))).toBe('1');
  await walk(page, 57, null);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۱۰ متر به سمت مقصد حرکت کنید.');
  await walk(page, 1, null);
  await expect(routing).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('[data-navigation-marker="arrived"]')).toHaveAttribute('aria-label', arrivalMessage);
  await expect(page.locator('.instruction-text')).toHaveText(arrivalMessage);
});

test('a long final step reports its whole distance before a reachable destination is announced', async ({ page }) => {
  await setup(page, 200, false, true);
  await walk(page, 50);
  const routing = page.locator('.routing-page');
  await expect(routing).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toHaveText('۱۷۰ متر به سمت مقصد حرکت کنید.');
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
  await accuracy.fill('5');
  await distance.fill('15');
  await form.getByRole('button', { name: 'ذخیره', exact: true }).click();
  await expect(form.getByRole('status')).toContainText('ذخیره شد');
  expect(saved).toEqual({
    policy: { ...DEFAULT_NAVIGATION_POLICY, warning_uncertainty_m: 25, reroute_gps_accuracy_m: 5, reroute_distance_m: 15 },
    version: 1,
    walk_speed_mps: 1.2,
  });

  await form.getByRole('button', { name: 'بستن', exact: true }).click();
  await expect(form).toHaveCount(0);
  await settingsEntry.click();
  await expect(limit).toHaveValue('25');
  await expect(accuracy).toHaveValue('5');
  await expect(distance).toHaveValue('15');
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
