import { getNavigationPolicy } from '../services/navigationPolicy.js';
import { validGps, GPS_OPTIONS, gpsMeasurement } from './locationQuality.js';
import { collectFixes } from './startFix.js';
import { getNavigationProgress, projectPointOnRoute } from './rngNavigation.js';
import { ambiguousProjection } from './walkingMotion.js';

const KEY = 'rngPausedNavigation';
export const pauseRouteKey = (route, destination, mode, gender) => JSON.stringify([route, destination, mode, gender]);

export function readPausedNavigation(key) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY));
    return saved?.key === key && Number.isInteger(saved.step) && saved.step >= 0 && saved.frame
      ? saved : null;
  } catch { return null; }
}

export function savePausedNavigation(value) {
  try {
    if (value) sessionStorage.setItem(KEY, JSON.stringify(value));
    else sessionStorage.removeItem(KEY);
  } catch { /* Navigation still works when storage is unavailable. */ }
}

// A resume must obtain a new measurement, never the cached marker from before a break.
export function getResumePosition(signal, geolocation = navigator.geolocation) {
  if (!getNavigationPolicy().gps_enabled) return Promise.reject(new Error('location'));
  return getCorrectionPosition(signal, geolocation);
}

// A pause may include real movement. Require independent, consistent fixes
// before replacing the saved walking position.
export function walkingResumeEvidence(startedAt) {
  const buffer = collectFixes();
  let latest = null;
  let lastTimestamp = -Infinity;
  return {
    reset() {
      buffer.reset();
      latest = null;
    },
    push(fix, floor) {
      if (!fix || !Number.isFinite(fix.timestamp) || fix.timestamp <= startedAt || fix.timestamp <= lastTimestamp) return;
      lastTimestamp = fix.timestamp;
      if (latest && latest.floor !== floor) buffer.reset();
      if (!Number.isSafeInteger(floor) || !validGps(fix, fix.accuracy, fix.timestamp, fix.timestamp)
        || fix.accuracy > getNavigationPolicy().gps_progress_accuracy_m) {
        buffer.reset();
        latest = null;
        return;
      }
      latest = { ...fix, floor };
      buffer.push(latest);
    },
    read(now = Date.now()) {
      const { best } = buffer.read(now);
      return { latest, confirmed: best };
    }
  };
}

export function getWalkingResumePosition(signal, floor, geolocation = navigator.geolocation) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const evidence = walkingResumeEvidence(startedAt);
    let watchId;
    let previous = null;
    let settled = false;
    const finish = (error, fix) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (watchId != null) geolocation?.clearWatch(watchId);
      if (error) reject(error); else resolve(fix);
    };
    const abort = () => finish(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('location')), GPS_OPTIONS.timeout + 1000);
    if (signal.aborted) return abort();
    if (!geolocation?.watchPosition) return finish(new Error('location'));
    signal.addEventListener('abort', abort, { once: true });
    try {
      watchId = geolocation.watchPosition(position => {
        if (settled) return;
        const fix = gpsMeasurement(position, previous);
        if (!fix) {
          if (position?.timestamp > (previous?.timestamp ?? -Infinity)) evidence.reset();
          return;
        }
        previous = fix;
        evidence.push(fix, floor);
        const { confirmed } = evidence.read();
        if (confirmed) finish(null, confirmed);
      }, () => finish(new Error('location')), GPS_OPTIONS);
      if (settled && watchId != null) geolocation.clearWatch(watchId);
    } catch { finish(new Error('location')); }
  });
}

// Triggered only by an explicit "use GPS" action. Like manual GPS selection at
// the origin this acquires one fix; it never enables a background watcher.
export function getCorrectionPosition(signal, geolocation = navigator.geolocation) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error, value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    const startedAt = Date.now();
    timer = setTimeout(() => finish(new Error('location')), GPS_OPTIONS.timeout + 1000);
    if (!geolocation) return finish(new Error('location'));
    geolocation.getCurrentPosition(position => {
      const geo = { lat: position.coords.latitude, lng: position.coords.longitude };
      if (position.timestamp < startedAt || position.coords.accuracy > getNavigationPolicy().gps_progress_accuracy_m || !validGps(geo, position.coords.accuracy, position.timestamp)) {
        return finish(new Error('location'));
      }
      finish(null, { ...geo, accuracy: position.coords.accuracy, timestamp: position.timestamp });
    }, () => finish(new Error('location')), GPS_OPTIONS);
  });
}

export function resumeStepAt(geo, steps, currentStep, coordinates) {
  const projection = projectPointOnRoute([geo.lng, geo.lat], coordinates);
  const policy = getNavigationPolicy();
  if (!projection || projection.lateralDistanceM > policy.reroute_distance_m) return null;
  const accuracy = geo.fromQr ? policy.qr_accuracy_m : geo.accuracy ?? policy.gps_progress_accuracy_m;
  if (!Number.isFinite(accuracy) || accuracy < 0 || (!geo.fromQr && accuracy > policy.gps_progress_accuracy_m)) {
    throw new Error('location');
  }
  // Nearby parallel or crossing legs cannot be disambiguated by one GPS fix.
  if (ambiguousProjection(projection, projection, accuracy * 2)) {
    throw new Error('location');
  }
  // Re-evaluate progress within this floor/segment without skipping a floor confirmation.
  const segmentId = steps[currentStep]?.segmentId;
  let index = currentStep;
  while (index > 0 && steps[index - 1].type !== 'stepChangeFloor'
    && steps[index - 1].segmentId === segmentId) index -= 1;
  for (; index < steps.length;) {
    const progress = getNavigationProgress(geo, steps, index, coordinates);
    if (progress.nextStep === index) return index;
    index = progress.nextStep;
  }
  return currentStep;
}
