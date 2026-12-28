import { projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { OPTION_DEFAULTS } from '../src/services/navigationOptions.js';
import { ambiguousProjection, headingDifference, localRecoveryRadius, MIN_FORWARD_M,
  STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';
import { ambiguousRejoin, certifiedRouteDoors, crossedDoor, describeWalkableSnapshot, hasLeasedAccess, hasLiveFloor, legalRouteInterval,
  legalWalkableConnection, liveCrossingGrant, matchesAccessGeometry, withDoorGrants } from '../src/utils/walkableDr.js';

const geo = ([lng,lat]) => ({lng,lat});

// The guide consumes the independent estimate. A hold never changes the EKF.
export function createLandmarkGuide(route, floor, policy, options = OPTION_DEFAULTS, initial = {}) {
  const {coordinates, doorPassages} = route;
  let {along = 0, passed = 0, marker = coordinates[0]} = initial;
  let person = initial.person ?? marker, observed = passed;
  const reading = state => ({state, marker, along, passed});

  let detour = false, requested = false, outside = null;

  // Detect persistent departure from the whole route using the independent
  // position, even when a wall stops the guide. Never infer a door from it.
  function departure(step, hybrid, target, reliable) {
    if (requested || !reliable || hybrid.spreadM >= policy.warning_uncertainty_m ||
        target.lateralDistanceM - hybrid.spreadM <= policy.reroute_distance_m) {
      outside = null;
      return false;
    }
    if (!outside || step.timestamp - outside.last > policy.heading_max_age_ms) {
      outside = {since:step.timestamp, samples:0};
    }
    outside.last = step.timestamp;
    outside.samples++;
    requested = outside.samples >= options.reroute_samples &&
      step.timestamp - outside.since >= options.reroute_dwell_ms;
    return requested;
  }

  function followDetour(step, hybrid, target, budget, areas, crossing, reliable) {
    const from = geo(marker);
    const gap = haversineMeters(marker,person);
    const [point] = gap > budget ? sliceLineByDistance([marker,person],budget,budget) : [person];
    const gate = doorPassages[passed];
    const last = doorPassages[passed-1];
    const onLeg = (!last || target.routeM > last.routeM) && (!gate || target.routeM < gate.routeM);
    const foot = [target.geo.lng,target.geo.lat];
    const aligned = headingDifference(step.heading + hybrid.headingCorrectionDeg,target.heading)
      <= policy.heading_tolerance_deg;
    if (!step.bridged && onLeg && aligned && target.lateralDistanceM <= localRecoveryRadius(policy) &&
        haversineMeters(marker,foot) <= budget && !ambiguousRejoin(target,policy.route_window_m) &&
        legalWalkableConnection(from,target.geo,areas) &&
        legalWalkableConnection(geo(person),target.geo,areas)) {
      marker = foot;
      along = target.alongDistanceM;
      outside = null;
      requested = false;
      detour = false;
      return reading('rejoined');
    }

    // Both the person and the delayed marker must use the same live access.
    // It does not advance the ordered doors of the original route.
    if (crossing && gap <= budget && liveCrossingGrant(from,geo(point),areas,budget) === crossing) {
      marker = point;
      outside = null;
      return {...reading('alternate-door'), doorId:crossing.doorId, accessId:crossing.accessId};
    }
    const movable = legalWalkableConnection(from,geo(point),areas);
    if (movable) marker = point;
    if (departure(step,hybrid,target,reliable)) {
      return {...reading('reroute'), origin:person, spreadM:hybrid.spreadM, review:!movable || gap > budget};
    }
    return reading(movable ? 'off-route' : 'blocked');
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

  return (step, hybrid, areas) => {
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
    const measured = directed && previous && haversineMeters(previous,person) <= budget;
    const continuous = measured && legalWalkableConnection(geo(previous),geo(person),areas);
    const crossing = measured && !continuous &&
      liveCrossingGrant(geo(previous),geo(person),areas,budget);
    const alternate = crossing && !doorPassages.some(gate =>
      gate.accessId === crossing.accessId || gate.doorId === crossing.doorId) ? crossing : null;
    const lateral = target.lateralDistanceM > MIN_FORWARD_M && target.alongDistanceM <= along &&
      headingDifference(step.heading + hybrid.headingCorrectionDeg,target.heading) > policy.heading_tolerance_deg;
    if (detour || alternate || lateral || target.lateralDistanceM > localRecoveryRadius(policy)) {
      detour = true;
      return followDetour(step,hybrid,target,budget,areas,alternate,continuous && !hasLeasedAccess(areas));
    }
    if (ambiguousProjection(target,target,budget)) return reading('uncertain');

    // With delayed geometry the person can cross before the guide catches up.
    // Record only the ordered physical evidence, never a reusable credential.
    const expected = doorPassages[observed];
    if (expected && measured &&
        matchesAccessGeometry(geo(previous),geo(person),expected,areas) &&
        authorize(observed,areas).length === 1) {
      observed++;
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
      if (!directed || passed >= observed || !crossedDoor(from,to,gate,areas)) return reading('blocked');
      const doors = authorize(passed,areas);
      if (doors.length !== 1 || !legalRouteInterval(coordinates,along,next,areas,doors,true)) {
        return reading('blocked');
      }
      passed++;
    }
    marker = point;
    along = next;
    return reading('tracked');
  };
}
