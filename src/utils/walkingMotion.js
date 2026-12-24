import { getNavigationOptions } from '../services/navigationPolicy.js';
import { isFresh } from './locationQuality.js';
import { projectPointOnRoute } from './rngNavigation.js';
import { getLineDistanceMeters, haversineMeters } from './routeSegments.js';

// Physical limits shared by the geometry solver and the progress tracker.
// Do not use the single-stride budget as the search radius for a connector.
export const MIN_FORWARD_M = .04;
export const STRIDE_MARGIN_M = .12;
export const localRecoveryRadius = policy => Math.min(policy.route_window_m, policy.marker_snap_m);

export function departureReady(samples, elapsed, minimumSamples) {
  const { reroute_samples, reroute_dwell_ms } = getNavigationOptions();
  return samples >= Math.max(minimumSamples, reroute_samples) && elapsed >= reroute_dwell_ms;
}

const delta = (a, b) => ((a - b + 540) % 360) - 180;
export const headingDifference = (a, b) => Math.abs(delta(a, b));

// Filter jitter across north (e.g. 344° and 15°) but never smooth away a
// genuine change of course. Samples must be independent, fresh steps.
export function nextCourse(last, heading, timestamp, now, policy) {
  const limit = getNavigationOptions().heading_stability_deg;
  if (last && timestamp > last.timestamp && isFresh(last.timestamp, now, policy.heading_max_age_ms)) {
    const change = delta(heading, last.heading);
    const filtered = (last.heading + change * .75 + 360) % 360;
    if (Math.abs(change) <= limit + 10 && headingDifference(filtered, last.heading) <= limit) {
      return { timestamp, heading: filtered, samples: last.samples + 1 };
    }
  }
  return { timestamp, heading, samples: 1 };
}

// Only the first outgoing leg of an imminent bend can override the bearing
// at the marker. Never match a later parallel leg just because it is close.
export function upcomingTurn(coordinates, along, bearing, point, heading, budget, policy) {
  const lookAhead = policy.marker_snap_m;
  const local = projectPointOnRoute([point.lng, point.lat], coordinates, {
    minAlong: along + .001, maxAlong: along + lookAhead + budget, clipToWindow: true
  });
  const exit = local?.candidates.find(p => headingDifference(p.heading, bearing) > policy.heading_tolerance_deg);
  if (!exit || exit.lateralDistanceM > lookAhead || headingDifference(heading, exit.heading) > Math.min(45, policy.heading_tolerance_deg)
    || headingDifference(bearing, exit.heading) >= 150) return null;
  const corner = getLineDistanceMeters(coordinates.slice(0, exit.segmentIndex + 1));
  if (corner < along - .001 || corner > along + lookAhead || exit.alongDistanceM <= corner + .05) return null;
  return { ...exit, totalDistanceM: local.totalDistanceM, routeM: exit.alongDistanceM / local.totalDistanceM };
}

// Compare genuine local minima, not an arbitrary vertex 15 m farther along
// the same straight street. A crossing or parallel return stays ambiguous.
export function ambiguousProjection(nearest, projection, allowance) {
  const candidates = nearest.candidates;
  return candidates.some((p, i) => Math.abs(p.alongDistanceM - projection.alongDistanceM) >= 15
    && p.lateralDistanceM <= projection.lateralDistanceM + allowance
    && p.lateralDistanceM <= (candidates[i - 1]?.lateralDistanceM ?? Infinity)
    && p.lateralDistanceM <= (candidates[i + 1]?.lateralDistanceM ?? Infinity));
}

// Use net movement over a few fresh observations. A lateral wobble can be
// larger than one stride, but must not be interpreted as a change of course.
export function gpsTrend(samples, fix, projection, policy) {
  const prior = samples.filter(p => isFresh(p.timestamp, fix.timestamp, policy.heading_max_age_ms));
  const size = Math.max(3, getNavigationOptions().gps_recovery_samples);
  const recent = [...prior, { ...fix, along: projection.alongDistanceM, offset: projection.lateralDistanceM }]
    .slice(-Math.max(5, size));
  const first = recent[0], last = recent.at(-1);
  const advance = last.along - first.along;
  const distance = haversineMeters([first.lng, first.lat], [last.lng, last.lat]);
  const moving = recent.length >= size && distance >= Math.max(2, fix.accuracy / 2)
    && distance <= (last.timestamp - first.timestamp) * .003 + Math.min(first.accuracy, fix.accuracy);
  const parallel = moving && Math.abs(advance) >= Math.max(2, distance * Math.cos(policy.heading_tolerance_deg * Math.PI / 180))
    && recent.every((p, i) => !i || (p.along - recent[i - 1].along) * Math.sign(advance) >= -.5)
    && Math.abs(last.offset - first.offset) <= Math.max(1, fix.accuracy);
  const heading = moving ? projectPointOnRoute([last.lng, last.lat],
    [[first.lng, first.lat], [last.lng, last.lat]])?.heading : null;
  return { recent, moving, parallel, heading, timestamp: last.timestamp };
}
