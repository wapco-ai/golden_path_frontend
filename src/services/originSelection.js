import appConfig from '../config/appConfig.js';
import { getNavigationPolicy } from './navigationPolicy.js';
import { getSessionFloor } from '../utils/sessionFloor.js';
import { GPS_OPTIONS, gpsMeasurement, isFresh } from '../utils/locationQuality.js';
import { collectFixes, consistentFix } from '../utils/startFix.js';
import { routeMode } from '../utils/doorRouteEndpoint.js';

const buffer = collectFixes();
const observers = new Set();
let selection = null;
let unavailable = false;

export function rememberSelection(point) {
  selection = point;
}

// Deliberately not persisted. A restored endpoint isn't a new press of the GPS button.
export function isCurrentSelection(point) {
  return Boolean(selection && point?.source === 'gps' && selection.timestamp === point.timestamp &&
    selection?.floor === point.floor && selection?.accuracy === point.accuracy &&
    selection.coordinates.every((v,i) => point.coordinates[i] === v));
}

export function recordStartPosition(position, floor = getSessionFloor()) {
  unavailable = !position || !getNavigationPolicy().gps_enabled;
  if (unavailable) buffer.reset();
  else if (isFresh(position.timestamp)) {
    buffer.push({ ...gpsMeasurement(position), timestamp: position.timestamp, floor });
  }
  observers.forEach(fn => fn());
}

// Map and route preparation share the short history with the existing preview watch.
export function warmOrigin() {
  if (!getNavigationPolicy().gps_enabled || !navigator.geolocation) return;
  let id;
  let disposed = false;
  function stop() {
    if (id != null) navigator.geolocation.clearWatch(id);
    id = null;
  }
  async function watch() {
    if (document.hidden) { stop(); recordStartPosition(null); return; }
    try {
      const permission = await navigator.permissions?.query({name:'geolocation'});
      if (permission?.state !== 'granted' || disposed || document.hidden || id != null) return;
      id = navigator.geolocation.watchPosition(p => recordStartPosition(p), () => recordStartPosition(null), GPS_OPTIONS);
    } catch { /* The GPS button and the normal preview watch handle permission requests. */ }
  }
  watch();
  document.addEventListener('visibilitychange', watch);
  return () => { disposed = true; stop(); document.removeEventListener('visibilitychange', watch); };
}

export function waitForStartFix(signal) {
  return new Promise(resolve => {
    const finish = fix => {
      signal.removeEventListener('abort', cancel);
      observers.delete(check);
      resolve(fix);
    };
    const cancel = () => finish(null);
    const check = () => {
      const {latest, precise} = buffer.read();
      // An empty history can still warm up within the caller's single deadline.
      if (signal.aborted || unavailable || !navigator.geolocation || !getNavigationPolicy().gps_enabled) cancel();
      else if (precise) finish(latest);
    };
    signal.addEventListener('abort', cancel);
    observers.add(check);
    check();
  });
}

export function checkedFix(fix, origin) {
  const { latest, precise } = buffer.read();
  return precise ? consistentFix(fix, latest, origin, getNavigationPolicy()) : null;
}

export async function directAccess(origin, fix, mode, gender, signal) {
  if (signal.aborted) return false;
  try {
    const url = new URL(appConfig.apiBaseUrl + '/api/v1/routing/start-access');
    url.search = new URLSearchParams({lat:fix.lat, lon:fix.lng, floor:fix.floor,
      from_lat:origin.coordinates[0], from_lon:origin.coordinates[1],
      mode:routeMode(mode), gender:gender === 'family' ? 'both' : gender || 'both'});
    const response = await fetch(url,{signal, cache:'no-store', headers:{Accept:'application/json'}});
    return response.ok && (await response.json()).direct === true;
  } catch { return false; }
}
