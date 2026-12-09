import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { convertLngLatToUtm32640 } from '../../src/utils/utm.js';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/cultural-media.json', import.meta.url), 'utf8'));
const png = Buffer.from(fixture.png, 'base64');
const mp4 = Buffer.from(fixture.mp4, 'base64');
const serverLocation = point => ({ ...convertLngLatToUtm32640(point), floor: 0, ...point });
const media = [
  { type: 'image', mime: 'image/png', url: '/storage/cover.png', path: 'uploads/contents/7/images/cover.png', name: 'cover.png' },
  { type: 'video', mime: 'video/mp4', url: '/storage/film.mp4', path: 'uploads/contents/7/videos/film.mp4', name: 'film.mp4', title: 'فیلم فرهنگی', description: 'توضیح فیلم فرهنگی' },
  { type: 'audio', mime: 'audio/mpeg', url: '/storage/sound.mp3', path: 'uploads/contents/7/audio/sound.mp3', name: 'sound.mp3' },
  { type: 'file', mime: 'application/pdf', url: '/storage/guide.pdf', path: 'uploads/contents/7/files/guide.pdf', name: 'guide.pdf' }
];

async function setup(page, { mediaItems = media, primaryImage = '/storage/cover.png', onWrite, totalItems = 1, landmarkGroup, landmarkPlaceType } = {}) {
  const writes = [], creates = [], uploads = [], deletes = [], errors = [], dialogs = [];
  await page.route(url => !['127.0.0.1', 'localhost'].includes(url.hostname), route => route.abort());
  let item = {
    poiId: 7, title: 'مکان فرهنگی آزمایشی', description: 'شرح مکان فرهنگی',
    titles: { fa: 'مکان فرهنگی آزمایشی', en: '', ar: '', ur: '' },
    descriptions: { fa: 'شرح مکان فرهنگی', en: '', ar: '', ur: '' },
    media: { fa: mediaItems, en: [], ar: [], ur: [] }, primaryImage,
    addressInShrine: 'صحن آزمایشی', grouping: { group_id: 1 },
    placeType: 'farhangi', showUserFeedbacks: true, showMediaGallery: true,
    location: serverLocation({ lng: 59.6134, lat: 36.2853, floor: 0 }),
    time_restrictions: [], prayer_restrictions: [], createdAt: '2026-10-18T10:00:00Z'
  };
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
  await page.addInitScript(() => {
    sessionStorage.setItem('gp_admin_access_token', 'browser-fixture-only');
    localStorage.setItem('gp_admin_auth_store', JSON.stringify({ state: { admin: { name: 'مدیر آزمایشی' }, roles: ['super_dashboard_admin', 'manage_cultural_items'], permissions: ['*'] }, version: 0 }));
    localStorage.setItem('lang-storage', JSON.stringify({ state: { language: 'fa' }, version: 1 }));
  });
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    let json = { data: [], total: 0 };
    if (path.endsWith('/admin/auth/me')) json = { user: { name: 'مدیر آزمایشی', roles: ['super_dashboard_admin', 'manage_cultural_items'], permissions: ['*'] } };
    else if (path.endsWith('/floors')) json = [{ floor: 0, label: 'همکف' }];
    else if (path.endsWith('/categories')) json = { items: [{ id: 1, title: 'گروه آزمایشی', code: 'test' }], total: 1 };
    else if (path.endsWith('/groups/metadata')) json = { groups: [] };
    else if (path.endsWith('/groups/subgroups')) json = { subGroups: {} };
    else if (path.endsWith('/cultural-items') && request.method() === 'GET') json = {
      items: [{ ...item, media: item.media.fa }], totalItems, page: Number(url.searchParams.get('page')), pageSize: 7
    };
    else if (path.endsWith('/cultural-items') && request.method() === 'POST') {
      const body = request.postDataJSON();
      creates.push(body); item = { ...item, location: serverLocation(body.poi.location) }; json = { poiId: 7 };
    }
    else if (path.endsWith('/cultural-items/7') && request.method() === 'GET') json = item;
    else if (path.endsWith('/cultural-items/7') && request.method() === 'PUT') {
      const body = request.postDataJSON(); writes.push(body);
      if (onWrite && !await onWrite(writes.length)) {
        return route.fulfill({ status: 500, json: { message: 'Temporary save failure' } });
      }
      item = { ...item, location: body.location ? serverLocation(body.location) : item.location, media: Object.fromEntries(Object.entries(body.translations).map(([lang, entry]) => [lang, entry.media])) };
      json = item;
    } else if (path.endsWith('/files') && request.method() === 'POST') {
      const multipart = request.postDataBuffer().toString('latin1'); uploads.push(multipart);
      const filename = multipart.match(/filename="([^"]+)"/)?.[1] || 'new.mp4';
      json = { path: `uploads/contents/7/videos/${filename}`, url: `/storage/${filename}`, mime: 'video/mp4', bucket: 'videos' };
    } else if (path.endsWith('/files') && request.method() === 'DELETE') {
      deletes.push(url.searchParams.get('path')); json = { success: true };
    } else if (path.endsWith('/landmark-places')) json = { places: { landmarkPlaces: [{
      id: '7', title: 'مکان فرهنگی آزمایشی', group: landmarkGroup, placeType: landmarkPlaceType, coordinates: [36.2853, 59.6134], floor: 0,
      image: primaryImage, content: { body: 'شرح مکان فرهنگی', media: mediaItems }
    }] } };
    await route.fulfill({ json });
  });
  await page.context().route('**/storage/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ status: 200, contentType: path.endsWith('.mp4') ? 'video/mp4' : path.endsWith('.png') ? 'image/png' : path.endsWith('.txt') ? 'text/plain' : 'application/octet-stream', body: path.endsWith('.mp4') ? mp4 : path.endsWith('.txt') ? 'Cultural guide' : png });
  });
  await page.route('**/map-styles/**/style*.json', route => route.fulfill({ json: { version: 8, sources: {}, layers: [{ id: 'background', type: 'background' }] } }));
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));
  await page.route('**/tms/**', route => route.fulfill({ status: 204 }));
  return { writes, creates, uploads, deletes, errors, dialogs };
}

async function openEdit(page) {
  await page.goto('/#/admin', { waitUntil: 'commit' });
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.getByText('مدیریت اطلاعات فرهنگی', { exact: true }).click();
  await page.locator('.edit-cultural-btn').first().click();
  await expect(page.locator('.edit-cultural-page')).toBeVisible();
}

// Observe real MapLibre instances; clicks still go through the rendered canvas.
async function observeCoordinateMaps(page) {
  await page.evaluate(async () => {
    const source = await (await fetch('/src/AdminPanel/Amain.jsx')).text();
    const modulePath = source.match(/["']([^"']*\/maplibre-gl\.js\?[^"']+)["']/)?.[1];
    const { default: maplibre } = await import(modulePath);
    window.coordinateMaps = {};
    window.coordinateMarkers = {};
    const addControl = maplibre.Map.prototype.addControl;
    maplibre.Map.prototype.addControl = function (...args) {
      window.coordinateMaps[this.getContainer().id] = this;
      return addControl.apply(this, args);
    };
    const addTo = maplibre.Marker.prototype.addTo;
    maplibre.Marker.prototype.addTo = function (map) {
      window.coordinateMarkers[map.getContainer().id] = this;
      return addTo.call(this, map);
    };
  });
}

async function openCoordinateForm(page, mode) {
  await page.goto('/#/admin');
  await observeCoordinateMaps(page);
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.getByText('مدیریت اطلاعات فرهنگی', { exact: true }).click();
  if (mode === 'edit') {
    await page.locator('.edit-cultural-btn').first().click();
    return page.locator('.edit-cultural-page');
  }
  await page.getByRole('button', { name: 'ایجاد اطلاعات فرهنگی', exact: true }).click();
  const form = page.locator('.add-cultural-modal');
  await form.getByPlaceholder('عنوان اطلاعات فرهنگی را بنویسید').fill('مکان با مختصات دستی');
  await form.locator('.cultural-type-option10').filter({ hasText: 'فرهنگی' }).click();
  await form.locator('select').filter({ has: page.getByRole('option', { name: 'گروه اصلی فرهنگی' }) }).selectOption('1');
  await form.getByRole('button', { name: 'تایید و مرحله بعد', exact: true }).click();
  await form.getByPlaceholder('آدرس اطلاعات فرهنگی را بنویسید').fill('صحن آزمایشی');
  return form;
}

const coordinateInput = (form, axis) => form.getByLabel(axis === 'lat' ? 'عرض جغرافیایی (Latitude)' : 'طول جغرافیایی (Longitude)', { exact: true });
const coordinateMapId = mode => mode === 'edit' ? 'edit-cultural-map-container' : 'cultural-map-container';

async function expectCoordinateMarker(page, mode, point) {
  const id = coordinateMapId(mode);
  await expect.poll(() => page.evaluate(id => {
    const marker = window.coordinateMarkers[id];
    return marker && { lat: marker.getLngLat().lat, lng: marker.getLngLat().lng };
  }, id)).toEqual(point);
  await expect(page.locator(`#${id} .maplibregl-marker`)).toHaveCount(1);
}

async function clickCoordinateMap(page, form, mode) {
  const id = coordinateMapId(mode);
  const canvas = page.locator(`#${id} .maplibregl-canvas`);
  await canvas.scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(id => Boolean(window.coordinateMaps[id]?.loaded()), id)).toBe(true);
  const { width, height } = await canvas.boundingBox();
  const position = { x: Math.floor(width * 0.7), y: Math.floor(height * 0.6) };
  await page.evaluate(id => {
    window.coordinateClick = null;
    window.coordinateMaps[id].once('click', event => {
      const map = window.coordinateMaps[id];
      const rect = map.getContainer().getBoundingClientRect();
      const point = id === 'cultural-map-container'
        ? map.unproject([event.originalEvent.clientX - rect.left, event.originalEvent.clientY - rect.top])
        : event.lngLat;
      window.coordinateClick = { lat: point.lat, lng: point.lng };
    });
  }, id);
  await canvas.click({ position });
  await expect.poll(() => page.evaluate(() => window.coordinateClick)).not.toBeNull();
  const point = await page.evaluate(() => window.coordinateClick);
  await expect.poll(async () => Number(await coordinateInput(form, 'lat').inputValue())).toBeCloseTo(point.lat, 7);
  await expect.poll(async () => Number(await coordinateInput(form, 'lng').inputValue())).toBeCloseTo(point.lng, 7);
  return {
    lat: Number(await coordinateInput(form, 'lat').inputValue()),
    lng: Number(await coordinateInput(form, 'lng').inputValue())
  };
}

for (const mode of ['create', 'edit']) {
  test(`cultural coordinates ${mode}: manual input and real map clicks stay synchronized through save and reopen`, async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const { writes, creates, errors } = await setup(page);
    const form = await openCoordinateForm(page, mode);
    if (mode === 'edit') {
      await expect(coordinateInput(form, 'lat')).toHaveValue('36.2853');
      await expect(coordinateInput(form, 'lng')).toHaveValue('59.6134');
    }
    const manual = { lat: 36.291234567, lng: 59.617123456 };
    await coordinateInput(form, 'lat').fill('۳۶٫۲۹۱۲۳۴۵۶۷');
    await coordinateInput(form, 'lng').fill('۵۹٫۶۱۷۱۲۳۴۵۶');
    await expectCoordinateMarker(page, mode, manual);
    await expect.poll(() => page.evaluate(id => {
      const center = window.coordinateMaps[id].getCenter();
      return { lat: center.lat, lng: center.lng };
    }, coordinateMapId(mode))).toEqual(manual);
    await expect(coordinateInput(form, 'lat')).toHaveValue('۳۶٫۲۹۱۲۳۴۵۶۷');
    if (mode === 'edit') {
      const button = form.getByRole('button', { name: 'نمایش موقعیت انتخاب‌شده', exact: true });
      await expect(form.locator('.selected-coordinates-edit')).toHaveCount(0);
      const mapBounds = await form.locator('#edit-cultural-map-container').boundingBox();
      const buttonBounds = await button.boundingBox();
      expect(mapBounds.height).toBe(300);
      expect(buttonBounds.x).toBeGreaterThan(mapBounds.x);
      expect(buttonBounds.y).toBeGreaterThan(mapBounds.y);
      expect(buttonBounds.x + buttonBounds.width).toBeLessThan(mapBounds.x + mapBounds.width);
      expect(buttonBounds.y + buttonBounds.height).toBeLessThan(mapBounds.y + mapBounds.height);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.evaluate(() => window.coordinateMaps['edit-cultural-map-container'].jumpTo({ center: [59.63, 36.30], zoom: 18 }));
      await button.click();
      await expect.poll(() => page.evaluate(() => window.coordinateMaps['edit-cultural-map-container'].getCenter().lat)).toBeCloseTo(manual.lat, 8);
      await expect.poll(() => page.evaluate(() => window.coordinateMaps['edit-cultural-map-container'].getCenter().lng)).toBeCloseTo(manual.lng, 8);
      await expect.poll(() => page.evaluate(() => window.coordinateMaps['edit-cultural-map-container'].getZoom())).toBe(16);
      await expect(coordinateInput(form, 'lat')).toHaveValue('۳۶٫۲۹۱۲۳۴۵۶۷');
      await expect(coordinateInput(form, 'lng')).toHaveValue('۵۹٫۶۱۷۱۲۳۴۵۶');
      await form.locator('.edit-map-container').screenshot({ path: testInfo.outputPath('cultural-map-overlay.png') });
    }
    const clicked = await clickCoordinateMap(page, form, mode);
    await expectCoordinateMarker(page, mode, clicked);
    // Moving by hand after a click must update the existing marker, not leave two.
    await coordinateInput(form, 'lat').fill(String(manual.lat));
    await coordinateInput(form, 'lng').fill(String(manual.lng));
    await expectCoordinateMarker(page, mode, manual);
    if (mode === 'create') {
      const steps = form.locator('.step-circle');
      await form.getByRole('button', { name: 'تایید و مرحله بعد', exact: true }).click();
      await steps.nth(1).click();
      await expect(coordinateInput(form, 'lat')).toHaveValue(String(manual.lat));
      await expectCoordinateMarker(page, mode, manual);
      await clickCoordinateMap(page, form, mode);
      await coordinateInput(form, 'lat').fill(String(manual.lat));
      await coordinateInput(form, 'lng').fill(String(manual.lng));
      await expectCoordinateMarker(page, mode, manual);
    }
    await form.locator('.cultural-coordinate-fields').screenshot({ path: testInfo.outputPath(`coordinates-${mode}.png`) });
    if (mode === 'create') await form.locator('.step-circle').nth(3).click();
    await form.getByRole('button', { name: mode === 'edit' ? 'ثبت تغییرات' : 'تایید و ثبت اطلاعات', exact: true }).click();
    await expect(form).toHaveCount(0);
    expect(writes).toHaveLength(mode === 'edit' ? 1 : 0);
    expect(mode === 'edit' ? writes[0].location : creates[0].poi.location).toEqual(manual);
    await page.locator('.edit-cultural-btn').first().click();
    const reopened = page.locator('.edit-cultural-page');
    await expect(coordinateInput(reopened, 'lat')).toHaveValue(String(manual.lat));
    await expect(coordinateInput(reopened, 'lng')).toHaveValue(String(manual.lng));
    await expectCoordinateMarker(page, 'edit', manual);
    expect(errors).toEqual([]);
  });

  test(`cultural coordinates ${mode}: invalid or incomplete drafts block save and can recover by clicking the map`, async ({ page }) => {
    test.setTimeout(180_000);
    const { writes, creates, errors } = await setup(page);
    const form = await openCoordinateForm(page, mode);
    const lat = coordinateInput(form, 'lat'), lng = coordinateInput(form, 'lng');
    await lat.fill('36.29'); await lng.fill('59.61');
    await expectCoordinateMarker(page, mode, { lat: 36.29, lng: 59.61 });
    for (const invalid of ['', '-', '91', '-91', '36abc']) {
      await lat.fill(invalid);
      await expect(lat).toHaveAttribute('aria-invalid', 'true');
      if (mode === 'edit') await expect(form.getByRole('button', { name: 'نمایش موقعیت انتخاب‌شده', exact: true })).toBeDisabled();
      await expect(page.locator(`#${coordinateMapId(mode)} .maplibregl-marker`)).toHaveCount(0);
      await form.getByRole('button', { name: mode === 'edit' ? 'ثبت تغییرات' : 'تایید و مرحله بعد', exact: true }).click();
      await expect(form).toBeVisible();
      await expect(lat).toBeVisible();
      if (mode === 'create') {
        await form.locator('.step-circle').nth(3).click();
        await expect(lat).toBeVisible();
      }
      expect(writes).toHaveLength(0); expect(creates).toHaveLength(0);
    }
    await lat.fill('36.29');
    for (const invalid of ['', '181', '-181', 'Infinity']) {
      await lng.fill(invalid);
      await expect(lng).toHaveAttribute('aria-invalid', 'true');
      await form.getByRole('button', { name: mode === 'edit' ? 'ثبت تغییرات' : 'تایید و مرحله بعد', exact: true }).click();
      expect(writes).toHaveLength(0); expect(creates).toHaveLength(0);
    }
    const clicked = await clickCoordinateMap(page, form, mode);
    await expect(lat).toHaveAttribute('aria-invalid', 'false');
    await expect(lng).toHaveAttribute('aria-invalid', 'false');
    await expectCoordinateMarker(page, mode, clicked);
    if (mode === 'create') await form.locator('.step-circle').nth(3).click();
    await form.getByRole('button', { name: mode === 'edit' ? 'ثبت تغییرات' : 'تایید و ثبت اطلاعات', exact: true }).click();
    await expect(form).toHaveCount(0);
    expect(mode === 'edit' ? writes[0].location : creates[0].poi.location).toEqual(clicked);
    expect(errors).toEqual([]);
  });
}

test('cultural table keeps the selected page and sorting after edit and refresh', async ({ page }) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  const { writes } = await setup(page, { totalItems: 14 });
  const waitForList = (sort, pageNumber) => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/v1/cultural-items'
      && url.searchParams.get('sort') === sort && url.searchParams.get('page') === String(pageNumber);
  });

  const initial = waitForList('id:desc', 1);
  await page.goto('/#/admin');
  await initial;
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.locator('#amain-sidebar').getByText('مدیریت اطلاعات فرهنگی', { exact: true }).click();

  const table = page.locator('.cultural-table');
  const secondPage = page.locator('.page-number.active').filter({ hasText: /^2$/ });
  await expect(table.getByRole('columnheader', { name: 'شناسه' })).toHaveAttribute('aria-sort', 'descending');
  const date = table.getByRole('columnheader', { name: 'تاریخ ایجاد' });
  await Promise.all([waitForList('created_at:asc', 1), date.getByRole('button').click()]);
  await Promise.all([waitForList('created_at:asc', 2), page.getByRole('button', { name: '2', exact: true }).click()]);
  await expect(secondPage).toBeVisible();

  await table.locator('.edit-cultural-btn').click();
  const form = page.locator('.edit-cultural-page');
  await form.getByPlaceholder('عنوان اطلاعات فرهنگی را بنویسید').fill('عنوان ویرایش‌شده');
  await Promise.all([waitForList('created_at:asc', 2), form.getByRole('button', { name: 'ثبت تغییرات' }).click()]);
  await expect(form).toBeHidden();
  expect(writes).toHaveLength(1);
  await expect(secondPage).toBeVisible();

  await Promise.all([waitForList('created_at:asc', 2), page.locator('.cultural-table-header9 .refresh-btn').click()]);
  await Promise.all([waitForList('created_at:asc', 2), page.reload()]);
  await expect(secondPage).toBeVisible();
  await expect(date).toHaveAttribute('aria-sort', 'ascending');

  await Promise.all([waitForList('created_at:desc', 1), date.getByRole('button').click()]);
  await expect(date).toHaveAttribute('aria-sort', 'descending');
  await expect(secondPage).toHaveCount(0);
});

async function addVideos(page, mode, ...names) {
  await page.getByTestId(`cultural-video-input-${mode}`).setInputFiles(names.map(name => ({
    name, mimeType: 'video/mp4', buffer: Buffer.concat([mp4, Buffer.alloc(256 * 1024)])
  })));
  for (const name of names) {
    await page.getByPlaceholder('عنوان فایل را وارد کنید').fill(name);
    await page.getByPlaceholder('توضیحات فایل را وارد کنید').fill('شرح فایل آزمایشی');
    await page.getByRole('button', { name: 'افزودن فایل به فرم', exact: true }).click();
  }
}

test('editing reports actual upload bytes and retries only the failed stage', async ({ page }) => {
  test.setTimeout(120_000);
  const uploads = [];
  let releaseSecondUpload;
  const holdSecondUpload = new Promise(resolve => { releaseSecondUpload = resolve; });
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
      return;
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    const filename = Buffer.concat(parts).toString('latin1').match(/filename="([^"]+)"/)?.[1];
    uploads.push(filename);
    response.setHeader('Content-Type', 'application/json');
    if (uploads.length === 2) {
      await holdSecondUpload;
      response.writeHead(500).end(JSON.stringify({ message: 'Temporary upload failure' }));
      return;
    }
    response.end(JSON.stringify({ path: `uploads/contents/7/videos/${filename}`, mime: 'video/mp4' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let finishFirstWrite;
  const firstFinalResponse = new Promise(resolve => { finishFirstWrite = resolve; });
  try {
    const target = `http://127.0.0.1:${server.address().port}/upload-fixture`;
    await page.addInitScript((url) => {
      const open = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (method, requestUrl, ...args) {
        const isUpload = method.toUpperCase() === 'POST' && new URL(requestUrl, location.href).pathname === '/api/v1/files';
        return open.call(this, method, isUpload ? url : requestUrl, ...args);
      };
    }, target);
    const { writes, errors } = await setup(page, {
      onWrite: async count => {
        if (count > 1) return true;
        await firstFinalResponse;
        return false;
      }
    });
    await openEdit(page);
    const form = page.locator('.edit-cultural-page');
    const save = form.getByRole('button', { name: 'ثبت تغییرات' });
    const title = form.getByPlaceholder('عنوان اطلاعات فرهنگی را بنویسید');
    await title.fill('عنوان ویرایش‌شده');
    await addVideos(page, 'edit', 'first.mp4', 'second.mp4');
    await expect(form.getByRole('status')).toContainText('۲ فایل آمادهٔ ارسال');

    const network = await page.context().newCDPSession(page);
    await network.send('Network.enable');
    await network.send('Network.emulateNetworkConditions', {
      offline: false, latency: 30, downloadThroughput: -1, uploadThroughput: 96 * 1024
    });
    await page.evaluate(() => {
      const status = document.querySelector('.cultural-save-status');
      window.firstFileProgress = [];
      const observer = new MutationObserver(() => {
        const bar = status.querySelector('progress[aria-label="پیشرفت ارسال فایل ۱ از ۲"]');
        if (bar && bar.value > 0 && bar.value < bar.max) {
          window.firstFileProgress.push({
            percent: status.querySelector('.cultural-save-progress span')?.textContent,
            message: status.querySelector('[role="status"]')?.textContent,
          });
        }
      });
      observer.observe(status, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    await save.click();
    await expect(save).toBeDisabled();
    await expect(form.getByRole('progressbar', { name: 'پیشرفت ارسال فایل ۲ از ۲' })).toBeVisible({ timeout: 20000 });
    const progress = await page.evaluate(() => window.firstFileProgress);
    expect(progress).toEqual(expect.arrayContaining([expect.objectContaining({
      percent: expect.stringMatching(/[۰-۹]+٪/),
      message: expect.stringContaining('first.mp4'),
    })]));
    releaseSecondUpload();
    await expect(form.getByRole('alert')).toContainText('ارسال فایل second.mp4 ناموفق بود');
    await expect(title).toHaveValue('عنوان ویرایش‌شده');
    expect(writes).toHaveLength(0);
    expect(uploads).toEqual(['first.mp4', 'second.mp4']);

    await save.click();
    await expect(form.getByRole('status')).toHaveText('در حال ثبت نهایی…', { timeout: 20000 });
    await expect(save).toBeDisabled();
    await expect(form.getByRole('progressbar')).toHaveCount(0);
    finishFirstWrite();
    await expect(form.getByRole('alert')).toHaveText('ثبت نهایی ناموفق بود. دوباره ذخیره کنید.');
    await expect(title).toHaveValue('عنوان ویرایش‌شده');
    await save.click();
    await expect(form).toHaveCount(0);
    expect(writes).toHaveLength(2);
    expect(writes[1].translations.fa.media.map(file => file.path)).toEqual(expect.arrayContaining([
      'uploads/contents/7/videos/first.mp4', 'uploads/contents/7/videos/second.mp4'
    ]));
    expect(uploads).toEqual(['first.mp4', 'second.mp4', 'second.mp4']);
    expect(errors).toEqual([]);
  } finally {
    releaseSecondUpload();
    finishFirstWrite();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('creating preserves the draft and reuses its server ID and uploads after a final save error', async ({ page }) => {
  const { creates, writes, uploads, errors } = await setup(page, { onWrite: async count => count > 1 });
  await page.goto('/#/admin', { waitUntil: 'commit' });
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.getByText('مدیریت اطلاعات فرهنگی', { exact: true }).click();
  await page.getByRole('button', { name: 'ایجاد اطلاعات فرهنگی', exact: true }).click();
  const form = page.locator('.add-cultural-modal');
  const title = form.getByPlaceholder('عنوان اطلاعات فرهنگی را بنویسید');
  await title.fill('مکان جدید با فایل');
  await form.locator('.cultural-type-option10').filter({ hasText: 'فرهنگی' }).click();
  await form.locator('select').filter({ has: page.getByRole('option', { name: 'گروه اصلی فرهنگی' }) }).selectOption('1');
  const steps = form.locator('.step-circle');
  await steps.nth(1).click();
  await form.getByPlaceholder('آدرس اطلاعات فرهنگی را بنویسید').fill('صحن آزمایشی');
  await form.locator('#cultural-map-container .maplibregl-canvas').click();
  await steps.nth(3).click();
  await addVideos(page, 'create', 'create.mp4');
  await expect(form.getByRole('status')).toContainText('۱ فایل آمادهٔ ارسال');
  const save = form.getByRole('button', { name: 'تایید و ثبت اطلاعات', exact: true });
  await save.click();
  await expect(form.getByRole('alert')).toHaveText('ثبت نهایی ناموفق بود. دوباره ذخیره کنید.', { timeout: 20000 });
  await expect(form.getByTestId('cultural-video-section-create')).toContainText('create.mp4');
  await steps.first().click();
  await expect(title).toHaveValue('مکان جدید با فایل');
  await title.fill('عنوان اصلاح‌شده پس از خطا');
  await steps.nth(3).click();
  await save.click();
  await expect(form).toHaveCount(0);
  expect(creates).toHaveLength(1);
  expect(writes).toHaveLength(2);
  expect(writes[1].translations.fa.title).toBe('عنوان اصلاح‌شده پس از خطا');
  expect(writes[1].translations.fa.media[0].path).toBe('uploads/contents/7/videos/create.mp4');
  expect(uploads).toHaveLength(1);
  expect(errors).toEqual([]);
});

for (const width of [1440, 1920]) {
  test(`${width}px cultural editor keeps the image card and puts video beside audio and documents`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1080 });
    const { errors } = await setup(page); await openEdit(page);
    const videos = page.getByTestId('cultural-video-section-edit');
    await expect(videos).toBeVisible();
    await expect(page.locator('.edit-media-section video')).toHaveCount(0);
    await expect(page.locator('.edit-media-section img').first()).toHaveAttribute('src', /cover\.png$/);
    expect(await videos.evaluate(el => Boolean(el.closest('.edit-files-section')))).toBe(true);
    await expect(videos.locator('video')).toHaveCount(1);
    expect((await videos.locator('video').boundingBox()).height).toBeLessThanOrEqual(142);
    await expect(page.locator('.edit-media-section .cultural-upload-hint')).toContainText('۵');
    await expect(videos.locator('.cultural-upload-hint')).toContainText('MP4');
    const right = await page.locator('.edit-right-section').boundingBox();
    const left = await page.locator('.edit-left-section').boundingBox();
    expect(left.x + left.width).toBeLessThanOrEqual(right.x + 2);
    expect(await page.locator('.edit-files-section').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.locator('.edit-files-section').evaluate(el => getComputedStyle(el).borderRadius)).toBe('24px');
    await page.locator('.edit-files-section').screenshot({ path: testInfo.outputPath(`cultural-media-${width}.png`) });
    expect(errors).toEqual([]);
  });
}

test('saving an existing cultural item retains its video, audio, document and image without reuploading', async ({ page }) => {
  const { writes, uploads, errors } = await setup(page); await openEdit(page);
  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  const saved = writes[0].translations.fa.media;
  expect(saved.map(file => file.path).sort()).toEqual(media.map(file => file.path).sort());
  expect(saved.find(file => file.type === 'video').title).toBe('فیلم فرهنگی');
  expect(writes[0].primaryImage).toMatch(/cover\.png$/);
  expect(uploads).toEqual([]); expect(errors).toEqual([]);
});

test('the separate video field uploads MP4 and preserves the existing image and videos', async ({ page }) => {
  const { writes, uploads, errors } = await setup(page); await openEdit(page);
  await page.getByTestId('cultural-video-input-edit').setInputFiles({ name: 'new.mp4', mimeType: 'video/mp4', buffer: mp4 });
  await page.getByPlaceholder('عنوان فایل را وارد کنید').fill('فیلم تازه');
  await page.getByPlaceholder('توضیحات فایل را وارد کنید').fill('شرح فیلم تازه');
  await page.getByRole('button', { name: 'افزودن فایل به فرم', exact: true }).click();
  await expect(page.getByTestId('cultural-video-section-edit').locator('video')).toHaveCount(2);
  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(uploads).toHaveLength(1); expect(uploads[0]).toContain('filename="new.mp4"');
  expect(writes[0].translations.fa.media.filter(file => file.type === 'video')).toHaveLength(2);
  expect(writes[0].primaryImage).toMatch(/cover\.png$/); expect(errors).toEqual([]);
});

test('upload requirements reject a wrong video format and an oversized image before sending files', async ({ page }) => {
  const { uploads, dialogs, errors } = await setup(page); await openEdit(page);
  await page.getByTestId('cultural-video-input-edit').setInputFiles({ name: 'film.webm', mimeType: 'video/webm', buffer: mp4 });
  await expect.poll(() => dialogs.length).toBeGreaterThan(0);
  expect(dialogs.at(-1)).toMatch(/MP4|فرمت/);
  await page.getByTestId('cultural-image-input-edit').setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) });
  await expect.poll(() => dialogs.length).toBeGreaterThan(1);
  expect(dialogs.at(-1)).toMatch(/۵|5|حجم/);
  expect(uploads).toEqual([]); expect(errors).toEqual([]);
});

test('multiple selected videos are processed in order and all survive the final save', async ({ page }) => {
  const { writes, uploads, errors } = await setup(page); await openEdit(page);
  await page.getByTestId('cultural-video-input-edit').setInputFiles([
    { name: 'first.mp4', mimeType: 'video/mp4', buffer: mp4 },
    { name: 'second.mp4', mimeType: 'video/mp4', buffer: mp4 }
  ]);
  for (const title of ['فیلم نخست', 'فیلم دوم']) {
    await page.getByPlaceholder('عنوان فایل را وارد کنید').fill(title);
    await page.getByPlaceholder('توضیحات فایل را وارد کنید').fill(`توضیح ${title}`);
    await page.getByRole('button', { name: 'افزودن فایل به فرم', exact: true }).click();
  }
  await expect(page.getByTestId('cultural-video-section-edit').locator('video')).toHaveCount(3);
  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(uploads).toHaveLength(2);
  const saved = writes[0].translations.fa.media.filter(file => file.type === 'video');
  expect(saved.map(file => file.title)).toEqual(['فیلم فرهنگی', 'فیلم نخست', 'فیلم دوم']);
  expect(errors).toEqual([]);
});

test('legacy path-only photos and multilingual video titles survive edit without duplicate attachments', async ({ page }) => {
  const oldMedia = [
    { type: 'image', mime: 'image/png', path: 'uploads/contents/7/images/cover.png' },
    { ...media[1], title: { fa: 'فیلم چندزبانه', en: 'Translated film' } }
  ];
  const { writes, errors } = await setup(page, { mediaItems: oldMedia, primaryImage: '/storage/uploads/contents/7/images/cover.png' });
  await openEdit(page);
  await expect(page.getByTestId('cultural-video-section-edit')).toContainText('فیلم چندزبانه');
  await expect(page.locator('.profile-images-grid-edit .profile-image-item-edit')).toHaveCount(1);
  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0].translations.fa.media).toHaveLength(2);
  expect(writes[0].translations.fa.media.find(file => file.type === 'video').title).toEqual(oldMedia[1].title);
  expect(errors).toEqual([]);
});

test('a newly selected primary photo is saved as the only primary and no video becomes primary', async ({ page }) => {
  const photos = [...media, { type: 'image', mime: 'image/png', url: '/storage/second.png', path: 'uploads/contents/7/images/second.png' }];
  const { writes, errors } = await setup(page, { mediaItems: photos }); await openEdit(page);
  const second = page.locator('.profile-image-item-edit').filter({ has: page.locator('img[src$="second.png"]') });
  await second.getByRole('button', { name: 'اصلی', exact: true }).click();
  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  const primary = writes[0].translations.fa.media.filter(file => file.isPrimary);
  expect(primary).toHaveLength(1); expect(primary[0].path).toMatch(/second\.png$/);
  expect(writes[0].translations.fa.media.find(file => file.type === 'video').isPrimary).toBe(false);
  expect(errors).toEqual([]);
});

test('removing a stored video and canceling edit preserves its file and the unchanged item', async ({ page }) => {
  const { writes, deletes, errors } = await setup(page); await openEdit(page);
  await page.getByTestId('cultural-video-section-edit').getByRole('button').click();
  await expect(page.getByTestId('cultural-video-section-edit').locator('video')).toHaveCount(0);
  await page.locator('.cancel-edit-btn').click();
  await expect(page.locator('.edit-cultural-page')).toHaveCount(0);
  await page.locator('.edit-cultural-btn').first().click();
  await expect(page.getByTestId('cultural-video-section-edit').locator('video')).toHaveCount(1);
  expect(writes).toEqual([]); expect(deletes).toEqual([]); expect(errors).toEqual([]);
});

test('saving a removed video updates only media references and leaves a shared stored file intact', async ({ page }) => {
  const { writes, deletes, errors } = await setup(page); await openEdit(page);
  await page.getByTestId('cultural-video-section-edit').getByRole('button').click();
  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0].translations.fa.media.some(file => file.type === 'video')).toBe(false);
  expect(writes[0].translations.fa.media).toHaveLength(3);
  expect(deletes).toEqual([]); expect(errors).toEqual([]);
});

test('audio and document remove buttons sit inside their rows and save only the remaining attachments', async ({ page }) => {
  const otherAudio = { ...media[2], url: '/storage/keep.mp3', path: 'uploads/contents/7/audio/keep.mp3', name: 'keep.mp3' };
  const otherDocument = { ...media[3], url: '/storage/keep.pdf', path: 'uploads/contents/7/files/keep.pdf', name: 'keep.pdf' };
  const { writes, uploads, deletes, errors } = await setup(page, { mediaItems: [...media, otherAudio, otherDocument] });
  await openEdit(page);

  for (const [selector, name] of [['.audio-file-item-edit', 'sound.mp3'], ['.text-file-item-edit', 'guide.pdf']]) {
    const row = page.locator(selector).filter({ hasText: name });
    const button = row.getByRole('button', { name: `حذف ${name}`, exact: true });
    await row.scrollIntoViewIfNeeded();
    await expect(button).toBeVisible();
    const rowBox = await row.boundingBox();
    const buttonBox = await button.boundingBox();
    expect(buttonBox.x).toBeGreaterThanOrEqual(rowBox.x);
    expect(buttonBox.y).toBeGreaterThanOrEqual(rowBox.y);
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
    expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height);
    await button.click();
    await expect(row).toHaveCount(0);
  }

  await page.getByRole('button', { name: 'ثبت تغییرات', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  for (const { media: savedMedia } of Object.values(writes[0].translations)) {
    expect(savedMedia.map(file => file.path)).toEqual([media[0], media[1], otherAudio, otherDocument].map(file => file.path));
  }
  await expect(page.locator('.edit-cultural-page')).toHaveCount(0);
  await page.locator('.edit-cultural-btn').first().click();
  await expect(page.getByRole('button', { name: 'حذف keep.mp3', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'حذف keep.pdf', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'حذف sound.mp3', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'حذف guide.pdf', exact: true })).toHaveCount(0);
  expect(uploads).toEqual([]);
  expect(deletes).toEqual([]);
  expect(errors).toEqual([]);
});

test('an audio file with generic browser MIME reaches the existing details modal', async ({ page }) => {
  const { dialogs, uploads, errors } = await setup(page); await openEdit(page);
  await page.locator('.edit-file-subsection input[accept^="audio/*"]').setInputFiles({ name: 'local.mp3', mimeType: 'application/octet-stream', buffer: Buffer.from('ID3') });
  await expect(page.getByPlaceholder('عنوان فایل را وارد کنید')).toHaveValue('local');
  expect(dialogs).toEqual([]); expect(uploads).toEqual([]); expect(errors).toEqual([]);
});

test('the create wizard exposes distinct image and video requirements in its existing final step', async ({ page }, testInfo) => {
  const { errors } = await setup(page);
  await page.goto('/#/admin');
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.getByText('مدیریت اطلاعات فرهنگی', { exact: true }).click();
  await page.getByRole('button', { name: 'ایجاد اطلاعات فرهنگی', exact: true }).click();
  await page.getByPlaceholder('عنوان اطلاعات فرهنگی را بنویسید').fill('مکان جدید');
  await page.locator('.cultural-type-option10').filter({ hasText: 'فرهنگی' }).click();
  await page.locator('.add-cultural-modal .step-circle').nth(3).click();
  await expect(page.getByTestId('cultural-video-section-create')).toBeVisible();
  await expect(page.getByTestId('cultural-image-input-create')).toHaveAttribute('accept', /png/);
  await expect(page.getByTestId('cultural-video-input-create')).toHaveAttribute('accept', /mp4/);
  await expect(page.getByTestId('cultural-video-section-create').locator('.cultural-upload-hint')).toContainText('۵۰');
  expect(await page.locator('.add-cultural-modal .modal-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.locator('.add-cultural-modal').screenshot({ path: testInfo.outputPath('cultural-create-upload.png') });
  expect(errors).toEqual([]);
});

for (const [label, landmarkGroup, landmarkPlaceType, heading] of [
  ['pilgrimage without a cultural type', 'rozemonavare', null, 'در حال زیارت این مکان هستید'],
  ['cultural without a cultural type', 'elmi', null, 'در حال بازدید از این محل هستید'],
  ['service after scanning a QR code', 'khadamat', 'khadamati', 'اطلاعات این محل'],
  ['unknown', 'other', undefined, 'اطلاعات این محل'],
  ['missing', undefined, undefined, 'اطلاعات این محل'],
  ['pilgrimage in the cemetery group', 'cemetery', 'ziyarati', 'در حال زیارت این مکان هستید'],
  ['historical in the pilgrimage group', 'sahn', 'tarikhi', 'در حال بازدید از این محل هستید'],
  ['service in the pilgrimage group', 'sahn', 'khadamati', 'اطلاعات این محل'],
  ['cemetery without a cultural type', 'cemetery', null, 'اطلاعات این محل']
]) {
  test(`public cultural card heading for a ${label} place`, async ({ page }) => {
    await setup(page, { landmarkGroup, landmarkPlaceType });
    if (landmarkGroup === 'khadamat') {
      await page.addInitScript(() => {
        sessionStorage.setItem('qrId', '7');
        sessionStorage.setItem('qrLat', '36.2853');
        sessionStorage.setItem('qrLng', '59.6134');
      });
    }
    await page.goto('/#/location?id=7');
    await expect(page.locator('.location-page .you-are-here')).toHaveText(heading);
  });
}

test('public cultural media uses a direct video URL and never renders the film as a gallery image', async ({ page }) => {
  const { errors } = await setup(page);
  await page.goto('/#/location?id=7');
  await expect(page.locator('.content-list')).toBeVisible();
  await expect(page.locator('.carousel-slide img[src*=".mp4"]')).toHaveCount(0);
  await page.locator('.content-item').filter({ hasText: 'فیلم فرهنگی' }).locator('.video-thumbnail-link').click();
  await expect(page.locator('.video-player source')).toHaveAttribute('src', /\/storage\/film\.mp4$/);
  await expect(page.locator('.video-player source')).toHaveAttribute('type', 'video/mp4');
  expect(errors).toEqual([]);
});

test('a legacy bare base64 photo remains visible in the public gallery and the cultural editor', async ({ page }) => {
  const { errors } = await setup(page, { mediaItems: [fixture.png.replace(/=+$/, '')], primaryImage: null });
  await page.goto('/#/location?id=7');
  const photo = page.locator('.carousel-slide img').first();
  await expect(photo).toHaveAttribute('src', /^data:image\/png;base64,/);
  await expect.poll(() => photo.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await openEdit(page);
  await expect(page.locator('.profile-image-item-edit img').first()).toHaveAttribute('src', /^data:image\/png;base64,/);
  expect(errors).toEqual([]);
});

test('a document card opens its file with Enter and Space using the keyboard', async ({ page }) => {
  const document = { type: 'file', mime: 'text/plain', url: '/storage/guide.txt', title: 'راهنمای فرهنگی' };
  const { errors } = await setup(page, { mediaItems: [media[0], document] });
  await page.goto('/#/location?id=7');
  const card = page.getByRole('button', { name: 'راهنمای فرهنگی', exact: true });
  await expect(card).toHaveAttribute('tabindex', '0');
  for (const key of ['Enter', 'Space']) {
    await card.focus();
    const popupPromise = page.waitForEvent('popup');
    await card.press(key);
    const popup = await popupPromise;
    await expect(popup).toHaveURL(/\/storage\/guide\.txt$/);
    await popup.close();
  }
  expect(errors).toEqual([]);
});
