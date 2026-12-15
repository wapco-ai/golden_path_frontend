import { test, expect } from '@playwright/test';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';

test.beforeEach(async ({ page }) => {
  await page.route('**/api/v1/**', r => r.fulfill({ json: { status: 'NO_MATCH', data: [], features: [] } }));
  await page.route('**/api/v1/navigation-settings', r => r.fulfill({ json: {
    policy: { ...DEFAULT_NAVIGATION_POLICY, gps_enabled: true }, version: 1, walk_speed_mps: 1.2
  } }));
  await page.route('**/tiles/**', r => r.fulfill({ status: 204 }));
  await page.route('**/tms/**', r => r.fulfill({ status: 204 }));
  await page.goto('/navigation-lab.html');
  await expect(page.locator('#begin')).toBeEnabled({ timeout: 25000 });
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
  await page.click('#restart');
  await expect(page.locator('#begin')).toBeEnabled();
  await expect(page.locator('#steps')).toHaveText(/^(0|۰)$/);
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
