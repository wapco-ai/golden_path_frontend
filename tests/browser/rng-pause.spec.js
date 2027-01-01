import { test, expect } from '@playwright/test';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';
// These pre-existing cases cover the optional GPS policy. Haram defaults are tested separately.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(policy => localStorage.setItem('navigation-policy-v2', JSON.stringify({
    policy, version: 1, walk_speed_mps: 1.2, savedAt: Date.now()
  })),
    { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true });
});

const origin = { name: 'مبدأ', floor: 0, coordinates: [36.287, 59.615] };
const destination = { name: 'مقصد', floor: 0, coordinates: [36.289, 59.615], door: { accessId: 42, selectedAreaId: 24 } };
const coords = [[59.615, 36.287], [59.615, 36.288], [59.615, 36.289]];
const routeGeo = { type: 'Feature', geometry: { type: 'LineString', coordinates: coords },
  properties: { floor: 0, distanceMeters: 222, durationSeconds: 222 } };
const routeSteps = coords.map(([lon, lat], i) => ({ type: i === 2 ? 'stepArriveDestination' : 'stepStart',
  routeM: i / 2, coord: { lon, lat }, instruction: `راهنمای مرحله ${i + 1}` }));

async function setup(page, { audio = true, landmarks, route = routeGeo } = {}) {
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
  }, { origin, destination, routeGeo: route, routeSteps, audio });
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
  const presence = page.locator('.nav-decision[data-kind="start"] .nav-primary');
  if (await presence.isVisible()) await presence.click();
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

test('RNG keeps the location pin for distant photos and gives confirmed services a category icon', async ({ page }) => {
  // Real photos have an intrinsic size. A 1×1 fixture hid the card's sizing regression.
  const image = '/rng-landmark-wide-photo.svg';
  await page.route(`**${image}`, route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#8095ad"/></svg>'
  }));
  await setup(page, { landmarks: [
    { id: 431, title: 'باب‌الجواد', group: 'poi', image, floor: 0, coordinates: [36.28717, 59.61512] },
    { id: 432, title: 'ورودی دورتر', group: 'other', image, floor: 0, coordinates: [36.28851, 59.615] },
    { id: 433, title: 'آسانسور نمونه', group: 'elevator', floor: 0, coordinates: [36.28712, 59.61485] },
    { id: 434, title: 'خدمت بدون دستهٔ دقیق', group: 'khadamat', floor: 0, coordinates: [36.28716, 59.61513] },
    { id: 435, title: 'آسانسور طبقهٔ دیگر', group: 'elevator', floor: -1, coordinates: [36.28715, 59.61515] },
  ] });
  const map = page.locator('.map-container-rng');
  const pin = name => map.getByRole('button', { name, exact: true });
  const entrance = pin('باب‌الجواد');
  const far = pin('ورودی دورتر');
  const service = pin('آسانسور نمونه');
  const popup = entrance.locator('.rng-landmark-callout');

  await expect(popup).toBeVisible();
  await expect(popup).toHaveCSS('background-color', 'rgb(25, 43, 54)');
  await expect(popup).toHaveText('باب‌الجواد');
  await expect(popup.locator('img')).toHaveAttribute('src', /rng-landmark-wide-photo\.svg$/);
  await expect(popup).toHaveAttribute('data-placement', 'attached');
  await expect.poll(() => popup.locator('img').evaluate(photo => photo.naturalWidth)).toBe(640);
  expect((await popup.boundingBox()).width).toBeLessThan(132);
  await expect(entrance.locator('svg')).toBeHidden();
  await expect(entrance.locator('.rng-landmark-callout-leader')).toBeHidden();
  await expect(map.locator('.rng-landmark-callout')).toHaveCount(1);
  await expect(far.locator('.rng-landmark-callout')).toHaveCount(0);
  await expect(far.locator('svg path')).toHaveAttribute('stroke', '#192b36');
  const pinAlignment = await far.evaluate(el => {
    const svg = el.querySelector('svg').getBoundingClientRect();
    const photo = el.querySelector('img').getBoundingClientRect();
    return Math.abs(svg.left + svg.width / 2 - photo.left - photo.width / 2);
  });
  expect(pinAlignment).toBeLessThan(1);
  await expect(service).toBeVisible();
  await expect.poll(() => service.locator('img').evaluateAll(images => images.some(icon =>
    icon.src.endsWith('/Pictogram52.png') && icon.naturalWidth > 0))).toBe(true);
  await expect(pin('خدمت بدون دستهٔ دقیق')).toHaveCount(0);
  await expect(pin('آسانسور طبقهٔ دیگر')).toHaveCount(0);

  await popup.click();
  await expect(page).toHaveURL(/#\/location\?id=431/);
  // Wait for the loaded place, whose header replaces the temporary loading header.
  const location = page.locator('.location-page');
  await expect(location.locator('h1')).toHaveText('باب‌الجواد');
  await location.getByRole('button', { name: 'بازگشت', exact: true }).click();
  await expect(page).toHaveURL(/#\/rng$/);
  await expect(state(page)).toBeVisible();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
});

test('RNG places a readable callout beside a bend while keeping its pin and connector', async ({ page }) => {
  const corner = [59.615, 36.28715];
  const route = { ...routeGeo, geometry: {
    ...routeGeo.geometry, coordinates: [coords[0], corner, [59.61522, corner[1]], [59.61522, coords[2][1]], coords[2]]
  } };
  const title = 'نام کامل یک مکان با عنوان طولانی در حرم مطهر رضوی';
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6aQAAAAASUVORK5CYII=';
  await setup(page, { route, landmarks: [
    { id: 421, title, image, floor: 0, coordinates: corner.toReversed() },
    { id: 422, title: 'نقطهٔ مجاور', image, floor: 0, coordinates: [36.28715, 59.61510] },
  ] });
  const map = page.locator('.map-container-rng');
  const pin = map.getByRole('button', { name: title, exact: true });
  const popup = pin.locator('.rng-landmark-callout');
  await expect(popup).toBeVisible();
  await expect(popup).toHaveText(title);
  await expect(popup).toHaveCSS('font-size', '14px');
  await expect(map.locator('.rng-landmark-callout')).toHaveCount(1);
  await expect(pin.locator('svg')).toBeVisible();
  const leader = pin.locator('.rng-landmark-callout-leader');
  await expect(leader).toBeVisible();
  expect(await leader.evaluate(line => parseFloat(line.style.width))).toBeGreaterThan(0);
  await expect(popup).toHaveAttribute('data-placement', 'detached');
  await expect(popup.locator('.rng-landmark-callout-picture')).toBeHidden();
  await expect(pin.locator('.landmark-photo-marker-visual > img')).toBeVisible();
  const marker = await pin.locator('svg').boundingBox();
  const card = await popup.boundingBox();
  expect(card.y + card.height <= marker.y || card.x + card.width <= marker.x ||
    card.x >= marker.x + marker.width || card.y >= marker.y + marker.height).toBe(true);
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
  const resume = page.getByRole('button', { name: 'ادامه از محل توقف' });
  await expect(resume).toHaveText('ادامه از محل توقف');
  await expect(resume).not.toHaveAttribute('title', /.+/);
  await expect(page.locator('.rng-pause-status')).toHaveCount(0);
  await resume.click();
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
      const qr = document.querySelector('.rng-map-actions:not(.rng-pause-actions) .rng-qr-button');
      const a = stop.getBoundingClientRect(), b = qr.getBoundingClientRect();
      const keys = ['height', 'borderRadius', 'backgroundColor', 'color', 'boxShadow', 'padding', 'border'];
      return a.height >= 44 && a.x === 16 && b.right === window.innerWidth - 16 && a.y === b.y && a.right < b.left
        && keys.every(key => getComputedStyle(stop)[key] === getComputedStyle(qr)[key]);
    })).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`active-${panelState}.png`) });
    if (panelState === 'closed') await page.locator('.info-toggle').click();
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
  expect((await request).postDataJSON()).toMatchObject({ mode: 'wheelchair', gender: 'female', maxAlternatives: 2,
    origin: { lat: 36.2875, lon: 59.617, floor: 0 },
    destination: { type: 'door', accessId: 42, areaId: 24, floor: 0 } });
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await expect(page.locator('.instruction-text')).toContainText('ادامه از موقعیت تازه');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('origin')))).toMatchObject({source: 'gps', floor: 0});
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('destination')))).toEqual(destination);
});

test('failed recalculation retains the route and a delayed GPS response cannot restart an ended trip', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    window.repeatStartClicks = 0;
    // A burst on Start can land on the same button just as it becomes Stop.
    const observer = new MutationObserver(() => {
      const stop = document.querySelector('.start-routing-button.stop-routing:not(:disabled)');
      if (!stop) return;
      observer.disconnect();
      for (const detail of [1, 2]) {
        stop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
        window.repeatStartClicks++;
      }
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'disabled'] });
  });
  await setup(page);
  expect(await page.evaluate(() => window.repeatStartClicks)).toBe(2);
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'live');
  await pause(page).click();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  await page.evaluate(() => { window.gpsFix = { lat: 36.2875, lng: 59.617 }; });
  await page.route('**/api/v1/routing/route', route => route.fulfill({ status: 422, json: {} }));
  const failedRoute = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/routing/route' && response.request().method() === 'POST');
  await resume(page).click();
  expect((await failedRoute).status()).toBe(422);
  await expect(resume(page)).toBeEnabled();
  await expect(state(page)).toHaveAttribute('data-navigation-mode', 'paused');
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('routeGeo')))).toEqual(routeGeo);
  await page.evaluate(() => {
    window.gpsPending = true;
    window.resumeGps = undefined;
  });
  await resume(page).click();
  await expect(resume(page)).toBeDisabled();
  await expect.poll(() => page.evaluate(() => typeof window.resumeGps)).toBe('function');
  const pendingGps = await page.evaluateHandle(() => window.resumeGps);
  await page.locator('.info-toggle').click();
  // The next click is deliberate, while the second GPS request is still held.
  await page.clock.fastForward(500);
  await expect(resume(page)).toBeDisabled();
  await page.locator('.start-routing-button.stop-routing').click();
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
