import test from 'node:test';
import assert from 'node:assert/strict';
import { getPointFloor, localRouteFallbackFloor, normalizeFloor, normalizeFloorCatalog, pointIsOnFloor } from '../src/utils/floors.js';
import { canUserSelectMapFloor, manualFloorPaths } from '../src/utils/floorControlPolicy.js';
import { normalizeSubGroupMetadata } from '../src/utils/groupMetadata.js';
import { useRouteStore } from '../src/store/routeStore.js';
import { setSessionFloor, getSessionFloor } from '../src/utils/sessionFloor.js';
import { requestRouting } from '../src/services/routingService.js';
import { closestSelectableMapPoint } from '../src/utils/loadGeoJsonData.js';
import { routeOnMapFloor, routeCoordinatesOnFloor } from '../src/utils/multifloorRoute.js';

test('nearest label uses the same 50 metre radius in all directions without moving the selected point', () => {
  const fix = Object.freeze({lat:36.29, lng:59.615});
  const feature = (north, east, nodeFunction) => ({
    geometry: {type:'Point', coordinates:[fix.lng + east / 89626.6, fix.lat + north / 111195]},
    properties: {nodeFunction}
  });
  const east = feature(0,49.9);
  const north = feature(49.9,0);
  assert.equal(closestSelectableMapPoint([east],fix), east);
  assert.equal(closestSelectableMapPoint([north],fix), north);
  assert.equal(closestSelectableMapPoint([feature(50.1,0),feature(0,50.1)],fix), null);
  assert.equal(closestSelectableMapPoint([feature(0,0,'door'),feature(0,1,'connection'),east],fix), east);
  const nearer = feature(0,46);
  assert.equal(closestSelectableMapPoint([feature(48,0),nearer],fix), nearer);
  assert.equal(closestSelectableMapPoint([north],{lat:NaN,lng:59.615}),null);
});

test('manual map floor selection exists only on fs, mpr and mpb', () => {
  assert.deepEqual(manualFloorPaths, ['/fs', '/mpr', '/mpb']);
  for (const path of ['/fs', '/mpr', '/mpb', '/FS/', '/mpr/']) {
    assert.equal(canUserSelectMapFloor(path), true, path);
  }
  for (const path of ['/rng', '/rop', '/pmap', '/location', '/', '', null]) {
    assert.equal(canUserSelectMapFloor(path), false, String(path));
  }
});

test('missing, malformed and zero floor remain distinct; subgroup geo floor is preserved', () => {
  for (const value of [null, undefined, '', ' ', true, false, [], {}, 0.5, 32768]) assert.equal(normalizeFloor(value), null);
  for (const floor of [-3, -1, 0, 1, 7]) assert.equal(normalizeFloor(String(floor)), floor);
  assert.equal(getPointFloor({ geo: { floor: 0 } }), 0);
  assert.equal(getPointFloor({ properties: { floor: -1 } }), -1);
  assert.equal(pointIsOnFloor({}, null), false);
  const groups = normalizeSubGroupMetadata({ elevator: [{ value: 'lift', label: 'Lift', geo: { lat: 36.3, lng: 59.6, floor: -1 } }] }, 'fa');
  assert.equal(groups.elevator[0].floor, -1);
});

test('public catalog is deduplicated and ordered by floor sort order', () => {
  const floors = normalizeFloorCatalog([{floor:0,sort_order:0},{floor:'-1',sort_order:-1},{floor:2,sort_order:2},{floor:0},{floor:null}]);
  assert.deepEqual(floors.map(item => item.floor), [2,0,-1]);
  assert.throws(() => normalizeFloorCatalog({ floors: [] }));
});

test('the legacy local fallback requires matching explicit floors outside basement -1', () => {
  assert.equal(localRouteFallbackFloor({ floor: 0 }, { floor: '0' }), 0);
  assert.equal(localRouteFallbackFloor({ geo: { floor: 1 } }, { floor: 1 }), 1);
  assert.equal(localRouteFallbackFloor({ floor: -1 }, { floor: -1 }), null);
  assert.equal(localRouteFallbackFloor({ floor: -1 }, { floor: 0 }), null);
  assert.equal(localRouteFallbackFloor({ floor: 0 }, { floor: -1 }), null);
  assert.equal(localRouteFallbackFloor({}, {}), null);
});

test('browsing and destination selection never change a saved origin floor', () => {
  const store = useRouteStore.getState();
  store.setOrigin({ coordinates: [36.3,59.6], floor: 0 });
  setSessionFloor(-1);
  store.setDestination({ coordinates: [36.3,59.6], geo: {floor:-1} });
  assert.equal(useRouteStore.getState().origin.floor, 0);
  assert.equal(useRouteStore.getState().destination.floor, -1);
  store.setOrigin({ coordinates: [36.3,59.6], source:'gps' });
  assert.equal(useRouteStore.getState().origin.floor, null);
  store.clearRoute();
});

test('routing rejects an unconfirmed GPS floor before any network request', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('unexpected request'); });
  setSessionFloor(-1);
  await assert.rejects(requestRouting({ origin: {coordinates:[36.3,59.6]}, destination: {coordinates:[36.3,59.6],floor:-1} }), /floor/);
  assert.equal(requests, 0);
});

test('floor catalog shares concurrent requests and retries after a failure', async t => {
  const { fetchFloors } = await import('../src/services/floorService.js?public-floor-tests');
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.Authorization, undefined);
    requests++;
    if (requests === 1) return {ok:false};
    return {ok:true,json:async()=>[{floor:0,label:'همکف',sort_order:0},{floor:-1,label:'منفی ۱',sort_order:-1}]};
  });
  await assert.rejects(fetchFloors());
  const [a,b] = await Promise.all([fetchFloors(),fetchFloors()]);
  assert.equal(a,b);
  assert.equal(requests,2);
  await fetchFloors();
  assert.equal(requests,2);
});

test('an ordinary same-floor route is hidden when browsing another floor', () => {
  const geo = {type:'Feature',geometry:{type:'LineString',coordinates:[[59.6,36.3],[59.61,36.3]]}};
  assert.equal(routeOnMapFloor(geo, 0, 0), geo);
  assert.deepEqual(routeOnMapFloor(geo, -1, 0), {type:'FeatureCollection',features:[]});
});

test('a new QR clears a previous floor and empty coordinates are not accepted', async t => {
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {value:{getItem:key=>values.get(key) ?? null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)},configurable:true});
  t.after(() => { if (previous) Object.defineProperty(globalThis,'sessionStorage',previous); else delete globalThis.sessionStorage; });
  const {captureQrLocation,readQrPoint} = await import('../src/services/qrLocationService.js');
  captureQrLocation(new URLSearchParams('lat=36.3&lng=59.6&id=old&floor=-1'));
  assert.equal(readQrPoint().floor,-1);
  captureQrLocation(new URLSearchParams('lat=36.3&lng=59.6&id=new'));
  assert.equal(readQrPoint().floor,null);
  values.clear();
  captureQrLocation(new URLSearchParams('lat=&lng=&floor=0'));
  assert.equal(readQrPoint(),null);
});

test('a registered QR resolves to its authoritative server floor', async t => {
  const values = new Map([['qrLat','36.3'],['qrLng','59.6'],['qrId','delayed-qr']]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{value:{getItem:key=>values.get(key) ?? null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)},configurable:true});
  t.after(() => { if (previous) Object.defineProperty(globalThis,'sessionStorage',previous); else delete globalThis.sessionStorage; });
  let respond;
  t.mock.method(globalThis,'fetch',()=>new Promise(resolve => { respond=resolve; }));
  const {resolveQrPoint} = await import('../src/services/qrLocationService.js');
  const pending = resolveQrPoint();
  values.set('qrFloor','1'); setSessionFloor(1);
  respond({ok:true,status:200,json:async()=>({id:"delayed-qr",coordinates:[36.3,59.6],floor:-1})});
  assert.equal((await pending).floor,-1);
  assert.equal(values.get('qrFloor'),'-1');
  assert.equal(getSessionFloor(),-1);
});

test('a scan retries when a successful QR response stalls while reading the body', async t => {
  const { resolveScannedQrPoint } = await import('../src/services/qrLocationService.js');
  const qr = { id: 'QR-RAVAQ-QODS-02', coordinates: [36.287932, 59.615982], floor: 0 };
  const signals = [];
  let expireAttempt;
  let beginBody;
  const bodyStarted = new Promise(resolve => { beginBody = resolve; });
  t.mock.method(globalThis, 'setTimeout', (expire, delay) => {
    assert.equal(delay, 12000);
    expireAttempt = expire;
    return 0;
  });
  t.mock.method(globalThis, 'fetch', async (url, { cache, priority, signal }) => {
    assert.match(url, /\/qrcodes\/QR-RAVAQ-QODS-02\?language=fa&includeContents=false&includeComments=false$/);
    assert.equal(cache, 'no-store');
    assert.equal(priority, 'high');
    signals.push(signal);
    return {
      ok: true, status: 200,
      json: signals.length === 1
        ? () => new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          beginBody();
        })
        : async () => qr
    };
  });
  const lookup = resolveScannedQrPoint(qr.id, 'fa', new AbortController().signal);
  await bodyStarted;
  expireAttempt();
  const result = await lookup;
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(result.coordinates, qr.coordinates);
  assert.equal(result.floor, 0);
  assert.equal(result.verified, true);
});

test('legacy place QR correction resolves exact IDs and uses only server coordinates and floor', async t => {
  const { resolveScannedQrPoint } = await import('../src/services/qrLocationService.js');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    requests.push(target);
    assert.equal(options.cache, 'no-store');
    if (target.pathname.startsWith('/api/v1/qrcodes/')) return { status: 404 };
    assert.equal(target.pathname, '/api/v1/landmark-places');
    return { ok: true, json: async () => ({ places: { landmarkPlaces: [
      { id: '1009', coordinates: [36.284834, 59.613849], floor: 0, title: 'فوریت‌های پزشکی' },
      { id: 986, geo: { lat: 36.286439, lon: 59.611304, floor: 0 }, title: 'باب الجواد' },
    ] } }) };
  });
  const scan = value => resolveScannedQrPoint(value, 'fa', new AbortController().signal);
  const medical = await scan('https://example.org/#/location?lat=1&lng=2&floor=-1&id=1009');
  assert.deepEqual(medical.coordinates, [36.284834, 59.613849]);
  assert.equal(medical.floor, 0);
  assert.equal(medical.verified, true);
  const gate = await scan('poi_986');
  assert.deepEqual(gate.coordinates, [36.286439, 59.611304]);
  assert.equal(gate.floor, 0);
  assert.equal(await scan('999999'), null);
  assert.equal(await scan('QR-INACTIVE-986'), null);
  assert.deepEqual(requests.filter(url => url.pathname.endsWith('/landmark-places')).map(url => url.searchParams.get('poi_id')),
    ['1009', '986', '999999']);
});

test('cancelling a stalled QR lookup stops it without retrying', async t => {
  const { resolveScannedQrPoint } = await import('../src/services/qrLocationService.js');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((_, reject) => {
    calls += 1;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const controller = new AbortController();
  const lookup = resolveScannedQrPoint('QR-RAVAQ-QODS-02', 'fa', controller.signal);
  controller.abort();
  await assert.rejects(lookup, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('popup coordinates come only from the visible floor, including an empty floor', () => {
  const a=[[59.6,36.3],[59.61,36.3]],b=[[59.62,36.3],[59.63,36.3]];
  const geo={type:'Feature',properties:{multifloor:true,segments:[
    {kind:'walk',floor:0,geometry:{type:'LineString',coordinates:a}},
    {kind:'elevator',fromFloor:0,toFloor:-1,geometry:null},
    {kind:'walk',floor:-1,geometry:{type:'LineString',coordinates:b}}
  ]}};
  assert.deepEqual(routeCoordinatesOnFloor(geo,0,0),a);
  assert.deepEqual(routeCoordinatesOnFloor(geo,-1,0),b);
  assert.deepEqual(routeCoordinatesOnFloor(geo,1,0),[]);
});
