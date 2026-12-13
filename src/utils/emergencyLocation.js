import { isFresh, validGeo, validGps } from './locationQuality.js';

// The emergency endpoint has its own accuracy limit even when navigation accepts a coarser fix.
const MAX_ERROR_M = 25;
const MAX_AGE_MS = 30_000;

export function emergencyLocation({ walking, confirmed, estimated, floor, now = Date.now() }) {
  let latest = null;
  for (const point of [walking, confirmed, estimated]) {
    if (point?.floor != null && floor != null && point.floor !== floor) continue;
    if (!validGeo(point) || !Number.isFinite(point.accuracy) || point.accuracy < 0
      || point.accuracy > MAX_ERROR_M || !isFresh(point.timestamp, now, MAX_AGE_MS)
      || (latest && latest.timestamp >= point.timestamp)) continue;
    const fromDr = point === estimated;
    if (fromDr ? !isFresh(point.timestamp, now) : !validGps(point, point.accuracy, point.timestamp, now)) continue;
    latest = {
      lat: point.lat, lng: point.lng, timestamp: point.timestamp, accuracy: point.accuracy,
      source: fromDr ? 'dead_reckoning' : 'gps', floor
    };
  }
  return latest;
}
