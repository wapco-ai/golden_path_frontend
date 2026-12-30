import { test, expect } from '@playwright/test';
import { mockWalkableStartGeometry } from './walkableAreasFixture.js';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';
// These pre-existing cases cover the optional GPS policy. Haram defaults are tested separately.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(policy => localStorage.setItem('navigation-policy-v2', JSON.stringify({
    policy, version: 1, walk_speed_mps: 1.2, savedAt: Date.now()
  })),
    { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true });
});
import { readFileSync } from 'node:fs';
import { normalizeRouteSnapshot } from '../../src/services/routingService.js';

const raw = JSON.parse(readFileSync(new URL('../fixtures/rng-server-route.json', import.meta.url)));
const origin = { name: 'مبدأ', floor: 0, coordinates: [36.287, 59.615] };
const destination = { name: 'مقصد', floor: 0, coordinates: [36.288, 59.616] };

async function setup(page, loggedIn = false) {
  const snapshot = normalizeRouteSnapshot(raw, origin, destination);
  await page.addInitScript(({ snapshot, origin, destination, loggedIn }) => {
    const state = { origin, destination, routeGeo: snapshot.geo, routeSteps: snapshot.steps,
      alternativeRoutes: [], transportMode: 'walking', gender: 'both' };
    localStorage.setItem('route-storage', JSON.stringify({ state, version: 1 }));
    for (const [key, value] of Object.entries(state)) sessionStorage.setItem(key, JSON.stringify(value));
    sessionStorage.setItem('haramCurrentFloor', '0');
    sessionStorage.setItem('qrLat', '36.287');
    sessionStorage.setItem('qrLng', '59.615');
    if (loggedIn) localStorage.setItem('gp_user_auth_store', JSON.stringify({ state: {
      accessToken: 'persisted-token', refreshToken: 'refresh-token', user: { id: 42, name: 'test' }
    }, version: 0 }));
    window.__gpsWatches = new Map();
    let next = 0;
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition: () => {},
      watchPosition: success => { window.__gpsWatches.set(++next, success); return next; },
      clearWatch: id => window.__gpsWatches.delete(id)
    } });
    window.__sendGps = (lat, lng, accuracy = 20, age = 0) => {
      for (const success of window.__gpsWatches.values()) success({ timestamp: Date.now() - age,
        coords: { latitude: lat, longitude: lng, accuracy, heading: null } });
    };
    window.DeviceMotionEvent = class {};
    window.DeviceOrientationEvent = class {};
  }, { snapshot, origin, destination, loggedIn });
  await page.route('**/api/v1/**', route => route.fulfill({ json: { data: [], features: [] } }));
  await mockWalkableStartGeometry(page);
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));
  await page.route('**/tms/**', route => route.fulfill({ status: 204 }));
  await page.goto('/#/rng');
  await expect(page.locator('.emergency-button')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__gpsWatches.size)).toBeGreaterThan(0);
}

async function openEmergency(page) {
  await page.locator('.emergency-button').click();
  await page.locator('.emergency-option').nth(2).click();
  await page.locator('.emergency-textarea').fill('درخواست آزمایشی؛ بدون ارسال واقعی');
}

test('emergency failure keeps draft; retry is idempotent and double click sends once', async ({ page }) => {
  await setup(page);
  const sent = [];
  let release;
  await page.route('**/api/v1/emergencies', async route => {
    const body = route.request().postDataJSON();
    sent.push(body);
    if (sent.length === 1) return route.fulfill({ status: 503, json: { message: 'unavailable' } });
    await new Promise(resolve => { release = resolve; });
    return route.fulfill({ status: 201, json: { id: 15, status: 'received', requestId: body.requestId } });
  });
  await openEmergency(page);
  await page.locator('.emergency-submit-button').click();
  await expect(page.locator('.Toastify__toast--error')).toBeVisible();
  await expect(page.locator('.emergency-textarea')).not.toHaveValue('');
  expect(sent[0].location).toBeNull();
  await page.locator('.emergency-submit-button').dblclick();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual(sent[0]);
  release();
  await expect(page.locator('.emergency-modal')).toHaveCount(0);
  await expect(page.locator('.Toastify__toast--success')).toBeVisible();
});

test('persisted user login and QR still allow fresh 20m GPS in an emergency', async ({ page }) => {
  // Install the clock before the geometry watcher records its timestamp.
  // Keep the original pre-start fix independent of map and dialog timing.
  await page.clock.install();
  await setup(page, true);
  const acquiredAt = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(acquiredAt);
  let sent, authorization;
  await page.route('**/api/v1/emergencies', route => {
    sent = route.request().postDataJSON();
    authorization = route.request().headers().authorization;
    return route.fulfill({ status: 201, json: { id: 16, status: 'received', requestId: sent.requestId } });
  });
  await page.evaluate(() => window.__sendGps(36.289, 59.617));
  await page.locator('.start-routing-button').click();
  const presence = page.locator('.nav-decision[data-kind="start"] .nav-primary');
  await presence.click({timeout: 8500});
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode', 'live');
  // Live guidance starts collapsed. Open the bottom controls as a walker would.
  await page.locator('.info-modal.closed .info-toggle').click();
  await expect(page.locator('.info-modal.open .emergency-button')).toBeVisible();
  await openEmergency(page);
  await page.clock.setFixedTime(acquiredAt + DEFAULT_NAVIGATION_POLICY.measurement_max_age_ms);
  await page.locator('.emergency-submit-button').click();
  await expect(page.locator('.emergency-modal')).toHaveCount(0);
  expect(authorization).toBe('Bearer persisted-token');
  expect(sent.location).toMatchObject({ lat: 36.289, lng: 59.617, source: 'gps', accuracy: 20, timestamp: acquiredAt });
  await expect(page.locator('.routing-page')).toHaveAttribute('data-current-step', '0');
  await page.evaluate(() => { window.location.hash = '#/notifications'; });
  await expect(page.locator('.notification-card')).toHaveCount(1);
  await page.locator('.notification-card').click();
  await page.reload();
  await expect(page.locator('.notification-card.read')).toHaveCount(1);
  await expect(page.locator('.notification-card.unread')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('gp_notifications:42'))[0].id)).toBe('emergency:16');
});

test('a GPS fix that expires while filling the emergency form is omitted', async ({ page }) => {
  await setup(page, true);
  const acquiredAt = Date.now();
  await page.clock.setFixedTime(acquiredAt);
  await page.route('**/api/v1/emergencies', route => route.fulfill({ status: 201,
    json: { id: 19, status: 'received', requestId: route.request().postDataJSON().requestId } }));
  await page.evaluate(() => window.__sendGps(36.289, 59.617));
  await openEmergency(page);
  await page.clock.setFixedTime(acquiredAt + DEFAULT_NAVIGATION_POLICY.measurement_max_age_ms + 1);
  const [request] = await Promise.all([
    page.waitForRequest('**/api/v1/emergencies'),
    page.locator('.emergency-submit-button').click(),
  ]);
  expect(request.postDataJSON().location).toBeNull();
  await expect(page.locator('.emergency-modal')).toHaveCount(0);
});

test('stale GPS is not sent as the incident location and DR stops on leaving navigation', async ({ page }) => {
  await setup(page);
  let sent;
  await page.route('**/api/v1/emergencies', route => {
    sent = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { id: 17, status: 'received', requestId: sent.requestId } });
  });
  await page.evaluate(() => window.__sendGps(36.289, 59.617, 5, 60000));
  await openEmergency(page);
  await page.locator('.emergency-submit-button').click();
  await expect(page.locator('.emergency-modal')).toHaveCount(0);
  expect(sent.location).toBeNull();
  await page.locator('.start-routing-button').click();
  const presence = page.locator('.nav-decision[data-kind="start"] .nav-primary');
  await presence.click({ timeout: 8500 });
  expect(await page.evaluate(async () => (await import('/src/services/AdvancedDeadReckoningService.js')).default.isActive)).toBe(true);
  await page.evaluate(() => { window.location.hash = '#/mpb'; });
  await expect(page.locator('.routing-page')).toHaveCount(0, { timeout: 15000 });
  expect(await page.evaluate(async () => (await import('/src/services/AdvancedDeadReckoningService.js')).default.isActive)).toBe(false);
});

test('GPS outside the configured accuracy limit is not sent as the incident location', async ({ page }) => {
  await setup(page);
  await page.route('**/api/v1/emergencies', route => route.fulfill({ status: 201,
    json: { id: 18, status: 'received', requestId: route.request().postDataJSON().requestId } }));
  await page.evaluate(accuracy => window.__sendGps(36.289, 59.617, accuracy),
    DEFAULT_NAVIGATION_POLICY.gps_max_accuracy_m + 1);
  await openEmergency(page);
  const [request] = await Promise.all([
    page.waitForRequest('**/api/v1/emergencies'),
    page.locator('.emergency-submit-button').click(),
  ]);
  expect(request.postDataJSON().location).toBeNull();
  await expect(page.locator('.emergency-modal')).toHaveCount(0);
});

test('saved destinations include records after the first 50', async ({ page }) => {
  await setup(page, true);
  await page.route('**/api/v1/destinations?**', route => {
    const pageNumber = Number(new URL(route.request().url()).searchParams.get('page'));
    const items = pageNumber === 1
      ? Array.from({ length: 50 }, (_, index) => ({ id: index + 1, title: `Saved ${index + 1}`, x: 734000, y: 4019000, floor: 0 }))
      : [{ id: 51, title: 'Saved 51', x: 734000, y: 4019000, floor: 0 }];
    return route.fulfill({ json: { items, pagination: { page: pageNumber, page_size: 50, total: 51 } } });
  });
  await page.evaluate(() => { window.location.hash = '#/pfp'; });
  await expect(page.locator('.location-card-pfp')).toHaveCount(51);
  await expect(page.getByText('Saved 51', { exact: true })).toBeVisible();
});

test('saved-place search uses real POIs rather than the missing vector tile layer', async ({ page }) => {
  await setup(page, true);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/v1/landmark-places**', route => route.fulfill({ json: { places: {
    landmarkPlaces: [{ id: 101, title: 'مکان آزمایش', lat: 36.287, lng: 59.615, floor: 0, address: 'نشانی آزمایش' }]
  } } }));
  await page.evaluate(() => { window.location.hash = '#/pmap'; });
  await page.locator('.pmap-search-input').click();
  await page.locator('.pmap-search-modal input').fill('مکان');
  await expect(page.getByText('مکان آزمایش', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('language service outage still permits entering the application', async ({ page }) => {
  await page.route('**/api/v1/languages', route => route.abort());
  await page.goto('/#/');
  await expect(page.locator('.lang-dropdown-item')).toHaveCount(4);
  await expect(page.locator('.lang-login-btn')).toBeEnabled();
  await page.locator('.lang-login-btn').click();
  await expect(page).toHaveURL(/#\/mpb$/);
});

test('language dropdown and place return use the released navigation', async ({ page }) => {
  await page.route('**/api/v1/languages', route => route.abort());
  await page.route('**/api/v1/landmark-places**', route => route.fulfill({ json: {
    places: { landmarkPlaces: [{ id: 944, title: 'چایخانه رضوان', floor: 0 }] }
  } }));
  await page.goto('/#/');
  const trigger = page.locator('button.lang-dropdown-trigger');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  const options = page.getByRole('option');
  await expect(options).toHaveCount(4);
  await options.first().click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.goto('/#/location?id=944');
  await page.locator('.location-page .back-btn6').click();
  await expect(page).toHaveURL(/#\/mpb$/);
});
