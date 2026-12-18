import { isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { ambiguousProjection } from './walkingMotion.js';
import { haversineMeters } from './routeSegments.js';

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

// Match a late response to the most recent validated observation. Never use a
// later floor, a shortcut through a door, or an adjacent return leg as a start.
export function rerouteProgress(requested, latest, coordinates, steps, policy) {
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
  const displacement = haversineMeters([requested.lng, requested.lat], [latest.lng, latest.lat]);
  if (displacement < .5) return 0;
  const projected = projectPointOnRoute([latest.lng, latest.lat], coordinates);
  if (!projected) return null;
  const elapsed = Math.max(0, latest.timestamp - requested.timestamp) / 1000;
  const tolerance = Math.min(policy.reroute_distance_m,
    Math.max(policy.route_window_m, Math.min(latest.accuracy, policy.gps_progress_accuracy_m)));
  if ((projected.alongDistanceM < .5 && projected.lateralDistanceM > latest.accuracy)
    || projected.lateralDistanceM > tolerance
    || projected.alongDistanceM > policy.route_window_m + elapsed * 3
    || ambiguousProjection(projected, projected, tolerance)) return null;
  if (steps.some(step => step.segmentId === steps[0]?.segmentId
    && ['stepPassDoor', 'stepChangeFloor', 'stepUseStairs'].includes(step.type)
    && (!Number.isFinite(step.routeM) || step.routeM <= projected.routeM))) return null;
  return projected.routeM;
}
