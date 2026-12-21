import { getNavigationPolicy } from '../services/navigationPolicy.js';
import { isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from './routeSegments.js';
import { ambiguousProjection } from './walkingMotion.js';

// Display is downstream of tracking. It can neither pick a different branch
// nor feed a synthetic observation back into arrival, QR, DR or rerouting.
export function walkingDisplay({ raw, coordinates, routeM, detached = false, canProject, previousGps }) {
  if (!isNavigationGeo(raw) || !Number.isFinite(routeM)) return null;
  const point = [raw.lng, raw.lat];
  const nearest = projectPointOnRoute(point, coordinates);
  if (!nearest) return null;
  const policy = getNavigationPolicy();
  const total = nearest.totalDistanceM;
  const along = routeM * total;
  const [target] = sliceLineByDistance(coordinates, along, along);
  if (!target) return null;
  // A delayed instruction can be far behind a walker still on the line.
  const offsetM = nearest.lateralDistanceM;
  const guideGapM = haversineMeters(point, target);
  const measurement = { geo: { lat: raw.lat, lng: raw.lng }, matched: false, offsetM, routeM };
  if (detached || offsetM > policy.reroute_distance_m) return { ...measurement, reason: 'detached' };
  const allowance = raw.accuracy ?? 3;
  if (ambiguousProjection(nearest, nearest, allowance)) {
    return { ...measurement, reason: 'ambiguous' };
  }
  const limitM = policy.marker_snap_m;
  // A single sideways wobble overlapping the radius should not pull the
  // marker off the line. The next outside sample releases it normally.
  const fringe = offsetM > limitM && previousGps?.offset <= limitM && offsetM - raw.accuracy <= limitM
    && Math.abs(nearest.alongDistanceM - previousGps.along) < policy.step_length_m;
  if (offsetM > limitM && !fringe) return { ...measurement, reason: 'outside', limitM };
  if ((!fringe && guideGapM > limitM) || Math.abs(nearest.alongDistanceM - along) > policy.route_window_m) {
    if (nearest.alongDistanceM <= along || !canProject?.(nearest)) {
      return { ...measurement, reason: 'geometry', limitM };
    }
    return { ...measurement, matched: true, reason: 'matched', limitM,
      geo: nearest.geo, markerRouteM: nearest.routeM };
  }
  return { ...measurement, matched: true, reason: 'matched', limitM,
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
