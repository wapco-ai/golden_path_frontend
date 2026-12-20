import { isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { ambiguousProjection } from './walkingMotion.js';
import { getPointFloor, normalizeFloor } from './floors.js';
import { legalWalkableConnection, legalRouteInterval } from './walkableDr.js';
import { haversineMeters } from './routeSegments.js';
import { isFresh } from './locationQuality.js';

// Preserve independent GPS/DR quality gates. Treat a source switch at the
// same departure as one request until a confirmed return or cooldown.
export function sameWalkingDeparture(last, sample, floor, radius, cooldown) {
  if (!last || !sample || floor !== last.floor
    || sample.timestamp - last.timestamp >= cooldown) return false;
  return haversineMeters([sample.lng, sample.lat], [last.lng, last.lat]) <= radius;
}

// With GPS enabled, the sensor service already accumulates drift (including
// calibrated stride). In step-only mode it reports the reference accuracy.
export function stepUncertainty(accuracy, distance, policy) {
  if (!Number.isFinite(accuracy) || accuracy < 0 || !Number.isFinite(distance) || distance < 0) return null;
  return policy.gps_enabled ? accuracy : accuracy + distance * policy.drift_per_meter;
}

export function isCurrentDeparture(tracker, episode, estimated) {
  return episode != null && (estimated ? tracker.drDeparture === episode
    : tracker.walkDeparture?.since === episode);
}

export function walkingSourcesExpired(trusted, gpsTimestamp, drTimestamp, now, maxAge) {
  return Number.isFinite(trusted?.timestamp) && !isFresh(trusted.timestamp, now, maxAge)
    && !isFresh(gpsTimestamp, now, maxAge) && !isFresh(drTimestamp, now, maxAge);
}

// A single intermittent fix must not re-arm an acknowledged warning.
export function reviewRecovery(previous, timestamp, maxAge) {
  if (!Number.isFinite(timestamp)) return null;
  if (previous && timestamp <= previous.timestamp) return previous;
  const samples = previous && timestamp - previous.timestamp <= maxAge ? previous.samples + 1 : 1;
  return { timestamp, samples };
}

// A replacement must end at the selected destination. A nearby private-area
// endpoint remains supported when the server explicitly identifies it.
export function matchesWalkingDestination(geo, steps, destination, policy) {
  if (!geo || !steps?.length || !destination) return false;
  const last = steps.at(-1);
  const floor = getPointFloor(destination);
  if (floor === null || getPointFloor(last, geo.properties?.floor) !== floor) return false;
  const nearby = geo.properties?.nearbyDestination;
  if (nearby && !destination.privateArea) return false;
  if (destination.privateArea && (nearby || !Array.isArray(destination.coordinates))) {
    const reportedId = nearby?.areaId ?? geo.properties?.destination?.areaId;
    return reportedId == null || String(reportedId) === String(destination.areaId);
  }
  const expected = destination.coordinates;
  const lines = geo.geometry?.coordinates;
  const end = geo.geometry?.type === 'MultiLineString' ? lines?.at(-1)?.at(-1) : lines?.at(-1);
  if (!Array.isArray(expected) || !isNavigationGeo({ lat: expected[0], lng: expected[1] })
    || !Array.isArray(end) || !isNavigationGeo({ lat: end[1], lng: end[0] })) return false;
  const reported = geo.properties?.destination;
  const accessId = destination.door?.accessId;
  const areaId = destination.door?.selectedAreaId ?? destination.areaId;
  if (accessId != null && reported?.accessId != null && accessId !== reported.accessId) return false;
  if (accessId != null && reported?.areaId != null && areaId !== reported.areaId) return false;
  const tolerance = Math.min(policy.reroute_distance_m, Math.max(policy.route_window_m, policy.gps_progress_accuracy_m));
  return Number.isFinite(tolerance) && haversineMeters(end, [expected[1], expected[0]]) <= tolerance;
}

// Match a late response to the most recent validated observation. Never use a
// later floor, a shortcut through a door, or an adjacent return leg as a start.
export function rerouteProgress(requested, latest, coordinates, steps, policy, context) {
  // A stationary user does not imply the server resolved the requested origin.
  // Refuse a route whose first point is outside the origin tolerance.
  const start = coordinates?.[0];
  const toleranceAtOrigin = Math.min(policy.reroute_distance_m,
    Math.max(policy.route_window_m, Math.min(requested.accuracy, policy.gps_progress_accuracy_m)));
  if (!Array.isArray(start) || !isNavigationGeo({lng: start[0], lat: start[1]})
    || !isNavigationGeo(requested) || !isNavigationGeo(latest)
    || !Number.isFinite(requested.accuracy) || requested.accuracy < 0
    || !Number.isFinite(toleranceAtOrigin)
    || haversineMeters([requested.lng, requested.lat], start) > toleranceAtOrigin) return null;
  if (context) {
    const floor = normalizeFloor(context.floor);
    const routeFloor = normalizeFloor(context.routeFloor);
    const destinationFloor = normalizeFloor(context.destinationFloor);
    if (floor === null || routeFloor !== floor || destinationFloor === null
      || normalizeFloor(context.routeDestinationFloor) !== destinationFloor
      || getPointFloor(steps[0], routeFloor) !== floor
      || getPointFloor(steps.at(-1), context.routeDestinationFloor) !== destinationFloor
      || getPointFloor(requested, floor) !== floor || getPointFloor(latest, floor) !== floor) return null;
    const origin = {lng: start[0], lat: start[1]};
    if (Array.isArray(context.areas) ? !legalWalkableConnection(requested, origin, context.areas)
      : haversineMeters([requested.lng, requested.lat], start) > .05) return null;
    if (Array.isArray(context.areas) && !legalWalkableConnection(requested, latest, context.areas)) return null;
  }
  const displacement = haversineMeters([requested.lng, requested.lat], [latest.lng, latest.lat]);
  if (displacement < .5) {
    const origin = {lng: start[0], lat: start[1]};
    if (context && (Array.isArray(context.areas)
      ? !legalWalkableConnection(latest, origin, context.areas)
      : haversineMeters([latest.lng, latest.lat], start) > .05)) return null;
    return 0;
  }
  const projected = projectPointOnRoute([latest.lng, latest.lat], coordinates);
  if (!projected) return null;
  const elapsed = Math.max(0, latest.timestamp - requested.timestamp) / 1000;
  const tolerance = Math.min(policy.reroute_distance_m,
    Math.max(policy.route_window_m, Math.min(latest.accuracy, policy.gps_progress_accuracy_m)));
  if ((projected.alongDistanceM < .5 && projected.lateralDistanceM > latest.accuracy)
    || projected.lateralDistanceM > tolerance
    || projected.alongDistanceM > policy.route_window_m + elapsed * 3
    || ambiguousProjection(projected, projected, tolerance)) return null;
  const boundaries = Array.isArray(context?.doorPassages)
    ? [...context.doorPassages, ...steps.filter(step => step.type !== 'stepPassDoor')] : steps;
  if (boundaries.some(step => step.segmentId === steps[0]?.segmentId
    && ['stepPassDoor', 'stepChangeFloor', 'stepUseStairs'].includes(step.type)
    && (!Number.isFinite(step.routeM) || step.routeM <= projected.routeM))) return null;
  if (context && (Array.isArray(context.areas)
    ? !legalWalkableConnection(latest, projected.geo, context.areas)
      || !legalRouteInterval(coordinates, 0, projected.alongDistanceM, context.areas)
    : projected.lateralDistanceM > .05 || projected.alongDistanceM > .5)) return null;
  return projected.routeM;
}
