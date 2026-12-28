import { POLICY_FIELDS } from '../src/services/navigationPolicy.js';
import { isFresh, validGeo } from '../src/utils/locationQuality.js';
import { getLineDistanceMeters } from '../src/utils/routeSegments.js';
import { FORMAT } from './tape.js';

// Replay and the live lab share one interpretation of the step clock.
export const validPoint = p => Array.isArray(p) && validGeo({lng:p[0],lat:p[1]});
export function sameTrip(first, frame) {
  const resumed = frame.start?.display?.reason === 'resume';
  return (frame === first || !frame.start || resumed) && frame.context === first.context &&
    frame.route === first.route && frame.settings === first.settings && frame.floor === first.floor &&
    ['walk','walking'].includes(frame.mode) && Number.isFinite(frame.now);
}

export function prepare(tape) {
  const first = tape?.frames?.[0];
  if (tape?.format !== FORMAT || tape.error || !first?.start || first.start.initialRouteM > 0 ||
      first.start.resumeHistory || first.start.walkDistance > 0 || first.start.distance > 0) {
    throw Error('برای آزمایش قدم‌ها، سفر کامل از مبدأ را انتخاب کنید.');
  }
  const route = tape.routes[first.route];
  const settings = tape.settings[first.settings];
  const singleTrip = tape.frames.every(frame => sameTrip(first,frame));
  return {route:walkingRoute(route,first.floor,singleTrip), settings, floor:first.floor};
}

export function walkingRoute(route, floor, singleTrip = true) {
  if (!singleTrip || !Number.isInteger(floor) || !route?.steps?.length ||
      !route.coordinates?.every(validPoint) || !getLineDistanceMeters(route.coordinates) ||
      route.steps.some(s => s.type === 'stepChangeFloor' || s.type === 'stepUseStairs')) {
    throw Error('آزمایش قدم‌ها به یک مسیر پیادهٔ تک‌طبقه با تنظیمات ثابت نیاز دارد.');
  }
  const passages = route.doorPassages ?? (route.routeSteps ?? route.steps)
    .map(step => step.routeStep ?? step).filter(step => step.type === 'stepPassDoor');
  if (passages.some((gate,index) => gate.floor !== floor || gate.segmentId !== passages[0].segmentId ||
      !Number.isFinite(gate.routeM) || (index && gate.routeM <= passages[index-1].routeM))) {
    throw Error('ترتیب یا طبقهٔ درهای مسیر معتبر نیست.');
  }
  return {...route,doorPassages:passages};
}

// A recording can contain repeated timer updates, GPS fixes, post-correction
// coordinates and reference positions. Only consume new pedometer observations.
export function createStepReader(policy, baseline) {
  let distance = baseline?.distance ?? 0, lastAt = baseline?.timestamp ?? -Infinity;
  return (frame, number) => {
    const walk = frame.gpsWalk;
    // Resuming can restart the pedometer before the first timestamped step.
    // Preserve the step clock so an old observation cannot be counted twice.
    if (frame.start?.display?.reason === 'resume' && walk?.distance === 0) distance = 0;
    const dr = walk ? walk.dr : frame.measurement;
    if (!walk && dr?.source !== 'dead_reckoning') return null;
    const timestamp = walk ? walk.stepTimestamp : dr.timestamp;
    const metres = walk ? walk.distance : dr.distanceSinceAnchor;
    if (!Number.isFinite(timestamp) || timestamp <= lastAt || !Number.isFinite(metres)) return null;
    lastAt = timestamp;
    if (metres < distance) {
      if (!baseline) throw Error('شمارندهٔ قدم در طول سفر بازنشانی شده است.');
      // A restarted live pedometer provides a baseline, never a stride.
      distance = metres;
      return null;
    }
    const stride = metres-distance;
    distance = metres;
    if (!stride) return null;
    const paired = dr?.timestamp === timestamp && (walk || dr.positionTimestamp === timestamp);
    const fresh = isFresh(timestamp,frame.now,policy.heading_max_age_ms);
    const valid = paired && fresh && dr.trusted === true && Number.isFinite(dr.heading)
      && stride <= POLICY_FIELDS.step_length_m[2] + Number.EPSILON*Math.max(1,distance);
    return {frame:number, now:frame.now, timestamp, stride, heading:valid ? dr.heading : null,
      bridged:!!dr?.bridged, snapshot:frame.snapshot};
  };
}
