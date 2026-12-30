import { getNavigationPolicy } from '../services/navigationPolicy.js';
import { validGeo, validGps, isFresh, GPS_OPTIONS, gpsMeasurement } from './locationQuality.js';
import { accurateLimit, collectFixes } from './startFix.js';
import { getNavigationProgress, projectPointOnRoute } from './rngNavigation.js';
import { ambiguousProjection } from './walkingMotion.js';
import { getPointFloor } from './floors.js';
import { ambiguousRejoin, legalRouteInterval, legalWalkableConnection } from './walkableDr.js';
import { stepUncertainty, walkingRoutePoint } from './walkingRecovery.js';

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

// Automatic recovery may move the reference within the same public walking
// leg. A floor change, an access passage or a new walking origin needs review.
export function backgroundResumeStation(fix, paused, step, route, coordinates, snapshot, steps, now = Date.now()) {
  const floor = paused.frame.floor;
  const policy = getNavigationPolicy();
  if (!validGeo(fix) || !isFresh(fix.timestamp, now) || fix.timestamp <= paused.startedAt
    || fix.floor !== floor || !Number.isInteger(floor) || step?.type === 'stepChangeFloor'
    || (!snapshot?.live && !snapshot?.leased)) return null;
  const accuracy = fix.fromQr ? policy.qr_accuracy_m : fix.accuracy;
  if (!Number.isFinite(accuracy) || accuracy < 0 || (!fix.fromQr && accuracy > accurateLimit(policy))) return null;

  const start = paused.dr?.routeM ?? paused.frame.routeM;
  const anchor = walkingRoutePoint(route, step, floor, start);
  const measured = projectPointOnRoute([fix.lng,fix.lat], coordinates);
  if (!anchor || !measured || measured.lateralDistanceM > Math.min(accuracy,policy.marker_snap_m)
    || measured.totalDistanceM - measured.alongDistanceM <= policy.arrival_radius_m + accuracy
    || ambiguousRejoin(measured,2 * accuracy)) return null;
  // GPS does not establish a floor when the journey includes another leg
  // within the fix's uncertainty.
  if (!fix.fromQr && route.properties?.multifloor && route.properties.segments?.some(segment =>
    segment.kind === 'walk' && getPointFloor(segment) !== floor
    && projectPointOnRoute([fix.lng,fix.lat],segment.geometry?.coordinates ?? [])?.lateralDistanceM
      <= accuracy + measured.lateralDistanceM)) return null;
  const from = start * measured.totalDistanceM;
  const to = measured.alongDistanceM;
  if (Math.abs(to-from) > .001 && crossesAccess(steps,route,step,floor,from,to,measured.totalDistanceM)) return null;
  if (!legalWalkableConnection(fix,measured.geo,snapshot.areas)
    || !legalRouteInterval(coordinates,from,to,snapshot.areas)) return null;
  return measured.routeM;
}

function crossesAccess(steps,route,step,floor,from,to,length) {
  const ordered = route.properties?.doorPassages;
  const events = Array.isArray(ordered) ? [...steps,...ordered] : steps;
  return events.some(row => {
    const event = row.routeStep ?? row;
    if (!['stepPassDoor','stepChangeFloor','stepUseStairs'].includes(event.type)
      || (route.properties?.multifloor && event.segmentId != null && event.segmentId !== step.segmentId)
      || getPointFloor(event,floor) !== floor) return false;
    const at = (event.routeM ?? event.fromM) * length;
    return !Number.isFinite(at) || (at >= Math.min(from,to) && at <= Math.max(from,to));
  });
}

// After a brief interruption the old reference can seed motion, with an
// uncertainty allowance for possible unobserved movement. It is not a fix.
export function backgroundEstimatedResume(paused, step, route, coordinates, snapshot, steps, through) {
  const {dr,frame} = paused;
  const floor = frame.floor;
  const policy = getNavigationPolicy();
  const interruptedMs = through - paused.startedAt;
  if (paused.reason !== 'background' || !frame.markerMatched || dr?.reviewed || !step
    || step.type === 'stepChangeFloor' || !Number.isInteger(floor) || !validGeo(dr?.geo)
    || interruptedMs < 0 || interruptedMs > policy.heading_max_age_ms
    || (!snapshot?.live && !snapshot?.leased)) return null;
  // The existing walking speed limit bounds the extra uncertainty during lock.
  const unobserved = interruptedMs * 3 / 1000;
  const savedAccuracy = stepUncertainty(dr.accuracy, dr.distance, policy);
  if (savedAccuracy === null || savedAccuracy + unobserved >= policy.warning_uncertainty_m) return null;
  const start = dr.routeM ?? frame.routeM;
  const anchor = walkingRoutePoint(route,step,floor,start);
  const projection = projectPointOnRoute([dr.geo.lng,dr.geo.lat], coordinates);
  if (!anchor || !projection || projection.lateralDistanceM > policy.marker_snap_m
    || ambiguousRejoin(projection, 2 * (savedAccuracy + unobserved))
    || !legalWalkableConnection(dr.geo,anchor,snapshot.areas)) return null;
  const along = start * projection.totalDistanceM;
  const from = Math.max(0,along-unobserved);
  const to = along+unobserved;
  if (Math.abs(projection.alongDistanceM - along) > policy.route_window_m
    || projection.totalDistanceM - along <= policy.arrival_radius_m + savedAccuracy + unobserved
    || crossesAccess(steps,route,step,floor,from,to,projection.totalDistanceM)
    || !legalRouteInterval(coordinates,from,to,snapshot.areas)) return null;
  return dr.accuracy + unobserved;
}
