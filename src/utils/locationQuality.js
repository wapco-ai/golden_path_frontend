import { getNavigationPolicy } from '../services/navigationPolicy.js';
import { collectFixes, accurateLimit } from './startFix.js';
export const ANCHOR_MAX_AGE_MS = 1_000_000;
export const GPS_OPTIONS = { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 };

export const validGeo = (p) => p != null && Number.isFinite(p.lat) && Number.isFinite(p.lng)
  && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
export const isFresh = (timestamp, now = Date.now(), maxAge = getNavigationPolicy().measurement_max_age_ms) =>
  Number.isFinite(timestamp) && timestamp <= now + 1000 && now - timestamp <= maxAge;
export const validGps = (position, accuracy, timestamp, now = Date.now()) =>
  validGeo(position) && Number.isFinite(accuracy) && accuracy >= 0
  && accuracy <= getNavigationPolicy().gps_max_accuracy_m && isFresh(timestamp, now);

// Keep quality and acquisition time with every fix, including origin selection.
export const gpsMeasurement = (position, previous = null, now = Date.now()) => {
  const geo = { lat: position?.coords?.latitude, lng: position?.coords?.longitude };
  const accuracy = position?.coords?.accuracy;
  const timestamp = position?.timestamp;
  return validGps(geo, accuracy, timestamp, now)
    && (!previous || timestamp > previous.timestamp)
    ? { ...geo, accuracy, timestamp, source: 'gps' } : null;
};

// getCurrentPosition cannot be cancelled, so also retire its callback when leaving GPS mode.
export const observeGps = (geolocation, onFix, onError, { mapDisplay = false } = {}) => {
  const canObserve = () => mapDisplay || getNavigationPolicy().gps_enabled;
  if (!geolocation || !canObserve()) return () => {};
  let active = true;
  let previous = null;
  const success = position => {
    if (!active || !canObserve()) return;
    const fix = gpsMeasurement(position, previous);
    if (!fix) return;
    previous = fix;
    onFix(fix);
  };
  const failure = error => { if (active) onError?.(error); };
  geolocation.getCurrentPosition(success, failure, GPS_OPTIONS);
  const watchId = geolocation.watchPosition(success, failure, GPS_OPTIONS);
  return () => {
    active = false;
    if (watchId != null) geolocation.clearWatch(watchId);
  };
};

const ENDPOINT_GPS_TIMEOUT = 30000;
const locationDisabled = error =>
  /\b(?:location (?:services|provider)|gps)\s+(?:(?:is|are)\s+)?(?:disabled|turned off|off)\b/i.test(error?.message || '');

export function acquireGpsEndpoint(geolocation, { signal, onSample, onFix, onFailure, originSelection = false }) {
  if (signal.aborted) return;
  let active = true;
  let watchId;
  let bestAccuracy = null;

  const cleanup = () => {
    active = false;
    clearTimeout(timer);
    signal.removeEventListener('abort', cleanup);
    if (watchId != null) geolocation.clearWatch(watchId);
  };
  const fail = (reason) => {
    if (!active) return;
    cleanup();
    onFailure(reason, bestAccuracy);
  };
  const buffer = collectFixes();
  const accept = fix => {
    cleanup();
    onFix(fix);
  };
  const timer = setTimeout(() => {
    const best = originSelection && buffer.read(Date.now(), true).best;
    if (best) accept(best);
    else fail(bestAccuracy === null ? 'unavailable' : 'inaccurate');
  }, ENDPOINT_GPS_TIMEOUT);
  signal.addEventListener('abort', cleanup, { once: true });

  const onPosition = position => {
    if (!active) return;
    const point = { lat: position.coords.latitude, lng: position.coords.longitude };
    const { accuracy } = position.coords;
    if (!validGeo(point) || !Number.isFinite(accuracy) || accuracy < 0 || !isFresh(position.timestamp)) return;
    const fix = { ...point, accuracy, timestamp: position.timestamp, source: 'gps' };
    const policy = getNavigationPolicy();
    if (originSelection) {
      buffer.push(fix);
      const { best, precise, latest } = buffer.read(Date.now(), true);
      // When warming from a coarse to a precise fix, let the new accuracy settle.
      if (best && (precise || latest.accuracy > accurateLimit(policy))) return accept(best);
    } else if (accuracy <= policy.gps_max_accuracy_m) return accept(fix);
    if (bestAccuracy === null || accuracy < bestAccuracy) {
      bestAccuracy = accuracy;
      onSample({ ...point, accuracy, source: 'gps' });
    }
  };
  const onError = error => {
    buffer.reset();
    if (locationDisabled(error)) fail('disabled');
    else if (error.code === 1) fail('permission');
  };

  try {
    watchId = geolocation.watchPosition(onPosition, onError, { ...GPS_OPTIONS, timeout: ENDPOINT_GPS_TIMEOUT });
    if (!active && watchId != null) geolocation.clearWatch(watchId);
  } catch {
    fail('unavailable');
  }
}
