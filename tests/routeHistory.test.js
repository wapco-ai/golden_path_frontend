import apiUser from '../src/api/apiUser.js';
import { useUserAuthStore } from '../src/auth/user/userAuthStore.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map();
globalThis.sessionStorage = {
  getItem: (key) => storage.has(key) ? storage.get(key) : null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear()
};

const {
  fetchRouteHistory,
  historyModeMessageId,
  historyModeToTransportMode,
  normalizeHistoryRoute
} = await import('../src/services/routeHistoryService.js');
const { requestRouting } = await import('../src/services/routingService.js');

test('route history mode mappings preserve existing UI message ids', () => {
  assert.equal(historyModeToTransportMode('walk'), 'walking');
  assert.equal(historyModeToTransportMode('wheelchair'), 'wheelchair');
  assert.equal(historyModeToTransportMode('van'), 'electric-car');
  assert.equal(historyModeMessageId('walk'), 'transportWalk');
  assert.equal(historyModeMessageId('wheelchair'), 'transportWheelchair');
  assert.equal(historyModeMessageId('van'), 'transportCar');
});

test('route history request uses the logged-in user bearer token', async () => {
  storage.clear();
  useUserAuthStore.getState().setSession({ accessToken: 'history-token', user: { id: 1 } });
  const originalAdapter = apiUser.defaults.adapter;
  let captured;

  apiUser.defaults.adapter = async config => {
    const url = config.url;
    const options = { headers: config.headers, body: config.data };
    captured = { url, options };
    return {
      status: 200, config,
      data: { data: [{ id: 7 }] }
    };
  };

  try {
    const result = await fetchRouteHistory({ limit: 12 });
    assert.deepEqual(result, [{ id: 7 }]);
    assert.match(captured.url, /\/api\/v1\/users\/me\/route-history\?limit=12$/);
    assert.equal(captured.options.headers.Authorization, 'Bearer history-token');
  } finally {
    apiUser.defaults.adapter = originalAdapter;
  }
});

test('stored route snapshot is normalized through the same routing mapper', () => {
  const item = {
    mode: 'walk',
    gender: 'both',
    origin: { name: 'A', coordinates: [36.28, 59.61], floor: 0 },
    destination: { name: 'B', coordinates: [36.29, 59.62], floor: 0 },
    route: {
      geo: {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[59.61, 36.28], [59.62, 36.29]] }
      },
      steps: [
        { type: 'stepStart', title: 'شروع', coord: { lat: 36.28, lon: 59.61 }, endCoord: { lat: 36.29, lon: 59.62 } }
      ],
      distanceMeters: 120,
      estimatedMinutes: 2
    }
  };

  const route = normalizeHistoryRoute(item);
  assert.equal(route.distanceMeters, 120);
  assert.equal(route.durationSeconds, 120);
  assert.equal(route.from, 'A');
  assert.equal(route.to, 'B');
  assert.equal(route.geo.type, item.route.geo.type);
  assert.deepEqual(route.geo.geometry, item.route.geo.geometry);
  assert.equal(route.geo.properties.distanceMeters, route.distanceMeters);
  assert.equal(route.geo.properties.durationSeconds, route.durationSeconds);
});

test('routing asks for two alternatives regardless of origin and keeps explicit internal zero', async t => {
  const originalAdapter = apiUser.defaults.adapter;
  t.after(() => { apiUser.defaults.adapter = originalAdapter; });
  const calls = [];
  apiUser.defaults.adapter = async config => {
    const body = JSON.parse(config.data);
    calls.push(body);
    const geo = {type:'Feature', geometry:{type:'LineString', coordinates:[[59.61,36.28],[59.62,36.29]]}};
    const alternatives = [70,80].slice(0,body.maxAlternatives)
      .map(distance_m => ({geo, distance_m, duration_s:distance_m+1, steps:[]}));
    return {status:200, config, data:{geo, steps:[], durationSeconds:0, estimatedMinutes:1, alternatives}};
  };
  const destination = {coordinates:[36.29,59.62],floor:0};
  for (const source of ['gps','qr','map']) {
    const origin = {source, coordinates:[36.28,59.61], floor:0};
    const result = await requestRouting({origin, destination, mode:'walking'});
    assert.equal(calls.at(-1).maxAlternatives, 2);
    assert.equal(result.geo.properties.durationSeconds, 0);
    assert.deepEqual(result.alternatives.map(a=>a.geo.properties.distanceMeters),[70,80]);
    assert.deepEqual(result.alternatives.map(a=>a.geo.properties.durationSeconds),[71,81]);
  }
  await requestRouting({origin:{coordinates:[36.28,59.61],floor:0}, destination, maxAlternatives:0});
  assert.equal(calls.at(-1).maxAlternatives,0);
  await assert.rejects(requestRouting({origin:destination, destination:null}), /Missing origin or destination/);
  for (const coordinates of [[null,null],['', ' '],[false,false], [36.28, 190]]) {
    await assert.rejects(requestRouting({origin:destination, destination:{coordinates, floor:0}}), /Missing origin or destination/);
  }
  assert.equal(calls.length, 4);
});

test('routing sends bearer token and endpoint names so successful routes can be captured in history', async () => {
  storage.clear();
  useUserAuthStore.getState().setSession({ accessToken: 'routing-token', user: { id: 1 } });
  sessionStorage.setItem('haramCurrentFloor', '0');
  const originalAdapter = apiUser.defaults.adapter;
  let captured;

  apiUser.defaults.adapter = async config => {
    const url = config.url;
    const options = { headers: config.headers, body: config.data };
    captured = { url, options, body: JSON.parse(options.body) };
    return {
      status: 200, config,
      data: {
        ok: true,
        mode: 'walk',
        gender: 'both',
        geo: {
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [[59.61, 36.28], [59.62, 36.29]] }
        },
        steps: [],
        distanceMeters: 100,
        estimatedMinutes: 1.5
      }
    };
  };

  try {
    const route = await requestRouting({
      origin: { name: 'مبدا', coordinates: [36.28, 59.61], floor: 0 },
      destination: { name: 'مقصد', coordinates: [36.29, 59.62], floor: 0 },
      mode: 'walking',
      gender: 'both',
      lang: 'fa'
    });

    assert.equal(captured.options.headers.Authorization, 'Bearer routing-token');
    assert.equal(captured.body.origin.name, 'مبدا');
    assert.equal(captured.body.destination.name, 'مقصد');
    assert.equal(captured.body.origin.type, 'coordinate');
    assert.equal(captured.body.destination.type, 'coordinate');
    assert.equal(route.distanceMeters, 100);
  } finally {
    apiUser.defaults.adapter = originalAdapter;
  }
});
