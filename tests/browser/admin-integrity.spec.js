import { test, expect } from '@playwright/test';
import { DEFAULT_NAVIGATION_POLICY } from '../../src/services/navigationPolicy.js';
import { convertLngLatToUtm32640 } from '../../src/utils/utm.js';

test.use({ timezoneId: 'America/Los_Angeles' });

const name = (page, text) => page.getByText(text, { exact: true });
const moment = new Date('2026-12-11T21:30:00Z'); // Saturday, 01:00 in Tehran
const polygon = { type: 'Polygon', coordinates: [[
  [59.6159,36.2886], [59.6163,36.2886], [59.6163,36.2890], [59.6159,36.2890], [59.6159,36.2886]
]] };

async function open(page, reply, style = { version: 8, sources: {}, layers: [{id:'background',type:'background'}] }) {
  page.setDefaultTimeout(15_000);
  const errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.setFixedTime(moment);
  await page.addInitScript(() => {
    sessionStorage.setItem('gp_admin_access_token', 'browser-fixture-only');
    localStorage.setItem('lang-storage', JSON.stringify({state:{language:'fa'},version:1}));
  });
  await page.route(url => !['127.0.0.1','localhost'].includes(url.hostname), route => route.abort());
  await page.route('**/map-styles/**/style*.json', route => route.fulfill({ json: style }));
  await page.route('**/tiles/**', route => route.fulfill({status:204}));
  await page.route('**/tms/**', route => route.fulfill({status:204}));
  await page.route('**/api/v1/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (['PUT','POST','PATCH','DELETE'].includes(req.method())) writes.push({ path, data: req.postDataJSON() });
    const result = await reply(path, Object.fromEntries(url.searchParams), req);
    if (result) return route.fulfill(result);
    let json = { data: [], total: 0 };
    if (path.endsWith('/admin/auth/me')) json = { id: 1, name: 'مدیر آزمایشی', canManageNavigationSettings: true,
      roles: ['super_dashboard_admin', 'manage_map', 'manage_cultural_items', 'manage_pages', 'manage_comments', 'manage_routing_logs', 'manage_registered_users'], permissions: ['*'] };
    if (path.endsWith('/floors')) json = [{floor:0, label:'همکف'}];
    if (path.endsWith('/categories')) json = {items:[{id:1,title:'گروه آزمایشی',code:'test'}],total:1};
    if (path.endsWith('/groups/metadata')) json = {groups:[]};
    if (path.endsWith('/groups/subgroups')) json = {subGroups:{}};
    if (path.endsWith('/user-visits')) json = {labels:[],data:[]};
    if (path.endsWith('/notifications')) json = {items:[],unreadCount:0};
    await route.fulfill({json});
  });
  await page.goto('/#/admin');
  return { errors, writes };
}

test('admin page read failures isolate the affected form and retain other translations', async ({page}) => {
  const translations = { englishDescription:'About', arabicDescription:'حول', urduDescription:'ہمارے بارے میں' };
  const { errors, writes } = await open(page, (path, params, req) => {
    if (!path.includes('/admin/pages/')) return;
    const type = path.split('/').at(-1);
    if (type === 'support') return {status:500,json:{}};
    if (type === 'faq') return {json:{items:[]}};
    return {json: req.method() === 'GET' ? {type,description:'شرح قبلی',translations} : {type}};
  });
  await name(page,'مدیریت امکانات').click();
  await name(page,'مدیریت صفحات').click();
  const edit = title => page.locator('tr').filter({hasText:title}).locator('.pages-actions button');
  await expect(edit('پشتیبانی')).toBeDisabled();
  await edit('درباره ما').click();
  const description = page.locator('.modal-container .form-textarea');
  await expect(description).toHaveValue('شرح قبلی');
  await description.fill('شرح جدید');
  await page.locator('.modal-save-btn').click();
  await expect(description).toHaveCount(0);
  expect(writes).toEqual([{path:'/api/v1/admin/pages/about', data:{description:'شرح جدید', ...translations}}]);
  await edit('درباره ما').click();
  await expect(description).toHaveValue('شرح جدید');
  expect(errors).toEqual([]);
});

test('settings preserve the draft on incomplete success and identify invalid fields across tabs', async ({page}) => {
  let saves = 0;
  const { errors, writes } = await open(page, (path, params, req) => {
    if (!path.endsWith('/admin/navigation-settings')) return;
    if (req.method() === 'PUT') return {json: ++saves === 1 ? {} : {...req.postDataJSON(), version:2}};
    return {json:{policy:DEFAULT_NAVIGATION_POLICY,version:1,walk_speed_mps:1.2}};
  });
  await page.locator('.sidebar-footer').getByRole('button',{name:'تنظیمات',exact:true}).click();
  const form = page.locator('.navigation-settings-form');
  const step = form.locator('[name=step_length_m]');
  const submit = form.locator('[type=submit]');
  await step.fill('0.15');
  await form.locator('.ns-tabs button').nth(1).click();
  await expect(form.getByRole('alert')).toContainText('طول قدم');
  await expect(submit).toBeDisabled();
  await form.locator('.ns-tabs button').first().click();
  await step.fill('0.9');
  await submit.click();
  await expect(form.getByRole('status')).toContainText('کامل نیست');
  await expect(step).toHaveValue('0.9');
  await submit.click();
  await expect(form.getByRole('status')).toContainText('ذخیره شد');
  await step.fill('0.8');
  await expect(form.getByRole('status')).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('dashboard rejects sample visits and stale comment totals and loads today separately', async ({page}) => {
  const queries = [];
  let release, started;
  const old = new Promise(resolve => { release = resolve; });
  const pending = new Promise(resolve => { started = resolve; });
  const { errors } = await open(page, async (path, params) => {
    if (path.endsWith('/user-visits')) return params.range === 'year' ? { status:500, json:{} } : { json:{ labels:[],data:[] } };
    if (path.endsWith('/comment-stats')) {
      if (params.range === 'year') { started(); await old; }
      return { json:{ total:params.range === 'year' ? 3651 : 301, approved:20,rejected:1 } };
    }
    if (path.endsWith('/admin/comments')) {
      queries.push(params);
      return {json:{pagination:{total:({approved:3,rejected:2})[params.status] ?? 9}}};
    }
  });
  const total = page.locator('.comments-table .count-value').first();
  await expect(total).toHaveText('301');
  await expect(page.locator('.bar-wrapper')).toHaveCount(0);
  const choose = async (control, option) => {
    await page.locator(control).click();
    await name(page.locator(control), option).last().click();
  };
  await choose('.chart-filter','سال اخیر');
  await expect(page.getByText('خطا در دریافت آمار مسیریابی')).toBeVisible();
  await expect(page.locator('.bar-wrapper')).toHaveCount(0);
  await choose('.chart-container-left .time-filter','سال اخیر');
  await pending;
  await choose('.chart-container-left .time-filter','ماه اخیر');
  await expect(total).toHaveText('301');
  const late = page.waitForResponse(r => r.url().includes('comment-stats?range=year'));
  release();
  await (await late).finished();
  await expect(total).toHaveText('301');
  await choose('.chart-container-left .time-filter','امروز');
  await expect(total).toHaveText('9');
  expect(queries).toHaveLength(3);
  for (const q of queries) expect(q).toMatchObject({dateFrom:'2026-12-12',dateTo:'2026-12-12'});
  expect(errors).toEqual([]);
});

test('mobile reports open on the first tap and both exports include all 30 users', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  const users = Array.from({length:30}, (_,i) => ({id:i+1,name:'کاربر ' + (i+1),status:'active'}));
  const { errors } = await open(page, (path, params) => {
    const signed = path.endsWith('/admin/users');
    if (!signed && !path.endsWith('/recent-users')) return;
    const size = signed ? 20 : 6, index = Number(params.page);
    const data = users.slice((index-1)*size,index*size);
    return {json:signed ? {data,meta:{total:30,current_page:index,per_page:size,last_page:2}} :
      {data,pagination:{page:index,pageSize:size,total:30,pages:5}}};
  });
  await page.evaluate(() => {
    window.books = [];
    window.XLSX = {
      utils:{
        aoa_to_sheet(rows) { return {rows, '!ref':'A1:E31'}; },
        decode_range() { return {s:{r:0,c:0},e:{r:0,c:0}}; }, encode_cell() { return 'A1'; },
        book_new(){return {};}, book_append_sheet(book,sheet){book.rows=sheet.rows;}
      },
      writeFile(book){window.books.push(book.rows.slice(1).map(row=>row[0]));}
    };
  });
  await page.locator('.users-section .seeInfo-btn').click();
  const names = users.map(user => user.name);
  await expect.poll(() => page.evaluate(() => window.books)).toEqual([names]);
  await page.locator('.admin-menu-toggle').click();
  await name(page,'گزارشات').click();
  await name(page,'کاربران ثبت نام کرده').click();
  await expect(page.locator('#amain-sidebar')).toHaveAttribute('data-open','false');
  await page.locator('.usersigned-page .export-report-btn3').click();
  await expect.poll(() => page.evaluate(() => window.books)).toEqual([names,names]);
  expect(errors).toEqual([]);
});

test('cultural edit sends all-days and separate prayer week and month scopes', async ({page}) => {
  const point = { lng:59.6134,lat:36.2853 };
  const time = {date_scope:['2026-11-20'],gender:['female'],time_ranges:[{start:'09:00',end:'10:00'},{start:'11:00',end:'12:00'}]};
  const item = {poiId:7,title:'مکان فرهنگی',description:'توضیحات',titles:{fa:'مکان فرهنگی'},descriptions:{fa:'توضیحات'},
    placeType:'farhangi',addressInShrine:'آزمایشی',grouping:{group_id:1},media:{fa:[],ar:[],en:[],ur:[]},
    location:{...convertLngLatToUtm32640(point),...point,floor:0},time_restrictions:[time,time],prayer_restrictions:[]};
  const { errors,writes } = await open(page, path => {
    if (path.endsWith('/cultural-items')) return {json:{items:[{...item,media:[]}],totalItems:1,page:1,pageSize:7}};
    if (path.endsWith('/cultural-items/7')) return {json:item};
  });
  await name(page,'مدیریت امکانات').click();
  await name(page,'مدیریت اطلاعات فرهنگی').click();
  await page.locator('.edit-cultural-btn').first().click();
  const form = page.locator('.edit-cultural-page');
  const dialog = page.locator('.restriction-modal-edit');
  const add = async (position,label) => {
    await form.locator('.add-restriction-btn').first().click();
    await dialog.locator('.add-restriction-btn').nth(position).click();
    await name(dialog,label).click();
  };
  await add(0,'همه روزه');
  await name(dialog,'زنانه').click();
  await name(dialog,'محدودیت برای تمام ساعات روز').click();
  await dialog.locator('.confirm-btn').click();
  for (const label of ['کل این هفته','تمام این ماه']) {
    await add(1,label);
    await name(dialog,'نماز صبح').click();
    await dialog.locator('.minute-input').first().fill('10');
    await dialog.locator('.minute-input').last().fill('15');
    await dialog.locator('.confirm-btn').click();
  }
  await form.getByRole('button',{name:'ثبت تغییرات',exact:true}).click();
  await expect.poll(() => writes.length).toBe(1);
  const payload = writes[0].data;
  expect(payload.time_restrictions).toHaveLength(2);
  expect(payload.time_restrictions[0].time_ranges).toEqual(time.time_ranges);
  expect(payload.time_restrictions[1]).toMatchObject({date_scope:['ALL_DAYS'],all_hours:true});
  expect(payload.prayer_restrictions.map(r => r.date_scope)).toEqual([
    ['2026-12-12','2026-12-18'],['2026-11-22','2026-12-21']
  ]);
  expect(errors).toEqual([]);
});

test('unmodified temporary area saves the original UTC instants and exactly one local day interval', async ({page}) => {
  const area = {id:12, floor:0, restrict_type:'penalty', title:'محدوده', reason:'آزمون', is_active:true,
    valid_from:'2026-12-12T06:30:00Z', valid_to:'2026-12-12T08:30:00Z', geom_geojson_4326:polygon};
  const source = 'fn_temp_block_areas_live_mvt';
  const style = {
    version:8, sources:{[source]:{type:'geojson',data:{type:'Feature',properties:{id:12,floor:0},geometry:polygon}}},
    layers:[{id:'temp-areas-outline',type:'fill',source,paint:{'fill-color':'#eee'}}]
  };
  const { errors,writes } = await open(page, path => {
    if (path.endsWith('/temp-block-areas/12')) return {json:{area,time_restrictions:[],prayer_restrictions:[]}};
  },style);
  await name(page,'مدیریت نقشه').click();
  await name(page,'لایه‌های نقشه').click();
  await page.locator('.layer-toggle').filter({ has:name(page,'temp-areas-outline') }).locator('.edit-layer-btn').click();
  await name(page,'لایه‌های نقشه').click();
  const map = page.locator('#map-container');
  const box = await map.boundingBox();
  await map.click({position:{x:box.width/2,y:box.height/2}});
  await page.getByLabel('ویرایش اطلاعات محدوده موقت',{exact:true}).click();
  const modal = page.locator('.temp-area-edit-modal');
  const times = modal.locator('input[type=time]');
  await expect(times.first()).toHaveValue('10:00');
  await expect(times.last()).toHaveValue('12:00');
  const submit = modal.getByRole('button',{name:'ثبت تغییرات',exact:true});
  await times.last().fill('09:00');
  await submit.click();
  await expect(page.getByText('زمان پایان محدوده باید بعد از شروع باشد.')).toBeVisible();
  expect(writes).toHaveLength(0);
  await times.last().fill('12:00');
  await submit.click();
  await expect(modal).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(writes[0].data).toMatchObject({
    valid_from:'2026-12-12T06:30:00.000Z', valid_to:'2026-12-12T08:30:00.000Z',
    time_restrictions:[{date_scope:['2026-12-12'],time_ranges:[{ start:'10:00',end:'12:00' }]}]
  });
  expect(errors).toEqual([]);
});

test('failed log refresh reports only the error and keeps the last confirmed rows', async ({page}) => {
  let fail = false;
  const { errors } = await open(page, path => {
    if (!path.endsWith('/admin/user-logs')) return;
    if (fail) return {status:500,json:{message:'دریافت ناموفق'}};
    return {json:{items:[{id:1,fullName:'کاربر آزمایشی'}],pagination:{page:1,pageSize:6,total:1,pages:1}}};
  });
  await name(page,'گزارشات').click();
  await name(page,'لاگ های مسیریابی کاربران').click();
  const logs = page.locator('.userlogs-section');
  await expect(logs).toContainText('کاربر آزمایشی');
  fail = true;
  await logs.locator('.refresh-btn').click();
  await expect(page.locator('.Toastify__toast--error')).toContainText('دریافت ناموفق');
  await expect(page.locator('.Toastify__toast--success')).toHaveCount(0);
  await expect(logs).toContainText('کاربر آزمایشی');
  expect(errors).toEqual([]);
});

test('password form with simulated responses blocks mismatched confirmation, handles rejection and signs out', async ({page}) => {
  let requests = 0;
  const { errors } = await open(page, path => {
    if (!path.endsWith('/change-password')) return;
    requests++;
    return requests === 1
      ? {status:422,json:{message:'Validation failed',errors:{current_password:['رمز عبور فعلی اشتباه است.']}}}
      : {json:{success:true}};
  });
  await name(page,'تغییر رمز عبور').first().click();
  const modal = page.locator('.changepass-modal-body');
  const current = modal.getByPlaceholder('رمز عبور فعلی را وارد کنید');
  const next = modal.getByPlaceholder('رمز عبور جدید را وارد کنید');
  const confirm = modal.getByPlaceholder('رمز عبور جدید را مجدداً وارد کنید');
  const submit = modal.getByRole('button',{name:'تغییر رمز عبور'});
  await current.fill('wrong-password');
  await next.fill('fixture-new-password');
  await confirm.fill('mismatched-password');
  page.once('dialog', dialog => dialog.accept());
  await submit.click();
  expect(requests).toBe(0);
  await confirm.fill('fixture-new-password');
  await submit.click();
  await expect(name(page,'رمز عبور فعلی اشتباه است.')).toBeVisible();
  await expect(modal).toBeVisible();
  await current.fill('fixture-old-password');
  await submit.click();
  await expect(page).toHaveURL(/#\/admin\/login/);
  expect(requests).toBe(2);
  expect(errors).toEqual([]);
});
