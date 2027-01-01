import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { ADMIN_ROLE_CODES } from '../../src/auth/admin/adminAccess.js';

async function openPanel(page, roleTitles, roles = [], mockApi) {
  const requests = [];
  await page.addInitScript(() => {
    sessionStorage.setItem('gp_admin_access_token', 'fixture-token');
    // A previous account's permissions must not be trusted on reload.
    localStorage.setItem('gp_admin_auth_store', JSON.stringify({ state: {
      admin: { id: 1, roles: ['super_dashboard_admin'] }, roles: ['super_dashboard_admin']
    }, version: 0 }));
  });
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    const mocked = await mockApi?.(route.request(), path);
    if (mocked !== undefined) return route.fulfill({ json: mocked });
    let json = { data: [], items: [], total: 0 };
    if (path.endsWith('/admin/auth/me')) json = { id: 2, name: 'مدیر', roleTitles, roles, permissions: [] };
    if (path.endsWith('/floors')) json = [{ floor: 0, label: 'همکف' }];
    if (path.endsWith('/dashboard/notifications')) json = { items: [], unreadCount: 0 };
    await route.fulfill({ json });
  });
  await page.route('**/map-styles/**/style*.json', route => route.fulfill({ json: { version: 8, sources: {}, layers: [{ id: 'background', type: 'background' }] } }));
  await page.route('**/tiles/**', route => route.fulfill({ status: 204 }));
  await page.route('**/tms/**', route => route.fulfill({ status: 204 }));
  await page.goto('/#/admin');
  await expect(page.locator('#amain-sidebar')).toBeVisible({ timeout: 30000 });
  return requests;
}

test('guidance table keeps search, selected page and sorting after edit and refresh', async ({ page }) => {
  let point = { id: 17, title: 'راهنمای قدیمی', sort_order: 0, floor: 0, latitude: 36.288, longitude: 59.6157, images: [] };
  await openPanel(page, [], ['manage_guidance_points'], async (request, path) => {
    if (path === '/api/v1/admin/guidance-points' && request.method() === 'GET') {
      return { success: true, data: [point], meta: { total: 10 } };
    }
    if (path === '/api/v1/admin/guidance-points/17' && request.method() === 'POST') {
      point = { ...point, title: 'راهنمای جدید' };
      return { success: true, data: point };
    }
  });

  const waitForList = (sort, pageNumber, search = null) => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/api/v1/admin/guidance-points'
      && url.searchParams.get('sort') === sort && url.searchParams.get('page') === String(pageNumber)
      && url.searchParams.get('search') === search;
  });
  const table = page.locator('.admins-page .users-table');
  const secondPage = page.locator('.page-number.active').filter({ hasText: /^2$/ });
  await expect(table.getByRole('columnheader', { name: 'شناسه' })).toHaveAttribute('aria-sort', 'descending');
  const order = table.getByRole('columnheader', { name: 'ترتیب نمایش' });
  await Promise.all([waitForList('sort_order:asc', 1), order.getByRole('button').click()]);
  const search = page.getByPlaceholder('جستجوی عنوان...');
  await Promise.all([waitForList('sort_order:asc', 1, 'راهنما'), search.fill('راهنما')]);
  await Promise.all([waitForList('sort_order:asc', 2, 'راهنما'), page.getByRole('button', { name: '2', exact: true }).click()]);
  await expect(secondPage).toBeVisible();

  await table.getByRole('button', { name: 'ویرایش راهنمای قدیمی', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'ویرایش نقطه راهنما' });
  const save = modal.getByRole('button', { name: 'ویرایش نقطه راهنما', exact: true });
  await Promise.all([waitForList('sort_order:asc', 2, 'راهنما'), save.click()]);
  await expect(modal).toBeHidden();
  await expect(secondPage).toBeVisible();

  await Promise.all([waitForList('sort_order:asc', 2, 'راهنما'), page.locator('.admins-page .refresh-btn').click()]);
  await Promise.all([waitForList('sort_order:asc', 2, 'راهنما'), page.reload()]);
  await expect(secondPage).toBeVisible();
  await expect(order).toHaveAttribute('aria-sort', 'ascending');
  await expect(search).toHaveValue('راهنما');

  await Promise.all([waitForList('sort_order:desc', 1, 'راهنما'), order.getByRole('button').click()]);
  await expect(order).toHaveAttribute('aria-sort', 'descending');
  await expect(secondPage).toHaveCount(0);
});

test('limited role hides other sections and does not request their data', async ({ page }) => {
  const requests = await openPanel(page, ['مدیریت اطلاعات فرهنگی']);
  await expect(page.locator('#dashboard-menu-item-m')).toBeHidden();
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await expect(page.getByText('مدیریت اطلاعات فرهنگی', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('مدیریت ادمین‌ها', { exact: true })).toBeHidden();
  expect(requests.some(path => path.includes('/admin/dashboard/'))).toBe(false);
  expect(requests.some(path => path.endsWith('/admin/admins'))).toBe(false);
});

test('dashboard role alone does not grant map or facility management', async ({ page }) => {
  await openPanel(page, [], ['super_dashboard_admin']);
  await expect(page.locator('#dashboard-menu-item-m')).toBeVisible();
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
  await expect(page.getByText('مدیریت امکانات', { exact: true })).toBeHidden();
});

test('the screenshot selection hides revoked sections without losing selected registered-users access', async ({ page }) => {
  const roleTitles = Object.keys(ADMIN_ROLE_CODES).filter(title => !['مدیریت کاربران', 'مدیریت نقشه', 'مدیریت دسته بندی', 'مدیریت نقاط راهنما'].includes(title));
  await openPanel(page, roleTitles, roleTitles.map(title => ADMIN_ROLE_CODES[title]));
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await expect(page.getByText('مدیریت دسته بندی‌ها', { exact: true })).toBeHidden();
  await expect(page.getByText('مدیریت نقاط راهنما', { exact: true })).toBeHidden();
  await expect(page.getByText('مدیریت ادمین‌ها', { exact: true })).toBeVisible();
  await page.getByText('گزارشات', { exact: true }).click();
  await expect(page.getByText('کاربران ثبت نام کرده', { exact: true })).toBeVisible();
});

test('saving own role revocations refreshes the menu without logging out or reloading', async ({ page }) => {
  let roleTitles = Object.keys(ADMIN_ROLE_CODES);
  let profileRequests = 0;
  const writes = [];
  // Install the dynamic routes after the generic fixtures so they take precedence.
  await openPanel(page, roleTitles, roleTitles.map(title => ADMIN_ROLE_CODES[title]));
  await page.route('**/api/v1/admin/auth/me', route => {
    profileRequests += 1;
    return route.fulfill({ json: { id: 2, name: 'مدیر', roleTitles, roles: roleTitles.map(title => ADMIN_ROLE_CODES[title]), permissions: [] } });
  });
  await page.route('**/api/v1/admin/admins**', async route => {
    const admin = { id: 2, firstName: 'مدیر', lastName: 'آزمایشی', username: 'fixture', email: 'fixture@example.test', roles: roleTitles };
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON(); writes.push(body); roleTitles = body.roles;
      await route.fulfill({ json: { ...admin, roles: roleTitles } });
    } else await route.fulfill({ json: { items: [admin], meta: { totalItems: 1 } } });
  });
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.getByText('مدیریت ادمین‌ها', { exact: true }).click();
  await page.locator('#edit-btn21-2').click();
  const modal = page.locator('#edit-admin-modal');
  for (const title of ['مدیریت کاربران', 'مدیریت نقشه', 'مدیریت دسته بندی', 'مدیریت نقاط راهنما']) {
    await modal.getByRole('checkbox', { name: title, exact: true }).uncheck();
  }
  await page.locator('#save-admin-btn').click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await expect(page.getByText('مدیریت دسته بندی‌ها', { exact: true })).toBeHidden();
  await expect(page.getByText('مدیریت نقاط راهنما', { exact: true })).toBeHidden();
  expect(profileRequests).toBeGreaterThan(0);
  expect(writes).toHaveLength(1);
  expect(writes[0].roles).toContain('ادمین کل داشبورد');
});

test('an open editor is discarded when fresh permissions revoke its section', async ({ page }) => {
  await openPanel(page, ['مدیریت ادمین ها'], ['manage_admins']);
  await page.getByRole('button', { name: 'افزودن ادمین', exact: true }).click();
  await expect(page.locator('#add-admin-modal-unique')).toBeVisible();
  await page.route('**/api/v1/admin/auth/me', route => route.fulfill({ json: { id: 2, name: 'مدیر', roles: ['super_dashboard_admin'], roleTitles: ['ادمین کل داشبورد'] } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#add-admin-modal-unique')).toHaveCount(0);
  await expect(page.getByText('مدیریت امکانات', { exact: true })).toBeHidden();
  await expect(page.locator('#dashboard-menu-item-m')).toBeVisible();
});

test('guidance-only access opens its form without granting map access', async ({ page }) => {
  await openPanel(page, [], ['manage_guidance_points']);
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
  await expect(page.locator('#dashboard-menu-item-m')).toBeHidden();
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.locator('#amain-sidebar').getByText('مدیریت نقاط راهنما', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'مدیریت نقاط راهنما', exact: true })).toBeVisible();
});

const waitForGuidanceTile = (page, floor) => page.waitForResponse(response => {
  const url = new URL(response.url());
  return url.pathname.includes('/tiles/public.fn_public_engineering_map_mvt/') &&
    url.searchParams.get('p_floor') === String(floor) && url.searchParams.get('p_lang') === 'fa' && response.ok();
});

test('a new guidance point switches to the basement map and submits its photo on that floor', async ({ page }) => {
  const png = readFileSync(new URL('../../public/icons/pwa-192x192.png', import.meta.url));
  await openPanel(page, [], ['manage_guidance_points']);
  await page.route('**/public.fn_public_engineering_map_mvt/**', route => route.fulfill({ status: 204 }));
  await page.route('**/api/v1/admin/guidance-points**', route => route.fulfill({
    json: { success: true, data: [], meta: { total: 0 } }
  }));
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.locator('#amain-sidebar').getByText('مدیریت نقاط راهنما', { exact: true }).click();
  const openAdd = page.getByRole('button', { name: 'اضافه کردن نقطه راهنمای جدید' });
  const groundTile = waitForGuidanceTile(page, 0);
  await openAdd.click();
  const modal = page.getByRole('dialog', { name: 'افزودن نقطه راهنما' });
  const floor = modal.getByLabel('طبقه', { exact: true });
  await expect(floor).toHaveValue('0');
  await expect(modal.getByLabel('شعاع پوشش (متر)')).toHaveValue('100');
  await groundTile;
  await expect(modal.locator('.maplibregl-marker')).toBeVisible({ timeout: 20_000 });
  await modal.locator('.maplibregl-canvas').click({ position: { x: 90, y: 105 } });
  const coordinates = modal.locator('.guidance-modal__coordinates');
  await expect(coordinates).toBeVisible();
  const selectedCoordinates = await coordinates.innerText();
  const basementTile = waitForGuidanceTile(page, -1);
  await floor.selectOption('-1');
  await basementTile;
  await expect(modal.locator('.maplibregl-marker')).toBeVisible();
  await expect(coordinates).toHaveText(selectedCoordinates);
  await modal.locator('input[type=file]').setInputFiles({
    name: 'basement.png', mimeType: 'image/png', buffer: png
  });
  const orientation = page.locator('.orientation-modal');
  await orientation.locator('.orientation-option').first().click();
  await orientation.getByRole('button', { name: 'تایید و ادامه', exact: true }).click();

  const posted = page.waitForRequest(request => request.method() === 'POST'
    && new URL(request.url()).pathname === '/api/v1/admin/guidance-points');
  await modal.getByRole('button', { name: 'افزودن نقطه راهنما', exact: true }).click();
  const request = await posted;
  const form = await new Response(request.postDataBuffer(), {
    headers: { 'Content-Type': request.headers()['content-type'] }
  }).formData();
  expect(form.get('floor')).toBe('-1');
  expect(form.get('images[]')?.name).toBe('basement.png');
  await expect(modal).toBeHidden();
  await openAdd.click();
  await expect(floor).toHaveValue('0');
});

test('editing guidance opens the saved basement map and returns to ground while retaining its image', async ({ page }) => {
  let point = {
    id: 17, title: 'راهنمای آزمایشی', floor: -1, latitude: 36.288, longitude: 59.6157,
    coverage_radius_m: 35,
    images: [{ id: 42, image_url: '/icons/pwa-192x192.png', view_orientation: 'north', azimuth_deg: 0 }]
  };
  const writes = [];
  await openPanel(page, [], ['manage_guidance_points'], async (request, path) => {
    if (path === '/api/v1/admin/guidance-points/17' && request.method() === 'POST') {
      const form = await new Response(request.postDataBuffer(), {
        headers: { 'Content-Type': request.headers()['content-type'] }
      }).formData();
      writes.push(form);
      point = { ...point, floor: Number(form.get('floor')) };
      return { success: true, data: point };
    }
    if (path === '/api/v1/admin/guidance-points' && request.method() === 'GET') {
      return { success: true, data: [point], meta: { total: 1 } };
    }
  });
  await page.getByText('مدیریت امکانات', { exact: true }).click();
  await page.locator('#amain-sidebar').getByText('مدیریت نقاط راهنما', { exact: true }).click();
  const edit = page.getByRole('button', { name: `ویرایش ${point.title}`, exact: true });
  let releaseBasementTiles;
  const basementTileGate = new Promise(resolve => { releaseBasementTiles = resolve; });
  await page.route('**/public.fn_public_engineering_map_mvt/**', async route => {
    await basementTileGate;
    await route.fulfill({ status: 204 });
  });
  const basementRequest = page.waitForRequest('**/public.fn_public_engineering_map_mvt/**');
  const basementTile = waitForGuidanceTile(page, -1);
  await edit.click();
  await page.setViewportSize({ width: 390, height: 740 });
  const modal = page.getByRole('dialog', { name: 'ویرایش نقطه راهنما' });
  const floor = modal.getByLabel('طبقه', { exact: true });
  await expect(floor).toHaveValue('-1');
  await expect(modal.getByLabel('شعاع پوشش (متر)')).toHaveValue('35');
  try {
    await basementRequest;
    await expect(modal.locator('.maplibregl-marker')).toBeVisible();
  } finally {
    releaseBasementTiles();
  }
  await basementTile;
  const groundTile = waitForGuidanceTile(page, 0);
  await floor.selectOption('0');
  await groundTile;
  await expect(modal.locator('.maplibregl-marker')).toBeVisible();
  const save = modal.getByRole('button', { name: 'ویرایش نقطه راهنما', exact: true });
  await expect(save).toBeInViewport();
  expect(await modal.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await save.click();
  await expect(modal).toBeHidden();
  expect(writes).toHaveLength(1);
  expect(writes[0].get('floor')).toBe('0');
  expect(writes[0].get('existing_image_ids[0]')).toBe('42');
  expect(writes[0].has('x')).toBe(false);
  expect(writes[0].has('y')).toBe(false);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const savedGroundTile = waitForGuidanceTile(page, 0);
  await edit.click();
  await expect(floor).toHaveValue('0');
  await savedGroundTile;
});

test('map-only access does not grant the guidance form', async ({ page }) => {
  await openPanel(page, ['مدیریت نقشه'], ['manage_map']);
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeVisible();
  await expect(page.getByText('مدیریت امکانات', { exact: true })).toBeHidden();
  await expect(page.getByText('مدیریت نقاط راهنما', { exact: true })).toHaveCount(0);
});

test('a late profile response cannot restore privileges revoked by a newer profile', async ({ page }) => {
  await openPanel(page, ['مدیریت نقشه', 'ادمین کل داشبورد'], ['manage_map', 'super_dashboard_admin']);
  let releaseOld;
  let calls = 0;
  const gate = new Promise(resolve => { releaseOld = resolve; });
  await page.route('**/api/v1/admin/auth/me', async route => {
    const old = ++calls === 1;
    if (old) await gate;
    await route.fulfill({ json: { id: 2, name: 'مدیر', roles: old ? ['manage_map', 'super_dashboard_admin'] : ['super_dashboard_admin'], roleTitles: [] } });
  });
  await page.evaluate(async () => {
    const { useAdminAuthStore } = await import('/src/auth/admin/adminAuthStore.js');
    window.oldProfileRequest = useAdminAuthStore.getState().fetchProfile();
  });
  await expect.poll(() => calls).toBe(1);
  await page.evaluate(async () => {
    const { useAdminAuthStore } = await import('/src/auth/admin/adminAuthStore.js');
    await useAdminAuthStore.getState().fetchProfile();
  });
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
  releaseOld();
  await page.evaluate(() => window.oldProfileRequest);
  await expect(page.getByText('مدیریت نقشه', { exact: true })).toBeHidden();
});

test('a previous account profile failure cannot log out its replacement', async ({ page }) => {
  await openPanel(page, [], ['super_dashboard_admin']);
  let releaseOld;
  let requested = false;
  const gate = new Promise(resolve => { releaseOld = resolve; });
  await page.route('**/api/v1/admin/auth/me', async route => {
    requested = true;
    await gate;
    await route.fulfill({ status: 423, json: { message: 'Account locked' } });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => requested).toBe(true);
  await page.evaluate(async () => {
    const { useAdminAuthStore } = await import('/src/auth/admin/adminAuthStore.js');
    useAdminAuthStore.getState().setAuth({ accessToken: 'replacement-token', user: { id: 3, name: 'مدیر جدید', roles: ['super_dashboard_admin'] } });
  });
  const finished = page.waitForResponse(response => response.url().endsWith('/admin/auth/me'));
  releaseOld(); await finished;
  await expect(page.locator('#amain-sidebar')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('gp_admin_access_token'))).toBe('replacement-token');
});

test('a late refresh response cannot restore a logged-out session', async ({ page }) => {
  await openPanel(page, [], ['super_dashboard_admin']);
  let releaseRefresh;
  let requested = false;
  const gate = new Promise(resolve => { releaseRefresh = resolve; });
  await page.route('**/api/v1/admin/auth/refresh', async route => {
    requested = true;
    await gate;
    await route.fulfill({ json: { accessToken: 'rotated-old-token', refreshToken: 'rotated-old-refresh', user: { id: 2, roles: ['super_dashboard_admin'] } } });
  });
  await page.evaluate(async () => {
    const { useAdminAuthStore } = await import('/src/auth/admin/adminAuthStore.js');
    const store = useAdminAuthStore.getState();
    store.setAuth({ accessToken: 'old-token', refreshToken: 'old-refresh', user: { id: 2, roles: ['super_dashboard_admin'] } });
    window.oldRefreshRequest = store.refreshSession();
  });
  await expect.poll(() => requested).toBe(true);
  await page.evaluate(async () => {
    const { useAdminAuthStore } = await import('/src/auth/admin/adminAuthStore.js');
    useAdminAuthStore.getState().clearAuth();
  });
  releaseRefresh();
  await page.evaluate(() => window.oldRefreshRequest);
  await expect(page).toHaveURL(/admin\/login/);
  expect(await page.evaluate(() => sessionStorage.getItem('gp_admin_access_token'))).toBeNull();
});

test('a failed profile lookup never displays a persisted super admin profile', async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('gp_admin_access_token', 'expired');
    localStorage.setItem('gp_admin_auth_store', JSON.stringify({ state: {
      admin: { id: 1, roles: ['super_dashboard_admin'] }, roles: ['super_dashboard_admin']
    }, version: 0 }));
  });
  await page.route('**/api/v1/admin/auth/me', route => route.fulfill({ status: 503, json: {} }));
  await page.goto('/#/admin');
  await expect(page).toHaveURL(/admin\/login/);
  await expect(page.locator('#amain-sidebar')).toHaveCount(0);
});

test('authorized tester complaint links the reported trip to precise departure evidence',async({page,request})=>{
  test.skip(process.env.VITE_TRIP_DIAGNOSTICS!=='true','Internal tester build');
  const {recorder}=await import('../../src/diagnostics/capture.js');
  const trip=crypto.randomUUID(),events=[];
  let mono=0;
  const log=recorder(e=>events.push(e),()=>mono);
  const line=Array.from({length:10},(_,i)=>[50+i*.001,30+(i>5?5:i)*.001]);
  log('start',{floor:0});
  log('route',[{geometry:{coordinates:line}},[],0,'faddf90']);
  for(let i=0;i<8;i++){
    mono+=4000;
    const [lng,lat]=line[i];
    log('gps.sample',{latitude:lat+.0003,longitude:lng,accuracy:5});
    log('sensor.event',{geoPosition:{lng,lat:lat-.0003}});
    log('marker.frame',{geo:{lng,lat},floor:0});
    if(i>4)log('dr.departureBlocked',{floor:0,reason:i===7?'awaiting-outward-motion':'competing-route-legs'});
  }
  const endpoint='http://127.0.0.1:5312/api/v1/diagnostics/';
  const searches=[];
  const fixture=process.env.GP_LOCAL_REVIEW;
  const token=fixture?JSON.parse(readFileSync(fixture)):{};
  const headers=id=>({Authorization:'Bearer '+token[id],Accept:'application/json'});
  let tester=crypto.randomUUID();
  if(fixture){
    const grant=await (await request.post(endpoint+'enroll',{headers:headers(42),data:{}})).json();
    tester=grant.tester;
    const body={tester,trip,events,frontend:process.env.VITE_DIAGNOSTICS_REVISION,captureBackend:grant.backend,batch:crypto.randomUUID(),dropped:0};
    for(const inserted of [events.length,0]){
      const response=await request.post(endpoint+'batch',{headers:{...headers(42),'X-Trip-Consent':grant.grant},data:body});
      expect(response.status()).toBe(200);
      expect((await response.json()).inserted).toBe(inserted);
    }
    expect((await request.post(endpoint+'lookup',{headers:headers(42),data:{trip}})).status()).toBe(401);
  }
  await openPanel(page,['مدیریت لاگ های مسیریابی'],['manage_routing_logs'],async(req,path)=>{
    if(!path.endsWith('/diagnostics/lookup'))return;
    const data=req.postDataJSON();
    if(data.list) searches.push(data);
    if(fixture){
      const response=await request.post(endpoint+'lookup',{headers:headers(501),data});
      expect(response.status()).toBe(200);
      return response.json();
    }
    return data.list?[{trip,tester,frontend:'26be5f5',capture_backend:'faddf90',first_ms:events[0].at,incidents:3,last_reason:"awaiting-outward-motion"}]
      :events.map(payload=>({trip,tester,payload,dropped:0,seq:payload.seq}));
  });
  await page.getByText('گزارشات',{exact:true}).click();
  await page.getByText('بررسی سفرهای آزمایشی',{exact:true}).click();
  await expect(page.locator('.dt-list').getByText(trip,{exact:true})).toBeVisible();
  await expect(page.locator('.dt-date input').first()).toHaveValue(/^[۱1][۴4]/);
  const submit=page.locator('.dt form').getByRole('button',{name:'جست‌وجو'});
  expect(searches.at(-1).until-searches.at(-1).from).toBe(86460000);
  await page.getByLabel('ساعت از').fill('00:00');
  await submit.click();
  await expect.poll(()=>new Date(searches.at(-1).from).toISOString().slice(11)).toBe('20:30:00.000Z');
  await page.getByRole('button',{name:'۲۴ ساعت اخیر'}).click();
  await expect.poll(()=>searches.at(-1).until-searches.at(-1).from).toBe(86460000);
  await page.getByPlaceholder('کد سفر').fill(trip);
  await submit.click();
  await expect.poll(()=>searches.at(-1).trip).toBe(trip);
  expect(searches.at(-1).from).toBeUndefined();
  await page.locator('.dt-list').getByText(trip,{exact:true}).click();
  await page.getByRole('button',{name:'چند شاخهٔ محتمل مسیر × 2'}).click();
  await expect(page.locator('.dt-replay [aria-current=true]')).toContainText('competing-route-legs');
  await expect(page.locator('.dt svg circle').first()).toBeVisible();
  await page.getByRole('button',{name:'در انتظار حرکت رو به بیرون × 1'}).click();
  await expect(page.locator('.dt-replay [aria-current=true]')).toContainText('awaiting-outward-motion');
  if(fixture || process.env.GP_REVIEW_SCREENSHOT){
    await page.setViewportSize({width:1600,height:1300});
    await page.getByPlaceholder('کد سفر').fill('');
    await page.locator('.dt').evaluate(el=>{el.scrollTop=0;});
    await page.screenshot({path:process.env.GP_REVIEW_SCREENSHOT||'test-results/trip-review.png'});
  }
});
