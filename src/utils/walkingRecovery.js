import { isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { ambiguousProjection } from './walkingMotion.js';
import { getPointFloor, normalizeFloor } from './floors.js';
import { legalWalkableConnection, legalRouteInterval, legalLiveDoorCrossing, ambiguousRejoin, hasLiveFloor, hasLeasedAccess } from './walkableDr.js';
import { haversineMeters, sliceLineByFraction } from './routeSegments.js';
import { isFresh } from './locationQuality.js';

// The current server leg is the graph reference. Never use a nearest point
// on another leg, an instruction chord or a raw observation as that reference.
export function walkingRoutePoint(route, step, floor, fraction) {
  if (!step || !Number.isInteger(floor) || route?.properties?.instructionOnly
    || normalizeFloor(step.floor ?? floor) !== floor || !Number.isFinite(fraction)
    || fraction < 0 || fraction > 1) return null;
  const segment = route?.properties?.multifloor
    ? route.properties.segments?.find(s => s.id === step.segmentId) : route;
  if (!segment || getPointFloor(segment, step.floor) !== floor) return null;
  if (step.type === 'stepChangeFloor') {
    const entry = {lng:segment.fromPoint?.[0],lat:segment.fromPoint?.[1]};
    return isNavigationGeo(entry) ? entry : null;
  }
  if ((segment !== route && segment.kind !== 'walk') || segment.geometry?.type !== 'LineString') return null;
  const line = segment.geometry.coordinates;
  if (!Array.isArray(line) || !line.every(p => isNavigationGeo({lng:p?.[0],lat:p?.[1]}))) return null;
  const [point] = sliceLineByFraction(line, fraction, fraction);
  return point ? {lng:point[0], lat:point[1]} : null;
}

function connectedToLeg(anchor, point, areas, floor) {
  return Boolean(anchor && isNavigationGeo(point) && normalizeFloor(point.floor ?? floor) === floor
    && hasLiveFloor(areas, floor) && !hasLeasedAccess(areas)
    && legalWalkableConnection(point, point, areas)
    && (legalWalkableConnection(anchor, point, areas)
      || legalLiveDoorCrossing(anchor, point, areas, Infinity)));
}

export function walkingMarker(frame, route, step, floor, areas, review) {
  if (frame.floor !== floor) return null;
  const anchor = walkingRoutePoint(route, step, floor, frame.routeM);
  if (!anchor || (areas && !legalWalkableConnection(anchor, anchor, areas))) return null;
  // The fallback belongs to the guide, never to the sensor or the POST.
  if (!review && connectedToLeg(anchor, frame.markerGeo, areas, floor)) return frame.markerGeo;
  return anchor;
}

export function validWalkingOrigin(point, anchor, floor, areas, episode, departureDoor, now) {
  if (!isFresh(point?.timestamp, now) || !Number.isFinite(point.accuracy) || point.accuracy < 0
    || episode?.requiresReview || (episode?.viaDoor && departureDoor?.areas !== areas)) return false;
  return connectedToLeg(anchor, point, areas, floor);
}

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

// Presence at an exact public destination is separate from route progress.
// A nearby substitute or private destination needs the existing access flow.
export function walkingDestinationPresence(fix, destination, route, floor, areas, policy, now, source) {
  if (!destination || !isNavigationGeo(fix) || !isFresh(fix.timestamp,now,policy.measurement_max_age_ms) || getPointFloor(fix) !== floor
    || !Number.isInteger(floor) || getPointFloor(destination) !== floor || destination.privateArea
    || (route?.properties?.nearbyDestination && source !== 'gps-nearby-finish') || !hasLiveFloor(areas,floor) || hasLeasedAccess(areas)) return false;
  const [lat,lng] = destination.coordinates ?? [];
  const endpoint = {lat,lng};
  if (!isNavigationGeo(endpoint) || !legalWalkableConnection(fix,endpoint,areas)) return false;
  const distance = haversineMeters([fix.lng,fix.lat],[lng,lat]);
  if (source === 'qr') {
    const code = destination.qrCode ?? destination.poiId;
    return fix.verified === true && (code == null || String(code) === fix.qrCode)
      && distance <= policy.arrival_radius_m;
  }
  if (source === 'dr') return fix.trusted === true && !fix.bridged && distance <= policy.arrival_radius_m;
  const accuracy = fix.accuracy;
  const approach = source === 'gps-approach';
  if (!Number.isFinite(accuracy) || accuracy < 0
    || (approach
      ? accuracy > Math.min(15,policy.gps_max_accuracy_m) || distance > 4 * policy.arrival_radius_m
      : accuracy > policy.gps_arrival_accuracy_m || distance + accuracy > policy.arrival_radius_m)) return false;
  const line = !route?.properties?.multifloor ? route?.geometry?.coordinates : null;
  const projection = line && projectPointOnRoute([fix.lng,fix.lat],line);
  if (approach && projection && ambiguousRejoin(projection,accuracy)) return false;
  // GPS cannot distinguish an overlapping route on another floor.
  return !route?.properties?.segments?.some(segment => getPointFloor(segment) !== floor
    && segment.kind === 'walk'
    && projectPointOnRoute([fix.lng,fix.lat],segment.geometry?.coordinates ?? [])?.lateralDistanceM <= accuracy);
}

export function trackDestinationPresence(previous, fix, policy) {
  if (previous && fix.timestamp <= previous.last.timestamp) return previous;
  const nearby = previous && fix.timestamp - previous.last.timestamp <= policy.measurement_max_age_ms
    && haversineMeters([fix.lng,fix.lat],[previous.first.lng,previous.first.lat])
      <= fix.accuracy + previous.first.accuracy;
  const samples = nearby ? previous.samples + 1 : 1;
  const first = nearby ? previous.first : fix;
  return {first,last:fix,samples,confirmed:samples >= policy.arrival_samples
    && fix.timestamp - first.timestamp >= policy.arrival_dwell_ms};
}

// A weak GPS cluster may prompt for confirmation only after a measured
// approach or independently corroborated walking at the destination.
export function trackNearbyDestination(previous, fix, destination, policy, walkingNear, dismissedAt) {
  if (previous && fix.timestamp <= previous.last.timestamp) return previous;
  const [lat,lng] = destination.coordinates;
  const distance = haversineMeters([fix.lng,fix.lat],[lng,lat]);
  const elapsed = previous ? (fix.timestamp - previous.last.timestamp) / 1000 : 0;
  const continuous = previous && elapsed <= 2.5
    && haversineMeters([fix.lng,fix.lat],[previous.last.lng,previous.last.lat]) <= 1 + 3 * elapsed;
  const radius = policy.arrival_radius_m;
  const approaching = distance <= (previous?.distance ?? distance) + 1;
  const approachSteps = continuous && approaching
    ? previous.approachSteps + (previous.distance - distance >= .5 ? 1 : 0) : 0;
  const firstDistance = continuous && approaching ? previous.firstDistance : distance;
  const approached = approachSteps >= 2 && firstDistance - distance >= radius / 2;
  // Only a confirmation: the centre can be outside the arrival radius
  // when its reported uncertainty covers the actual endpoint.
  const overlaps = distance <= Math.max(radius, Math.min(3 * radius,fix.accuracy));
  const priorCluster = continuous && previous.cluster;
  const cluster = overlaps && approaching && (priorCluster
    && haversineMeters([fix.lng,fix.lat],[priorCluster.first.lng,priorCluster.first.lat]) <= Math.min(2,radius)
    ? {first:priorCluster.first,samples:priorCluster.samples+1} : {first:fix,samples:1});
  // A change in reported accuracy alone must not re-arm a rejected prompt.
  const away = dismissedAt && distance > dismissedAt.distance + radius
    && haversineMeters([fix.lng,fix.lat],[dismissedAt.last.lng,dismissedAt.last.lat]) > radius;
  return {last:fix,distance,firstDistance,approachSteps,cluster,
    away:away ? (continuous ? previous.away : 0) + 1 : 0,
    confirmed:Boolean(cluster && (approached || walkingNear) && cluster.samples >= Math.max(4,policy.arrival_samples)
      && fix.timestamp - cluster.first.timestamp >= Math.max(3000,policy.arrival_dwell_ms))};
}

// A rejected DR prompt belongs to the observed location, which may already
// be beyond the arrival radius. A later directed stride must leave that
// location's vicinity before a separately verified return can re-arm it.
export function trackDismissedDrArrival(rejection, sample, radius, verifiedReturn) {
  if (sample.timestamp <= rejection.timestamp) return rejection;
  if (rejection.exited && verifiedReturn && sample.distance <= radius) return null;
  return {...rejection,timestamp:sample.timestamp,
    exited:rejection.exited || sample.distance > Math.max(radius + 1,rejection.distance + radius)};
}
