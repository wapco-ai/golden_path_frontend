import { test, expect } from '@playwright/test';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';
import { haversineMeters } from '../../src/utils/routeSegments.js';

const previewReadyTimeout = 25000;

test.beforeEach(async ({ page }) => {
  await page.route('**/api/v1/**', r => r.fulfill({ json: { status: 'NO_MATCH', data: [], features: [] } }));
  await page.route('**/api/v1/navigation-settings', r => r.fulfill({ json: {
    policy: { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true }, version: 1, walk_speed_mps: 1.2
  } }));
  await page.route('**/tiles/**', r => r.fulfill({ status: 204 }));
  await page.route('**/tms/**', r => r.fulfill({ status: 204 }));
  await page.goto('/navigation-lab.html');
  await expect(page.locator('#begin')).toBeEnabled({ timeout: previewReadyTimeout });
});

test('a cold start can receive fixes before the shared deadline', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const policy = await import('/src/services/navigationPolicy.js');
    policy.setNavigationPolicy({...policy.DEFAULT_NAVIGATION_POLICY, gps_enabled: true}, 1.2);
    const {waitForStartFix, recordStartPosition} = await import('/src/services/originSelection.js');
    const pending = waitForStartFix(AbortSignal.timeout(2000));
    const count = policy.getNavigationOptions().gps_recovery_samples;
    for (let i=0; i<count; i++) {
      recordStartPosition({coords:{latitude:36.28858,longitude:59.61282,accuracy:3},
        timestamp:Date.now()-50*(count-i)}, 0);
    }
    return pending;
  });
  expect(result).toMatchObject({floor:0,accuracy:3,lat:36.28858});
});

test('simulator counts the routing client request once', async ({ page }) => {
  const frame = await (await page.locator('#preview').elementHandle()).contentFrame();
  await frame.evaluate(async () => {
    const { default: api } = await import('/src/api/apiUser.js');
    await api.post('/api/v1/routing/route', {});
  });
  await expect(page.locator('#requests')).toHaveText(/^(1|۱)$/);
});

test('return movement keeps sending GPS samples beyond the route origin', async ({ page }) => {
  const sample = () => page.evaluate(() => window.navigationLab.sample());
  const origin = await sample();
  await page.selectOption('#direction','reverse');
  await page.click('#step');
  const first = await sample();
  await page.click('#step');
  const second = await sample();
  expect(first.lat).toBeLessThan(origin.lat);
  expect(second.lat).toBeLessThan(first.lat);
  await page.selectOption('#direction','path');
  await page.click('#step');
  expect((await sample()).lat).toBeCloseTo(first.lat, 7);
});

async function startWalk(page) {
  const app = page.frameLocator('#preview');
  await page.click('#begin');
  await page.click('#accept', { timeout: 10000 });
  await expect(app.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  await expect(app.locator('[data-navigation-marker="active"]')).toBeVisible();
}

test('a new preview route starts the simulated walker and the map marker at its own origin', async ({ page }) => {
  const frame = await (await page.locator('#preview').elementHandle()).contentFrame();
  const origin = await frame.evaluate(async () => {
    // Observe real marker updates, including the animation after a GPS sample.
    const source = await (await fetch('/src/components/map/RouteMap.jsx')).text();
    const modulePath = source.match(/["']([^"']*\/maplibre-gl\.js\?[^"']+)["']/)[1];
    const { Marker } = (await import(modulePath)).default;
    const set = Marker.prototype.setLngLat;
    const markers = new Set();
    Marker.prototype.setLngLat = function (...args) {
      markers.add(this);
      return set.apply(this, args);
    };
    window.walkingMarker = () => [...markers].find(m => m.getElement().isConnected
      && m.getElement().querySelector('[data-navigation-marker="active"]'))?.getLngLat().toArray();
    const { useRouteStore } = await import('/src/store/routeStore.js');
    const { synthetic, shift, start } = await import('/lab/geometry.js');
    const { geo, steps } = synthetic(60, false);
    const a = shift(start, 35, 35), b = shift(a, 60, 0);
    geo.geometry.coordinates = [a, b];
    steps.forEach((s, i) => {
      const [lon, lat] = geo.geometry.coordinates[i];
      s.coord = { lon, lat };
    });
    const point = ([lng, lat]) => ({ coordinates: [lat, lng], floor: 0 });
    useRouteStore.setState({ origin: point(a), destination: point(b), routeGeo: geo, routeSteps: steps });
    return a;
  });
  const sample = () => page.evaluate(() => {
    const { lng, lat } = window.navigationLab.sample();
    return [lng, lat];
  });
  expect(await sample()).toEqual(origin);
  const expectMarker = async point => expect.poll(async () => {
    const marker = await frame.evaluate(() => window.walkingMarker());
    return marker ? haversineMeters(marker, point) : Infinity;
  }, { timeout: 10000 }).toBeLessThan(.25);
  await startWalk(page);
  await expectMarker(origin);
  // GPS and step timers keep running even when the map cannot draw frames.
  await frame.evaluate(() => { window.requestAnimationFrame = () => 0; });
  await page.click('#play');
  await expect.poll(async () => Number(await page.textContent('#steps'))).toBeGreaterThanOrEqual(5);
  await page.click('#play');
  const here = await sample();
  expect(here[0]).toBeGreaterThan(origin[0]);
  expect(here[1]).toBeCloseTo(origin[1], 8);
  await expectMarker(here);
  await expect.poll(async () => Number(await page.textContent('#along'))).toBeGreaterThan(3);
  await expect(page.locator('#requests')).toHaveText('۰');
});

async function serveStraightRoute(page, pending) {
  await page.route('**/api/v1/routing/route', async route => {
    const { origin, destination } = route.request().postDataJSON();
    const coordinates = [origin, destination].map(p => [p.lon, p.lat]);
    await pending;
    await route.fulfill({ json: {
      geo: { type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: { floor: 0 } },
      steps: coordinates.map(([lon, lat], index) => ({ type: index ? 'stepArriveDestination' : 'stepStart',
        floor: 0, routeM: index, coord: { lat, lon } }))
    } });
  });
}

test('a verified GPS correction at start does not move the person or double the GPS offset', async ({ page }) => {
  await serveStraightRoute(page);
  await page.route('**/api/v1/routing/start-access?*', route => route.fulfill({ json: { direct: true } }));
  const person = await page.textContent('#userText');
  await page.fill('#east', '4');
  const fix = await page.evaluate(() => window.navigationLab.sample());
  await page.click('#send');
  await page.click('#send');
  await page.click('#begin');
  await expect(page.frameLocator('#preview').locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('#events')).toContainText('مسیر برنامه به‌روز شد');
  await expect(page.locator('#userText')).toHaveText(person);
  expect(await page.evaluate(() => window.navigationLab.sample())).toMatchObject({ lat: fix.lat, lng: fix.lng });
});

test('a delayed live reroute preserves steps taken since the request', async ({ page }) => {
  // This scenario models an open courtyard. Supply the same current access
  // snapshot that production uses to validate a late reroute's connector.
  // Missing access data is a different (conservative retry) scenario.
  await page.route('**/api/v1/routing/walkable-areas?*', route => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: {
      floor: Number(query.get('floor')), gender: query.get('gender'), snapshot: query.get('snapshot'),
      areas: [{ type: 'Polygon', coordinates: [[
        [59.58,36.25],[59.70,36.25],[59.70,36.35],[59.58,36.35],[59.58,36.25]
      ]] }]
    } });
  });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await serveStraightRoute(page, pending);
  await startWalk(page);
  await page.selectOption('#direction', 'free');
  await page.fill('#angle', '90');
  await page.fill('#speed', '2');
  const request = page.waitForRequest('**/api/v1/routing/route', { timeout: 25000 });
  await page.click('#play');
  const { origin } = (await request).postDataJSON();
  await page.click('#play');
  await page.fill('#angle', '0');
  for (let i = 0; i < 3; i++) await page.click('#step');
  await page.click('#send');
  const here = await page.textContent('#userText');
  const latest = await page.evaluate(() => window.navigationLab.sample());
  expect(latest.lat).toBeGreaterThan(origin.lat);
  const steps = page.frameLocator('#preview').getByTestId('step-diagnostic-steps');
  const before = Number(await steps.textContent());
  expect(before).toBeGreaterThan(3);
  release();
  await expect(page.locator('#events')).toContainText('مسیر برنامه به‌روز شد');
  await expect(page.locator('#userText')).toHaveText(here);
  expect(await page.evaluate(() => window.navigationLab.sample())).toMatchObject({ lat: latest.lat, lng: latest.lng });
  await expect(page.locator('#requests')).toHaveText('۱');
  await expect(page.frameLocator('#preview').locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  await page.selectOption('#direction', 'path');
  await page.click('#step');
  await expect.poll(async () => Number(await steps.textContent())).toBeGreaterThan(before);
});

test('isolated walking simulation can move and change GPS while counting steps', async ({ page }) => {
  const app = page.frameLocator('#preview');
  const read = () => page.evaluate(() => window.navigationLab.sample());
  await page.click('#indoor');
  await expect(page.locator('#bias')).toHaveValue('7');
  const far = await read();
  expect(far.lng).toBeGreaterThan(59.67);
  await page.click('#begin');
  await page.click('#accept');
  await expect(app.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  await page.click('#play');
  await expect.poll(async () => Number(await page.textContent('#steps'))).toBeGreaterThan(2);
  await page.fill('#accuracy', '38');
  expect(await read()).toMatchObject({ accuracy: 38, lat: far.lat, lng: far.lng });
  await page.locator('#diagram').click({ position: { x: 120, y: 80 } });
  expect(Math.abs((await read()).lng - far.lng)).toBeGreaterThan(.04);
  await page.click('[data-preset="lost"]');
  expect((await read()).code).toBe(2);
  await page.click('[data-preset="reset"]');
  expect((await read()).accuracy).toBe(3);
  expect(await page.evaluate(() => localStorage.getItem('route-storage'))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem('origin'))).toBeNull();
  const download = page.waitForEvent('download');
  await page.click('#export');
  expect((await download).suggestedFilename()).toMatch(/^navigation-\d+\.json$/);
  const savedOrigin = { name: 'مبدأ ذخیره‌شده', coordinates: [36.28, 59.61], floor: 0 };
  await page.evaluate(origin => {
    localStorage.setItem('route-storage', JSON.stringify({ state: { origin }, version: 1 }));
    sessionStorage.setItem('origin', JSON.stringify(origin));
  }, savedOrigin);
  await page.click('#restart');
  await expect(page.locator('#begin')).toBeEnabled({ timeout: previewReadyTimeout });
  await expect(page.locator('#steps')).toHaveText(/^(0|۰)$/);
  expect(await page.evaluate(() => ({
    savedRouteOrigin: JSON.parse(localStorage.getItem('route-storage'))?.state.origin,
    sessionOrigin: JSON.parse(sessionStorage.getItem('origin')),
  }))).toEqual({ savedRouteOrigin: savedOrigin, sessionOrigin: savedOrigin });
});

test('restored GPS origin without spatial evidence asks for presence', async ({ page }) => {
  await page.selectOption('#source', 'gps');
  await page.click('#load');
  await page.click('#begin');
  await expect(page.frameLocator('#preview').locator('.nav-decision[data-kind="start"]')).toBeVisible();
});

test('GPS far outside known coverage is checked before storing an origin', async ({ page }) => {
  const app = page.frameLocator('#preview');
  await page.route('**/api/v1/area-doors?*', r => r.fulfill({ status: 404, json: { status: 'not_found' } }));
  await page.selectOption('#route', 'app');
  await page.click('#load');
  for (const distance of [1200, 20000]) {
    await page.click('[data-offset="' + distance + '"]');
    const lookup = page.waitForResponse(r => r.url().includes('/area-doors?'));
    await app.locator('.map-gps-button').click();
    expect((await lookup).status()).toBe(404);
    await expect(app.locator('.map-gps-button')).toBeEnabled();
    await expect(app.locator('.map-marker-origin')).toHaveCount(0);
  }
  await page.click('[data-offset="175"]');
  await app.locator('.map-gps-button').click();
  await expect(app.locator('.map-marker-origin')).toBeVisible();
});

async function openEkfWalk(page) {
  await page.route('**/api/v1/routing/walkable-areas?*', route => {
    const query = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: {
      floor: Number(query.get('floor')), gender: query.get('gender'), snapshot: query.get('snapshot'),
      areas: [{ type:'Polygon',areaId:1,coordinates:[[
        [59.58,36.25],[59.70,36.25],[59.70,36.35],[59.58,36.35],[59.58,36.25]
      ]] }]
    } });
  });
  await serveStraightRoute(page);
  await page.goto('/navigation-lab.html?pdr=1&ekf=1');
  await startWalk(page);
  await page.click('[data-preset="lost"]');
  await page.fill('#speed','2');
}

test('EKF controls walking progress and requests a new route after a sustained detour', async ({page}) => {
  await openEkfWalk(page);
  await page.click('#play');
  await expect.poll(async()=>Number(await page.textContent('#along'))).toBeGreaterThan(2);
  await page.selectOption('#direction','free');
  await page.fill('#angle','90');
  const request = await page.waitForRequest('**/api/v1/routing/route',{timeout:25000});
  await page.click('#play');
  const {origin} = request.postDataJSON();
  expect(origin.lon).toBeGreaterThan(59.6151);
  await expect.poll(()=>page.evaluate(()=>window.navigationLab.recording.routes.length)).toBe(2);
  await page.selectOption('#direction','path');
  await page.click('#play');
  await expect.poll(()=>page.evaluate(()=>window.navigationLab.recording.frames.at(-1)?.expected.along),{timeout:15000}).toBeGreaterThan(2);
  await page.click('#play');
  await expect.poll(()=>page.evaluate(()=>window.navigationLab.livePdr.rows.at(-1)?.guide?.state)).toBe('tracked');
  const result = await page.evaluate(async()=>{
    const {replay} = await import('/lab/replay.js');
    const tape = window.navigationLab.recording;
    const reroute = tape.frames.find(f=>f.expected.decision==='reroute');
    return {engine:tape.engine,origin:reroute.expected.origin, mismatches:replay(tape).mismatches};
  });
  expect(result.engine).toBe('ekf');
  expect(result.origin[0]).toBeCloseTo(origin.lon,6);
  expect(result.mismatches).toBe(0);
  await expect(page.locator('#requests')).toHaveText('۱');
});

test('EKF retries a failed walking request from the latest position and replays the replacement', async ({page}) => {
  await openEkfWalk(page);
  const endpoint = '**/api/v1/routing/route';
  await page.route(endpoint, route => route.fulfill({status:503,json:{}}), {times:1});
  await page.selectOption('#direction','free');
  await page.fill('#angle','90');
  const failed = page.waitForResponse(endpoint);
  await page.click('#play');
  expect((await failed).status()).toBe(503);
  const retry = await page.waitForResponse(endpoint);
  expect(retry.ok()).toBe(true);
  await page.click('#play');
  await expect.poll(()=>page.evaluate(()=>window.navigationLab.recording.routes.length)).toBe(2);
  const result = await page.evaluate(async()=>{
    const {replay} = await import('/lab/replay.js');
    const tape = window.navigationLab.recording;
    const requests = tape.frames.filter(f=>f.expected.decision==='reroute');
    return {origins:requests.map(f=>f.expected.origin[0]),mismatches:replay(tape).mismatches};
  });
  expect(result.origins).toHaveLength(2);
  expect(result.origins[1]).toBeGreaterThan(result.origins[0]);
  expect(result.mismatches).toBe(0);
});
