import { watchPreviousDevice } from './diagnostics/session.js';
import { loadNavigationPolicy } from './services/navigationPolicy.js';
// main.jsx  
import React from 'react';
import ReactDOM from 'react-dom/client';
import maplibregl from 'maplibre-gl';
import App from './App.jsx';
import IntlProviderWrapper from './IntlProviderWrapper.jsx';
import './index.css';
import { useRouteStore } from './store/routeStore.js';
import { pauseRouteKey, readPausedNavigation } from './utils/rngPause.js';
import { DEFAULT_TILE_FLOOR } from './config/vectorTiles.js';
import { initializeSessionFloor } from './utils/sessionFloor.js';
import { captureQrLocation, resolveQrPoint, selectLinkedQrOrigin } from './services/qrLocationService.js';
import { registerLegacyMapStyles } from './services/legacyMapStyles.js';
// main.jsx
// import maplibregl from 'maplibre-gl';
// import 'maplibre-gl/dist/maplibre-gl.css';

// const rtlUrl = "/rtl/mapbox-gl-rtl-text.js";

// // فقط یکبار در کل اپ
// if (!window.__RTL_PLUGIN_SET__) {
//   window.__RTL_PLUGIN_SET__ = true;
//   maplibregl.setRTLTextPlugin(rtlUrl, true);
// }

function ensureRtlOnce() {
  if (window.__RTL_PLUGIN_SET__) return;
  window.__RTL_PLUGIN_SET__ = true;
  maplibregl.setRTLTextPlugin("/rtl/mapbox-gl-rtl-text.js", undefined, true);
}


watchPreviousDevice();
registerLegacyMapStyles(maplibregl);
initializeSessionFloor(DEFAULT_TILE_FLOOR);

// Check URL parameters for QR code location (works with ? before or after #)
let search = window.location.search;
if (!search && window.location.hash.includes('?')) {
  search = window.location.hash.split('?')[1];
  if (search) search = '?' + search;
}
// Handle encoded ampersands from copied HTML links
if (search && search.includes('&amp;')) {
  search = search.replace(/&amp;/g, '&');
}

const params = new URLSearchParams(search);
const entryPage = window.location.hash.split('?')[0];

// Older versions left the origin query on the active route. Reopening
// that history entry isn't a scan. A new navigation or scan stays fresh.
function restoringQrTrip() {
  if (entryPage !== '#/rng') return false;
  const type = window.navigation?.activation?.navigationType ??
    performance.getEntriesByType('navigation')[0]?.type;
  if (!['reload', 'traverse', 'back_forward'].includes(type)) return false;
  const {routeGeo, destination, transportMode, gender} = useRouteStore.getState();
  if (!routeGeo || !destination) return false;
  const pause = readPausedNavigation(pauseRouteKey(routeGeo, destination, transportMode, gender));
  return Number.isFinite(pause?.startedAt) && Number.isFinite(pause.frame.routeM);
}
const restoring = restoringQrTrip();
if (!restoring) captureQrLocation(params);
import { registerSW } from 'virtual:pwa-register';

if (import.meta.env.PROD) {
  // Use the plugin's registration method instead of manual registration
  registerSW({
    onNeedRefresh() {
      console.log('New content is available; please refresh.');
      // You can show a UI prompt to refresh here
    },
    onOfflineReady() {
      console.log('Content is cached for offline use.');
      // You can show a "ready for offline use" message here
    }
  });
} else if ('serviceWorker' in navigator) {
  // Ensure stale production service workers do not interfere with the dev server
  navigator.serviceWorker.getRegistrations().then((registrations) => {
    registrations.forEach((registration) => registration.unregister());
  });
}

// Resolve registered QR coordinates before any page can route from the URL.
async function mountApp() {
  const entryUrl = window.location.href;
  const [point] = await Promise.all([restoring ? null : resolveQrPoint(), loadNavigationPolicy()]);
  if (entryUrl === window.location.href && window.location.hash.split('?')[0] === '#/location'
      && params.get('id') === point?.qrCode && selectLinkedQrOrigin(point)) {
    window.history.replaceState(null, '', window.location.pathname + '#/mpr');
  } else if (entryUrl === window.location.href &&
      (restoring || (entryPage === '#/mpr' && point?.verified && params.get('id') === point.qrCode))) {
    const url = new URL(entryUrl);
    const hasSearch = Boolean(url.search);
    const fragmentParams = hasSearch ? new URLSearchParams(url.hash.split('?', 2)[1]) : params;
    for (const field of ['id', 'lat', 'lng', 'floor']) {
      if (hasSearch) params.delete(field);
      if (!hasSearch || restoring) fragmentParams.delete(field);
    }
    if (hasSearch) url.search = params.toString();
    if (!hasSearch || restoring) {
      url.hash = entryPage + (fragmentParams.size ? '?' + fragmentParams : '');
    }
    if (url.href !== entryUrl) window.history.replaceState(window.history.state, '', url);
  }
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <IntlProviderWrapper>
      <App />
    </IntlProviderWrapper>
  </React.StrictMode>,
);

}
mountApp();
