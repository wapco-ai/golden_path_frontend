import { getPointFloor } from './floors.js';
import { isFresh, validGeo } from './locationQuality.js';
import { haversineMeters } from './routeSegments.js';

export const WALK_FIX_MS = 6000;
export const validPoint = p => Array.isArray(p?.coordinates) && p.coordinates.length === 2
  && validGeo({ lat: p.coordinates[0], lng: p.coordinates[1] });

export function originAnchor(origin, qr, fix, policy, now = Date.now(), confirmed = false) {
  const floor = getPointFloor(origin);
  if (!validPoint(origin) || floor === null) return null;
  const [lat, lng] = origin.coordinates;
  if (origin.source === 'qr' && qr?.floor === floor && qr.geo?.lat === lat && qr.geo?.lng === lng
    && isFresh(qr.timestamp, now, 1000000)) return { ...qr, accuracy: policy.qr_accuracy_m, source: 'qr' };
  const selected = origin.source === 'gps' ? { ...origin, lat, lng } : null;
  for (const sample of [fix, selected]) {
    if (!policy.gps_enabled || !sample || sample.floor !== floor || !validGeo(sample)
      || !Number.isFinite(sample.accuracy) || sample.accuracy < 0 || sample.accuracy > policy.gps_progress_accuracy_m
      || !isFresh(sample.timestamp, now, WALK_FIX_MS)
      || haversineMeters([lng, lat], [sample.lng, sample.lat]) > policy.gps_progress_accuracy_m) continue;
    return { floor, geo: { lat: sample.lat, lng: sample.lng }, source: 'gps',
      timestamp: sample.timestamp, accuracy: sample.accuracy };
  }
  return confirmed ? { floor, geo: { lat, lng }, source: 'manual', timestamp: now, accuracy: policy.manual_accuracy_m } : null;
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
