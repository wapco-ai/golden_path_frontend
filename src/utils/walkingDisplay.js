import { getNavigationOptions, getNavigationPolicy } from '../services/navigationPolicy.js';
import { isFresh } from './locationQuality.js';
import { bearingAtRouteM, isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from './routeSegments.js';
import { ambiguousProjection, headingDifference } from './walkingMotion.js';

function inOpenCourtyard(steps, segmentId, coordinates, total, along, course, now, policy) {
  if (!course || course.samples < getNavigationOptions().heading_recovery_samples
    || !isFresh(course.timestamp, now, policy.heading_max_age_ms)) return false;
  const inside = steps.some(s => s.segmentId === segmentId && Number.isFinite(s.courtyardUntilM)
    && along > s.routeM * total + 10 && along < s.courtyardUntilM * total - 10);
  if (!inside) return false;
  const path = sliceLineByDistance(coordinates, along - 10, along + 10);
  const bearing = bearingAtRouteM(coordinates, along / total);
  return Number.isFinite(bearing) && headingDifference(course.heading, bearing) <= Math.min(30, policy.heading_tolerance_deg)
    && path.every((p, i) => !i || headingDifference(bearingAtRouteM([path[i - 1], p], 0), bearing) <= 12);
}

// Display is downstream of tracking. It can neither pick a different branch
// nor feed a synthetic observation back into arrival, QR, DR or rerouting.
export function walkingDisplay({ raw, coordinates, routeM, steps = [], segmentId, course, now, detached = false }) {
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
  if (detached || offsetM >= policy.reroute_distance_m) return { ...measurement, reason: 'detached' };
  const allowance = Math.min(policy.gps_progress_accuracy_m, raw.accuracy ?? 3);
  if (ambiguousProjection(nearest, { alongDistanceM: along, lateralDistanceM: offsetM }, allowance)) {
    return { ...measurement, reason: 'ambiguous' };
  }
  const extended = policy.marker_snap_m > 5 && offsetM > 5
    && inOpenCourtyard(steps, segmentId, coordinates, total, along, course, now, policy);
  const limitM = Math.min(extended ? 10 : 5, policy.marker_snap_m);
  if (offsetM > limitM) return { ...measurement, reason: 'outside', limitM };
  return { ...measurement, matched: true, reason: extended ? 'courtyard' : 'matched', limitM,
    geo: { lng: target[0], lat: target[1] } };
}
