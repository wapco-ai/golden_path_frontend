import { test, expect } from '@playwright/test';

const v19 = {
  gps_enabled:true, qr_accuracy_m:3, step_length_m:.7, route_window_m:6, arrival_samples:2, drift_per_meter:.3,
  snap_distance_m:50, arrival_dwell_ms:500, arrival_radius_m:5, manual_accuracy_m:10, gps_max_accuracy_m:30,
  heading_max_age_ms:5000, reroute_distance_m:15, heading_tolerance_deg:60, warning_uncertainty_m:100,
  gps_arrival_accuracy_m:4, measurement_max_age_ms:15000, reroute_gps_accuracy_m:10, gps_progress_accuracy_m:10
};
const cases = [
  'qr-map','qr-map-off','qr-search','qr-search-off','map-map','map-map-off','gps-map','gps-search',
  'search-search','qrReplace-map','qrGps-search','gps-share','map-share-off','history-repeat',
  'qr-map-denied','map-map-denied','qr-map-unavailable','map-map-unavailable','map-search','search-map',
  'qrOld-map','qrKeep-map','gps-search-off','denied-map'
];
function init({ signed, scenario }) {
  sessionStorage.setItem('selectedMapType','base');
  localStorage.setItem('lang-storage', JSON.stringify({state:{language:'fa'},version:1}));
  if (signed) localStorage.setItem('gp_user_auth_store', JSON.stringify({state:{accessToken:'test-token',user:{id:42}},version:0}));
  const watches = new Map();
  let id = 0;
  window.gpsWatchStarts = () => id;
  window.motionPermissionCalls = 0;
  window.sample = (accuracy, lat=36.287, lng=59.615, age=0) => {
    for (const [success, fail] of [...watches.values()]) {
      if (accuracy < 0) fail?.({code:-accuracy});
      else success({timestamp:Date.now()-age,coords:{latitude:lat,longitude:lng,accuracy}});
    }
  };
  Object.defineProperty(navigator,'geolocation',{configurable:true,value:{
    watchPosition(success, fail) { watches.set(++id,[success,fail]); return id; },
    clearWatch(key){watches.delete(key);},getCurrentPosition(){}
  }});
  window.watcherCount = () => watches.size;
  window.DeviceMotionEvent = class extends Event {static requestPermission(){window.motionPermissionCalls++;return Promise.resolve('granted')}};
  window.DeviceOrientationEvent = class extends Event {};
  let time=1000;
  window.singleStep=heading=>{
    if (heading!==null) window.dispatchEvent(Object.assign(new Event('deviceorientationabsolute'),{alpha:(360-heading)%360,absolute:true}));
    for (const z of [9.8,9.8,10.5,12.4,13,11,9.6,9.2,9.7,9.8,9.8,9.8]) {
      const motion = Object.assign(new Event('devicemotion'),{accelerationIncludingGravity:{x:0,y:0,z},acceleration:null,rotationRate:{alpha:0,beta:0,gamma:0}});
      Object.defineProperty(motion,'timeStamp',{value:time}); time+=50;
      window.dispatchEvent(motion);
    }
  };
}

// A straight surveyed-length fixture isolates progress from the user's choice of test endpoint.
function walkingRoute({lat,lon,floor},dest) {
  const end=lat+60/111195;
  if (floor !== dest.floor) {
    const landing=lat+30/111195;
    const first=[[lon,lat],[lon,landing]];
    const last=[[lon,landing],[lon,end]];
    const geo={type:'Feature',geometry:{type:'MultiLineString',coordinates:[first,last]},
      properties:{multifloor:true,durationSeconds:70,distanceMeters:60,segments:[
        {id:0,kind:'walk',floor,geometry:{type:'LineString',coordinates:first},duration_s:25,distance_m:30},
        {id:1,kind:'elevator',floor,fromFloor:floor,toFloor:dest.floor,geometry:null,duration_s:20,distance_m:0},
        {id:2,kind:'walk',floor:dest.floor,geometry:{type:'LineString',coordinates:last},duration_s:25,distance_m:30}
      ]}};
    const steps=[
      {type:'stepStart',segmentId:0,floor,coord:{lat,lon},routeM:0,instruction:'شروع حرکت'},
      {type:'stepChangeFloor',segmentId:1,floor,fromFloor:floor,toFloor:dest.floor,connectorId:7,
        coord:{lat:landing,lon},coordinates:[[landing,lon],[landing,lon]],duration_s:20,instruction:'تغییر طبقه با آسانسور'},
      {type:'stepStart',segmentId:2,floor:dest.floor,coord:{lat:landing,lon},routeM:0,instruction:'ادامه مسیر'},
      {type:'stepArriveDestination',segmentId:2,floor:dest.floor,coord:{lat:end,lon},routeM:1,instruction:'رسیدن به'}
    ];
    return {geo,steps,distanceMeters:60,durationSeconds:70,alternatives:[]};
  }
  const geo={type:'Feature',geometry:{type:'LineString',coordinates:[[lon,lat],[lon,end]]},properties:{floor,durationSeconds:50,distanceMeters:60}};
  const steps=[{type:'stepStart',coord:{lat,lon},floor,routeM:0,instruction:'شروع حرکت'},
    {type:'stepArriveDestination',coord:{lat:end,lon},floor:dest.floor,routeM:1,instruction:'رسیدن به'}];
  return {geo,steps,distanceMeters:60,durationSeconds:50,alternatives:[]};
}
async function setup(page,scenario,realClock=false){
  const requests=[],errors=[];
  const enabled=!scenario.endsWith('-off');
  if (!realClock) await page.clock.install();
  await page.addInitScript(init,{signed:/share|history/.test(scenario),scenario});
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/api/v1/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    let json={status:'NO_MATCH',groups:[],data:[],features:[],items:[]};
    if(path.endsWith('/navigation-settings'))json={policy:{...v19,gps_enabled:enabled},version:19,walk_speed_mps:1.2};
    else if(path.endsWith('/routing/walkable-areas'))json={
      floor:Number(url.searchParams.get('floor')),gender:url.searchParams.get('gender'),
      snapshot:url.searchParams.get('snapshot'),
      areas:[{type:'Polygon',coordinates:[[[59.60,36.27],[59.63,36.27],[59.63,36.30],[59.60,36.30],[59.60,36.27]]]}]
    };
    else if(path.endsWith('/floors'))json=[{floor:0,label:'همکف',sort_order:0},{floor:-1,label:'منفی ۱',sort_order:-1}];
    else if(path.endsWith('/groups/subgroups'))json={subGroups:{}};
    else if(path.endsWith('/landmark-places')){
      const query=url.searchParams.get('search');
      const from=query?.includes('مبدأ');
      const id=from?'332':'333';
      json={places:{landmarkPlaces:query?[{id,title:from?'مبدأ آزمون':'مکان آزمون',floor:scenario==='qr-search'?-1:0,
        coordinates:[from?36.287:36.2877,59.615],address:'حرم',subGroupValue:'poi-'+id}]:[]}};
    }
    else if(path.includes('/qrcodes/'))json={id:'985',title:'ورودی باب الرضا (ع)',coordinates:[36.287,59.615],floor:0};
    else if(path.endsWith('/incoming'))json={items:[{id:12,sender:{displayName:'آزمون'},location:{lat:36.288,lng:59.615,floor:0},expiresAt:'2035-01-01T00:00:00Z'}]};
    else if(path.endsWith('/route-history'))json={data:[{id:1,mode:'walk',gender:'both',timestamp:'2026-10-10T00:00:00Z',origin:{name:'مبدأ',coordinates:[36.287,59.615],floor:0},destination:{name:'مقصد',coordinates:[36.288,59.615],floor:0},route:walkingRoute({lat:36.287,lon:59.615,floor:0},{floor:0})}]};
    else if(path.endsWith('/routing/route')){
      const data=route.request().postDataJSON();requests.push(data);json=walkingRoute(data.origin,data.destination);
      if (scenario === 'gps-alternatives') {
        json.alternatives = [70, 80].map((distanceMeters, i) => {
          const alt = walkingRoute(data.origin, data.destination);
          const [a, b] = alt.geo.geometry.coordinates;
          alt.geo.geometry.coordinates = [a, [a[0] + (i ? .0003 : -.0002), (a[1] + b[1]) / 2], b];
          alt.geo.properties = { ...alt.geo.properties, distanceMeters, durationSeconds: 55 + i * 10 };
          return { ...alt, distanceMeters, duration_s: alt.geo.properties.durationSeconds };
        });
      }
    }
    await route.fulfill({json});
  });
  await page.route('**/map-styles/**/style*.json',r=>r.fulfill({json:{version:8,sources:{},layers:[{id:'background',type:'background',paint:{'background-color':'#e8e5dd'}}]}}));
  await page.route(/\/(tiles|tms)\//,r=>r.fulfill({status:204}));
  return {requests,errors,enabled};
}
async function stableGps(page) {
  for (let i=0;i<3;i++) {
    await page.clock.runFor(250);
    await page.evaluate(limit => window.sample(limit), v19.gps_max_accuracy_m);
  }
}
async function pick(page,type,origin) {
  if(type==='search'){
    await page.locator('.map-search-modal input').fill(origin?'مبدأ':'مکان');
    await page.locator('.map-destination-list li').first().click();
  } else if(type==='gps'){
    await page.locator('.map-option-item').last().click();
    await page.evaluate(limit => window.sample(limit + 1), v19.gps_max_accuracy_m);
    await expect(page.locator('.map-search-modal')).toBeVisible();
    await stableGps(page);
  } else {
    await page.locator('.map-option-item').first().click();
    const canvas=page.locator('.map-routing-container .maplibregl-canvas');
    await canvas.click({position:{x:130,y:origin?290:120}});
  }
}
async function walk(page,n,heading=0){
  for(let i=0;i<n;i++){
    await page.clock.fastForward(600);
    await page.evaluate(a=>window.singleStep(a),heading);
    await page.clock.runFor(30);
  }
}
for(const [i,scenario] of cases.entries())test('J'+String(i+1).padStart(2,'0')+' '+scenario,async({page})=>{
  const [from,to]=scenario.split('-');
  const {requests,errors,enabled}=await setup(page,scenario);
  const qr=from.startsWith('qr');
  const explicitGps = enabled && ['gps','qrGps'].includes(from);
  let selectionTime;
  await page.goto('/?step-test=1'+(qr?'&lat=36.287&lng=59.615&id=985':'')+'#/'+(to==='share'?'mpb':from==='history'?'proutes':'mpr'));
  if(from==='history'){
    await page.locator('.repeat-route-btn').first().click();
    await page.locator('.start-routing-btn').click();
  }else{
    if(to==='share'){
      await page.locator('.map-location-share-badge').click();
      await page.locator('.location-share-route-button').first().click();
      await expect(page.locator('.nav-destination-summary')).toContainText('مقصد دریافتی');
      expect(requests).toHaveLength(0);
    }
    const field=page.locator('.map-current-location');
    if(qr)await expect(field.locator('input')).toHaveValue(/باب الرضا/);
    if(from==='qrOld')await page.evaluate(()=>sessionStorage.setItem('qrCapturedAt',String(Date.now()-1010000)));
    if(from==='qrKeep'){
      await page.locator('.map-gps-button').click();
      await page.locator('.nav-secondary').click();
      await expect(field.locator('input')).toHaveValue(/باب الرضا/);
    }
    if(!qr || ['qrReplace','qrGps'].includes(from)) {
      if(to!=='share')await field.click();
      if(from==='denied'){
        await page.locator('.map-option-item').last().click();
        await page.evaluate(()=>window.sample(-1));
        await expect(page.locator('.map-search-modal')).toBeVisible();
      }
      await pick(page,from==='qrGps'?'gps':from,true);
      if (explicitGps) {
        // Keep the selected fix fresh while the map renders, without stopping UI timers.
        selectionTime = await page.evaluate(() => Date.now());
        await page.clock.setFixedTime(selectionTime);
      }
    }
    if(to!=='share'){
      await page.locator('.map-destination-input-wrapper').click();
      await pick(page,to,false);
    }
    await expect.poll(()=>requests.length).toBeGreaterThan(0);
  expect(requests[0].maxAlternatives).toBe(2);
    if(to==='share')expect(requests[0].destination).toMatchObject({lat:36.288,lon:59.615,floor:0});
    if(i===2)expect(requests[0].destination.floor).toBe(-1);
    await page.locator('.navigate-btn').first().click();
  }
  await page.locator('.start-routing-button').click();
  const validQR=qr&&!['qrReplace','qrGps','qrOld'].includes(from);
  if(!validQR && !explicitGps){
    if (enabled) await page.clock.runFor(5000);
    await expect(page.locator('.nav-decision')).toHaveAttribute('data-kind','start');
    await page.locator('.nav-primary').click();
  }
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  if (explicitGps) await page.clock.setSystemTime(selectionTime);
  const origin=requests[0].origin;
  const accuracy=scenario.endsWith('denied')?-1:scenario.endsWith('unavailable')?-2:18;
  if(enabled)await page.evaluate(({accuracy,origin})=>window.sample(accuracy,origin.lat,origin.lon),{accuracy,origin});
  else expect(await page.evaluate(()=>window.watcherCount())).toBe(0);
  await walk(page,5);
  await expect(page.getByTestId('step-diagnostic-steps')).toHaveText('5');
  await expect(page.getByTestId('step-diagnostic-distance')).toHaveText('3.5');
  await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('3.5');
  if(i===1){
    // A turn in place is not progress. Sustained reverse steps return to the
    // QR origin, then must not advance down the original line or trigger arrival.
    await page.evaluate(() => window.dispatchEvent(Object.assign(
      new Event('deviceorientationabsolute'), { alpha: 180, absolute: true })));
    await page.clock.runFor(250);
    await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('3.5');
    await walk(page,58,180);
    await expect(page.getByTestId('step-diagnostic-progress')).toHaveText('0.0');
    await expect(page.locator('.nav-decision')).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('Missing destination preserves the origin without requesting a placeholder route', async ({page}) => {
  const {requests, errors} = await setup(page, 'gps-search');
  await page.addInitScript(() => localStorage.setItem('route-storage', JSON.stringify({
    version: 1, state: {
      origin: { name: 'مبدأ من', coordinates: [36.287, 59.615], floor: 0, source: 'gps', accuracy: 3 },
      destination: null
    }
  })));
  await page.goto('/#/fs');
  await expect(page.locator('.map-search-modal input')).toBeVisible();
  expect(requests).toHaveLength(0);
  await pick(page, 'search', false);
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].origin).toMatchObject({lat:36.287, lon:59.615, floor:0});
  expect(requests[0].destination).toMatchObject({lat:36.2877, lon:59.615, floor:0});
  expect(requests[0].maxAlternatives).toBe(2);
  expect(errors).toEqual([]);
});

test('GPS origin offers both alternatives and retains the chosen route across reload', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  const {requests, errors} = await setup(page, 'gps-alternatives');
  await page.goto('/#/mpr');
  await page.locator('.map-current-location').click();
  await pick(page, 'gps', true);
  await page.locator('.map-destination-input-wrapper').click();
  await pick(page, 'search', false);
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].maxAlternatives).toBe(2);
  const choices = () => page.evaluate(() => JSON.parse(sessionStorage.alternativeRoutes || '[]')
    .map(route => route.geo.properties.distanceMeters));
  await expect.poll(choices).toEqual([70, 80]);
  await page.reload();
  await page.locator('.navigate-btn').first().click();
  const open = page.locator('.routing-page .route-button').last();
  await open.click();
  const cards = page.locator('.alternative-route-card');
  await expect(cards).toHaveCount(2);
  await cards.nth(1).click();
  await expect.poll(choices).toEqual([70, 60]);
  await page.reload();
  await expect(page.locator('.start-routing-button')).toBeVisible();
  expect(await page.evaluate(() => JSON.parse(sessionStorage.routeGeo).properties.distanceMeters)).toBe(80);
  expect(await choices()).toEqual([70, 60]);
  expect(requests).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('QR replacement preserves the previous point across cancel, timeout, denial and retry',async({page},info)=>{
  const {requests,errors}=await setup(page,'qr-map');
  await page.goto('/?lat=36.287&lng=59.615&id=985#/mpr');
  const current=page.locator('.map-current-location input');
  const replace=page.locator('.map-gps-button');
  const dialog=page.locator('.nav-decision');
  await expect(current).toHaveValue(/باب الرضا/);
  await replace.click();
  await expect(dialog).toHaveAttribute('data-kind','replace');
  await page.screenshot({path:info.outputPath('replace.png')});
  await dialog.locator('.nav-primary').click();
  await expect(dialog).toHaveAttribute('data-kind','pending');
  await dialog.locator('.nav-primary').click();
  await page.evaluate(()=>window.sample(5));
  await expect(current).toHaveValue(/باب الرضا/);
  await replace.click();
  await dialog.locator('.nav-primary').click();
  await page.evaluate(limit => window.sample(limit + 1), v19.gps_max_accuracy_m);
  await page.clock.fastForward(30010);
  await expect(dialog).toHaveAttribute('data-kind','failure');
  await dialog.locator('.nav-primary').click();
  await page.evaluate(()=>window.sample(-1));
  await expect(dialog).toHaveAttribute('data-kind','denied');
  await dialog.locator('.nav-primary').click();
  await expect(current).toHaveValue(/باب الرضا/);
  await replace.click();
  await dialog.locator('.nav-primary').click();
  await stableGps(page);
  await expect(dialog).toHaveCount(0);
  await expect(current).toHaveValue(/محل فعلی شما/);
  expect(await page.evaluate(()=>sessionStorage.getItem('qrId'))).toBeNull();
  expect(requests).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('manual preview, change of origin and arrival dismissal are independent',async({page},info)=>{
  // Two route previews, 83 simulated steps and both screenshots share one test budget.
  test.setTimeout(120000);
  const {requests,errors}=await setup(page,'map-map-off');
  await page.goto('/?step-test=1#/mpr');
  await page.locator('.map-current-location').click();
  await pick(page,'map',true);
  await page.locator('.map-destination-input-wrapper').click();
  await pick(page,'map',false);
  await page.locator('.navigate-btn').first().click();
  const start=page.locator('.start-routing-button');
  const dialog=page.locator('.nav-decision');
  await start.click();
  await expect(dialog).toHaveAttribute('data-kind','start');
  await page.screenshot({path:info.outputPath('manual.png')});
  await dialog.locator('.nav-extra').click();
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','preview');
  await start.click();
  await dialog.locator('.nav-secondary').click();
  await expect(page.locator('.nav-destination-summary')).toBeVisible();
  await pick(page,'search',true);
  await expect.poll(()=>requests.length).toBeGreaterThan(1);
  expect(requests.at(-1).destination).toEqual(requests[0].destination);
  await page.locator('.navigate-btn').first().click();
  await start.click();
  await dialog.locator('.nav-primary').click();
  await walk(page,80);
  await expect(dialog).toHaveAttribute('data-kind','arrival');
  await page.screenshot({path:info.outputPath('arrival.png')});
  await dialog.locator('.nav-secondary').click();
  await walk(page,3);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.routing-page')).toHaveAttribute('data-navigation-mode','live');
  expect(errors).toEqual([]);
});

test('reloading a direct QR during manual pause keeps the capture and resumes at 3.5 m',async({page})=>{
  test.setTimeout(120000);
  const {requests,errors}=await setup(page,'qr-search-off');
  await page.goto('/?step-test=1&nav-debug=0&lat=36.287&lng=59.615&id=985&floor=0#/mpr');
  await expect(page.locator('.map-current-location input')).toHaveValue(/باب الرضا/);
  const captured=()=>page.evaluate(()=>Number(sessionStorage.getItem('qrCapturedAt')));
  const initial=await captured();
  expect(initial).toBeGreaterThan(0);
  await page.locator('.map-destination-input-wrapper').click();
  await pick(page,'search',false);
  await page.locator('.navigate-btn').first().click();
  await page.locator('.start-routing-button').click();
  const nav=page.locator('.routing-page'), progress=page.getByTestId('step-diagnostic-progress');
  await expect(nav).toHaveAttribute('data-navigation-mode','live');
  await walk(page,5);
  await expect(progress).toHaveText('3.5');
  await page.getByRole('button',{name:'توقف موقت',exact:true}).click();
  await expect(nav).toHaveAttribute('data-navigation-mode','paused');
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({'step-test':'1','nav-debug':'0'});
  // A legacy install can still leave the old origin on the paused entry.
  await page.evaluate(()=>history.replaceState(history.state,'','?step-test=1&lat=36.287&lng=59.615&id=985'+location.hash));
  await page.reload();
  await expect(nav).toHaveAttribute('data-navigation-mode','paused');
  expect(await captured()).toBe(initial);
  expect(new URL(page.url()).searchParams.has('id')).toBe(false);
  let confirmed=false;
  page.once('dialog',async dialog=>{confirmed=true;await dialog.accept();});
  await page.getByRole('button',{name:'ادامه مسیر',exact:true}).click();
  await expect(nav).toHaveAttribute('data-navigation-mode','live');
  expect(confirmed).toBe(true);
  await page.clock.runFor(500);
  await expect(progress).toHaveText('3.5');
  await walk(page,3);
  await expect(progress).toHaveText('5.6');
  expect(requests).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('a fresh linked entrance and a real repeat scan still re-anchor a paused walk',async({page})=>{
  test.setTimeout(120000);
  const {code,installQrCamera,presentQr}=await import('./qrCamera.js');
  const {requests,errors}=await setup(page,'qr-search-off');
  await installQrCamera(page);
  // The correction endpoint must terminate at the selected destination.
  await page.route('**/api/v1/landmark-places?*',r=>r.fulfill({json:{places:{landmarkPlaces:[
    {id:'333',title:'مکان آزمون',floor:0,coordinates:[36.287+60/111195,59.615],address:'حرم',subGroupValue:'poi-333'}
  ]}}}));
  await page.route('**/api/v1/qrcodes/*?*',r=>r.fulfill({json:{
    id:code,title:'ورودی باب الرضا (ع)',group:'qrcode',subGroup:'qr-route-origin',
    coordinates:[36.287,59.615],floor:0
  }}));
  const captured=()=>page.evaluate(()=>Number(sessionStorage.getItem('qrCapturedAt')));
  await page.goto('/#/location?id='+code);
  await expect(page.locator('.map-current-location input')).toHaveValue(/باب الرضا/);
  await expect.poll(()=>new URL(page.url()).hash).toBe('#/mpr');
  const first=await captured();
  await page.clock.runFor(500);
  await page.goto('/?step-test=1&id='+code+'#/mpr');
  await expect(page.locator('.map-current-location input')).toHaveValue(/باب الرضا/);
  expect(await captured()).toBeGreaterThan(first);
  await page.locator('.map-destination-input-wrapper').click();
  await pick(page,'search',false);
  await expect.poll(()=>requests.length).toBe(1);
  await page.locator('.navigate-btn').first().click();
  await page.locator('.start-routing-button').click();
  const nav=page.locator('.routing-page'),progress=page.getByTestId('step-diagnostic-progress');
  await expect(nav).toHaveAttribute('data-navigation-mode','live');
  await walk(page,5);
  await expect(progress).toHaveText('3.5');
  await page.getByRole('button',{name:'توقف موقت',exact:true}).click();
  await expect(nav).toHaveAttribute('data-navigation-mode','paused');
  await presentQr(page,page.getByRole('button',{name:'اصلاح مسیر با QR'}));
  await expect.poll(()=>requests.length).toBe(2);
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(nav).toHaveAttribute('data-navigation-mode','paused');
  await page.getByRole('button',{name:'ادامه مسیر',exact:true}).click();
  await expect(nav).toHaveAttribute('data-navigation-mode','live');
  await page.clock.runFor(500);
  await expect(progress).toHaveText('0.0');
  await walk(page,3);
  await expect(progress).toHaveText('2.1');
  expect(errors).toEqual([]);
});

test('reloading a corrected paused trip ignores its old entrance QR',async({page})=>{
  test.setTimeout(120000);
  const {code,installQrCamera,presentQr}=await import('./qrCamera.js');
  const {requests,errors}=await setup(page,'qr-search-off');
  await installQrCamera(page);
  await page.route('**/api/v1/landmark-places?*',r=>r.fulfill({json:{places:{landmarkPlaces:[
    {id:'333',title:'مکان آزمون',floor:0,coordinates:[36.287+60/111195,59.615],address:'حرم',subGroupValue:'poi-333'}
  ]}}}));
  let oldLookups=0;
  await page.route('**/api/v1/qrcodes/*?*',r=>{
    const id=new URL(r.request().url()).pathname.split('/').at(-1);
    if(id==='985')oldLookups++;
    return r.fulfill({json:{id,title:'ورودی باب الرضا (ع)',coordinates:[36.287,59.615],floor:id===code?-1:0}});
  });
  await page.goto('/?step-test=1&id=985#/mpr');
  await expect(page.locator('.map-current-location input')).toHaveValue(/باب الرضا/);
  await page.locator('.map-destination-input-wrapper').click();
  await pick(page,'search',false);
  await page.locator('.navigate-btn').first().click();
  await page.locator('.start-routing-button').click();
  const nav=page.locator('.routing-page'), progress=page.getByTestId('step-diagnostic-progress');
  const pause=()=>page.getByRole('button',{name:'توقف موقت',exact:true}).click();
  const resume=async()=>{
    const accept=dialog=>dialog.accept();
    page.once('dialog',accept);
    try {
      await page.getByRole('button',{name:'ادامه مسیر',exact:true}).click();
      await expect(nav).toHaveAttribute('data-navigation-mode','live');
      await page.clock.runFor(500);
    } finally {
      page.off('dialog',accept);
    }
  };
  await expect(nav).toHaveAttribute('data-navigation-mode','live');
  await pause();
  await presentQr(page,page.getByRole('button',{name:'اصلاح مسیر با QR'}));
  await expect.poll(()=>requests.length).toBe(2);
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(requests[1].origin.floor).toBe(-1);
  await resume();
  await walk(page,5);
  await expect(progress).toHaveText('3.5');
  await pause();
  const saved=()=>page.evaluate(()=>{
    const snapshot=JSON.parse(sessionStorage.getItem('rngPausedNavigation'));
    return {floor:sessionStorage.getItem('haramCurrentFloor'),savedFloor:snapshot.frame.floor,
      distance:snapshot.dr.distance,qr:sessionStorage.getItem('qrId'),captured:sessionStorage.getItem('qrCapturedAt')};
  });
  await page.evaluate(()=>{
    sessionStorage.setItem('qrCapturedAt','1');
    history.replaceState({...history.state,tripTest:true},'','?step-test=1&nav-debug=0&id=985#/rng?keep=1&floor=0');
  });
  const before=await saved(), lookups=oldLookups;
  expect(before).toMatchObject({floor:'-1',savedFloor:-1,qr:'985',captured:'1'});
  expect(before.distance).toBeCloseTo(3.5);
  await page.reload();
  await expect(nav).toHaveAttribute('data-navigation-mode','paused');
  expect(oldLookups).toBe(lookups);
  expect(await saved()).toEqual(before);
  expect(new URL(page.url()).search).toBe('?step-test=1&nav-debug=0');
  expect(new URL(page.url()).hash).toBe('#/rng?keep=1');
  expect(await page.evaluate(()=>history.state.tripTest)).toBe(true);
  await resume();
  await expect(progress).toHaveText('3.5');
  await walk(page,3);
  await expect(progress).toHaveText('5.6');
  expect(requests).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('a fresh QR replaces a paused route without old access and waits for new geometry', async ({page}) => {
  test.setTimeout(120000);
  const {code,installQrCamera} = await import('./qrCamera.js');
  const {errors} = await setup(page,'qr-search-off');
  await installQrCamera(page);
  const lat = 36.287, lon = 59.615, freshLat = lat+10/111195, end = lat+60/111195;
  await page.route('**/api/v1/landmark-places?*',r=>r.fulfill({json:{places:{landmarkPlaces:[
    {id:'333',title:'مکان آزمون',floor:0,coordinates:[end,lon],address:'حرم',subGroupValue:'poi-333'}
  ]}}}));
  await page.route('**/api/v1/qrcodes/*?*',r=>{
    const id = new URL(r.request().url()).pathname.split('/').at(-1);
    return r.fulfill({json:{id,title:'ورودی باب الرضا (ع)',group:'qrcode',subGroup:'qr-route-origin',
      coordinates:[id===code ? freshLat : lat,lon],floor:0}});
  });
  const posts = [];
  await page.route('**/api/v1/routing/route',r=>{
    const data = r.request().postDataJSON();
    posts.push(data);
    const result = walkingRoute(data.origin,data.destination);
    result.geo.geometry.coordinates[1] = [lon,end];
    result.steps.at(-1).coord = {lat:end,lon};
    result.geo.properties.doorPassages = [];
    result.steps.splice(1,0,{type:'stepPassDoor',floor:0,routeM:.5,doorId:1,accessId:1,
      coord:{lat:(data.origin.lat+end)/2,lon},instruction:'عبور از در'});
    return r.fulfill({json:result});
  });
  let oldUnavailable = false;
  let rejected = 0, replacementGeometry = 0, valid = 0;
  let release;
  const hold = new Promise(resolve=>{ release = resolve; });
  await page.route('**/api/v1/routing/walkable-areas?*',async r=>{
    const q = new URL(r.request().url()).searchParams;
    if (oldUnavailable && posts.length === 1) {
      rejected++;
      return r.fulfill({status:403,json:{}});
    }
    if (posts.length > 1) {
      replacementGeometry++;
      await hold;
    }
    await r.fulfill({json:{floor:Number(q.get('floor')),gender:q.get('gender'),snapshot:q.get('snapshot'),
      areas:[{type:'Polygon',coordinates:[[[59.60,36.27],[59.63,36.27],[59.63,36.30],[59.60,36.30],[59.60,36.27]]]}]}});
    valid++;
  });
  try {
    await page.goto('/?step-test=1&id=985#/mpr');
    await expect(page.locator('.map-current-location input')).toHaveValue(/باب الرضا/);
    await page.locator('.map-destination-input-wrapper').click();
    await pick(page,'search',false);
    await page.locator('.navigate-btn').first().click();
    await expect.poll(()=>valid).toBeGreaterThan(0);
    await page.locator('.start-routing-button').click();
    const nav = page.locator('.routing-page'), progress = page.getByTestId('step-diagnostic-progress');
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await walk(page,5);
    await expect(progress).toHaveText('3.5');
    await page.getByRole('button',{name:'توقف موقت',exact:true}).click();
    oldUnavailable = true;
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>rejected).toBeGreaterThan(0);
    await page.getByRole('button',{name:'اصلاح مسیر با QR'}).click();
    await expect.poll(() => page.evaluate(() => window.cameraTracks.length)).toBe(1);
    await expect.poll(() => page.evaluate(() => {
      window.showQrFrame();
      const video = document.querySelector('.rng-qr-camera video');
      return Boolean(video?.videoWidth) || !video;
    }), {timeout:10000}).toBe(true);
    await expect.poll(()=>posts.length).toBe(2);
    expect(posts[1].destination).toEqual(posts[0].destination);
    expect(posts[1].origin.lat).toBeCloseTo(freshLat,7);
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect.poll(()=>replacementGeometry).toBeGreaterThan(0);
    await page.getByRole('button',{name:'ادامه مسیر',exact:true}).click();
    await expect(nav).toHaveAttribute('data-navigation-mode','paused');
    await walk(page,4);
    const retry = page.getByRole('button',{name:'تلاش دوباره',exact:true});
    await retry.click();
    await expect(nav).toHaveAttribute('data-navigation-mode','paused');
    expect(posts).toHaveLength(2);
    const previousValid = valid;
    release();
    await expect.poll(()=>valid).toBeGreaterThan(previousValid);
    await retry.click();
    await expect(nav).toHaveAttribute('data-navigation-mode','live');
    await walk(page,3);
    await expect(progress).toHaveText('2.1');
    expect(posts).toHaveLength(2);
    expect(errors).toEqual([]);
  } finally { release(); }
});

test.describe('foreground walking recovery', () => {
  const pageMode = page => page.locator('.routing-page');
  const progress = page => page.getByTestId('step-diagnostic-progress');
  const control = page => page.locator('.rng-pause-button');
  const counts = page => page.evaluate(() => ({
    watches:window.watcherCount(), starts:window.gpsWatchStarts(), permissions:window.motionPermissionCalls
  }));
  const visibility = (page, hidden, pageTransition = false) => page.evaluate(({hidden,pageTransition}) => {
    window.testHidden = hidden;
    document.dispatchEvent(new Event('visibilitychange'));
    if (pageTransition) window.dispatchEvent(new PageTransitionEvent(hidden ? 'pagehide' : 'pageshow',{persisted:true}));
  }, {hidden,pageTransition});

  async function startTrip(page, {gps=true, scan=false, restrictedDoor=false}={}) {
    const trip = await setup(page,gps ? 'qr-search' : 'qr-search-off');
    await page.addInitScript(() => {
      Object.defineProperty(document,'hidden',{get:() => Boolean(window.testHidden)});
      const status = Object.assign(new EventTarget(),{state:'granted'});
      navigator.permissions.query = async () => status;
    });
    if (scan) {
      const {code,installQrCamera} = await import('./qrCamera.js');
      await installQrCamera(page);
      await page.route('**/api/v1/qrcodes/*?*',r=>{
        const id=new URL(r.request().url()).pathname.split('/').at(-1);
        return r.fulfill({json:{id,title:'ورودی باب الرضا (ع)',coordinates:[36.287+(id===code ? 7/111195 : 0),59.615],floor:0}});
      });
    }
    await page.route('**/api/v1/landmark-places?*',r=>r.fulfill({json:{places:{landmarkPlaces:[
      {id:'333',title:'مکان آزمون',floor:0,coordinates:[36.287+60/111195,59.615],address:'حرم',subGroupValue:'poi-333'}
    ]}}}));
    if (restrictedDoor) {
      await page.route('**/api/v1/routing/route',r=>{
        const input = r.request().postDataJSON();
        trip.requests.push(input);
        const result = walkingRoute(input.origin,input.destination);
        const door = {type:'stepPassDoor',floor:0,doorId:8,accessId:81,fromAreaId:1,toAreaId:2,
          routeM:1/6,coord:{lat:36.287+10/111195,lon:59.615}};
        result.geo.properties.doorPassages = [door];
        return r.fulfill({json:result});
      });
    }
    await page.goto('/?step-test=1&id=985#/mpr');
    await expect(page.locator('.map-current-location input')).toHaveValue(/باب الرضا/);
    await page.locator('.map-destination-input-wrapper').click();
    await pick(page,'search',false);
    await page.locator('.navigate-btn').first().click();
    await page.locator('.start-routing-button').click();
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','live');
    await walk(page,5);
    await expect(progress(page)).toHaveText('3.5');
    expect(trip.requests).toHaveLength(1);
    return trip;
  }

  async function samples(page,{meters=7,accuracy=3,count=3,age=0,east=0}={}) {
    for (let i=0;i<count;i++) {
      await page.clock.runFor(250);
      await page.evaluate(({meters,accuracy,age,east}) =>
        window.sample(accuracy,36.287+meters/111195,59.615+east/89500,age),{meters,accuracy,age,east});
    }
  }

  test('continues once from fresh fixes on the same public walking leg',async({page})=>{
    const {requests,errors} = await startTrip(page);
    const before = await counts(page);
    expect(before.watches).toBe(1);
    await visibility(page,true,true);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await walk(page,4);
    await samples(page,{meters:24});
    await expect(progress(page)).toHaveText('3.5');
    await visibility(page,false,true);
    await expect(control(page)).toHaveAttribute('aria-busy','true');
    await samples(page,{age:2000});
    await samples(page,{count:1});
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await samples(page,{count:2});
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','live');
    await expect(progress(page)).toHaveText('7.0');
    await expect(page.getByTestId('step-diagnostic-steps')).toHaveText('0');
    await visibility(page,false,true);
    await expect(page.locator('.nav-decision[data-kind="arrival"]')).toHaveCount(0);
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('unlock resumes on the near side without crossing a restricted ordered door',async({page})=>{
    const {requests,errors} = await startTrip(page,{restrictedDoor:true});
    const before = await counts(page);
    await visibility(page,true);
    await visibility(page,false);
    await expect(control(page)).toHaveAttribute('aria-busy','true');
    await samples(page,{meters:7});
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','live');
    await expect(progress(page)).toHaveText('7.0');
    await visibility(page,true);
    await visibility(page,false);
    await expect(control(page)).toHaveAttribute('aria-busy','true');
    await samples(page,{meters:13});
    await page.clock.runFor(11010);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await expect(control(page)).toHaveAttribute('aria-busy','false');
    await expect(progress(page)).toHaveText('7.0');
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('weak fixes, an off-route position and arrival proximity retain the interruption',async({page})=>{
    const {requests,errors} = await startTrip(page);
    const before = await counts(page);
    await visibility(page,true);
    await visibility(page,false);
    await expect(control(page)).toHaveAttribute('aria-busy','true');
    await samples(page,{accuracy:18});
    await samples(page,{meters:23,east:17});
    await samples(page,{meters:59});
    await page.clock.runFor(11010);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await expect(control(page)).toHaveAttribute('aria-busy','false');
    await expect(page.getByRole('button',{name:'اصلاح مسیر با QR'})).toBeVisible();
    await expect(page.locator('.nav-decision[data-kind="arrival"]')).toHaveCount(0);
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('a fresh verified same-leg QR restores a GPS-disabled background walk',async({page})=>{
    const {requests,errors} = await startTrip(page,{gps:false,scan:true});
    const {presentQr} = await import('./qrCamera.js');
    const before = await counts(page);
    expect(before.watches).toBe(0);
    await visibility(page,true);
    await visibility(page,false);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await presentQr(page,page.getByRole('button',{name:'اصلاح مسیر با QR'}));
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','live');
    await page.clock.runFor(500);
    await expect(progress(page)).toHaveText('7.0');
    await walk(page,3);
    await expect(progress(page)).toHaveText('9.1');
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  for (const loss of ['denied','no fix']) {
    test(`short background pause with ${loss} continues from saved distance after fresh motion`,async({page})=>{
      const {requests,errors} = await startTrip(page);
      const before = await counts(page);
      await visibility(page,true,true);
      const saved = await page.evaluate(()=>JSON.parse(sessionStorage.rngPausedNavigation).dr);
      await page.clock.runFor(1000);
      await walk(page,2);
      if (loss === 'denied') await page.evaluate(()=>window.sample(-1));
      await visibility(page,false,true);
      await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
      await expect(progress(page)).toHaveText('3.5');
      await page.clock.runFor(200);
      await walk(page,3);
      await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','live');
      await expect(progress(page)).toHaveText('5.6');
      const reference = await page.evaluate(async()=>{
        const {default:dr} = await import('/src/services/AdvancedDeadReckoningService.js');
        return { anchor:dr.anchorTimestamp, accuracy:dr.positionAccuracy };
      });
      expect(reference.anchor).toBe(saved.anchorTimestamp);
      expect(reference.accuracy).toBeGreaterThan(saved.accuracy);
      expect(await counts(page)).toEqual(before);
      expect(requests).toHaveLength(1);
      expect(errors).toEqual([]);
    });
  }

  test('a long background pause with no GPS does not start counting again',async({page})=>{
    const {requests,errors} = await startTrip(page);
    const before = await counts(page);
    await visibility(page,true);
    await page.clock.runFor(v19.heading_max_age_ms + 2000);
    await page.evaluate(()=>window.sample(-1));
    await visibility(page,false,true);
    await walk(page,3);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await expect(progress(page)).toHaveText('3.5');
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('manual pause remains manual when the page becomes visible',async({page})=>{
    const {requests,errors} = await startTrip(page);
    const before = await counts(page);
    await page.getByRole('button',{name:'توقف موقت',exact:true}).click();
    await visibility(page,true,true);
    await visibility(page,false,true);
    await samples(page);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await expect(control(page)).toHaveAttribute('aria-busy','false');
    await expect(control(page)).toHaveAttribute('aria-label','ادامه مسیر');
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('a second hide cancels the samples and route replacement cancels recovery',async({page})=>{
    const {requests,errors} = await startTrip(page);
    const before = await counts(page);
    await visibility(page,true);
    await visibility(page,false);
    await expect(control(page)).toHaveAttribute('aria-busy','true');
    await samples(page,{count:2});
    await visibility(page,true);
    await expect(control(page)).toHaveAttribute('aria-busy','false');
    await samples(page,{count:3,meters:20});
    await visibility(page,false);
    await expect(control(page)).toHaveAttribute('aria-busy','true');
    await samples(page,{count:1});
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await page.evaluate(async () => {
      const {useRouteStore} = await import('/src/store/routeStore.js');
      const old = useRouteStore.getState();
      useRouteStore.setState({routeGeo:{...old.routeGeo,properties:{...old.routeGeo.properties,testReplacement:true}}});
    });
    await samples(page);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','preview');
    expect(await counts(page)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test('a reloaded interrupted page cannot automatically restore a discarded session',async({page})=>{
    const {requests,errors} = await startTrip(page);
    await visibility(page,true,true);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await page.reload();
    await visibility(page,false,true);
    await samples(page);
    await expect(pageMode(page)).toHaveAttribute('data-navigation-mode','paused');
    await expect(control(page)).toHaveAttribute('aria-busy','false');
    expect(await page.evaluate(()=>window.watcherCount())).toBe(1);
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});

test('tester opts in on RNG, records a live walk through an upload failure and withdraws', async ({page}) => {
  test.skip(process.env.VITE_TRIP_DIAGNOSTICS !== 'true', 'Internal tester build only');
  const {errors} = await setup(page,'history-repeat');
  const calls = [];
  const tester = '9b7cdea6-70b9-4be7-94eb-a02143d02e3a';
  await page.route('**/api/v1/diagnostics/**', async route => {
    const req = route.request();
    const action = req.url().split('/').pop();
    calls.push({action, body:req.postDataJSON()});
    if (action === 'batch' && calls.length === 2) return route.abort();
    await route.fulfill({ json:action === 'enroll' ? {tester,grant:'a'.repeat(64),backend:'c686805',expires:Date.now()+1800000} : {} });
  });
  await page.goto('/#/proutes');
  await page.locator('.repeat-route-btn').first().click();
  await page.locator('.start-routing-btn').click();
  await expect(page.locator('.start-routing-button')).toBeVisible();
  await page.waitForFunction(() => window.gpTripDiagnostics);
  expect(calls).toEqual([]);
  expect(await page.evaluate(async () => (await indexedDB.databases()).some(x=>x.name==='gp-trip-evidence'))).toBe(false);
  expect(await page.evaluate(() => window.gpTripDiagnostics.optIn())).toBe(true);
  await page.locator('.start-routing-button').click();
  await page.clock.runFor(5000);
  await page.locator('.nav-primary').click();
  const live = page.locator('.routing-page');
  await expect(live).toHaveAttribute('data-navigation-mode','live');
  await page.evaluate(() => { window.sample(5); window.dispatchEvent(new Event('pageshow')); });
  await expect.poll(()=>calls.length).toBeGreaterThan(1);
  await expect(live).toHaveAttribute('data-navigation-mode','live');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.clock.fastForward(41000);
  await expect.poll(()=>calls.length).toBeGreaterThan(2);
  expect(calls[2].body.batch).toBe(calls[1].body.batch);
  expect(calls[1].body.trip).toBe(await page.evaluate(()=>window.gpTripDiagnostics.reference()));
  expect(calls[1].body.events.map(e=>e.kind)).toEqual(expect.arrayContaining(['route','start','gps.sample']));
  expect(JSON.stringify(calls)).not.toMatch(/test-token|qrCode|آزمون/);
  expect(await page.evaluate(()=>window.gpTripDiagnostics.withdraw())).toBe(true);
  expect(calls.at(-1)).toEqual({action:'withdraw',body:{tester}});
  expect(errors).toEqual([]);
});

test('tester offline withdrawal survives reload and never retries under another account', async ({page}) => {
  test.skip(process.env.VITE_TRIP_DIAGNOSTICS !== 'true', 'Internal tester build only');
  test.setTimeout(90000);
  await setup(page,'history-repeat',true);
  const fixture = process.env.GP_LOCAL_TRIP_TOKEN;
  const calls = [], chunks = [];
  let offline=false, slow=false;
  page.on('request', req => {
    if (/diagnostics\/(capture|outbox|schema)\.js/.test(req.url())) chunks.push(req.url());
  });
  await page.route('**/api/v1/diagnostics/**',async route=>{
    const req=route.request(), action=req.url().split('/').pop();
    const call={action,body:req.postDataJSON()};
    calls.push(call);
    if (offline) return route.abort();
    if (slow && action==='batch') await new Promise(resolve=>setTimeout(resolve,750));
    if (fixture) {
      // Optional disposable loopback Laravel fixture. Never contact an external service.
      const res=await route.fetch({url:'http://127.0.0.1:5312/api/v1/diagnostics/'+action,
        maxRedirects:0, headers:{...req.headers(),authorization:'Bearer '+fixture}});
      call.status=res.status();
      return route.fulfill({response:res});
    }
    call.status=200;
    return route.fulfill({json:action==='enroll'?{tester:'fixture',grant:'a'.repeat(64),backend:'8ea5203',expires:Date.now()+1800000}:{}});
  });
  await page.goto('/#/proutes');
  await page.locator('.repeat-route-btn').first().click();
  await page.locator('.start-routing-btn').click();
  await page.locator('.start-routing-button').click();
  await page.locator('.nav-primary').click();
  const live=page.locator('.routing-page');
  await expect(live).toHaveAttribute('data-navigation-mode','live');
  const measure=()=>page.evaluate(async()=>{
    const {resolveNavigationFrame}=await import('/src/utils/rngNavigation.js');
    const {signalNavigation}=await import('/src/utils/navigationTrace.js');
    const routeCoordinates=Array.from({length:64},(_,i)=>[50,30+i*.00001]);
    const now=()=>performance.now();
    const values=[],long=[];
    const observer=new PerformanceObserver(list=>long.push(...list.getEntries().map(e=>e.duration)));
    observer.observe({entryTypes:['longtask']});
    for(let i=0;i<30;i++){
      const start=now();
      for(let j=0;j<20;j++){
        const frame=resolveNavigationFrame({step:{type:'stepStart',floor:0,routeM:0},routeCoordinates,
          isRoutingActive:true,walking:true,userLocation:[30,50],gpsTimestamp:Date.now()});
        signalNavigation('marker.frame',{geo:frame.geo,routeM:frame.routeM,floor:0});
      }
      values.push((now()-start)/20);
      if (i===10) signalNavigation('door.rejected',{reason:'missing-directional-grant',doorId:21});
      await new Promise(resolve=>requestAnimationFrame(resolve));
    }
    observer.disconnect();
    return {p95msPerFrameGroupMean:values.sort((a,b)=>a-b)[28],long};
  });
  const control=await measure();
  expect(calls).toEqual([]);
  expect(chunks).toEqual([]);
  slow=true;
  expect(await page.evaluate(()=>window.gpTripDiagnostics.optIn())).toBe(true);
  await expect.poll(()=>calls.length).toBeGreaterThan(1);
  const measured=await measure();
  console.log('Synthetic RNG, 30 groups of 20, page long tasks',JSON.stringify({control,measured}));
  await expect.poll(()=>calls[1].status).toBe(200);
  expect(calls[1].body.captureBackend).toMatch(/^[a-f0-9]{7,40}$/);
  expect(calls[1].body.events.map(e=>e.kind)).toContain('route');
  await expect(live).toHaveAttribute('data-navigation-mode','live');
  offline=true;
  await page.evaluate(()=>{window.sample(5); window.dispatchEvent(new Event('pageshow'));});
  await expect.poll(()=>calls.length,{timeout:15000}).toBeGreaterThan(2);
  const count=()=>page.evaluate(()=>new Promise((resolve,reject)=>{
    const req=indexedDB.open('gp-trip-evidence',1);
    req.onerror=reject;
    req.onsuccess=()=>{
      const check=req.result.transaction('pending').objectStore('pending').count();
      check.onsuccess=()=>{req.result.close(); resolve(check.result);};
    };
  }));
  expect(await count()).toBeGreaterThan(0);
  await page.reload();
  await page.waitForFunction(()=>window.gpTripDiagnostics);
  expect(await page.evaluate(()=>window.gpTripDiagnostics.withdraw())).toBe(false);
  expect(await count()).toBe(0);
  const before=calls.length;
  const change=id=>page.evaluate(async id=>{
    const {useUserAuthStore}=await import('/src/auth/user/userAuthStore.js');
    useUserAuthStore.getState().setSession({user:{id},accessToken:'test-token-'+id});
    window.dispatchEvent(new Event('online'));
  },id);
  await change(43);
  offline=false;
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  expect(calls.length).toBe(before);
  await change(42);
  await expect.poll(()=>calls.at(-1)?.status).toBe(200);
  expect(calls.at(-1).action).toBe('withdraw');
  await expect.poll(()=>page.evaluate(()=>localStorage.getItem('gp-trip-membership-42'))).toBe(null);
});

test('previous tester device purges expired evidence signed out and removes only the departing account on logout',async({page})=>{
  const requests=[];
  page.on('request',req=>{
    if (/\/diagnostics\/(capture|outbox|schema)\.js|\/api\/v1\/diagnostics\//.test(req.url())) requests.push(req.url());
  });
  await setup(page,'map-map',true);
  await page.goto('/#/');
  const read=()=>page.evaluate(()=>new Promise((resolve,reject)=>{
    const req=indexedDB.open('gp-trip-evidence',1);
    req.onerror=reject;
    req.onsuccess=()=>{
      const check=req.result.transaction('pending').objectStore('pending').getAllKeys();
      check.onsuccess=()=>{req.result.close(); resolve(check.result);};
    };
  }));
  expect(await page.evaluate(async()=> (await indexedDB.databases()).some(x=>x.name==='gp-trip-evidence'))).toBe(false);
  await page.evaluate(()=>new Promise((resolve,reject)=>{
    localStorage.setItem('gp-trip-device','1');
    localStorage.setItem('gp-trip-membership-42',JSON.stringify({tester:'first'}));
    const req=indexedDB.open('gp-trip-evidence',1);
    req.onerror=reject;
    req.onupgradeneeded=()=>req.result.createObjectStore('pending',{keyPath:'id'});
    req.onsuccess=()=>{
      const tx=req.result.transaction('pending','readwrite');
      const store=tx.objectStore('pending');
      store.put({tester:'first',id:'expired',expires:Date.now()-1});
      store.put({tester:'first',id:'fresh',expires:Date.now()+600000});
      store.put({tester:'other',id:'other',expires:Date.now()+600000});
      tx.oncomplete=()=>{req.result.close(); resolve();};
    };
  }));
  await page.reload();
  await expect.poll(read).toEqual(['fresh','other']);
  await page.evaluate(async()=>{
    const {useUserAuthStore}=await import('/src/auth/user/userAuthStore.js');
    useUserAuthStore.getState().setSession({user:{id:42},accessToken:'synthetic'});
    useUserAuthStore.getState().clearSession();
  });
  await expect.poll(read).toEqual(['other']);
  expect(requests).toEqual([]);
});

test('tester can report a start attempt before live guidance without a location trail', async ({page})=>{
  test.skip(process.env.VITE_TRIP_DIAGNOSTICS !== 'true','Internal tester build only');
  await setup(page,'history-repeat');
  const batches=[];
  await page.route('**/api/v1/diagnostics/**',async route=>{
    const action=route.request().url().split('/').pop();
    if(action==='batch') batches.push(route.request().postDataJSON());
    await route.fulfill({json:action==='enroll'
      ? {tester:'fixture',grant:'a'.repeat(64),backend:'c84dc62',expires:Date.now()+1800000} : {}});
  });
  await page.goto('/#/proutes');
  await page.locator('.repeat-route-btn').first().click();
  await page.locator('.start-routing-btn').click();
  await page.waitForFunction(()=>window.gpTripDiagnostics);
  expect(await page.evaluate(()=>window.gpTripDiagnostics.optIn())).toBe(true);
  await page.locator('.start-routing-button').click();
  await page.clock.runFor(5000);
  await expect(page.locator('.nav-decision')).toHaveAttribute('data-kind','start');
  const reference=await page.evaluate(()=>{
    window.sample(5);
    window.dispatchEvent(new Event('pageshow'));
    return window.gpTripDiagnostics.reference();
  });
  expect(reference).toBeTruthy();
  await expect.poll(()=>batches.length).toBeGreaterThan(0);
  expect(batches[0].trip).toBe(reference);
  const events=batches.flatMap(b=>b.events);
  expect(events[0]).toMatchObject({kind:'navigation.start',reason:'intent',revision:0});
  expect(events.every(e=>['navigation.start','geometry.start'].includes(e.kind))).toBe(true);
  expect(JSON.stringify(events)).not.toMatch(/"gps"|"raw"|"marker"|"segments"/);
});
