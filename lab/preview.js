// Install test sensors before any application modules read them.
if (!import.meta.env.DEV || parent === window || !parent.navigationLab) throw Error('Open navigation-lab.html');
const lab = parent.navigationLab;
function isolatedStorage() {
  return Object.create({
    get length() { return Object.keys(this).length; },
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; },
    setItem(key, value) { this[key] = String(value); },
    removeItem(key) { delete this[key]; },
    clear() { Object.keys(this).forEach(key => delete this[key]); },
    key(index) { return Object.keys(this)[index] ?? null; }
  });
}
for (const name of ['sessionStorage', 'localStorage']) {
  Object.defineProperty(window, name, { value: isolatedStorage() });
}
localStorage.setItem('lang-storage', JSON.stringify({ state: { language: 'fa' }, version: 1 }));
sessionStorage.setItem('haramCurrentFloor', '0');
sessionStorage.setItem('rngQrCorrectionHintSeen', '1');
const state = lab.seed;
if (state) {
  if (state.origin.source === 'qr') {
    const [lat, lng] = state.origin.coordinates;
    const qr = { qrLat: lat, qrLng: lng, qrId: 'lab', qrFloor: 0,
      qrCapturedAt: Date.now(), qrVerified: lat + '|' + lng + '|lab' };
    for (const [k,v] of Object.entries(qr)) sessionStorage.setItem(k, v);
  }
  localStorage.setItem('route-storage', JSON.stringify({ state, version: 1 }));
  for (const [k,v] of Object.entries(state)) sessionStorage.setItem(k, JSON.stringify(v));
}

let serial = 0;
const watches = new Map();
function deliver({ success, error }, sample) {
  if (sample.code) error?.({ code: sample.code, message: 'Simulated GPS error' });
  else success({ timestamp: sample.timestamp, coords: { latitude: sample.lat, longitude: sample.lng,
    accuracy: sample.accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null } });
}
Object.defineProperty(navigator, 'geolocation', { value: {
  getCurrentPosition(success, error) {
    setTimeout(() => deliver({ success, error }, lab.sample()), 0);
  },
  watchPosition(success, error) {
    const id = ++serial;
    watches.set(id, { success, error });
    setTimeout(() => { if (watches.has(id)) deliver(watches.get(id), lab.sample()); }, 0);
    return id;
  },
  clearWatch(id) { watches.delete(id); }
}});
window.injectGps = sample => [...watches.values()].forEach(w => deliver(w, sample));
for (const name of ['devicemotion', 'deviceorientation', 'deviceorientationabsolute']) {
  window.addEventListener(name, e => { if (e.isTrusted) e.stopImmediatePropagation(); }, true);
}
window.DeviceMotionEvent = window.DeviceOrientationEvent = class extends Event {
  static async requestPermission() { return 'granted'; }
};
let motionTime = 1000;
window.injectStep = (heading, steps) => {
  if (heading !== null) window.dispatchEvent(Object.assign(new Event('deviceorientationabsolute'),
    { alpha: (360 - heading) % 360, absolute: true }));
  if (!steps) return;
  for (const z of [9.8, 9.8, 10.5, 12.4, 13, 11, 9.6, 9.2, 9.7, 9.8, 9.8, 9.8]) {
    const motion = Object.assign(new Event('devicemotion'), {
      accelerationIncludingGravity: { x: 0, y: 0, z }, acceleration: null, rotationRate: { alpha: 0, beta: 0, gamma: 0 }
    });
    Object.defineProperty(motion, 'timeStamp', { value: motionTime });
    motionTime += 50;
    window.dispatchEvent(motion);
  }
};
window.addEventListener('walking-decision', e => lab.decision(e.detail));

// Only local proxy requests, with no account cookies or write operations.
// Axios sends the routing request through XHR in the browser.
const xhrOpen = XMLHttpRequest.prototype.open;
const xhrSend = XMLHttpRequest.prototype.send;
const routeRequests = new WeakSet();
XMLHttpRequest.prototype.open = function(method, url, ...args) {
  const target = new URL(url, location.href);
  routeRequests.delete(this);
  if (target.origin !== location.origin) throw Error('Local requests only');
  if (method.toUpperCase() === 'POST' && target.pathname === '/api/v1/routing/route') routeRequests.add(this);
  else if (!['GET', 'HEAD'].includes(method.toUpperCase())) throw Error('Read-only lab');
  return xhrOpen.call(this, method, url, ...args);
};
XMLHttpRequest.prototype.send = function(...args) {
  if (routeRequests.has(this)) lab.routeRequested();
  return xhrSend.apply(this, args);
};
const request = window.fetch.bind(window);
window.fetch = (input, options) => {
  const path = new URL(input.url ?? input, location.href).pathname;
  const method = (options?.method ?? input.method ?? 'GET').toUpperCase();
  if (method === 'POST' && path === '/api/v1/routing/route') lab.routeRequested();
  else if (!['GET', 'HEAD'].includes(method)) return Promise.resolve(new Response(null, {status: 403}));
  return request(input, { ...options, credentials: 'omit' });
};
async function mount() {
  const { default: config } = await import('../src/config/appConfig.js');
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string' && /^https?:/.test(value)) {
      config[key] = value.replace(/^https?:\/\/[^/]+/, location.origin);
    }
  }
  const { useRouteStore } = await import('../src/store/routeStore.js');
  useRouteStore.subscribe((s, prev) => {
    if (!s.routeGeo || s.routeGeo === prev.routeGeo) return;
    // At start, Routing commits the verified GPS origin and replacement line
    // together before switching from preview to live. It is still the same trip.
    const mode = document.querySelector('.routing-page')?.dataset.navigationMode;
    const startFix = mode === 'preview' && prev.routeGeo && s.destination === prev.destination
      && s.origin !== prev.origin && s.origin?.source === 'gps';
    lab.routeChanged(s.routeGeo, mode === 'live' || mode === 'paused' || startFix);
  });
  const { attachRecorder } = await import('./record.js');
  const params = new URLSearchParams(parent.location.search);
  const pdr = params.get('pdr') === '1';
  const detach = attachRecorder(lab, {pdr, ekf:pdr && params.get('ekf') === '1'});
  window.addEventListener('pagehide', event => {
    if (!event.persisted) detach();
  });
  await import('../src/main.jsx');
  const { getNavigationPolicy } = await import('../src/services/navigationPolicy.js');
  window.policy = getNavigationPolicy;
}
mount().catch(error => lab.failed(error.message));
