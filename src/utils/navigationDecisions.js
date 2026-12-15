import { getPointFloor } from './floors.js';
import { isFresh, validGeo } from './locationQuality.js';
import { accurateLimit, START, WALK_FIX_MS } from './startFix.js';
import { haversineMeters } from './routeSegments.js';

export { WALK_FIX_MS };
export const validPoint = p => Array.isArray(p?.coordinates) && p.coordinates.length === 2
  && validGeo({ lat: p.coordinates[0], lng: p.coordinates[1] });

// A private-area request can be resolved by its ID alone, without a public pin.
export const validDestination = p => validPoint(p)
  || Boolean(p?.privateArea && Number.isSafeInteger(Number(p.areaId)) && Number(p.areaId) > 0);

export const zeroTrip = (a,b) => validPoint(a) && validPoint(b) && getPointFloor(a) !== null
  && getPointFloor(a) === getPointFloor(b) && a.coordinates.every((v,i) => v === b.coordinates[i]);

export function originAnchor(origin, qr, fix, policy, now = Date.now(), confirmed = false, explicit = false) {
  const floor = getPointFloor(origin);
  if (!validPoint(origin) || floor === null) return null;
  const [lat, lng] = origin.coordinates;
  if (confirmed) return { floor, geo: { lat, lng }, source: 'manual', timestamp: now, accuracy: policy.manual_accuracy_m };
  if (origin.source === 'qr') {
    if (!qr?.linked && qr?.floor === floor && qr.geo?.lat === lat && qr.geo?.lng === lng
      && isFresh(qr.timestamp, now, START.qrMs)) return { ...qr, accuracy: policy.qr_accuracy_m, source: 'qr' };
    return null;
  }
  const selected = explicit && origin.source === 'gps';
  const sample = selected ? { ...origin, lat, lng, floor } : fix;
  if (policy.gps_enabled && sample && sample.floor === floor && validGeo(sample)
      && Number.isFinite(sample.accuracy) && sample.accuracy >= 0
      && sample.accuracy <= (selected ? policy.gps_max_accuracy_m : accurateLimit(policy))
      && isFresh(sample.timestamp, now, selected ? policy.measurement_max_age_ms : Math.min(WALK_FIX_MS, policy.measurement_max_age_ms))
      && haversineMeters([lng, lat], [sample.lng, sample.lat]) <= policy.gps_progress_accuracy_m) {
    return { floor, geo: { lat: sample.lat, lng: sample.lng }, source: 'gps',
      timestamp: sample.timestamp, accuracy: sample.accuracy };
  }
  return null;
}

export function matchesDestinationQr(point, destination, steps, index, floor, radius) {
  const last = steps?.at(-1);
  const code = destination?.qrCode ?? destination?.poiId;
  return Boolean(point?.verified && point.source === 'qr' && code != null && String(code) === point.qrCode
    && validPoint(point) && validPoint(destination) && floor != null && point.floor === floor
    && getPointFloor(destination) === floor && last?.type === 'stepArriveDestination'
    && getPointFloor(last, floor) === floor && steps[index] && steps[index].segmentId === last.segmentId
    && !steps.slice(index).some(step => step.type === 'stepChangeFloor')
    && haversineMeters([...point.coordinates].reverse(), [...destination.coordinates].reverse()) <= radius);
}
