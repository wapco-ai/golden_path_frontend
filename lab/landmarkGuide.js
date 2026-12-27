import { projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { ambiguousProjection, STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';
import { certifiedRouteDoors, crossedDoor, hasLeasedAccess, hasLiveFloor, legalRouteInterval,
  legalWalkableConnection, matchesAccessGeometry } from '../src/utils/walkableDr.js';

const geo = ([lng,lat]) => ({lng,lat});

// The guide consumes the independent estimate. A hold never changes the EKF.
export function createLandmarkGuide(route, floor, policy) {
  const {coordinates, doorPassages} = route;
  let along = 0, passed = 0, marker = coordinates[0];
  let person = marker, observed = 0;
  const reading = state => ({state, marker, along, passed});

  function authorize(index, areas) {
    const gate = doorPassages[index];
    return certifiedRouteDoors(doorPassages,coordinates,gate.segmentId,floor,areas,route,index);
  }

  return (step, hybrid, areas) => {
    const previous = person;
    person = hybrid?.marker;
    if (!person) return null;
    if (!hasLiveFloor(areas,floor)) return reading('no-geometry');
    const target = projectPointOnRoute(person,coordinates);
    const budget = hybrid.strideM + STRIDE_MARGIN_M;
    if (!target || target.lateralDistanceM > policy.marker_snap_m ||
        ambiguousProjection(target,target,budget)) return reading('uncertain');

    // With delayed geometry the person can cross before the guide catches up.
    // Record only the ordered physical evidence, never a reusable credential.
    const liveStep = !step.bridged && !hasLeasedAccess(areas);
    const expected = doorPassages[observed];
    if (expected && liveStep && previous && haversineMeters(previous,person) <= budget &&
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
      if (!liveStep || passed >= observed || !crossedDoor(from,to,gate,areas)) return reading('blocked');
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
