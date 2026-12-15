import { getNavigationOptions, getNavigationPolicy } from '../services/navigationPolicy.js';
import { isFresh } from './locationQuality.js';
import { bearingAtRouteM, isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from './routeSegments.js';
import { ambiguousProjection, headingDifference } from './walkingMotion.js';

function walkingLimit({ steps, segmentId, coordinates, total, along, course, trend, now, policy, wasMatched, raw }) {
  const base = Math.min(5, policy.marker_snap_m);
  if (policy.marker_snap_m <= 5 || along <= 10 || total - along <= 10) return { limitM: base };
  const relevant = steps.filter(s => s.segmentId === segmentId);
  const boundary = relevant.some(s => ['stepPassDoor', 'stepChangeFloor', 'stepUseStairs'].includes(s.type)
    && (!Number.isFinite(s.routeM) || Math.abs(s.routeM * total - along) <= 10));
  if (boundary) return { limitM: base };
  const courtyard = relevant.find(s => Number.isFinite(s.courtyardUntilM)
    && along > s.routeM * total + 10 && along < s.courtyardUntilM * total - 10);
  const bearing = bearingAtRouteM(coordinates, along / total);
  const aligned = heading => Number.isFinite(heading)
    && headingDifference(heading, bearing) <= Math.min(30, policy.heading_tolerance_deg);
  const stableSteps = course?.samples >= getNavigationOptions().heading_recovery_samples
    && isFresh(course.timestamp, now, policy.heading_max_age_ms);
  const stableGps = trend?.parallel && isFresh(trend.timestamp, now, policy.heading_max_age_ms)
    && aligned(trend.heading) && Math.abs(trend.recent.at(-1).offset - trend.recent[0].offset) <= 2;
  if (!Number.isFinite(bearing) || (stableSteps && !aligned(course.heading))
    || !(stableGps || (courtyard && stableSteps))) return { limitM: base };
  const path = sliceLineByDistance(coordinates, along - 10, along + 10);
  if (path.some((p, i) => i && headingDifference(bearingAtRouteM([path[i - 1], p], 0), bearing) > 12)) {
    return { limitM: base };
  }
  // Only maintain an existing match across the edge of the GPS error circle.
  // Never acquire a new match beyond the administrator's chosen distance.
  const retain = courtyard && wasMatched && stableGps && Number.isFinite(raw.accuracy)
    && trend.recent.at(-1).offset <= trend.recent[0].offset + 1;
  const limitM = retain ? Math.min(policy.reroute_distance_m, policy.marker_snap_m + raw.accuracy)
    : policy.marker_snap_m;
  return { limitM, reason: courtyard ? 'courtyard' : 'parallel' };
}

// Display is downstream of tracking. It can neither pick a different branch
// nor feed a synthetic observation back into arrival, QR, DR or rerouting.
export function walkingDisplay({ raw, coordinates, routeM, steps = [], segmentId, course, trend, wasMatched, now, detached = false }) {
  if (!isNavigationGeo(raw) || !Number.isFinite(routeM)) return null;
  const point = [raw.lng, raw.lat];
  const nearest = projectPointOnRoute(point, coordinates);
  if (!nearest) return null;
  const policy = getNavigationPolicy();
  const total = nearest.totalDistanceM;
  const along = routeM * total;
  const [target] = sliceLineByDistance(coordinates, along, along);
  if (!target) return null;
  const offsetM = haversineMeters(point, target);
  const measurement = { geo: { lat: raw.lat, lng: raw.lng }, matched: false, offsetM, routeM };
  if (detached || offsetM > policy.reroute_distance_m) return { ...measurement, reason: 'detached' };
  const allowance = raw.accuracy ?? 3;
  if (ambiguousProjection(nearest, { alongDistanceM: along, lateralDistanceM: offsetM }, allowance)) {
    return { ...measurement, reason: 'ambiguous' };
  }
  const { limitM, reason } = offsetM <= 5 ? { limitM: Math.min(5, policy.marker_snap_m) }
    : walkingLimit({ steps, segmentId, coordinates, total, along, course, trend, now, policy, wasMatched, raw });
  if (offsetM > limitM) return { ...measurement, reason: 'outside', limitM };
  return { ...measurement, matched: true, reason: reason ?? 'matched', limitM,
    geo: { lng: target[0], lat: target[1] } };
}

// Only draw a return link when a server-provided walking alternative already
// connects these points in the right direction. Never draw across an unmapped gap.
export function walkingReturnLine(marker, remaining, alternatives, floor) {
  if (!remaining?.length || !marker?.every(Number.isFinite) || !Array.isArray(alternatives)) return null;
  const radius = getNavigationPolicy().reroute_distance_m;
  const ahead = sliceLineByDistance(remaining, 0, radius);
  for (const route of alternatives) {
    const line = route.geo?.geometry;
    if (line?.type !== 'LineString' || (route.geo.properties?.floor ?? route.steps?.[0]?.floor) !== floor
      || route.steps?.some(step => step.type === 'stepChangeFloor')) continue;
    const start = projectPointOnRoute(marker, line.coordinates);
    if (!start || start.lateralDistanceM > 1 || ambiguousProjection(start, start, 1)) continue;
    for (const point of ahead) {
      const end = projectPointOnRoute(point, line.coordinates);
      if (!end || end.lateralDistanceM > .5 || end.alongDistanceM <= start.alongDistanceM
        || end.alongDistanceM - start.alongDistanceM > radius * 2 || ambiguousProjection(end, end, 1)) continue;
      return sliceLineByDistance(line.coordinates, start.alongDistanceM, end.alongDistanceM);
    }
  }
  return null;
}
