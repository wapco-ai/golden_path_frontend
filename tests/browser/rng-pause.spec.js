import { test, expect } from '@playwright/test';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';
// These pre-existing cases cover the optional GPS policy. Haram defaults are tested separately.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(policy => localStorage.setItem('navigation-policy-v1', JSON.stringify(policy)),
    { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true });
});

const origin = { name: 'مبدأ', floor: 0, coordinates: [36.287, 59.615] };
const destination = { name: 'مقصد', floor: 0, coordinates: [36.289, 59.615], door: { accessId: 42, selectedAreaId: 24 } };
const coords = [[59.615, 36.287], [59.615, 36.288], [59.615, 36.289]];
const routeGeo = { type: 'Feature', geometry: { type: 'LineString', coordinates: coords },
  properties: { floor: 0, distanceMeters: 222, durationSeconds: 222 } };
const routeSteps = coords.map(([lon, lat], i) => ({ type: i === 2 ? 'stepArriveDestination' : 'stepStart',
  routeM: i / 2, coord: { lon, lat }, instruction: `راهنمای مرحله ${i + 1}` }));

async function setup(page, { audio = true, landmarks } = {}) {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(({ origin, destination, routeGeo, routeSteps, audio }) => {
    if (!sessionStorage.getItem('pauseTestSeeded')) {
      const state = { origin, destination, routeGeo, routeSteps, alternativeRoutes: [], transportMode: 'wheelchair', gender: 'female' };
      localStorage.setItem('route-storage', JSON.stringify({ state, version: 1 }));
      for (const [key, value] of Object.entries(state)) sessionStorage.setItem(key, JSON.stringify(value));
      sessionStorage.setItem('pauseTestSeeded', '1');
      sessionStorage.setItem('haramCurrentFloor', '0');
      sessionStorage.setItem('rngQrCorrectionHintSeen', '1');
    }
    window.audioPlays = 0;
    window.audioPauses = 0;
    if (audio) {
      HTMLMediaElement.prototype.play = function () { window.audioPlays++; return Promise.resolve(); };
      HTMLMediaElement.prototype.pause = function () { window.audioPauses++; };
    }
    window.gpsFix = { lat: 36.287, lng: 59.615 };
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
      getCurrentPosition: (success, error) => {
        window.resumeGps = success;
        if (window.gpsPending) return;
        if (!window.gpsFix) return error({ code: 1 });
        success({ timestamp: Date.now() - (window.gpsAge || 0), coords: {
          latitude: window.gpsFix.lat, longitude: window.gpsFix.lng, accuracy: window.gpsAccuracy ?? 5 } });
      },
      watchPosition: success => { window.sendGps = (lat, lng, accuracy = 5) => success({ timestamp: Date.now(),
        coords: { latitude: lat, longitude: lng, accuracy } }); return 1; }, clearWatch() {}
    } });
  }, { origin, destination, routeGeo, routeSteps, audio });
  await page.route('**/api/v1/**', route => route.fulfill({ json: { status: 'NO_MATCH', data: [], features: [] } }));
  if (landmarks) {
    await page.route('**/api/v1/landmark-places?*', route => {
      const id = new URL(route.request().url()).searchParams.get('poi_id');
      return route.fulfill({ json: { places: {
        landmarkPlaces: id ? landmarks.filter(place => String(place.id) === id) : landmarks
      } } });
    });
  }
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));
  await page.route('**/tms/**', route => route.fulfill({ status: 204 }));
  await page.goto('/#/');
  // Replace the external speech provider, while exercising actual playback lifecycle.
  await page.evaluate(async () => {
    const { default: tts } = await import('/src/services/ttsService.js');
    tts.fetchSpeech = () => new Promise(resolve => {
      window.finishSpeech = () => resolve(new Blob(['test'], { type: 'audio/wav' }));
      if (!window.speechPending) window.finishSpeech();
    });
  });
  await page.goto('/#/rng');
  await expect(page.locator('.instruction-text')).toBeVisible();
  await expect(page.locator('.rng-pause-button')).toHaveCount(0);
  await page.locator('.start-routing-button').click();
  await expect(page.getByRole('button', { name: 'توقف موقت', exact: true })).toBeVisible();
}

const pause = page => page.getByRole('button', { name: 'توقف موقت', exact: true });
const resume = page => page.getByRole('button', { name: 'ادامه مسیر', exact: true });
const state = page => page.locator('.routing-page');
const qr = page => page.getByRole('button', { name: 'اصلاح مسیر با QR' });

test('a guidance photo opens Location and returns to the same live or paused session', async ({ page }) => {
  const landmark = {
    id: 411, title: 'صحن نمونه', group: 'sahn', floor: 0, coordinates: [36.28724, 59.61449],
    description: 'توضیحات مکان نمونه', image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6aQAAAAASUVORK5CYII='
  };
  await setup(page, { landmarks: [
    landmark, { ...landmark, id: 412, title: 'طبقهٔ دیگر', floor: -1 }
  ] });
  const bubble = page.locator('.map-container-rng').getByRole('button', { name: landmark.title });
  await expect(bubble).toBeVisible();
  await expect(page.locator('.map-container-rng').getByRole('button', { name: 'طبقهٔ دیگر' })).toHaveCount(0);
  await state(page).evaluate(el => { window.guidancePage = el; });
  for (const mode of ['live', 'paused']) {
    if (mode === 'paused') await pause(page).click();
    await expect(state(page)).toHaveAttribute('data-navigation-mode', mode);
    await bubble.click();
    await expect(page).toHaveURL(/#\/location\?id=411/);
    await expect(page.locator('.location-page h1')).toHaveText(landmark.title);
    await expect(page.locator('.location-page .you-are-here')).toHaveText('در حال زیارت این مکان هستید');
    await expect(page.locator('.location-page')).toContainText(landmark.description);
    await expect(state(page)).toBeHidden();
    if (mode === 'live') await page.getByRole('button', { name: 'بازگشت', exact: true }).click();
    else await page.goBack();
    await expect(page).toHaveURL(/#\/rng$/);
    await expect(state(page)).toBeVisible();
    await expect(state(page)).toHaveAttribute('data-navigation-mode', mode);
    expect(await state(page).evaluate(el => el === window.guidancePage)).toBe(true);
  }
});

test('guidance photo names follow the user across the 200 metre boundary', async ({ page }) => {
  await page.clock.install();
  const title = 'نام کامل یک مکان با عنوان طولانی در حرم مطهر رضوی';
  const metresPerDegree = 111194.927;
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6aQAAAAASUVORK5CYII=';
  await setup(page, { landmarks: [
    { id: 421, title, image, floor: 0, coordinates: [36.287 - 199 / metresPerDegree, 59.615] },
    { id: 422, title: 'مکان شمالی', image, floor: 0, coordinates: [36.287 + 201 / metresPerDegree, 59.615] },
    { id: 423, title: 'مکان در طبقه دیگر', image, floor: -1, coordinates: [36.287, 59.615] }
  ] });
  const map = page.locator('.map-container-rng');
  const bubble = name => map.getByRole('button', { name, exact: true });
  const label = name => bubble(name).locator('.rng-photo-landmark-name');
  await page.evaluate(() => window.sendGps(36.287, 59.615));
  await page.clock.runFor(100);
  await expect(label(title)).toHaveText(title);
  await expect(bubble('مکان شمالی')).toHaveCount(1);
  await expect(label('مکان شمالی')).toHaveCount(0);
  await expect(bubble('مکان در طبقه دیگر')).toHaveCount(0);

  await page.clock.fastForward(5000);
  await page.evaluate(() => window.sendGps(36.2871, 59.615));
  await page.clock.runFor(100);
  await expect(label('مکان شمالی')).toHaveText('مکان شمالی');
  await expect(label(title)).toHaveCount(0);
  await expect(bubble(title)).toHaveCount(1);
});

test('manual next without GPS keeps live navigation, QR and pause active', async ({ page }) => {
  await setup(page);
  const arrow = page.locator('.direction-icon-rng');
  await expect(state(page)).toHaveAttribute('data-current-step', '0');
  await arrow.click();
  await expect(state(page)).toHaveAttribute('data-current-step', '1');
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await expect(qr(page)).toBeVisible();
  await expect(pause(page)).toBeVisible();
  await expect(arrow).toBeDisabled();
  await arrow.evaluate(element => element.click());
  await expect(state(page)).toHaveAttribute('data-current-step', '1');
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await pause(page).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(qr(page)).toBeVisible();
});

test('GPS advances with usable fixes and finishes at the endpoint', async ({ page }) => {
  await page.clock.install();
  await setup(page);
  await expect(state(page)).toHaveAttribute('data-current-step', '0');
  await page.evaluate(() => window.sendGps(36.287, 59.615));
  await page.clock.runFor(100);
  for (let i = 1; i <= 11; i++) {
    await page.clock.fastForward(5000);
    await page.evaluate(i => window.sendGps(36.287 + i * 0.0001, 59.615), i);
    await page.clock.runFor(100);
  }
  await expect(state(page)).toHaveAttribute('data-current-step', '1');
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await expect(qr(page)).toBeVisible();
  await expect(pause(page)).toBeVisible();
  for (let i = 12; i < 20; i++) {
    await page.clock.fastForward(5000);
    await page.evaluate(i => window.sendGps(36.287 + i * 0.0001, 59.615), i);
    await page.clock.runFor(100);
  }
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await page.clock.fastForward(5000);
  await page.evaluate(() => window.sendGps(36.289, 59.615, 25));
  await page.clock.runFor(100);
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await page.clock.fastForward(1000);
  await page.evaluate(() => window.sendGps(36.289, 59.615, 5));
  await page.clock.runFor(100);
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'arrived');
  await expect(page.locator('.instruction-text')).toHaveText('شما به مقصد رسیدید.');
  await expect(qr(page)).toHaveCount(0);
  await expect(pause(page)).toHaveCount(0);
});

test('after a call GPS navigation resumes at the saved step before a fresh GPS fix', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => window.sendGps(36.2873, 59.615));
  const step = await state(page).getAttribute('data-current-step');
  await page.evaluate(() => {
    window.gpsPending = true;
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  await expect(qr(page)).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('rngPausedNavigation')));
  await page.getByRole('button', { name: 'ادامه از محل توقف' }).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await expect(state(page)).toHaveAttribute('data-current-step', step);
  const capturePause = async (accuracy) => {
    await page.evaluate(accuracy => {
      window.sendGps(36.2883, 59.615, accuracy);
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    }, accuracy);
    await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
    return page.evaluate(() => JSON.parse(sessionStorage.getItem('rngPausedNavigation')));
  };
  expect((await capturePause(16)).frame.geo.lat).toBeCloseTo(saved.frame.geo.lat, 6);
  await page.getByRole('button', { name: 'ادامه از محل توقف' }).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  expect((await capturePause(4)).frame.geo.lat).toBeCloseTo(36.2883, 6);
});

test('pause freezes progress and audio through GPS movement, visibility changes and page reload', async ({ page }) => {
  await setup(page);
  await page.evaluate(() => window.sendGps(36.2873, 59.615));
  await expect.poll(() => page.evaluate(() => window.audioPlays)).toBeGreaterThan(0);
  await pause(page).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  const index = await state(page).getAttribute('data-current-step');
  const plays = await page.evaluate(() => window.audioPlays);
  const instruction = page.locator('.instruction-text');
  const stoppedInstruction = await instruction.innerText();
  await page.getByRole('button', { name: 'پیش‌نمایش گام بعدی' }).click();
  await expect(instruction).not.toHaveText(stoppedInstruction);
  await page.evaluate(() => {
    window.sendGps(36.289, 59.615);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(1200);
  await expect(state(page)).toHaveAttribute('data-current-step', index);
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  expect(await page.evaluate(() => window.audioPlays)).toBe(plays);
  await page.reload();
  await expect(resume(page)).toBeVisible();
  await expect(state(page)).toHaveAttribute('data-current-step', index);
  await expect(instruction).toHaveText(stoppedInstruction);
  await page.evaluate(() => { window.gpsFix = { lat: 36.2884, lng: 59.615 }; });
  await resume(page).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await expect(state(page)).toHaveAttribute('data-current-step', '1');
  await pause(page).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
});

test('both controls have identical appearance and stay aligned in open and collapsed panels', async ({ page }, testInfo) => {
  await setup(page);
  for (const panelState of ['closed', 'open']) {
    await expect(page.locator('.info-modal')).toHaveClass(new RegExp(panelState));
    await expect.poll(() => page.evaluate(() => {
      const stop = document.querySelector('.rng-pause-button');
      const qr = document.querySelector('.rng-map-actions:not(.rng-pause-actions) button');
      const a = stop.getBoundingClientRect(), b = qr.getBoundingClientRect();
      const keys = ['width', 'height', 'borderRadius', 'backgroundColor', 'color', 'boxShadow', 'padding', 'border'];
      return a.width === 52 && a.height === 52 && a.x === 16 && b.right === 344 && a.y === b.y
        && keys.every(key => getComputedStyle(stop)[key] === getComputedStyle(qr)[key]);
    })).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`active-${panelState}.png`) });
    if (panelState === 'closed') await page.locator('.expand-button').click();
  }
  await pause(page).click();
  await page.screenshot({ path: testInfo.outputPath('paused-open.png') });
});

test('missing, stale and imprecise GPS keep navigation paused and QR available', async ({ page }) => {
  await setup(page);
  await pause(page).click();
  for (const bad of ['missing', 'stale', 'imprecise']) {
    await page.evaluate(bad => {
      window.gpsFix = bad === 'missing' ? null : { lat: 36.288, lng: 59.615 };
      window.gpsAge = bad === 'stale' ? 60000 : 0;
      window.gpsAccuracy = bad === 'imprecise' ? 90 : 5;
    }, bad);
    await resume(page).click();
    await expect(resume(page)).toBeEnabled();
    await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
    await expect(page.getByRole('button', { name: 'اصلاح مسیر با QR' })).toBeVisible();
  }
});

test('resuming away from the route recalculates to the same door and retains travel preferences', async ({ page }) => {
  await setup(page);
  await pause(page).click();
  await page.evaluate(() => { window.gpsFix = { lat: 36.2875, lng: 59.617 }; });
  const newCoords = [[59.617, 36.2875], [59.616, 36.288], coords[2]];
  await page.route('**/api/v1/routing/route', route => route.fulfill({ json: {
    geo: { ...routeGeo, geometry: { type: 'LineString', coordinates: newCoords } },
    steps: newCoords.map(([lon, lat], i) => ({ type: i === 2 ? 'stepArriveDestination' : 'stepStart',
      coord: { lon, lat }, routeM: i / 2, instruction: i === 2 ? 'رسیدن به مقصد' : 'ادامه از موقعیت تازه' }))
  } }));
  const request = page.waitForRequest('**/api/v1/routing/route');
  await resume(page).click();
  expect((await request).postDataJSON()).toMatchObject({ mode: 'wheelchair', gender: 'female',
    origin: { lat: 36.2875, lon: 59.617, floor: 0 },
    destination: { type: 'door', accessId: 42, areaId: 24, floor: 0 } });
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toContainText('ادامه از موقعیت تازه');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('destination')))).toEqual(destination);
});

test('failed recalculation retains the route and a delayed GPS response cannot restart an ended trip', async ({ page }) => {
  await setup(page);
  await pause(page).click();
  await page.evaluate(() => { window.gpsFix = { lat: 36.2875, lng: 59.617 }; });
  await page.route('**/api/v1/routing/route', route => route.fulfill({ status: 422, json: {} }));
  await resume(page).click();
  await expect(resume(page)).toBeEnabled();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('routeGeo')))).toEqual(routeGeo);
  await page.evaluate(() => {
    window.gpsPending = true;
    window.resumeGps = undefined;
  });
  await resume(page).click();
  await expect(resume(page)).toBeDisabled();
  await page.waitForFunction(() => typeof window.resumeGps === 'function');
  const pendingGps = await page.evaluateHandle(() => window.resumeGps);
  await page.locator('.expand-button').click();
  await page.locator('.start-routing-button').click();
  await expect(page).toHaveURL(/#\/mpb$/);
  await pendingGps.evaluate(deliver => deliver({ timestamp: Date.now(), coords: {
    latitude: 36.288, longitude: 59.615, accuracy: 5 } }));
  await expect(page).toHaveURL(/#\/mpb$/);
  await expect(state(page)).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('rngPausedNavigation'))).toBeNull();
});

test('pending speech cannot play after pause, and resume speaks the current instruction', async ({ page }) => {
  await setup(page);
  await pause(page).click();
  await page.evaluate(() => { window.speechPending = true; });
  await resume(page).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await pause(page).click();
  const plays = await page.evaluate(() => window.audioPlays);
  await page.evaluate(() => window.finishSpeech());
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.audioPlays)).toBe(plays);
  await page.evaluate(() => { window.speechPending = false; });
  await resume(page).click();
  await expect.poll(() => page.evaluate(() => window.audioPlays)).toBeGreaterThan(plays);
});
