import { getNavigationOptions, getNavigationPolicy } from '../src/services/navigationPolicy.js';
import { normalizeFloor } from '../src/utils/floors.js';
import { isFresh } from '../src/utils/locationQuality.js';
import { bearingAtRouteM, getNavigationProgress, projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { getLineDistanceMeters, haversineMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { hasLeasedAccess, hasLiveFloor, legalWalkableConnection } from '../src/utils/walkableDr.js';
import { createLandmarkGuide } from './landmarkGuide.js';
import { createLandmarkPdr } from './landmarkPdr.js';
import { createStepReader, walkingRoute } from './pdrInput.js';

const geo = ([lng,lat]) => ({lng,lat});

// Synchronous lab adapter. The application owns the HTTP request, cancellation,
// stale response checks and installing a replacement route.
export function createEkfNavigation(report) {
  let session;

  function start(tracker,input) {
    const {floor,coordinates,steps,routeSteps,doorPassages,gpsWalk} = input;
    let route;
    try { route = walkingRoute({coordinates,steps,routeSteps,doorPassages},floor); }
    catch { return null; } // Unsupported trips stay with the regular tracker.
    if (tracker.context !== null) tracker.reset(null,input.measurement?.distanceSinceAnchor ?? 0);
    tracker.context = input.context;
    tracker.observationFloor = floor;
    tracker.resumeDoors(route.doorPassages,input.context,true,route.doorPassages[0]?.segmentId,floor);
    const policy = getNavigationPolicy();
    const total = getLineDistanceMeters(coordinates);
    const along = (tracker.initialRouteM ?? 0)*total;
    const startGeo = tracker.snappedGeo;
    const marker = startGeo ? [startGeo.lng,startGeo.lat] : sliceLineByDistance(coordinates,along,along)[0];
    const passed = tracker.passedDoors;
    const read = createStepReader(policy,{
      distance:gpsWalk ? tracker.walkDistance : tracker.distance, timestamp:tracker.walkStepAt
    });
    const anchor = tracker.drGeometryPosition;
    const person = anchor ? [anchor.lng,anchor.lat] : marker;
    const estimate = createLandmarkPdr(route,policy,undefined,person);
    const guide = createLandmarkGuide(route,floor,policy,getNavigationOptions(),{along,passed,marker,person});
    tracker.routeDoors = route.doorPassages;
    tracker.pendingDoor = route.doorPassages[passed];
    tracker.along = along;
    tracker.routeM = along/total;
    tracker.snappedGeo = geo(marker);
    return {tracker,read,estimate,guide,policy,total};
  }

  return (tracker,input,frame) => {
    const {coordinates,steps,currentStep,floor,now,walkableAreas:areas} = input;
    const active = steps?.[currentStep];
    if (!['walk','walking'].includes(input.mode) || !active || !Number.isInteger(floor)) return null;
    const {measurement,gpsWalk} = input;
    if ([active,active.routeStep,measurement,gpsWalk?.fix,gpsWalk?.dr,gpsWalk?.anchor,gpsWalk?.trustedAnchor]
        .some(p=>normalizeFloor(p?.floor) !== null && normalizeFloor(p.floor) !== floor)) {
      tracker.drDeparture = null;
      tracker.estimatedNear = false;
      return {nextStep:currentStep,arrived:false};
    }
    if (session?.tracker !== tracker || tracker.context !== input.context || tracker.observationFloor !== floor) {
      session = start(tracker,input);
      if (!session) return null;
    }
    const {read,estimate,guide,policy,total} = session;
    const step = read(input,frame);
    const live = hasLiveFloor(areas,floor) && !hasLeasedAccess(areas);
    if (!live || (tracker.drDeparture && !isFresh(tracker.drDeparture.latest.timestamp,now))) {
      tracker.drDeparture = null;
    }
    const hold = {nextStep:currentStep,arrived:false};
    if (!step) return {...hold,askArrival:live && tracker.estimatedNear && !tracker.nearDismissed};
    const hybrid = estimate(step);
    const result = guide(step,hybrid,areas,input.reroutePending);
    if (report) {
      report.submitted++;
      report.rows.push(result ? {frame,hybrid,guide:result} : {frame,skipped:true});
    }
    tracker.estimatedNear = false;
    tracker.reviewDeparture = false;
    if (!result) {
      tracker.drDeparture = null;
      tracker.walkIssue = 'waiting';
      return hold;
    }

    const {along,marker,passed,state} = result;
    const matched = ['tracked','rejoined','hold'].includes(state);
    const position = geo(marker);
    const routeM = along/total;
    const heading = (step.heading + hybrid.headingCorrectionDeg + 360) % 360;
    tracker.along = along;
    tracker.routeM = tracker.confirmedRouteM = routeM;
    tracker.snappedGeo = position;
    tracker.drGeometryPosition = geo(hybrid.marker);
    tracker.walkDrAt = tracker.walkStepAt = step.timestamp;
    if (gpsWalk) tracker.walkDistance = gpsWalk.distance;
    else tracker.distance = measurement.distanceSinceAnchor;
    tracker.walkEstimated = true;
    tracker.passedDoors = passed;
    tracker.pendingDoor = tracker.routeDoors[passed];
    tracker.walkIssue = ['no-geometry','blocked','uncertain'].includes(state) ? 'waiting' : null;
    tracker.display = {geo:position,routeM,markerRouteM:routeM,matched,
      reason:matched?'matched':'outside',course:heading,
      heading:matched?bearingAtRouteM(coordinates,routeM):heading};

    const person = tracker.drGeometryPosition;
    const nearest = projectPointOnRoute(hybrid.marker,coordinates);
    tracker.routeDistance = nearest.lateralDistanceM;
    if (matched || !live || step.bridged || hybrid.spreadM >= policy.warning_uncertainty_m ||
        nearest.lateralDistanceM - hybrid.spreadM <= policy.reroute_distance_m ||
        !legalWalkableConnection(person,person,areas)) {
      tracker.drDeparture = null;
    } else if (state === 'reroute' || tracker.drDeparture) {
      const latest = {...person,timestamp:step.timestamp,accuracy:hybrid.spreadM};
      tracker.drDeparture ??= {since:step.timestamp};
      // A server route from the independent estimate cannot prove a crossing
      // between the authorized marker and the estimated pedestrian.
      tracker.drDeparture.requiresReview = !legalWalkableConnection(position,person,areas);
      tracker.reviewDeparture = tracker.drDeparture.requiresReview;
      tracker.drDeparture.latest = latest;
      tracker.drDeparture.nearest = nearest.geo;
      if (state === 'reroute') return {...hold,drReroute:latest};
    }
    if (!matched) return hold;

    const current = steps[currentStep].routeStep ?? steps[currentStep];
    if (current.type === 'stepPassDoor' && tracker.pendingDoor &&
        current.accessId === tracker.pendingDoor.accessId) return hold;
    const projection = {alongDistanceM:along,totalDistanceM:total,lateralDistanceM:0,routeM};
    const {nextStep} = getNavigationProgress(position,steps,currentStep,coordinates,{projection});
    const end = steps.at(-1);
    const remaining = total-along;
    if (remaining > policy.arrival_radius_m) tracker.nearDismissed = false;
    tracker.estimatedNear = live && !step.bridged && !tracker.pendingDoor &&
      end.type === 'stepArriveDestination' && (end.floor ?? floor) === floor &&
      remaining <= policy.arrival_radius_m &&
      haversineMeters(hybrid.marker,coordinates.at(-1)) <= policy.arrival_radius_m &&
      legalWalkableConnection(person,position,areas);
    return {nextStep,arrived:false,askArrival:tracker.estimatedNear && !tracker.nearDismissed,
      estimate:{...position,timestamp:step.timestamp,accuracy:hybrid.spreadM,heading}};
  };
}
