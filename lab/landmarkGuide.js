import { bearingAtRouteM, projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { OPTION_DEFAULTS } from '../src/services/navigationOptions.js';
import { ambiguousProjection, headingDifference, localRecoveryRadius, MIN_FORWARD_M,
  STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';
import { ambiguousRejoin, certifiedRouteDoors, crossedDoor, describeWalkableSnapshot, hasLeasedAccess, hasLiveFloor, legalRouteInterval,
  legalWalkableConnection, liveCrossingGrant, matchesAccessGeometry, matchesAccessLandmark, withDoorGrants } from '../src/utils/walkableDr.js';

const geo = ([lng,lat]) => ({lng,lat});

function toward(from,to,distance,budget) {
  if (distance <= budget) return to;
  const [point] = sliceLineByDistance([from,to],budget,budget);
  // Linear interpolation in degrees can slightly exceed the metric budget.
  const actual = haversineMeters(from,point);
  if (actual <= budget) return point;
  const limit = budget*budget/actual;
  return sliceLineByDistance([from,point],limit,limit)[0];
}

// The measured positions must actually reach both rooms. A split stride
// only localizes the crossing. It cannot replace either observation.
function verifiesMissedCrossing(run, gate, marker) {
  const {split,origin,destination,areas} = run;
  return split && destination && haversineMeters(marker,split.from) <= run.budget &&
    haversineMeters(origin,split.from) <= run.spread &&
    haversineMeters(split.from,split.to) <= run.budget &&
    legalWalkableConnection(geo(origin),geo(split.from),areas) &&
    legalWalkableConnection(geo(marker),geo(split.from),areas) &&
    matchesAccessGeometry(geo(split.from),geo(split.to),gate,areas) &&
    legalWalkableConnection(geo(split.to),geo(destination),areas);
}

// The guide consumes the independent estimate. A hold never changes the EKF.
export function createLandmarkGuide(route, floor, policy, options = OPTION_DEFAULTS, initial = {}) {
  const {coordinates, doorPassages} = route;
  let {along = 0, passed = 0, marker = coordinates[0]} = initial;
  let person = initial.person ?? marker, observed = passed;
  const reading = state => ({state, marker, along, passed});

  let detour = false, requestedAt = null, outside = null, missed = null, edge = null;

  // Detect persistent departure from the whole route using the independent
  // position, even when a wall stops the guide. Never infer a door from it.
  function departure(step, hybrid, target, reliable, pending) {
    if (!reliable || hybrid.spreadM >= policy.warning_uncertainty_m ||
        target.lateralDistanceM - hybrid.spreadM <= policy.reroute_distance_m) {
      outside = null;
      return false;
    }
    if (!outside || step.timestamp - outside.last > policy.heading_max_age_ms) {
      outside = {since:step.timestamp, samples:0};
    }
    outside.last = step.timestamp;
    outside.samples++;
    // Older tapes and the shadow worker have no HTTP ownership feedback.
    // Only an explicitly idle owner can retry a failed or cancelled request.
    if (pending || (requestedAt !== null && (pending !== false ||
        step.timestamp - requestedAt < options.reroute_cooldown_ms)) ||
        outside.samples < options.reroute_samples ||
        step.timestamp - outside.since < options.reroute_dwell_ms) return false;
    requestedAt = step.timestamp;
    outside = null;
    return true;
  }

  function followDetour(step, hybrid, target, budget, areas, {alternate, measured, previous, continuous, pending}) {
    const from = geo(marker);
    const gap = haversineMeters(marker,person);
    const gate = doorPassages[passed];
    const last = doorPassages[passed-1];
    const onLeg = (!last || target.routeM > last.routeM) && (!gate || target.routeM < gate.routeM);
    const foot = [target.geo.lng,target.geo.lat];
    const aligned = headingDifference(step.heading + hybrid.headingCorrectionDeg,target.heading)
      <= policy.heading_tolerance_deg;
    const distance = haversineMeters(marker,foot);
    if (measured && aligned && target.lateralDistanceM <= localRecoveryRadius(policy) &&
        !ambiguousRejoin(target,policy.route_window_m)) {
      const connected = legalWalkableConnection(geo(person),target.geo,areas);
      const visible = onLeg && legalWalkableConnection(from,target.geo,areas);
      // A returning stride can cross the next planned access before either
      // position has rejoined. Check both motions and the actual route edge.
      if (gate && connected && distance <= budget && target.routeM >= gate.routeM &&
          (!doorPassages[passed+1] || target.routeM < doorPassages[passed+1].routeM) &&
          matchesAccessGeometry(geo(previous),geo(person),gate,areas) &&
          matchesAccessGeometry(from,target.geo,gate,areas)) {
        const start = projectPointOnRoute(marker,coordinates);
        const doors = authorize(passed,areas);
        if (start.routeM < gate.routeM && (!last || start.routeM > last.routeM) &&
            !ambiguousRejoin(start,policy.route_window_m) && legalWalkableConnection(from,start.geo,areas) &&
            doors.length === 1 && legalRouteInterval(coordinates,start.alongDistanceM,target.alongDistanceM,areas,doors,true)) {
          passed++;
          observed = passed;
          return rejoin(foot,target);
        }
      }
      if (visible && connected && distance <= budget) return rejoin(foot,target);
      // When the independent estimate falls outside the polygons, approach
      // only a visible point in the marker's own leg. Do not confirm progress
      // until the estimate also has a legal connection to the line.
      if (visible && distance <= localRecoveryRadius(policy) && (connected ||
          (!legalWalkableConnection(geo(person),geo(person),areas) &&
            target.lateralDistanceM < projectPointOnRoute(previous,coordinates).lateralDistanceM))) {
        marker = toward(marker,foot,distance,budget);
        outside = null;
        return reading('off-route');
      }
    }

    // Both the person and the delayed marker must use the same live access.
    // It does not advance the ordered doors of the original route.
    const point = toward(marker,person,gap,budget);
    if (alternate && gap <= budget && liveCrossingGrant(from,geo(point),areas,budget) === alternate) {
      marker = point;
      outside = null;
      return {...reading('alternate-door'), doorId:alternate.doorId, accessId:alternate.accessId};
    }
    const movable = legalWalkableConnection(from,geo(point),areas);
    if (movable) marker = point;
    const reliable = continuous && !hasLeasedAccess(areas) &&
      (requestedAt === null || legalWalkableConnection(geo(marker),geo(person),areas));
    if (departure(step,hybrid,target,reliable,pending)) {
      return {...reading('reroute'), origin:person, spreadM:hybrid.spreadM, review:!movable || gap > budget};
    }
    return reading(movable ? 'off-route' : 'blocked');
  }

  function rejoin(foot,target) {
    marker = foot;
    along = target.alongDistanceM;
    outside = null;
    requestedAt = null;
    detour = false;
    return reading('rejoined');
  }

  // Lease snapshots supplied by the access service already have a bounded
  // lifetime. Only explicit offline grants are usable within that snapshot.
  let lease, offlineAreas;
  function doorGeometry(areas) {
    if (!hasLeasedAccess(areas)) return areas;
    if (lease !== areas) {
      const grants = describeWalkableSnapshot(areas).doors.filter(g => g.offline === true);
      offlineAreas = withDoorGrants(areas,floor,grants,true);
      lease = areas;
    }
    return offlineAreas;
  }

  function authorize(index, areas) {
    const gate = doorPassages[index];
    return certifiedRouteDoors(doorPassages,coordinates,gate.segmentId,floor,areas,route,index);
  }

  return (step, hybrid, areas, pending) => {
    const priorEdge = edge;
    edge = null;
    const prior = missed;
    missed = null;
    const previous = person;
    person = hybrid?.marker;
    if (!person || !hasLiveFloor(areas,floor)) {
      outside = null;
      return person ? reading('no-geometry') : null;
    }
    const target = projectPointOnRoute(person,coordinates);
    const budget = hybrid.strideM + STRIDE_MARGIN_M;
    if (!target) return reading('uncertain');
    areas = doorGeometry(areas);
    const directed = !step.bridged;
    const displacement = previous && haversineMeters(previous,person);
    const measured = directed && displacement > 0 && displacement <= budget;
    const continuous = measured && legalWalkableConnection(geo(previous),geo(person),areas);
    const crossing = measured && !continuous &&
      liveCrossingGrant(geo(previous),geo(person),areas,budget);
    const alternate = crossing && !doorPassages.some(gate =>
      gate.accessId === crossing.accessId || gate.doorId === crossing.doorId) ? crossing : null;
    const lateral = target.lateralDistanceM > MIN_FORWARD_M && target.alongDistanceM <= along &&
      headingDifference(step.heading + hybrid.headingCorrectionDeg,target.heading) > policy.heading_tolerance_deg;
    if (detour || alternate || lateral || target.lateralDistanceM > localRecoveryRadius(policy)) {
      detour = true;
      return followDetour(step,hybrid,target,budget,areas,{alternate,measured,previous,continuous,pending});
    }
    if (ambiguousProjection(target,target,budget)) return reading('uncertain');

    // With delayed geometry the person can cross before the guide catches up.
    // Record only the ordered physical evidence, never a reusable credential.
    const expected = doorPassages[observed];
    if (expected && measured) {
      const start = geo(previous), end = geo(person);
      const extending = priorEdge?.areas === areas && priorEdge.gate === expected &&
        continuous && step.timestamp > priorEdge.at && step.timestamp-priorEdge.at <= policy.heading_max_age_ms;
      if (matchesAccessLandmark(start,end,expected,areas) && authorize(observed,areas).length === 1) {
        observed++;
      } else if ((extending || matchesAccessGeometry(start,end,expected,areas)) &&
          authorize(observed,areas).length === 1) {
        // An edge crossing is not a point landmark. On a straight leg,
        // require consecutive forward strides in the destination room.
        // A turn across the opening still needs the EKF split below.
        const run = extending ? priorEdge : {
          areas, gate:expected, samples:0, along,
          bearing:bearingAtRouteM(coordinates,expected.routeM-hybrid.strideM/target.totalDistanceM)
        };
        if (target.alongDistanceM > run.along + MIN_FORWARD_M &&
            headingDifference(run.bearing,target.heading) <= options.heading_stability_deg &&
            headingDifference(run.bearing,step.heading+hybrid.headingCorrectionDeg) <= options.heading_stability_deg) {
          run.at = step.timestamp;
          run.along = target.alongDistanceM;
          if (++run.samples >= options.heading_recovery_samples) observed++;
          else edge = run;
        }
      }
    }

    const next = Math.min(target.alongDistanceM,along+budget);
    if (next <= along) return reading('hold');
    const [point] = sliceLineByDistance(coordinates,next,next);
    const from = geo(marker), to = geo(point);
    const gate = doorPassages[passed];
    const reachesDoor = gate && next >= gate.routeM * target.totalDistanceM;
    // Either a direct stride in one area or a walkable bend is sufficient.
    // At a door recheck the grant and the guide's own directional crossing.
    if (reachesDoor || (!legalWalkableConnection(from,to,areas) &&
        !legalRouteInterval(coordinates,along,next,areas))) {
      if (!directed || !gate || !crossedDoor(from,to,gate,areas)) return reading('blocked');
      const doors = authorize(passed,areas);
      if (doors.length !== 1 || !legalRouteInterval(coordinates,along,next,areas,doors,true)) {
        return reading('blocked');
      }
      if (passed >= observed) {
        if (!measured || hasLeasedAccess(areas)) return reading('blocked');
        // Keep only consecutive, individually authorized strides on this
        // same snapshot. A new grant cannot repair an earlier denial.
        const run = prior?.areas === areas && step.timestamp > prior.last && step.timestamp - prior.last <= policy.heading_max_age_ms
          ? prior : {areas,first:step.timestamp,origin:previous,budget,spread:hybrid.spreadM,distance:0};
        run.last = step.timestamp;
        run.distance += hybrid.strideM;
        if (run.distance > policy.route_window_m) return reading('blocked');
        if (hybrid.split?.timestamp === run.first) run.split = hybrid.split;
        if (crossedDoor(geo(run.origin),geo(person),gate,areas)) run.destination = person;
        if (!verifiesMissedCrossing(run,gate,marker)) {
          missed = run;
          return reading('blocked');
        }
        observed++;
      }
      passed++;
    }
    marker = point;
    along = next;
    return reading('tracked');
  };
}
