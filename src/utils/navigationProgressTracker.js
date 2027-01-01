import { traceNavigation, navigationTraceEnabled } from './navigationTrace.js';
import { getNavigationOptions, getNavigationPolicy, POLICY_FIELDS } from '../services/navigationPolicy.js';
import { sameObservedWalkingAccess } from '../services/walkingAccess.js';
import {
  liveCrossingGrant, matchesAccessGeometry, ambiguousRejoin, auditWalkingLeg, planWalkingRejoin, approachTurnDoor, recoverDoorApproach, hasLiveFloor, isLocalGeometry, hasLeasedAccess,
  legalWalkableConnection, legalLiveDoorCrossing, crossedDoor, constrainWalkingDr,
  canDisplayWalkableSnap, certifiedRouteDoors, legalMeasuredOpeningInterval, legalRouteInterval, legalWalkingFix
} from './walkableDr.js';
import { walkingDisplay } from './walkingDisplay.js';
import { recordRouteStride, routeSequenceStation } from './walkingRouteSequence.js';
import { stepUncertainty } from './walkingRecovery.js';
import { normalizeFloor } from './floors.js';
import { isFresh } from './locationQuality.js';
import { bearingAtRouteM, getNavigationProgress, getStepStartRouteM, isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { getLineDistanceMeters, haversineMeters, sliceLineByDistance } from './routeSegments.js';

import { WALK_FIX_MS as WALK_FIX_INTERVAL_MS } from './navigationDecisions.js';
import { ambiguousProjection, departureReady, gpsTrend, headingDifference, localRecoveryRadius,
  MIN_FORWARD_M, nextCourse, STRIDE_MARGIN_M, upcomingTurn } from './walkingMotion.js';
const freshWalkingFix = (timestamp, now) => isFresh(timestamp, now,
  Math.min(WALK_FIX_INTERVAL_MS, getNavigationPolicy().measurement_max_age_ms));
const WALK_SPEED_MPS = 3;
const OBSERVED_BRANCH_DISTANCE_M = 5;
const gap = (a, b) => haversineMeters([a.lng, a.lat], [b.lng, b.lat]);
const MAX_CATCH_UP_M = .1;
const STATIONARY_RADIUS_M = .5;
const STATIONARY_TIME_MS = 2000;
const STATIONARY_STEPS = 3;
// Only permit a wider heading error on verified ground. Backtracking also
// requires measured retreat in the local window and a stable step course.
const reverseLimit = policy => 180 - Math.min(45, policy.heading_tolerance_deg);

// Blocked motion is separate from sensor expiry. Allow a full recovery run first.
const blockedReviewMs = 15000;
const doorIdentity = d => JSON.stringify([d.segmentId,d.floor,d.doorId,d.accessId,d.fromAreaId,
  d.toAreaId,d.routeM,d.coord?.lon,d.coord?.lat]);

// Tracks observations on a server-provided line; never builds or edits route geometry.
export class NavigationProgressTracker {
  reset(initialRouteM = null, initialDistance = 0, resume = false) {
    // Preserve only completed events. Live credentials are rebuilt below.
    this.resumeHistory = resume && this.passedDoors && this.routeDoors
      ? {context:this.context, floor:this.observationFloor, count:this.passedDoors,
        sequence:this.routeDoors.map(doorIdentity)} : null;
    this.routeDoors = null;
    this.approachAt = null;
    this.display = null;
    this.displayCourse = null;
    this.turnIncoming = null;
    this.gpsTrend = null;
    this.initialRouteM = initialRouteM;
    this.confirmedRouteM = initialRouteM;
    this.distance = initialDistance;
    this.snappedGeo = null;
    this.routeDistance = null;
    this.context = null;
    this.timestamp = null;
    this.along = null;
    this.routeM = null;
    this.walkDistance = null;
    this.walkStepAt = null;
    this.walkFix = null;
    this.walkAnchor = null;
    this.walkGpsTimestamp = null;
    this.walkRecovery = null;
    this.stationary = null;
    this.unmatchedDistance = 0;
    this.lateralFix = null;
    this.walkArrival = null;
    this.walkEstimated = false;
    this.walkHeading = null;
    this.walkDrAt = null;
    this.walkDeparture = null;
    this.walkTrustedPosition = null;
    this.drEvidence = null;
    this.departureDoor = null;
    this.drDeparture = null;
    this.drCourse = null;
    this.drOffset = null;
    this.drGeometryPosition = null;
    this.unmatchedDr = null;
    this.routeSequence = null;
    this.routeStride = null;
    this.reviewDeparture = false;
    this.departureReview = null;
    this.motionPrefix = null;
    this.rejoinCredit = 0;
    this.progressGap = false;
    this.legAudit = null;
    this.straightRun = this.strideHandoff = null;
    this.doorGap = false;
    this.stall = this.doorRun = null;
    this.passedDoors = 0;
    this.pendingDoor = null;
    this.turnDoorGuard = null;
    this.walkIssue = null;
    this.estimatedNear = false;
    this.nearDismissed = false;
  }

  constructor() { this.reset(); }

  // reviewDeparture is a one-shot event. Keep the review available to the
  // next render even if a timer observation has already cleared the event.
  get needsWalkingReview() {
    return this.reviewDeparture || this.departureReview !== null || this.stall?.reviewed === true;
  }

  walkingPositionSource(now, hasUsableDr) {
    if (freshWalkingFix(this.lateralFix?.timestamp, now)) return 'waiting';
    if (freshWalkingFix(this.walkDeparture?.confirmedAt, now)
      || (!this.walkEstimated && freshWalkingFix(this.walkFix?.timestamp, now))) return 'gps';
    if (this.walkIssue) return this.walkIssue;
    return hasUsableDr && isFresh(this.walkDrAt, now) ? 'dr' : 'waiting';
  }

  update(input) {
    const { steps, currentStep, coordinates, floor } = input;
    const total = getLineDistanceMeters(coordinates);
    const previous = this.snappedGeo;
    const physical = this.drGeometryPosition ?? previous ?? input.gpsWalk?.anchor;
    const sameFloor = this.observationFloor === normalizeFloor(floor);
    const before = this.context === input.context ? this.along : null;
    const lastStep = input.gpsWalk ? this.walkStepAt : this.timestamp;
    this.geometryCorrection = null;
    this.geometrySample = null;
    this.validStride = false;
    this.translatedDeparture = false;
    this.alternateCrossing = false;
    this.reviewDeparture = false;
    const previousPasses = this.passedDoors;
    const wasDeparting = Boolean(this.walkDeparture || this.drDeparture || this.departureDoor);
    const progress = this.updateObservation({ ...input, total });
    if (this.geometrySample?.guideProjection) {
      const projection = this.geometrySample.guideProjection;
      this.along = projection.alongDistanceM;
      this.routeM = projection.routeM;
      progress.nextStep = getNavigationProgress(this.snappedGeo, steps, currentStep, coordinates, { projection }).nextStep;
    }
    const sampleAt = input.gpsWalk ? input.gpsWalk.stepTimestamp : input.measurement?.timestamp;
    const acceptedFix = progress.walkingFix ?? progress.lateralFix ?? progress.rerouteFix;
    if (acceptedFix || (Number.isFinite(sampleAt) && sampleAt > (lastStep ?? -Infinity) && !this.validStride)) {
      this.drEvidence = this.departureDoor = null;
      if (this.drDeparture?.corroborated) this.drDeparture = null;
    }
    if (acceptedFix || progress.drReroute) this.departureReview = null;
    if (acceptedFix) {
      this.straightRun = this.strideHandoff = null;
      this.motionPrefix = null;
      this.stall = this.turnIncoming = null;
      this.progressGap = false;
      this.rejoinCredit = 0;
      if (!progress.preserveDr) {
        this.unmatchedDr = this.turnDoorGuard = null;
        this.drGeometryPosition = acceptedFix;
      }
    }
    if (this.geometryCorrection) {
      progress.geometryCorrection = this.geometryCorrection;
      // A held marker must not be fed back to the DR service as a
      // correction of the fresh sensor run awaiting its layout.
      const awaitingLayout = input.walkableAreas === null && !this.geometrySample &&
        this.straightRun?.steps.at(-1).point.timestamp === sampleAt;
      if (this.unmatchedDr || awaitingLayout) progress.preserveDr = true;
      traceNavigation('geometryCorrection',{...this.geometryCorrection,floor,segment:steps?.[currentStep]?.segmentId});
    }
    if (acceptedFix || !this.liveDoor || !hasLiveFloor(input.walkableAreas,floor)
      || (Number.isFinite(sampleAt) && sampleAt > (lastStep ?? -Infinity) && !this.geometrySample?.orderedStride)) {
      this.routeStride = null;
    }
    const accepted = this.geometrySample ?? progress.walkingFix;
    const gate = this.pendingDoor;
    if (accepted?.routePasses) {
      for (let i=0;i<accepted.routePasses;i++) {
        const door = this.routeDoors[this.passedDoors++];
        traceNavigation('door.accepted',{doorId:door.doorId,accessId:door.accessId,segment:door.segmentId,
          floor,fromAreaId:door.fromAreaId,toAreaId:door.toAreaId,direction:'forward',order:this.passedDoors});
      }
      this.pendingDoor = this.routeDoors[this.passedDoors];
      this.doorGap = false;
      this.turnDoorGuard = this.turnIncoming = null;
    } else if (!accepted?.orderedStride && !accepted?.rejoining && !this.alternateCrossing && gate && this.liveDoor && accepted && physical && before !== null && Array.isArray(input.walkableAreas)
      && crossedDoor(physical,accepted,gate,input.walkableAreas)) {
      // Only a validated physical transition consumes a door. Guide snaps,
      // projected distances and rejected GPS candidates cannot advance order.
      this.doorGap = false;
      this.turnDoorGuard = this.turnIncoming = null;
      this.passedDoors++;
      this.pendingDoor = this.routeDoors[this.passedDoors];
      traceNavigation('door.accepted',{doorId:gate.doorId,accessId:gate.accessId,segment:gate.segmentId,
        floor,fromAreaId:gate.fromAreaId,toAreaId:gate.toAreaId,direction:'forward',order:this.passedDoors});
    }
    const step = steps?.[currentStep];
    const sequence = this.alignRouteSequence(input, progress, before, lastStep, sampleAt,
      sameFloor, acceptedFix || wasDeparting, total, previousPasses);
    if (['walk', 'walking'].includes(input.mode) && step && step.type !== 'stepChangeFloor'
      && (normalizeFloor(step.floor) ?? normalizeFloor(floor)) === normalizeFloor(floor)) {
      const dr = input.gpsWalk?.dr ?? input.measurement;
      const timestamp = input.gpsWalk ? this.walkStepAt : this.timestamp;
      const now = input.now ?? Date.now();
      if (timestamp != null && timestamp > (lastStep ?? -Infinity)) {
        const policy = getNavigationPolicy();
        this.displayCourse = dr?.trusted && !dr.bridged && dr.timestamp === timestamp
          && Number.isFinite(dr.heading) && isFresh(timestamp, now, policy.heading_max_age_ms)
          ? nextCourse(this.displayCourse, dr.heading, timestamp, now, policy) : null;
      }
      const returning = this.validStride && !this.geometryCorrection
        && (this.display?.matched === false || Number.isFinite(this.display?.markerRouteM));
      if ((sequence || previous !== this.snappedGeo || returning) && this.snappedGeo) {
        const backtracking = before !== null && this.along < before && !progress.walkingFix && isNavigationGeo(dr);
        const raw = sequence ?? progress.walkingFix ?? progress.lateralFix ?? this.geometrySample ?? progress.estimate ?? (backtracking ? dr : this.snappedGeo);
        const prior = this.display;
        const recent = this.gpsTrend?.recent;
        const lastGps = prior?.matched && recent?.at(-1)?.timestamp === raw.timestamp ? recent?.at(-2) : null;
        this.display = walkingDisplay({ coordinates, raw, routeM: this.routeM,
          previousGps: !this.geometrySample ? lastGps : null,
          // This may move only the rendered marker along an uninterrupted live leg.
          canProject: nearest => Boolean((this.validStride || progress.walkingFix || progress.lateralFix)
            && !this.geometryCorrection && !this.alternateCrossing
            && hasLiveFloor(input.walkableAreas, this.observationFloor)
            && !ambiguousRejoin(nearest, getNavigationPolicy().route_window_m)
            && !this.displayBoundaries.some(m => m >= this.along && m <= nearest.alongDistanceM)
            && legalRouteInterval(coordinates, this.along, nearest.alongDistanceM, input.walkableAreas)),
          detached: !sequence && Boolean(this.translatedDeparture || this.geometrySample?.rejoining || this.geometrySample?.wallSlide || this.walkDeparture?.confirmedAt
            || progress.rerouteFix || progress.drReroute) });
        if (this.display) {
          // A visual snap must not jump over a wall, even when within marker tolerance.
          if ((this.geometrySample || Array.isArray(input.walkableAreas))
            && !canDisplayWalkableSnap(raw, this.display.geo, input.walkableAreas)) {
            this.display = { ...this.display, geo: { lat: raw.lat, lng: raw.lng }, matched: false, reason: 'geometry' };
          }
          const course = this.gpsTrend?.heading;
          this.display.course = progress.walkingFix?.course ?? course ?? prior?.course;
          const tangent = bearingAtRouteM(coordinates, this.routeM);
          const reverse = before !== null && this.along < before && ((progress.walkingFix
            && (before - this.along > getNavigationPolicy().route_window_m
              || (Number.isFinite(prior?.heading) && headingDifference(prior.heading, tangent) >= 150)))
            || (Number.isFinite(dr?.heading) && headingDifference(dr.heading, tangent) >= reverseLimit(getNavigationPolicy())));
          const stationary = before !== null && Math.abs(this.along - before) < .25;
          this.display.heading = (stationary || !this.display.matched) && Number.isFinite(prior?.heading)
            ? prior.heading : reverse ? (tangent + 180) % 360 : tangent;

          // Uncertainty can make the marker ambiguous on parallel legs even
          // after a verified step advanced the guide through a bend. Turn only
          // the camera in that case, using the confirmed leg's tangent.
          const policy = getNavigationPolicy();
          const options = getNavigationOptions();
          const cameraCourse = this.displayCourse;
          const geometry = this.geometrySample;
          const agrees = Number.isFinite(tangent) && cameraCourse && cameraCourse.timestamp === timestamp
            && cameraCourse.samples >= options.heading_recovery_samples
            && headingDifference(cameraCourse.heading, tangent) <= Math.min(options.heading_stability_deg, policy.heading_tolerance_deg)
            && Number.isFinite(dr?.heading) && headingDifference(dr.heading, tangent) <= policy.heading_tolerance_deg;
          const ambiguousAdvance = this.display.reason === 'ambiguous'
            && sameFloor && before !== null && this.along > before && !stationary
            && timestamp > (lastStep ?? -Infinity) && geometry && geometry.timestamp === timestamp
            && !geometry.routeConstrained && hasLiveFloor(input.walkableAreas, this.observationFloor)
            && !this.alternateCrossing && !this.translatedDeparture && !this.drDeparture
            && !this.walkDeparture?.confirmedAt && !acceptedFix && agrees;
          this.display.cameraHeading = ambiguousAdvance ? tangent
            : (stationary || !this.display.matched) ? prior?.cameraHeading ?? this.display.heading
              : this.display.heading;
        }
      }
    }
    // Compare the sensor and render positions independently of route snapping.
    // Log changes of state only. The measured position never authorizes a skip.
    const sensor = input.gpsWalk?.dr ?? input.measurement;
    if (navigationTraceEnabled() && sensor?.trusted && !sensor.bridged && isNavigationGeo(sensor)
      && sampleAt===sensor.timestamp && sampleAt>(lastStep ?? -Infinity)
      && this.display?.geo && !progress.walkingFix && input.coordinates?.length) {
      const threshold=getNavigationPolicy().route_window_m;
      const separation=gap(sensor,this.display.geo);
      if ((separation>threshold)!==this.progressGap) {
        this.progressGap=separation>threshold;
        const measured=projectPointOnRoute([sensor.lng,sensor.lat],input.coordinates);
        traceNavigation('dr.progressGap',{open:this.progressGap,separation,threshold,guideAlong:this.along,
          measuredAlong:measured?.alongDistanceM,offset:measured?.lateralDistanceM,floor});
      }
    }
    const terminal = steps?.[progress.nextStep];
    const terminalFloor = normalizeFloor(terminal?.floor);
    const offlineWalk = ['walk','walking'].includes(input.mode) && (input.walkableAreas === null || isLocalGeometry(input.walkableAreas) || hasLeasedAccess(input.walkableAreas));
    const arrived = !this.pendingDoor && !offlineWalk && progress.arrived && terminal?.type === 'stepArriveDestination'
      && progress.nextStep === steps.length - 1
      && terminal.segmentId === steps[currentStep]?.segmentId
      && (terminalFloor === null || terminalFloor === normalizeFloor(floor));
    const end = steps?.at(-1);
    const estimated = progress.estimate;
    if (estimated) {
      const remaining = total - this.along;
      const raw = this.geometryCorrection?.expected ?? estimated;
      const direct = haversineMeters([raw.lng, raw.lat], coordinates.at(-1));
      const policy = getNavigationPolicy();
      const radius = policy.arrival_radius_m;
      // A tiny route-only adjustment is ordinary heading/coordinate noise.
      // It may offer manual confirmation, never automatic arrival or a new
      // reroute origin. A known wall or a large projection remains ineligible.
      const directedArrival = () => estimated.trusted === true && !estimated.bridged && !this.walkIssue
        && this.displayCourse?.samples >= Math.max(3, getNavigationOptions().heading_recovery_samples)
        && headingDifference(this.displayCourse.heading, bearingAtRouteM(coordinates, 1))
          <= Math.min(30, policy.heading_tolerance_deg);
      const arrivalCorrectionOK = !this.geometryCorrection || (
        estimated.routeConstrained === true && this.geometryCorrection.correction <= .12 && directedArrival());
      // Drift can leave the raw pedestrian estimate beside the endpoint even
      // when the last directed steps complete the line. Offer confirmation
      // only. Never promote a projected point to a fix or an automatic arrival.
      const nearBySteps = remaining <= Math.min(radius, 2 * policy.step_length_m)
        && direct <= Math.min(2 * radius, policy.reroute_distance_m)
        && !this.drDeparture && !this.walkDeparture && !this.lateralFix
        && progress.nextStep === steps.length - 1
        && before !== null && (this.along > before || (this.estimatedNear && this.along === before))
        && (this.geometryCorrection ? arrivalCorrectionOK : directedArrival());
      this.estimatedNear = !this.pendingDoor && arrivalCorrectionOK && end?.type === 'stepArriveDestination'
        && end.segmentId === steps[currentStep]?.segmentId && !steps.slice(currentStep).some(s => s.type === 'stepChangeFloor')
        && normalizeFloor(floor) !== null && (normalizeFloor(end.floor) ?? normalizeFloor(floor)) === normalizeFloor(floor)
        && ((remaining <= radius && direct <= radius) || nearBySteps);
      if (remaining > radius + 1) this.nearDismissed = false;
    } else if (this.walkIssue || progress.walkingFix || progress.lateralFix || progress.rerouteFix || progress.drReroute || arrived) {
      this.estimatedNear = false;
    }
    return this.estimatedNear && !this.nearDismissed ? { ...progress, arrived, askArrival: true } : { ...progress, arrived };
  }

  dismissArrival() {
    this.nearDismissed = true;
  }

  acceptsDirection(heading, timestamp, coordinates, now, policy, walked) {
    return this.acceptStep(null, heading, timestamp, coordinates, now, policy, walked)?.meters ?? 0;
  }

  acceptStep(point, heading, timestamp, coordinates, now, policy, walked) {
    const bearing = bearingAtRouteM(coordinates, this.routeM);
    const known = Number.isFinite(heading) && Number.isFinite(bearing);
    const difference = known ? headingDifference(heading, bearing) : Infinity;
    const last = this.walkHeading;
    const course = known ? (last?.timestamp === timestamp ? last : nextCourse(last, heading, timestamp, now, policy)) : null;
    const pending = walked + (course?.samples > 1 ? last.pending : 0);
    // Gyro continuity only supports the current straight. Never infer a
    // change of direction or a new off-route origin from a stale compass.
    if (point?.bridged && known) {
      const path = sliceLineByDistance(coordinates, this.along, this.along + pending);
      if (path.some((p, i) => i > 0 && headingDifference(bearingAtRouteM([path[i - 1], p], 0), bearing) > 12)) {
        this.walkIssue = 'direction';
        this.walkHeading = null;
        this.walkDrAt = null;
        traceNavigation('dr.headingRejected',{reason:'gyro-at-turn',heading,bearing,difference,timestamp,pending});
        return null;
      }
    }
    let turn = null, reverse = null;
    if (known && difference > policy.heading_tolerance_deg && point?.trusted && !point.bridged) {
      turn = upcomingTurn(coordinates, this.along, bearing, point, heading, pending, policy);
      const reverseThreshold = this.geometrySample === point && !point.routeConstrained
        ? reverseLimit(policy) : 150;
      if (!turn && difference >= reverseThreshold && this.along > 0) {
        const back = projectPointOnRoute([point.lng, point.lat], coordinates, {
          minAlong: Math.max(0, this.along - pending - 1), maxAlong: this.along
        });
        if (back && back.lateralDistanceM <= policy.route_window_m && back.alongDistanceM < this.along - .05
          && headingDifference(heading, back.heading) >= reverseThreshold
          && (difference >= 150 || (this.along - back.alongDistanceM >= pending * .5
            && this.along - back.alongDistanceM <= pending + STRIDE_MARGIN_M))) reverse = back;
      }
    }
    if (!known || (difference > policy.heading_tolerance_deg && !turn && !reverse)) {
      this.walkIssue = known ? 'reverse' : 'direction';
      this.walkHeading = null;
      this.walkDrAt = null;
      traceNavigation('dr.headingRejected',{reason:this.walkIssue,heading,bearing,difference,timestamp,pending});
      return null;
    }
    const ready = course.samples >= getNavigationOptions().heading_recovery_samples;
    this.walkHeading = { ...course, pending: ready ? 0 : pending };
    if (!ready) { traceNavigation('dr.headingRejected',{reason:'course-samples',samples:course.samples,required:getNavigationOptions().heading_recovery_samples,heading,bearing,pending,timestamp}); return null; }
    this.walkIssue = null;
    this.walkDrAt = timestamp;
    return { meters: pending, turn, reverse };
  }

  backtrack(projection, steps, currentStep, coordinates) {
    this.snappedGeo = projection.geo;
    this.unmatchedDistance = 0;
    this.along = projection.alongDistanceM;
    this.confirmedRouteM = this.routeM = projection.routeM;
    this.estimatedNear = false;
    this.nearDismissed = false;
    let nextStep = currentStep;
    while (nextStep > 0 && steps[nextStep - 1].type !== 'stepChangeFloor'
      && steps[nextStep - 1].segmentId === steps[currentStep].segmentId
      && this.routeM < getStepStartRouteM(steps[nextStep], coordinates)) nextStep--;
    return { nextStep, arrived: false };
  }

  resumeDoors(ordered, context, walking, segment, floor) {
    if (this.resumeHistory) {
      const history = this.resumeHistory;
      this.resumeHistory = null;
      if (walking && context && context === history.context && this.observationFloor === history.floor
        && ordered.length === history.sequence.length && ordered.every((d,i)=>doorIdentity(d) === history.sequence[i])
        && Number.isFinite(this.initialRouteM) && ordered[history.count-1]?.routeM <= this.initialRouteM + .001) {
        this.passedDoors = history.count;
        traceNavigation('door.resumed',{count:this.passedDoors,segment,floor});
      }
    }
  }

  updateObservation({ measurement, gpsWalk, steps, routeSteps, doorPassages, currentStep, coordinates, total, context, mode, floor, walkableAreas, now = Date.now() }) {
    const policy = getNavigationPolicy();
    const blind = !policy.gps_enabled;
    const unchanged = { nextStep: currentStep, arrived: false };
    if (this.context !== context) {
      if (this.context !== null) {
        const enteringTransfer = (blind || gpsWalk) && steps?.[currentStep]?.type === 'stepChangeFloor';
        const displayGeo = this.snappedGeo;
        const discrepancy = this.routeDistance;
        const trustedPosition = this.observationFloor === normalizeFloor(floor) ? this.walkTrustedPosition : null;
        this.reset(null, measurement?.distanceSinceAnchor ?? 0);
        this.walkTrustedPosition = trustedPosition;
        if (enteringTransfer) {
          this.snappedGeo = displayGeo;
          this.routeDistance = discrepancy;
        }
      }
      this.context = context;
    }
    this.observationNow = now;
    const previousFloor = this.observationFloor;
    this.observationFloor = normalizeFloor(floor);
    if (this.departureReview && (previousFloor !== this.observationFloor
      || !['walk','walking'].includes(mode) || steps?.[currentStep]?.type === 'stepChangeFloor'
      || !hasLiveFloor(walkableAreas,this.observationFloor) || hasLeasedAccess(walkableAreas)
      || (this.departureReview !== walkableAreas
        && !sameObservedWalkingAccess(this.departureReview,walkableAreas)))) this.departureReview = null;
    if (this.departureReview) this.departureReview = walkableAreas;
    if (this.departureDoor && this.departureDoor.areas !== walkableAreas) {
      const crossing = this.departureDoor;
      // Keep the observed crossing while collecting evidence only when the
      // server revalidated the same layout and grants. In-flight reroutes
      // still lose their old snapshot authority.
      this.departureDoor = crossing.observedBranch && !this.drDeparture?.viaDoor
        && sameObservedWalkingAccess(crossing.areas,walkableAreas)
        ? { ...crossing, areas:walkableAreas } : null;
      if (this.drDeparture?.viaDoor) this.drDeparture = null;
    }
    if (!hasLiveFloor(walkableAreas, this.observationFloor) || steps?.[currentStep]?.type === 'stepChangeFloor') {
      this.drEvidence = null;
      if (this.drDeparture?.corroborated) this.drDeparture = null;
    }
    if (walkableAreas === null || isLocalGeometry(walkableAreas) || hasLeasedAccess(walkableAreas)) {
      // A stale request must not be committed after live data recovers.
      this.walkDeparture = this.drDeparture = this.walkArrival = this.approachAt = null;
    }
    const walking = ['walk', 'walking'].includes(mode);
    const activeStep = steps?.[currentStep];
    const wrongFloor = point => normalizeFloor(point?.floor) !== null && normalizeFloor(point.floor) !== normalizeFloor(floor);
    if (walking && (wrongFloor(activeStep) || wrongFloor(activeStep?.routeStep) || wrongFloor(measurement) || wrongFloor(gpsWalk?.fix)
		|| wrongFloor(gpsWalk?.dr) || wrongFloor(gpsWalk?.anchor) || wrongFloor(gpsWalk?.trustedAnchor))) {
      this.straightRun = this.strideHandoff = null;
      this.rejoinCredit=0;
      this.stall = this.doorRun = this.drEvidence = this.turnIncoming = this.departureReview = null;
      this.walkRecovery = this.walkDeparture = this.walkArrival = this.drDeparture = null;
      traceNavigation('dr.gate',{reason:'floor-mismatch',floor,stepFloor:steps?.[currentStep]?.floor,measurementFloor:measurement?.floor,fixFloor:gpsWalk?.fix?.floor,anchorFloor:gpsWalk?.anchor?.floor});
      return unchanged;
    }
    const segment = activeStep?.segmentId ?? activeStep?.routeStep?.segmentId;
    const events = (routeSteps ?? steps ?? []).map(s=>s.routeStep??s);
    // Display instructions can omit nearby doors. Use the complete
    // graph-derived passage list when the server provides it.
    const ordered = (Array.isArray(doorPassages) ? doorPassages : events)
      .filter(s=>s.type==='stepPassDoor' && s.segmentId===segment);
    this.resumeDoors(ordered, context, walking, segment, floor);
    this.routeDoors = ordered;
    this.pendingDoor = walking && walkableAreas !== undefined ? ordered[this.passedDoors] : null;
    const doors = certifiedRouteDoors(this.pendingDoor ? ordered : [], coordinates, segment, floor,
      walkableAreas, context, this.passedDoors, true);
    this.liveDoor = doors.length === 1;
    if ((walkableAreas === null || isLocalGeometry(walkableAreas)) && this.pendingDoor) this.doorGap = true;
    if (!this.liveDoor) this.doorRun = null;
    if (!hasLiveFloor(walkableAreas,this.observationFloor) || activeStep?.type==='stepChangeFloor') {
      this.motionPrefix = null;
      this.stall = this.turnIncoming = null;
      this.progressGap = false;
      this.rejoinCredit = 0;
    }
    // A GPS anchor or the guide can lag behind physical DR crossings. Replay
    // only the validated prefix for that history, never for a new movement.
    this.guideDoors = walking && this.passedDoors && Array.isArray(walkableAreas)
      ? certifiedRouteDoors(ordered.slice(0,this.passedDoors+1),coordinates,segment,floor,walkableAreas,context,undefined,true)
      : doors;
    const previousDoor = ordered[this.passedDoors-1];
    if (navigationTraceEnabled() && previousDoor && this.pendingDoor && hasLiveFloor(walkableAreas,this.observationFloor)
      && (this.legAudit?.areas!==walkableAreas || this.legAudit?.index!==this.passedDoors)) {
      this.legAudit = {areas:walkableAreas,index:this.passedDoors};
      const next = this.pendingDoor;
      traceNavigation('geometry.legAudit',{floor,segment,fromDoor:previousDoor.doorId,toDoor:next.doorId,
        fromArea:previousDoor.toAreaId,toArea:next.fromAreaId,nextAuthorized:this.liveDoor,
        ...auditWalkingLeg(coordinates,walkableAreas,doors,previousDoor.routeM*total,next.routeM*total)});
    }
    const transfers = events.filter(s => s.segmentId === segment && ['stepChangeFloor', 'stepUseStairs'].includes(s.type));
    const boundaries = (walking && walkableAreas !== undefined ? [...ordered, ...transfers] : []).map(s => {
        const fraction = s.routeM ?? getStepStartRouteM(s, coordinates);
        return Number.isFinite(fraction) ? fraction * total : this.along;
    });
    this.displayBoundaries = boundaries;
    const startM = this.initialRouteM ?? getStepStartRouteM(steps?.[currentStep], coordinates) ?? 0;
    if (this.along === null) { this.along = startM * total; this.routeM = startM; }
    // A landing can be both ends of a walk segment. Such a segment has no
    // tangent, so a valid step at the landing cannot pass a bearing test.
    // Reuse the normal proximity check and preserve transfer / arrival consent.
    if (total === 0 && coordinates?.length >= 2 && ['walk', 'walking'].includes(mode)
      && steps?.[currentStep]?.segmentId != null && steps[currentStep].type !== 'stepChangeFloor'
      && normalizeFloor(steps[currentStep].floor) === normalizeFloor(floor) && normalizeFloor(floor) !== null) {
      const sample = blind ? measurement : gpsWalk?.dr;
      const at = blind ? sample?.positionTimestamp : gpsWalk?.stepTimestamp;
      const fix = gpsWalk?.fix;
      if (sample?.trusted && isNavigationGeo(sample)
        && (!Array.isArray(walkableAreas) || legalWalkingFix(null, sample, coordinates, walkableAreas, doors)) && sample.timestamp === at && isFresh(at, now)
        && (!blind || sample.source === 'dead_reckoning') && at > (this.timestamp ?? -Infinity)
        && !(freshWalkingFix(fix?.timestamp, now) && fix.accuracy <= policy.gps_progress_accuracy_m)) {
        const progress = getNavigationProgress(sample, steps, currentStep, coordinates, { arrivalRadius: policy.arrival_radius_m });
        if (progress.nextStep !== currentStep || progress.arrived) {
          this.timestamp = this.walkDrAt = at;
          this.walkIssue = null;
          this.snappedGeo = { lng: coordinates[0][0], lat: coordinates[0][1] };
          return { nextStep: progress.nextStep, arrived: false, estimate: sample };
        }
      }
    }
    if (walkableAreas !== undefined && ['walk', 'walking'].includes(mode)
      && normalizeFloor(steps?.[currentStep]?.floor) !== null
      && normalizeFloor(steps[currentStep].floor) !== normalizeFloor(floor)) return unchanged;
    if (blind) return this.updateBlind({ measurement, steps, currentStep, coordinates, total, mode, now, policy, walkableAreas, doors, boundaries });
    if (gpsWalk) return this.updateGpsWalk({ ...gpsWalk, steps, currentStep, coordinates, total, now, policy, walkableAreas, doors, boundaries });
    if (!measurement || !isFresh(measurement.timestamp, now)
      || !Number.isFinite(measurement.accuracy) || measurement.accuracy < 0
      || measurement.accuracy > policy.gps_progress_accuracy_m) return unchanged;
    // React rerenders and the age timer must not count as new observations.
    if (this.timestamp !== null && measurement.timestamp <= this.timestamp) return unchanged;
    const seconds = this.timestamp === null ? 0 : Math.min(5, (measurement.timestamp - this.timestamp) / 1000);
    const speed = ['van', 'electric-car'].includes(mode) ? 10 : 3;
    const window = policy.route_window_m + seconds * speed;
    this.timestamp = measurement.timestamp;
    const projection = projectPointOnRoute([measurement.lng, measurement.lat], coordinates,
      { minAlong: Math.max(0, this.along - window), maxAlong: this.along + window });
    if (total > 0 && (!projection || projection.lateralDistanceM > policy.reroute_distance_m)) return unchanged;
    if (projection) {
      // A single jump across a courtyard boundary must not switch its images.
      // Keeping progress inside the last pair also allows a confirmed return through the gate.
      const lower = Math.min(this.routeM, projection.routeM);
      const upper = Math.max(this.routeM, projection.routeM);
      this.confirmedRouteM = Math.min(upper, Math.max(lower, this.confirmedRouteM ?? startM));
      this.along = projection.alongDistanceM;
      this.routeM = projection.routeM;
    }
    const progress = getNavigationProgress(measurement, steps, currentStep, coordinates, { projection, arrivalRadius: policy.arrival_radius_m });
    return { ...progress, arrived: projection ? this.along >= total : progress.arrived };
  }

  // A new timestamp with a repeated coordinate is not independent evidence
  // of motion. Only sustained, directed steps may override such a fix.
  withinStationaryRun(fix) {
    const run = this.stationary;
    if (!run) return false;
    const distance = gap(fix, run.origin);
    // Keep evidence across small excursions at the origin. A return to
    // the original half-metre circle is still required before switching.
    return distance <= STATIONARY_RADIUS_M || (run.atStart
      && distance <= Math.min(1.5, fix.accuracy, run.origin.accuracy));
  }

  frozenGps(fix, dr, stepTimestamp, walked, now, policy) {
    const run = this.stationary;
    if (!this.withinStationaryRun(fix)) return false;
    if (run.frozen) return true;
    // Only the step that can spend the accumulated distance may switch to DR.
    // A clock tick, duplicate observation or GPS refresh has no new stride.
    if (!(walked > 0)) return false;
    const usable = dr?.trusted && !dr.bridged && dr.timestamp === stepTimestamp
      && Number.isFinite(dr.heading)
      && isFresh(stepTimestamp, now, Math.min(policy.heading_max_age_ms, policy.measurement_max_age_ms));
    run.course = usable ? nextCourse(run.course, dr.heading, stepTimestamp, now, policy) : null;
    run.meters = run.course?.samples > 1 ? run.meters + walked : usable ? walked : 0;
    if (gap(fix, run.origin) <= STATIONARY_RADIUS_M
      && run.course?.samples >= Math.max(STATIONARY_STEPS, getNavigationOptions().heading_recovery_samples)
      && stepTimestamp - run.origin.timestamp >= STATIONARY_TIME_MS) {
      run.frozen = true;
      this.walkRecovery = null;
      // These steps already satisfied the direction gate. Do not start a
      // second waiting period or consume any of their distances twice.
      this.walkHeading = { ...run.course, pending: 0 };
      traceNavigation('dr.gpsHandoff', { stepTimestamp, originAt: run.origin.timestamp,
        samples: run.course.samples, stepMeters: walked, budgetMeters: run.meters });
    }
    return run.frozen;
  }

  // One polygon can span both sides of a route door (overlapping rooms).
  // Without grants constrain observations AND the projected guide to this leg.
  withinLocalLeg(areas, projection) {
    if (hasLeasedAccess(areas) && this.pendingDoor && !this.liveDoor) {
      return Boolean(projection && projection.routeM < this.pendingDoor.routeM);
    }
    if (!isLocalGeometry(areas) || !this.routeDoors?.length) return true;
    if (!projection) return false;
    const previous = this.routeDoors[this.passedDoors - 1];
    return (!previous || projection.routeM > previous.routeM)
      && (!this.pendingDoor || projection.routeM < this.pendingDoor.routeM);
  }

  updateGpsWalk({ fix, anchor, trustedAnchor, dr, distance, stepTimestamp, steps, currentStep, coordinates, total, now, policy, walkableAreas, doors, boundaries }) {
    const unchanged = { nextStep: currentStep, arrived: false };
    const current = steps?.[currentStep];
    if (!current || current.type === 'stepChangeFloor' || !coordinates?.length) return unchanged;

    // GPS and clock updates can repeat a step. Only a new step can consume its distance.
    const newStep = Number.isFinite(stepTimestamp) && stepTimestamp > (this.walkStepAt ?? -Infinity);
    const walked = newStep && this.walkDistance !== null ? Math.max(0, distance - this.walkDistance) : 0;
    if (newStep) this.walkStepAt = stepTimestamp;
    if (newStep || this.walkDistance === null || distance === 0) this.walkDistance = distance;
    if (!this.walkTrustedPosition && trustedAnchor) {
      this.walkTrustedPosition = { ...trustedAnchor, accuracy: trustedAnchor.accuracy ?? policy.qr_accuracy_m };
    }
    if (!this.snappedGeo && anchor) {
      this.snappedGeo = { lat: anchor.lat, lng: anchor.lng };
      this.drGeometryPosition = this.snappedGeo;
      this.walkAnchor = { along: this.along, timestamp: anchor.timestamp };
      this.walkTrustedPosition = { lat: anchor.lat, lng: anchor.lng, timestamp: anchor.timestamp, accuracy: anchor.accuracy ?? policy.qr_accuracy_m };
      this.confirmedRouteM = this.routeM;
    }
    const precise = freshWalkingFix(fix?.timestamp, now) && isNavigationGeo(fix)
      && Number.isFinite(fix.accuracy) && fix.accuracy >= 0 && fix.accuracy <= policy.gps_progress_accuracy_m;
    const alreadyFrozen = this.stationary?.frozen;
    const frozen = precise && this.frozenGps(fix, dr, stepTimestamp, walked, now, policy);
    // The sensor kept walking while GPS repeated. Validate that displacement
    // once against all confirmed steps, not just the final stride.
    const stepBudget = frozen && !alreadyFrozen ? this.stationary.meters : walked;
    if (newStep && dr?.trusted && !dr.bridged && dr.timestamp === stepTimestamp && Number.isFinite(dr.heading)
      && isFresh(stepTimestamp, now)) this.unmatchedDistance += walked;
    if (frozen) {
      this.gpsTrend = null;
      this.walkEstimated = true;
      this.lateralFix = null;
      this.walkArrival = null;
      this.walkRecovery = null;
    }
    if (this.walkFix && (!precise || !freshWalkingFix(this.walkFix.timestamp, now))) {
      this.walkEstimated = true;
      this.walkArrival = null;
    }

    if (fix && !frozen && fix.timestamp > (this.walkGpsTimestamp ?? -Infinity)) {
      this.walkGpsTimestamp = fix.timestamp;
      const trusted = this.walkTrustedPosition;
      const elapsed = trusted ? (fix.timestamp - trusted.timestamp) / 1000 : 0;
      const nearest = precise ? projectPointOnRoute([fix.lng, fix.lat], coordinates) : null;
      // Live geometry may validate several passages in one interval. The
      // normal endpoint check can consume only one, so keep progress and
      // the ordered prefix together even when geometry never timed out.
      const second = this.pendingDoor && this.routeDoors[this.passedDoors+1];
      const spansDoors = second && nearest && nearest.routeM>second.routeM
        && nearest.lateralDistanceM<=policy.reroute_distance_m;
      if ((this.doorGap || spansDoors) && precise && this.liveDoor) {
        const recovered = this.recoverDoorPrefix(fix,nearest,walkableAreas,coordinates,total,steps,currentStep,policy);
        if (recovered?.walkingFix) return recovered;
        // Pending fixes must not consume an independent step.
        if (recovered && !walked) return recovered;
      } else this.doorRun = null;
      const recovery = precise && this.longRecoveryProjection(fix, coordinates, total, policy, nearest, steps, currentStep, walkableAreas, this.guideDoors);
      // Extend the elapsed-time check near a recent DR position or a
      // separately verified, unambiguous same-leg recovery candidate.
      const nearEstimate = precise && elapsed > 60 && this.walkEstimated && dr?.trusted
        && isFresh(this.walkDrAt, now) && this.snappedGeo && gap(fix, this.snappedGeo) <= policy.reroute_distance_m;
      const topologyBudget = trusted ? Math.max(0, nearEstimate || recovery ? elapsed : Math.min(elapsed, 60)) * WALK_SPEED_MPS + trusted.accuracy + fix.accuracy : Infinity;
      const [start] = sliceLineByDistance(coordinates,this.along,this.along);
      const physical = this.drGeometryPosition ?? this.snappedGeo ?? (start && {lng:start[0],lat:start[1]});
      const offlineAligned = walkableAreas !== null || (nearest && nearest.lateralDistanceM <= .05
        && !ambiguousProjection(nearest,nearest,1) && !boundaries.some(d =>
          d >= Math.min(this.along,nearest.alongDistanceM)-.05 && d <= Math.max(this.along,nearest.alongDistanceM)+.05));
      const tolerance = precise ? policy.marker_snap_m : 0;
      const liveCrossing = precise && legalLiveDoorCrossing(physical, fix, walkableAreas, topologyBudget);
      const trustedCrossing = precise && legalLiveDoorCrossing(trusted, fix, walkableAreas, topologyBudget);
      const plausible = !spansDoors && !this.doorRun && offlineAligned && this.withinLocalLeg(walkableAreas,nearest) && (!Array.isArray(walkableAreas) || (physical
        && (liveCrossing || legalWalkingFix(physical,fix,coordinates,walkableAreas,doors,topologyBudget,tolerance))))
        && isNavigationGeo(fix) && Number.isFinite(fix.accuracy) && fix.accuracy >= 0
        && (!Array.isArray(walkableAreas) || trustedCrossing || legalWalkingFix(trusted, fix, coordinates, walkableAreas, this.guideDoors, topologyBudget, tolerance)) && (!trusted || (elapsed >= 0 && haversineMeters([fix.lng, fix.lat], [trusted.lng, trusted.lat])
        <= (nearEstimate || recovery ? elapsed : Math.min(elapsed, 60)) * WALK_SPEED_MPS + trusted.accuracy + fix.accuracy));
      const lastLateral = this.lateralFix;
      this.lateralFix = null;
      if (!plausible || !precise) this.gpsTrend = null;
      if (!plausible) {
        this.walkDeparture = null;
        this.walkRecovery = null;
        this.walkEstimated = true;
        this.walkArrival = null;
      } else {
        const candidate = nearest ?? projectPointOnRoute([fix.lng, fix.lat], coordinates);
        const offRoute = candidate?.lateralDistanceM > policy.reroute_distance_m;
        const pendingDeparture = offRoute && freshWalkingFix(fix.timestamp, now)
          && fix.accuracy <= policy.reroute_gps_accuracy_m;
        if (offRoute) {
          this.gpsTrend = null;
          this.walkRecovery = null;
          this.walkArrival = null;
          this.walkEstimated = true;
          if (pendingDeparture) this.drEvidence = this.drDeparture = null;
          if (walkableAreas !== null && !isLocalGeometry(walkableAreas) && !hasLeasedAccess(walkableAreas)
            && this.confirmWalkingDeparture(fix, now, policy, candidate.lateralDistanceM)) {
            this.drDeparture = null;
            this.drCourse = null;
            this.walkDeparture.confirmedAt = fix.timestamp;
            this.snappedGeo = { lat: fix.lat, lng: fix.lng };
            this.walkTrustedPosition = fix;
            return { ...unchanged, rerouteFix: fix };
          }
        }
        // A plausible but unconfirmed departure is only a candidate. Keep
        // the last rendered/trusted position and let independent DR steps
        // continue below, without clearing the GPS confirmation episode.
        if (!pendingDeparture) {
          this.walkDeparture = null;
          // For a missed bend, expand the longitudinal window only when the
          // new GPS point and the actual DR track agree on a unique route leg.
          const supported = precise && this.walkEstimated && candidate && dr?.trusted && !dr.bridged
            && isFresh(dr.timestamp, now) && isNavigationGeo(dr) && gap(fix, dr) <= fix.accuracy + policy.step_length_m
            && headingDifference(dr.heading, candidate.heading) <= policy.heading_tolerance_deg;
          let projection = recovery || (precise ? this.projectWalkingFix(fix, coordinates, total, policy, candidate, supported, steps, currentStep) : null);
          // The narrow DR/route window must not bypass the elapsed network
          // budget during recovery either (e.g. after a wrong DR shortcut).
          const reference = this.walkFix ?? this.walkAnchor;
          if (projection && this.walkEstimated && reference && trusted
            && fix.timestamp - reference.timestamp > 5000 && reference.timestamp === trusted.timestamp) {
            const outsideLocalWindow = Math.abs(projection.alongDistanceM - reference.along)
              > policy.route_window_m + 5 * WALK_SPEED_MPS;
            if (!this.withinRecoveryNetworkBudget(fix, projection, reference, trusted, coordinates)
              || (outsideLocalWindow && walkableAreas !== undefined
                && !canDisplayWalkableSnap(fix, projection.geo, walkableAreas))) projection = null;
          }
          if (projection && Array.isArray(walkableAreas) && total > 0) {
            const from = reference?.along ?? this.along;
            if ((second && projection.routeM>second.routeM) || !this.withinLocalLeg(walkableAreas,projection)
              || !legalRouteInterval(coordinates, from, projection.alongDistanceM, walkableAreas, this.guideDoors)
              || !canDisplayWalkableSnap(fix, projection.geo, walkableAreas)) projection = null;
          }
          if (projection && walkableAreas === null && this.walkEstimated && boundaries.some(d =>
            d > Math.min(this.along, projection.alongDistanceM) && d <= Math.max(this.along, projection.alongDistanceM))) projection = null;
          this.gpsTrend = projection ? gpsTrend(this.gpsTrend?.recent ?? [], fix, projection, policy) : null;
          // A confirmed position beyond a live doorway may have no safe
          // projection on the current leg. Keep it as a physical GPS anchor.
          const detachedCrossing = !projection && candidate && precise
            && (liveCrossing || trustedCrossing || lastLateral);
          if (detachedCrossing && this.confirmWalkingFix(fix, candidate, true)) {
            this.walkEstimated = true;
            this.walkArrival = null;
            this.lateralFix = this.walkTrustedPosition = fix;
            this.snappedGeo = { lat: fix.lat, lng: fix.lng };
            this.trackGpsRun(fix, lastLateral);
            return { ...unchanged, lateralFix: fix };
          } else if (!projection) {
            this.walkEstimated = true;
            if (!detachedCrossing) this.walkRecovery = null;
            this.walkArrival = null;
          } else if (!supported && this.lateralOnly(fix, projection, lastLateral, policy)) {
            // A stationary offset or sideways motion is not evidence of walking along the route.
            this.walkArrival = null;
            if (this.walkFix) {
              this.walkEstimated = true;
              this.snappedGeo = { lat: fix.lat, lng: fix.lng };
            }
            if (this.confirmWalkingFix(fix, projection, true)) {
              this.walkEstimated = true;
              this.trackGpsRun(fix, lastLateral);
              this.lateralFix = this.walkTrustedPosition = fix;
              this.snappedGeo = { lat: fix.lat, lng: fix.lng };
              this.drDeparture = this.drCourse = this.walkHeading = this.walkIssue = null;
              this.walkDrAt = null;
              return { ...unchanged, lateralFix: fix, preserveDr: Boolean(this.stationary.course) };
            }
          } else if (this.walkFix && !this.walkEstimated
            && projection.alongDistanceM < this.along - policy.route_window_m) {
            // A single backward jump must not reverse the guide. The regular
            // recovery gate still permits a sustained return on this leg.
            this.walkEstimated = true;
            this.walkArrival = null;
            this.confirmWalkingFix(fix, projection);
          } else if ((!this.walkEstimated && (this.walkFix || projection.alongDistanceM <= policy.route_window_m))
            || this.confirmWalkingFix(fix, projection)) {
            return this.applyWalkingFix({ walkableAreas, fix, projection, steps, currentStep, coordinates, total, policy });
          }
        }
      }
    }

    if ((!this.walkEstimated && freshWalkingFix(this.walkFix?.timestamp, now))
      || !this.snappedGeo || walked <= 0 || !isFresh(stepTimestamp, now, policy.measurement_max_age_ms)) {
      if (newStep) traceNavigation('dr.gate',{reason:'gps-walking-gate',walkEstimated:this.walkEstimated,fixAt:this.walkFix?.timestamp,snappedGeo:this.snappedGeo,walked,stepTimestamp,now,maxAge:policy.measurement_max_age_ms});
      return unchanged;
    }
    this.walkEstimated = true;
    this.walkArrival = null;
    if (walkableAreas !== undefined) {
      // A loaded polygon snapshot is authoritative and requires a trusted DR
      // anchor. If geometry is temporarily unavailable, constrain movement
      // to the active server route only; never allow a free-form DR position.
      if ((Array.isArray(walkableAreas) && !dr?.trusted) || dr?.timestamp !== stepTimestamp) {
        traceNavigation('dr.gate',{reason:'untrusted-or-unpaired-step',trusted:dr?.trusted,positionAt:dr?.timestamp,stepTimestamp});return unchanged;
      }
      dr = this.constrainDr(dr, coordinates, stepBudget, walkableAreas, doors, boundaries);
      if (!dr) return unchanged;
    }
    const direction = dr && (dr.trusted !== false || dr.routeConstrained === true)
      && dr.timestamp === stepTimestamp ? dr.heading : null;
    const accepted = this.acceptStep(dr, direction, stepTimestamp, coordinates, now, policy, stepBudget);
    if (!dr?.routeConstrained && (!this.geometryCorrection || this.validStride) && !freshWalkingFix(this.walkRecovery?.timestamp, now) && !freshWalkingFix(this.walkDeparture?.timestamp, now)) {
      const drReroute = this.observeDrDeparture(dr, direction, coordinates, policy, now, walkableAreas);
      if (drReroute) return { ...unchanged, drReroute };
    } else {
      this.drEvidence = this.departureDoor = null;
      if (this.drDeparture?.corroborated) this.drDeparture = null;
      traceNavigation('dr.departureBlocked',{reason:'constraint-or-gps-recovery',routeConstrained:dr?.routeConstrained,correction:this.geometryCorrection,recoveryAt:this.walkRecovery?.timestamp,departureAt:this.walkDeparture?.timestamp});
    }
    if (!accepted && !dr?.corroboratedTurn) return unchanged;

    if (accepted?.reverse) {
      if (!this.withinLocalLeg(walkableAreas,accepted.reverse)) return unchanged;
      if (Array.isArray(walkableAreas) && (!legalRouteInterval(coordinates, this.along, accepted.reverse.alongDistanceM, walkableAreas, doors)
        || !canDisplayWalkableSnap(dr, accepted.reverse.geo, walkableAreas))) return unchanged;
      return this.backtrack(accepted.reverse, steps, currentStep, coordinates);
    }
    const projection = accepted?.turn ?? projectPointOnRoute([dr.lng, dr.lat], coordinates, {
      minAlong: Math.max(0, this.along - policy.route_window_m),
      maxAlong: this.along + policy.route_window_m + (accepted?.meters ?? stepBudget),
      clipToWindow: true
    });
    // A fresh measured crossing can certify the pending opening for this
    // same projected stride, before the outer update consumes the grant.
    const nextGate = this.routeDoors?.[this.passedDoors + 1];
    const strideBudget = stepBudget + STRIDE_MARGIN_M;
    const throughOpening = dr.orderedOpening && this.pendingDoor && this.liveDoor && projection
      && (!nextGate || projection.alongDistanceM < nextGate.routeM * total)
      && projection.alongDistanceM <= this.along + strideBudget
      && projection.alongDistanceM > this.along + MIN_FORWARD_M
      && projection.lateralDistanceM <= strideBudget
      && !ambiguousRejoin(projection,policy.route_window_m)
      && legalMeasuredOpeningInterval(coordinates,this.along,projection.alongDistanceM,walkableAreas,
        this.pendingDoor,this.context,dr.orderedOpening,dr);
    if ((!accepted && !throughOpening) || !projection || !this.withinLocalLeg(walkableAreas,projection) || projection.lateralDistanceM > policy.reroute_distance_m
      || headingDifference(dr.heading, projection.heading) > policy.heading_tolerance_deg
      || projection.alongDistanceM < this.along
      || (Array.isArray(walkableAreas) && ((!throughOpening && !legalRouteInterval(coordinates, this.along, projection.alongDistanceM, walkableAreas, this.guideDoors))
        || !canDisplayWalkableSnap(dr, projection.geo, walkableAreas)))) {
      this.walkDrAt = null;
      this.walkIssue = 'waiting';
      return unchanged;
    }
    this.lateralFix = null;
    this.snappedGeo = { lat: dr.lat, lng: dr.lng };
    this.unmatchedDistance = 0;
    this.along = projection.alongDistanceM;
    this.routeM = this.along / total;
    this.confirmedRouteM = this.routeM;
    const { nextStep } = getNavigationProgress(this.snappedGeo, steps, currentStep, coordinates, { projection });
    return { nextStep, arrived: false, estimate: dr };
  }

  // A translated stride can retain a real longitudinal gap after a wall or
  // doorway. Only repay it on the same visible straight, inside stride tolerance.
  closeRejoinGap(previous, point, last, result, meters, coordinates, areas, doors, boundaries, policy) {
    const stop = () => { this.rejoinCredit=0; };
    if (!last || !result || result.corrected || !point.trusted || point.bridged
      || !hasLiveFloor(areas,this.observationFloor) || !isFresh(point.timestamp,this.observationNow,policy.heading_max_age_ms)
      || point.timestamp<=last.timestamp || point.timestamp-last.timestamp>policy.heading_max_age_ms
      || gap(last,point)<MIN_FORWARD_M || gap(last,point)>meters + STRIDE_MARGIN_M
      || meters>POLICY_FIELDS.step_length_m[2] + STRIDE_MARGIN_M) return stop();
    const residual = this.rejoinCredit <= 0;
    const tolerance = Math.min(30,policy.heading_tolerance_deg);
    if (residual && (result.crossing || this.turnDoorGuard || hasLeasedAccess(areas)
      || !last.trusted || last.bridged || this.displayCourse?.samples<2
      || this.displayCourse?.timestamp!==last.timestamp
      || headingDifference(this.displayCourse.heading,point.heading)>tolerance
      || !legalWalkableConnection(previous,point,areas))) return;
    const uncertainty=stepUncertainty(point.accuracy,policy.gps_enabled?0:point.distanceSinceAnchor,policy);
    const raw=projectPointOnRoute([point.lng,point.lat],coordinates);
    const marker=projectPointOnRoute([result.geo.lng,result.geo.lat],coordinates);
    const window=policy.route_window_m;
    if (!raw || !marker || uncertainty===null || uncertainty>=policy.warning_uncertainty_m
      || raw.lateralDistanceM>localRecoveryRadius(policy)
      || marker.lateralDistanceM>(residual ? meters : .15) || ambiguousRejoin(raw,window) || ambiguousRejoin(marker,window)
      || headingDifference(point.heading,marker.heading)>tolerance
      || headingDifference(point.heading,raw.heading)>tolerance
      || raw.alongDistanceM<=marker.alongDistanceM
      || raw.alongDistanceM>=raw.totalDistanceM-policy.arrival_radius_m
      || boundaries.some(d=>d>=this.along-.05 && d<=raw.alongDistanceM+.05)
      || !legalRouteInterval(coordinates,this.along,raw.alongDistanceM,areas,doors)) return stop();
    // Spend no credit on a physical access crossing, or on its approach.
    if (result.crossing) return;
    const lag=raw.alongDistanceM-marker.alongDistanceM;
    if (residual && (lag>window || lag<MIN_FORWARD_M || raw.segmentIndex!==marker.segmentIndex
      || marker.alongDistanceM<=this.along || gap(result.geo,point)>window
      || !legalWalkableConnection(result.geo,point,areas))) return;
    const extra=Math.min(MAX_CATCH_UP_M,residual ? lag : Math.min(this.rejoinCredit,lag));
    let geo;
    if (residual) {
      const fraction=Math.min(1,extra/gap(result.geo,point));
      geo={lat:result.geo.lat+(point.lat-result.geo.lat)*fraction,
        lng:result.geo.lng+(point.lng-result.geo.lng)*fraction};
    } else {
      const [target]=sliceLineByDistance(coordinates,marker.alongDistanceM+extra,marker.alongDistanceM+extra);
      geo={lng:target[0],lat:target[1]};
    }
    if (gap(previous,geo)>meters + STRIDE_MARGIN_M || !legalWalkableConnection(previous,geo,areas)) return;
    if (!residual) this.rejoinCredit-=extra;
    result.geo=geo;
    result.catchUp=extra;
    result.corrected=true;
    result.matchedStride=true;
    traceNavigation('dr.rejoinProgress',{lag:raw.alongDistanceM-marker.alongDistanceM,extra,remaining:this.rejoinCredit});
  }

  // Follow the connector one measured stride at a time. A connector is
  // geometry correction only. It never advances an instruction or a door.
  rejoinStride(run, previous, measured, meters, coordinates, areas, doors, boundaries, policy) {
    if (run.areas!==areas || run.policy!==policy || run.doorIndex!==this.passedDoors
      || run.coordinates!==coordinates) {
      run.plan=null;
      run.areas=areas;
      run.policy=policy;
      run.doorIndex=this.passedDoors;
      run.coordinates=coordinates;
      run.failedAt=null;
    }
    if (this.pendingDoor && (!Number.isFinite(this.pendingDoor.routeM)
      || this.along>=this.pendingDoor.routeM*measured.totalDistanceM)) return null;
    const last=run.failedAt;
    if (last && gap(previous,last)<.1 && Math.abs(last.along-this.along)<.1
      && measured.alongDistanceM<last.retryAt) return null;
    const plan=run.plan ?? planWalkingRejoin(previous,measured,this.along,coordinates,areas,doors,boundaries,policy,run.observed);
    if (!plan) {
      run.failedAt={...previous,along:this.along,retryAt:Math.max(this.along+policy.route_window_m,measured.alongDistanceM+policy.route_window_m)};
      return null;
    }
    run.plan=plan;
    const from=[previous.lng,previous.lat];
    const point=plan.path[0];
    const distance=haversineMeters(from,point);
    const crossing=plan.observed && plan.path.length===2;
    const scale=distance<=meters+(crossing ? STRIDE_MARGIN_M : .0001) ? 1 : meters/distance;
    const geo={lng:from[0]+scale*(point[0]-from[0]),lat:from[1]+scale*(point[1]-from[1])};
    if (plan.observed && plan.path.length===2) {
      if (scale!==1 || liveCrossingGrant(previous,geo,areas,meters + STRIDE_MARGIN_M)!==plan.observed.grant) {
        run.plan=null;
        return null;
      }
    } else if (!legalWalkableConnection(previous,geo,areas)) {
      run.plan=null;
      return null;
    }
    if (scale===1) plan.path.shift();
    if (!plan.path.length) {
      this.rejoinCredit = Math.min(run.distance, Math.max(0,measured.alongDistanceM-plan.join));
      run.plan=null;
    }
    return {geo,corrected:true,matchedStride:true,rejoining:true};
  }

  // Keep the incoming course tied to this route and pending access. A legal
  // translated stride needs a second outgoing observation before correction.
  matchingTurn(point, origin, meters, coordinates, areas, policy, blocked, early) {
    const at = point.timestamp;
    const valid = course => course && course.samples >= 2 && course.timestamp < at
      && isFresh(course.timestamp,this.observationNow,policy.heading_max_age_ms);
    const tolerance = Math.min(30,policy.heading_tolerance_deg,getNavigationOptions().heading_stability_deg);
    if (!point.trusted || point.bridged || !hasLiveFloor(areas,this.observationFloor)
      || hasLeasedAccess(areas) || (this.pendingDoor && !this.liveDoor)
      || !isFresh(at,this.observationNow,policy.heading_max_age_ms)) {
      this.turnIncoming = null;
      return null;
    }
    const last = this.displayCourse;
    // The tracker resets on route/segment changes. MultiLineString coordinates
    // can be flattened into a fresh array on every observation.
    if (valid(last) && headingDifference(last.heading,point.heading) >= 30) {
      this.turnIncoming = {...last,gate:this.pendingDoor && doorIdentity(this.pendingDoor),
        floor:this.observationFloor};
    }
    const inbound = this.turnIncoming;
    if (!valid(inbound) || inbound.floor!==this.observationFloor
      || inbound.gate!==(this.pendingDoor && doorIdentity(this.pendingDoor))) {
      this.turnIncoming=null;
      return null;
    }
    if (!blocked && (!early || !last || last.timestamp<=inbound.timestamp
      || last.timestamp!==origin.timestamp || headingDifference(last.heading,point.heading)>tolerance
      || headingDifference(last.heading,inbound.heading)<30)) return null;
    const displacement = gap(origin,point);
    if (displacement<MIN_FORWARD_M || displacement>meters + STRIDE_MARGIN_M) return null;
    const bearing = bearingAtRouteM(coordinates,this.routeM);
    if (!Number.isFinite(bearing) || headingDifference(inbound.heading,bearing)>tolerance) return null;
    const stride = bearingAtRouteM([[origin.lng,origin.lat],[point.lng,point.lat]],0);
    if (!Number.isFinite(stride) || headingDifference(stride,point.heading)>tolerance) return null;
    // The usual straight-ahead tolerance can exceed a real bend (e.g. 45°).
    const exit = upcomingTurn(coordinates,this.along,bearing,point,point.heading,meters,
      {...policy,heading_tolerance_deg:tolerance});
    if (!exit || exit.lateralDistanceM>localRecoveryRadius(policy)
      || headingDifference(point.heading,exit.heading)>tolerance) return null;
    const signed = (to,from) => ((to-from+540)%360)-180;
    const actual = signed(point.heading,inbound.heading);
    const expected = signed(exit.heading,bearing);
    if (Math.abs(actual)<30 || actual*expected<=0 || Math.abs(actual-expected)>tolerance) return null;
    return exit;
  }

  // Once a measured stride crosses ahead of a delayed guide, follow the
  // observed route in order. The motion prefix carries no access rights.
  followMotion(previous, last, point, meters, coordinates, areas, doors, policy) {
    const budget = meters + STRIDE_MARGIN_M;
    const active = this.motionPrefix !== null;
    const prefix = this.motionPrefix ?? this.passedDoors;
    this.motionPrefix = null;
    if (!last?.trusted || last.bridged || !point.trusted || point.bridged || this.turnDoorGuard
      || !hasLiveFloor(areas,this.observationFloor) || point.timestamp<=last.timestamp
      || !isFresh(last.timestamp,this.observationNow,policy.heading_max_age_ms)
      || meters>POLICY_FIELDS.step_length_m[2] || gap(last,point)>budget) return;
    const gate = this.routeDoors?.[prefix];
    const crossing = matchesAccessGeometry(last,point,gate,areas);
    if (!crossing && (!active || !legalWalkableConnection(last,point,areas))) return;
    const measured = projectPointOnRoute([point.lng,point.lat],coordinates);
    const prior = projectPointOnRoute([last.lng,last.lat],coordinates);
    if (!prior || !measured || measured.alongDistanceM<=prior.alongDistanceM) return;
    const chord = bearingAtRouteM([[prior.geo.lng,prior.geo.lat],[measured.geo.lng,measured.geo.lat]],0);
    if (measured.lateralDistanceM>localRecoveryRadius(policy)
      || ambiguousRejoin(measured,policy.route_window_m)
      || !Number.isFinite(chord) || headingDifference(point.heading,chord)>policy.heading_tolerance_deg
      || measured.alongDistanceM<=this.along) return;
    this.motionPrefix = crossing ? prefix+1 : prefix;
    const foot = projectPointOnRoute([previous.lng,previous.lat],coordinates);
    if (!foot || ambiguousRejoin(foot,policy.route_window_m)) return null;
    const room = meters + MAX_CATCH_UP_M - foot.lateralDistanceM;
    const along = Math.min(measured.alongDistanceM,foot.alongDistanceM+room,this.along+meters+MAX_CATCH_UP_M);
    const routeM = along/measured.totalDistanceM;
    if (along<=this.along || !this.withinLocalLeg(areas,{routeM})
      || !legalRouteInterval(coordinates,this.along,along,areas,doors)) return null;
    const [[lng,lat]] = sliceLineByDistance(coordinates,along,along);
    const geo = {lng,lat};
    if (!legalWalkingFix(previous,geo,coordinates,areas,doors,budget,policy.marker_snap_m)) return null;
    const crosses = this.pendingDoor && crossedDoor(previous,geo,this.pendingDoor,areas);
    if (this.pendingDoor && routeM>=this.pendingDoor.routeM && !crosses) return null;
    if (crosses && (this.motionPrefix<=this.passedDoors || !this.liveDoor || hasLeasedAccess(areas))) return null;
    const guideProjection = {alongDistanceM:along,routeM,totalDistanceM:measured.totalDistanceM,lateralDistanceM:0};
    return {geo,corrected:true,matchedStride:true,guideProjection};
  }

  // Keep recent raw strides separate from the held marker. They have
  // no authority to move it until the current layout verifies the run.
  rememberStraight(previous, point, meters, areas, policy, coordinates) {
    const run = this.straightRun;
    this.straightRun = null;
    if (!run && this.walkDistance !== meters) return;
    if (!this.pendingDoor || !(this.doorGap || (this.distance > 0 && Number.isFinite(this.initialRouteM))) ||
        !this.walkEstimated || !this.walkTrustedPosition || this.walkStepAt !== point.timestamp ||
        !point.trusted || point.bridged || meters > POLICY_FIELDS.step_length_m[2] ||
        point.accuracy >= policy.warning_uncertainty_m || this.walkDeparture || this.drDeparture ||
        (areas !== null && (!this.liveDoor || !hasLiveFloor(areas, this.observationFloor))) ||
        !isFresh(point.timestamp, this.observationNow, policy.heading_max_age_ms)) return;

    const gate = doorIdentity(this.pendingDoor);
    const last = run?.steps.at(-1).point;
    const same = last && run.gate === gate && run.floor === this.observationFloor &&
      last.timestamp < point.timestamp && isFresh(last.timestamp, this.observationNow, policy.heading_max_age_ms);
    if (!same && this.walkDistance !== meters) return;
    const from = same ? last : previous;
    const stride = gap(from, point);
    if (Math.abs(stride - meters) > STRIDE_MARGIN_M || stride <= MIN_FORWARD_M) return;
    const direction = bearingAtRouteM([[from.lng,from.lat],[point.lng,point.lat]],0);
    const angle = headingDifference(direction, bearingAtRouteM(coordinates, this.routeM)) * Math.PI / 180;
    if (angle >= Math.PI/2 || meters * Math.sin(angle) > STRIDE_MARGIN_M ||
        headingDifference(point.heading, direction) > getNavigationOptions().heading_stability_deg) return;
    const steps = same ? run.steps : [];
    steps.push({from, point, meters, direction, stride, along:this.along});
    while (steps.length > 1 && (!isFresh(steps[0].point.timestamp, this.observationNow, policy.heading_max_age_ms) ||
        gap(steps[0].from, point) > policy.route_window_m)) steps.shift();
    this.straightRun = {steps, gate, floor:this.observationFloor};
  }

  recoverStraightStride(previous, point, meters, course, origin, coordinates, areas, policy, credit) {
    const steps = this.straightRun?.steps;
    const required = getNavigationOptions().heading_recovery_samples;
    // Leave a maturing batch to acceptStep so it cannot be spent twice.
    if (!steps || steps.length < required ||
        (!credit && this.walkHeading?.pending > 0 && this.walkHeading.samples + 1 >= required) ||
        freshWalkingFix(this.walkRecovery?.timestamp, this.observationNow) ||
        gap(previous, origin) > localRecoveryRadius(policy)) return null;
    const batch = credit === null ? steps : [steps.at(-1)];
    const first = batch[0];
    const balance = credit ?? 0;
    const start = projectPointOnRoute([first.from.lng, first.from.lat], coordinates);
    const measured = projectPointOnRoute([point.lng, point.lat], coordinates);
    if (!start || !measured || start.segmentIndex !== measured.segmentIndex ||
        Math.abs(start.alongDistanceM - first.along - balance) > STRIDE_MARGIN_M ||
        start.lateralDistanceM > localRecoveryRadius(policy) || measured.lateralDistanceM > localRecoveryRadius(policy) ||
        ambiguousRejoin(start, policy.route_window_m) || ambiguousRejoin(measured, policy.route_window_m) ||
        !legalWalkableConnection(first.from, point, areas)) return null;

    // Only signed progress on this straight counts. Subtract all progress
    // already displayed, never adding the pre-pause distance.
    let supported = first.along + balance;
    for (const {from, point:raw, meters:length, stride, direction} of batch) {
      const angle = headingDifference(direction, course) * Math.PI / 180;
      if (angle >= Math.PI/2 || length * Math.sin(angle) > STRIDE_MARGIN_M ||
          !legalWalkableConnection(from, raw, areas)) return null;
      supported += Math.min(length, stride) * Math.cos(angle);
    }
    const target = Math.min(supported, measured.alongDistanceM);
    if (target - this.along < meters - STRIDE_MARGIN_M || target - this.along > policy.route_window_m ||
        target >= start.totalDistanceM - policy.arrival_radius_m ||
        this.displayBoundaries.some(m => m >= first.along && m <= target) ||
        !legalRouteInterval(coordinates, first.along, target, areas)) return null;
    const advance = Math.min(target - this.along, meters + MAX_CATCH_UP_M);
    const next = this.along + advance;
    const [[lng, lat]] = sliceLineByDistance(coordinates, next, next);
    const room = Math.max(MAX_CATCH_UP_M, Math.sqrt(Math.max(0, (meters + MAX_CATCH_UP_M) ** 2 - advance ** 2)));
    const fraction = 1 - room / Math.max(room, gap(previous, origin));
    const geo = { lat: lat + (previous.lat - origin.lat) * fraction, lng: lng + (previous.lng - origin.lng) * fraction };
    if (!legalWalkableConnection(previous, geo, areas) || !legalWalkableConnection(geo, point, areas) ||
        !legalWalkableConnection(geo, {lng, lat}, areas)) return null;
    return {geo, next, remaining: Math.max(0, target - next), last: steps.at(-1).from};
  }

  // Integrate a trusted stride from the last confirmed station. Check the
  // chord of this step, including bends, instead of snapping the raw track
  // to the nearest leg. Only the audited route can supply a passage.
  orderedStride(previous, point, meters, coordinates, areas, policy) {
    const prior = this.routeStride;
    this.routeStride = null;
    this.rememberStraight(previous, point, meters, areas, policy, coordinates);
    const gate = this.pendingDoor;
    if (!gate || !this.liveDoor || !hasLiveFloor(areas,this.observationFloor) ||
        !point.trusted || point.bridged || this.turnDoorGuard || this.drDeparture || this.walkDeparture ||
        meters > POLICY_FIELDS.step_length_m[2] || point.accuracy >= policy.warning_uncertainty_m ||
        !isFresh(point.timestamp,this.observationNow,policy.heading_max_age_ms)) return null;
    const total = getLineDistanceMeters(coordinates);
    let next = this.along + meters;
    if (next >= total - policy.arrival_radius_m ||
        this.displayBoundaries.some((m,i)=>i>=this.routeDoors.length && m>=this.along && m<=next)) return null;
    const segment = sliceLineByDistance(coordinates,this.along,next);
    const start = segment[0], end = segment.at(-1);
    const origin = {lng:start[0],lat:start[1]};
    let geo = {lng:end[0],lat:end[1]};
    const budget = meters + STRIDE_MARGIN_M;
    const options = getNavigationOptions();
    const course = bearingAtRouteM([start,end],0);
    const signed = (angle,reference)=>((angle-reference+540)%360)-180;
    const error = signed(point.heading,course);
    if (!Number.isFinite(error) || Math.abs(error)>Math.min(options.heading_stability_deg,policy.heading_tolerance_deg)) return null;
    const continuous = prior && prior.context===this.context && prior.floor===this.observationFloor &&
      point.timestamp>prior.point.timestamp && point.timestamp-prior.point.timestamp<=policy.heading_max_age_ms;
    let last = continuous ? prior.point : previous;
    // Resume retains two positions. Measure displacement from the saved
    // sensor, while the already accepted station bounds visible progress.
    const resumed = !prior && this.walkEstimated && this.walkTrustedPosition && this.distance>0
      && this.walkStepAt===point.timestamp && this.walkDistance===meters
      && this.initialRouteM===this.routeM && this.snappedGeo && gap(this.snappedGeo,origin)<=STRIDE_MARGIN_M
      && gap(previous,origin)<=localRecoveryRadius(policy) && legalWalkableConnection(previous,point,areas);
    const anchor = resumed ? this.snappedGeo : previous;
    if (!legalWalkableConnection(previous,origin,areas)) return null;
    const lateralStep = meters * Math.abs(Math.sin(error * Math.PI / 180));
    const offset = gap(anchor, origin) > STRIDE_MARGIN_M;
    const credit = continuous ? prior.recovering : null;
    const sensor = this.unmatchedDr;
    // A translated turn can end the ordered run. Measure only the next
    // same-room stride against its raw predecessor, never against the
    // corrected marker. No gate or delayed distance can be consumed here.
    const relative = !continuous && this.strideHandoff?.point === sensor &&
      this.strideHandoff?.floor === this.observationFloor && this.walkEstimated &&
      this.walkHeading?.timestamp === previous.timestamp &&
      this.walkHeading?.samples >= options.heading_recovery_samples && sensor?.trusted && !sensor.bridged &&
      sensor.timestamp === previous.timestamp && point.timestamp > sensor.timestamp &&
      isFresh(sensor.timestamp, this.observationNow, policy.heading_max_age_ms) &&
      gap(previous, point) > budget && lateralStep <= STRIDE_MARGIN_M &&
      legalRouteInterval(coordinates, this.along, next, areas) && next < gate.routeM*total &&
      legalWalkableConnection(previous, geo, areas);
    if (relative) last = sensor;
    let recovering = 0;
    if ((offset && !relative) || (continuous && prior.recovering)) {
      const recovery = lateralStep <= STRIDE_MARGIN_M &&
        this.recoverStraightStride(previous, point, meters, course, origin, coordinates, areas, policy, credit);
      if (recovery) {
        last = recovery.last;
        geo = recovery.geo;
        next = recovery.next;
        recovering = recovery.remaining;
      } else if (offset) return null;
    }
    if (gap(anchor, geo) > budget) return null;
    const movement = gap(last,point);
    if (movement<=MIN_FORWARD_M || Math.abs(movement-meters)>STRIDE_MARGIN_M ||
        headingDifference(point.heading,bearingAtRouteM([[last.lng,last.lat],[point.lng,point.lat]],0))>
          options.heading_stability_deg) return null;
    const samples = continuous ? prior.samples+1 : 1;
    let lateral = 0, bias = error;
    if (lateralStep > STRIDE_MARGIN_M) {
      // On an established straight, integrate just the longitudinal part
      // of a short weave. Bound net sideways travel by one measured step.
      // Never spend such credit at a door, a fork or a corner.
      if (!continuous || prior.samples<options.heading_recovery_samples || next>=gate.routeM*total ||
          headingDifference(course,prior.course)>options.heading_stability_deg ||
          segment.some((p,i)=>i>0 && headingDifference(bearingAtRouteM([segment[i-1],p],0),course)>options.heading_stability_deg) ||
          !legalWalkableConnection(last,point,areas) || !legalWalkableConnection(origin,point,areas)
          || !legalRouteInterval(coordinates,this.along,next,areas)) return null;
      const angle=signed(error,prior.bias);
      if (Math.abs(angle)>options.heading_stability_deg) return null;
      bias=prior.bias;
      lateral=prior.lateral+meters*Math.sin(angle*Math.PI/180);
      if (Math.abs(lateral)>meters) return null;
      next=this.along+meters*Math.cos(angle*Math.PI/180);
      const [station]=sliceLineByDistance(coordinates,next,next);
      geo={lng:station[0],lat:station[1]};
      const projection=projectPointOnRoute([point.lng,point.lat],coordinates);
      if (!projection || projection.lateralDistanceM>localRecoveryRadius(policy) ||
          Math.abs(projection.alongDistanceM-next)>policy.route_window_m ||
          ambiguousRejoin(projection,policy.route_window_m) || gap(anchor,geo)>budget) return null;
    }
    let routePasses = 0;
    if (!legalRouteInterval(coordinates,this.along,next,areas)) {
      if (samples < options.heading_recovery_samples) return null;
      // A mapped access can be slightly inset. Require the actual transition
      // within this stride and the exact next credential, in route order.
      const prefix = [];
      for (const door of this.routeDoors.slice(this.passedDoors)) {
        prefix.push(door);
        const doors = certifiedRouteDoors(prefix,coordinates,gate.segmentId,this.observationFloor,areas,this.context);
        if (doors.length!==prefix.length) return null;
        if (legalRouteInterval(coordinates,this.along,next,areas,doors,true)) {
          routePasses = prefix.length;
          break;
        }
        if (door.routeM*total>next) break;
      }
      if (!routePasses) return null;
    } else if (next>=gate.routeM*total) {
      // An inset DAP may precede the actual boundary. Verify that the
      // very next stride can reach that seam; spend only this same-room
      // stride now. The crossing must be certified again when it happens.
      const doors=certifiedRouteDoors([gate],coordinates,gate.segmentId,this.observationFloor,areas,this.context);
      if (doors.length!==1 || !legalRouteInterval(coordinates,this.along,Math.min(total,next+meters),areas,doors,true)) return null;
    }
    this.routeStride = {point,samples,course,bias,lateral,recovering,context:this.context,floor:this.observationFloor};
    const guideProjection = {alongDistanceM:next,routeM:next/total,totalDistanceM:total,lateralDistanceM:0};
    return {geo,corrected:true,matchedStride:true,orderedStride:true,routePasses,guideProjection};
  }

  alignRouteSequence(input, progress, from, lastStep, sampleAt, sameFloor, interrupted, total, previousPasses) {
    const { coordinates, steps, currentStep, walkableAreas:areas, floor } = input;
    const step = steps?.[currentStep];
    const raw = input.gpsWalk?.dr ?? input.measurement;
    const policy = getNavigationPolicy();
    if (interrupted || !sameFloor || !['walk','walking'].includes(input.mode) || !step
      || step.type === 'stepChangeFloor' || (normalizeFloor(step.floor) ?? normalizeFloor(floor)) !== normalizeFloor(floor)
      || (normalizeFloor(raw?.floor) ?? normalizeFloor(floor)) !== normalizeFloor(floor)
      || !hasLiveFloor(areas,this.observationFloor) || this.alternateCrossing || this.translatedDeparture
      || this.walkDeparture || this.drDeparture || progress.drReroute) {
      this.routeSequence = null;
      return null;
    }
    if (sampleAt == null || sampleAt <= (lastStep ?? -Infinity)) return null;
    this.routeSequence = recordRouteStride(this.routeSequence,raw,
      input.gpsWalk?.distance ?? raw?.distanceSinceAnchor,sampleAt,this.observationNow,policy);
    const run = this.routeSequence;
    if (!run || from == null || this.along < from) return null;
    const gate = this.pendingDoor;
    const stride = run.steps.at(-1);
    if (gate && this.liveDoor && stride && matchesAccessGeometry(stride.from,raw,gate,areas)) {
      run.passage = { key:doorIdentity(gate), from:stride.from, point:raw };
    }
    const advanced = this.along - from;
    if (advanced > MIN_FORWARD_M && this.validStride && !this.geometryCorrection) run.agreementAt = sampleAt;
    if (!stride || progress.arrived || progress.askArrival || this.turnDoorGuard || this.stall?.reviewed
      || previousPasses !== this.passedDoors) return null;
    const ordinaryMotion = advanced > MIN_FORWARD_M && !this.geometrySample?.wallSlide;
    if (ordinaryMotion && advanced <= stride.length + STRIDE_MARGIN_M) return null;
    const proof = routeSequenceStation(run,coordinates,from,policy);
    const aligned = run.landmark && from < run.landmark.end;
    if (!proof || (!proof.landmark && (ordinaryMotion || (!aligned && (raw.accuracy < policy.warning_uncertainty_m
      || !isFresh(run.agreementAt,this.observationNow,policy.heading_max_age_ms)))))) return null;

    const next = proof.landmark ? proof.along : Math.max(this.along,proof.along);
    if (next >= total - policy.arrival_radius_m) return null;
    const gateM = gate?.routeM * total;
    if (gate && !this.liveDoor && gateM <= next) return null;
    // Landmark alignment can relocate the guide but cannot observe a door.
    // Ordinary recovery may spend a physically observed crossing once.
    const observed = run.passage;
    const carried = run.landmark?.gate;
    // At a turn immediately after an authorized gate, the raw track may
    // still project onto the approach. A verified turn can leave a bounded
    // continuation from the exact stopped station. Spend only the current
    // trusted stride, with the same live geometry and exact ordered door.
    const cornerCandidate = !proof.landmark && aligned && carried?.areas === areas && carried.from === from
      && gate && this.liveDoor && carried.key === doorIdentity(gate) && next <= run.landmark.along
      && isFresh(carried.timestamp,this.observationNow,policy.heading_max_age_ms)
      // Establish a full post-turn course independently of the stride we spend.
      && run.steps.filter(step=>step.from.timestamp >= carried.timestamp).length
        > getNavigationOptions().heading_recovery_samples;
    const [station] = cornerCandidate ? sliceLineByDistance(coordinates,from,from) : [];
    const cornerStride = station && gap(raw,{lng:station[0],lat:station[1]}) <= localRecoveryRadius(policy)
      && legalRouteInterval(coordinates,from,next,areas,
        certifiedRouteDoors([gate],coordinates,gate.segmentId,this.observationFloor,areas,this.context),true);
    const crossing = !proof.landmark && gate && this.liveDoor && (cornerStride || (observed?.key === doorIdentity(gate)
      && isFresh(observed.point.timestamp,this.observationNow,policy.heading_max_age_ms)
      && matchesAccessGeometry(observed.from,observed.point,gate,areas)));
    const door = crossing ? certifiedRouteDoors([gate],coordinates,gate.segmentId,this.observationFloor,areas,this.context) : [];
    let target = !crossing && gate && gateM >= from ? Math.min(next,gateM - .001) : next;
    if (target < (proof.landmark ? from : this.along) || this.displayBoundaries.some((m,i)=>i>=this.routeDoors.length && m>=from && m<=target)) return null;
    const history = this.routeDoors.slice(0,this.passedDoors);
    const passed = history.length
      ? certifiedRouteDoors(history,coordinates,step.segmentId,this.observationFloor,areas,this.context) : [];
    const consume = door.length === 1 && legalRouteInterval(coordinates,from,target,areas,door,true);
    if (!consume && !legalRouteInterval(coordinates,from,target,areas,passed)) {
      if (proof.landmark) return null;
      const stopped = {};
      legalRouteInterval(coordinates,from,target,areas,passed,false,stopped);
      target = stopped.atM - .001;
      if (!(target > this.along) || !legalRouteInterval(coordinates,from,target,areas,passed)) return null;
    }
    if (target - this.along <= MIN_FORWARD_M && !proof.landmark) return null;

    const [position] = sliceLineByDistance(coordinates,target,target);
    const geo = {lng:position[0],lat:position[1]};
    this.along = target;
    this.routeM = target/total;
    this.snappedGeo = geo;
    this.validStride = false;
    this.walkIssue = null;
    this.walkDrAt = sampleAt;
    this.lateralFix = null;
    // Only verified forward progress retires the old geometry stall.
    if (target > from + MIN_FORWARD_M) {
      this.stall = null;
      if (!proof.landmark) run.agreementAt = sampleAt;
    }
    if (proof.landmark) {
      run.landmark = proof.landmark;
      if (gate && this.liveDoor && target === gateM - .001) {
        const boundary = certifiedRouteDoors([gate],coordinates,gate.segmentId,this.observationFloor,areas,this.context);
        if (boundary.length === 1 && legalRouteInterval(coordinates,target,next,areas,boundary,true)) {
          run.landmark.gate = {key:doorIdentity(gate),from:target,areas,timestamp:sampleAt};
        }
      }
    }
    if (consume) {
      run.passage = null;
      this.passedDoors++;
      this.pendingDoor = this.routeDoors[this.passedDoors];
      this.doorGap = false;
      traceNavigation('door.accepted',{doorId:gate.doorId,accessId:gate.accessId,segment:gate.segmentId,
        floor,fromAreaId:gate.fromAreaId,toAreaId:gate.toAreaId,direction:'forward',order:this.passedDoors});
    }
    const projection = {alongDistanceM:target,routeM:this.routeM,totalDistanceM:total,lateralDistanceM:0};
    progress.nextStep = getNavigationProgress(geo,steps,currentStep,coordinates,{projection}).nextStep;
    progress.preserveDr = true;
    traceNavigation('dr.routeSequence',{along:from,next:target,landmark:Boolean(proof.landmark),crossing:consume});
    return geo;
  }

  constrainDr(point, coordinates, meters, areas, doors, boundaries) {
    const [start] = sliceLineByDistance(coordinates, this.along, this.along);
    const previous = this.drGeometryPosition ?? this.snappedGeo ?? (start && { lng: start[0], lat: start[1] });
    if (!isNavigationGeo(point) || !isNavigationGeo(previous) || !Number.isFinite(point.heading)
      || !Number.isFinite(point.accuracy) || point.accuracy < 0 || !Number.isFinite(point.timestamp)
      || !Number.isFinite(meters) || meters <= 0) {
      traceNavigation('dr.gate',{reason:'invalid-geometry-input',point,previous,meters});return null;
    }
    // Keep the sensor track independent of a blocked marker. Prefer its
    // continuous route history over translating an exit stride to the entrance.
    const policy = getNavigationPolicy();
    const last = this.unmatchedDr;
    const budget = meters + STRIDE_MARGIN_M;
    const relative = areas && last && gap(previous, point) > budget && gap(last,point) <= budget;
    const following = relative || (this.pendingDoor && !this.liveDoor && !last);
    const priorStride = this.routeStride;
    const ordered = this.orderedStride(previous,point,meters,coordinates,areas,policy);
    this.strideHandoff = null;
    const guide = ordered ?? (following
      ? this.followMotion(previous,relative ? last : previous,point,meters,coordinates,areas,doors,policy) : undefined);
    if (!following) this.motionPrefix = null;
    const raw = relative ? { ...point, lng: previous.lng + (point.lng - last.lng),
      lat: previous.lat + (point.lat - last.lat) } : point;
    // A translated step can keep landing at the same blocked point. Only
    // reuse a rejection, and only inside the exact live snapshot and leg.
    const rejected = this.stall?.rejected;
    const repeated = relative && rejected && rejected.areas===areas && rejected.previous===previous
      && rejected.along===this.along && rejected.gate===this.pendingDoor?.accessId
      && rejected.live===this.liveDoor && rejected.policy===policy && rejected.coordinates===coordinates
      && Math.abs(rejected.meters-meters)<1e-6 && gap(rejected.raw,raw)<1e-5
      && headingDifference(rejected.raw.heading,raw.heading)<.001
      && point.timestamp-rejected.at<policy.heading_max_age_ms;
    let result = guide;
    if (guide === undefined) {
      result = repeated ? null : constrainWalkingDr({raw, previous, areas, coordinates, along:this.along,
        meters, doors, boundaries, policy});
    }
    if (result && (isLocalGeometry(areas) || hasLeasedAccess(areas)) && this.routeDoors?.length
      && !this.withinLocalLeg(areas,projectPointOnRoute([result.geo.lng,result.geo.lat],coordinates))) {
      traceNavigation('dr.gate',{reason:'local-door-boundary',accessId:this.pendingDoor?.accessId});
      result = null;
    }
    // Keep evidence from the sensor independent of the constrained marker.
    // A blocked observation can trigger recovery or review, never a route origin.
    const options = getNavigationOptions();
    if (relative && !ordered) this.closeRejoinGap(previous,point,last,result,meters,coordinates,areas,doors,boundaries,policy);
    else this.rejoinCredit=0;
    // Replaying a displacement at a corrected entrance can manufacture a
    // crossing. A real fix or a new observation at the marker can resume it.
    const guarded = this.turnDoorGuard && this.pendingDoor && this.turnDoorGuard===doorIdentity(this.pendingDoor);
    const turnEntry = this.stall?.turnEntry;
    // A translated stride is insufficient on its own. The immediately
    // preceding raw step must have crossed the expected rooms at this turn.
    const corroboratedTurn = guarded && relative && result?.orderedOpening && this.liveDoor
      && turnEntry?.areas === areas && turnEntry.point === last
      && point.trusted && !point.bridged && point.timestamp > last.timestamp
      && isFresh(last.timestamp,this.observationNow,policy.heading_max_age_ms)
      && headingDifference(last.heading,point.heading) <= options.heading_stability_deg
      && legalWalkableConnection(last,point,areas);
    if (guarded && result && (relative || result.corrected)
      && crossedDoor(previous,result.geo,this.pendingDoor,areas) && !corroboratedTurn) {
      traceNavigation('dr.gate',{reason:'unverified-turn-crossing',accessId:this.pendingDoor.accessId});
      result=null;
    }
    const continuingTurn = guarded && !corroboratedTurn && relative && this.stall?.turnDoor;
    const blocked = continuingTurn || !result || result.wallSlide || (this.stall?.plan && !result.crossing);
    const at = point.timestamp;
    const early = !blocked && relative && this.liveDoor && !result.corrected && !result.crossing
      && last.trusted && !last.bridged && doors[0]>this.along && doors[0]-this.along<=policy.route_window_m;
    const immediate = this.matchingTurn(point,relative ? last : previous,meters,coordinates,areas,policy,
      !result || result.wallSlide || (continuingTurn && this.stall.fastTurn),early);
    const anticipate = early && immediate && immediate.alongDistanceM>doors[0]
      && immediate.alongDistanceM-doors[0]<=policy.route_window_m;
    if (guide === undefined && (blocked || anticipate) && point.trusted && !point.bridged && hasLiveFloor(areas,this.observationFloor)
      && meters <= POLICY_FIELDS.step_length_m[2] + STRIDE_MARGIN_M && isFresh(at,this.observationNow,policy.heading_max_age_ms)) {
      const prior = this.stall;
      const continuous = prior && at>prior.at && at-prior.at<=policy.heading_max_age_ms
        && headingDifference(prior.heading,point.heading)<=options.heading_stability_deg
        && gap(prior.raw,point)>MIN_FORWARD_M && gap(prior.raw,point)<=budget;
      const run = continuous ? prior : {since:at,heading:point.heading,count:0,distance:meters};
      if (continuous) {
        run.distance+=Math.min(meters,gap(prior.raw,point));
        const grant=prior.snapshot===areas && !legalWalkableConnection(prior.raw,point,areas)
          && liveCrossingGrant(prior.raw,point,areas,budget);
        if (grant && !this.routeDoors?.some(d=>d.accessId===grant.accessId || d.doorId===grant.doorId)) {
          run.observed={areas,grant,a:prior.raw,b:point,budget};
          run.failedAt=null;
        }
      }
      if (run.observed && (run.observed.areas!==areas || at-run.observed.b.timestamp>policy.heading_max_age_ms)) {
        run.observed=null;
        run.plan=null;
      }
      run.snapshot=areas;
      if (!repeated) run.rejected=result ? null : {areas,previous,along:this.along,gate:this.pendingDoor?.accessId,
        live:this.liveDoor,policy,coordinates,meters,raw,at};
      this.stall = Object.assign(run,{at,raw:point,count:run.count+1});
      const stable = run.count>=options.heading_recovery_samples;
      if (stable || immediate) {
        const nearest = projectPointOnRoute([point.lng,point.lat],coordinates);
        const fast = immediate && nearest
          && !ambiguousRejoin(nearest,policy.route_window_m);
        const measured = fast ? {...immediate,candidates:nearest.candidates} : nearest;
        const uncertainty = stepUncertainty(point.accuracy,policy.gps_enabled?0:point.distanceSinceAnchor,policy);
        const offset = measured?.lateralDistanceM;
        const drift = gap(previous,point);
        const guideAlong=this.along;
        const lag = measured ? measured.alongDistanceM-guideAlong : null;
        const reliable = measured && uncertainty!==null && uncertainty<policy.warning_uncertainty_m;

        // The planner clips the connector at the next boundary and local
        // window. Resetting the course must not strand an already lagging guide.
        const following = (stable || fast) && reliable && lag>MIN_FORWARD_M
          && !freshWalkingFix(this.walkRecovery?.timestamp,this.observationNow)
          && !freshWalkingFix(this.walkDeparture?.timestamp,this.observationNow) && offset<=localRecoveryRadius(policy)
          && !ambiguousRejoin(measured,policy.route_window_m)
          && headingDifference(point.heading,measured.heading)<=Math.min(policy.heading_tolerance_deg,45);
        const bearing=bearingAtRouteM(coordinates,this.routeM);
        const aligned=headingDifference(point.heading,bearing)<=policy.heading_tolerance_deg;
        // The constrained marker may still be on the incoming leg. Only the
        // first nearby turn can explain a stable track on the outgoing leg.
        const exit=following && lag<=2*policy.route_window_m && (fast ? immediate :
          !aligned && upcomingTurn(coordinates,this.along,bearing,point,point.heading,meters,policy));
        const turn=exit && exit.segmentIndex===measured.segmentIndex
          && Math.abs(exit.alongDistanceM-measured.alongDistanceM)<.05;
        const gateAhead=this.pendingDoor && measured && this.pendingDoor.routeM*measured.totalDistanceM<=measured.alongDistanceM;
        const approach=turn && gateAhead
          && boundaries.filter(d=>d>=this.along && d<=measured.alongDistanceM).length===1
          && approachTurnDoor(previous,measured,meters,this.along,coordinates,areas,doors,policy);
        const entry = !anticipate && stable && reliable && !turn && !guarded
          && recoverDoorApproach(previous,measured,point.heading,meters,this.along,coordinates,areas,doors,policy);
        const onCourse=following && (!gateAhead || this.liveDoor)
          && (turn ? !gateAhead : stable && aligned);
        const rejoin = !anticipate && !entry && onCourse && this.rejoinStride(run,previous,measured,meters,
          coordinates,areas,doors,boundaries,policy);
        if (!rejoin) run.plan=null;
        if (fast && turn && !run.fastTurn && (approach || rejoin)) {
          run.fastTurn=true;
          traceNavigation('dr.turnCorrection',{bearing,heading:point.heading,
            exit:exit.heading,guideAlong,doorId:this.pendingDoor?.doorId,early:Boolean(anticipate)});
        }
        if (approach) {
          run.turnDoor=true;
          this.turnDoorGuard=doorIdentity(this.pendingDoor);
          // This is corroboration only. The next stride still has to pass
          // the exact live opening check before it can spend the grant.
          const priorRaw = this.routeSequence?.point;
          const priorProjection = priorRaw && projectPointOnRoute([priorRaw.lng,priorRaw.lat],coordinates);
          if (approach.ready && priorRaw?.trusted && !priorRaw.bridged && priorRaw.timestamp < at
            && isFresh(priorRaw.timestamp,this.observationNow,policy.heading_max_age_ms)
            && gap(priorRaw,point) <= budget && measured.lateralDistanceM <= budget
            && priorProjection && priorProjection.lateralDistanceM <= budget
            && !ambiguousRejoin(priorProjection,policy.route_window_m)
            && crossedDoor(priorRaw,point,this.pendingDoor,areas)
            && !liveCrossingGrant(priorRaw,point,areas,budget)) run.turnEntry = {areas,point};
          this.along=approach.along;
          this.routeM=this.along/measured.totalDistanceM;
          result={geo:approach.geo,corrected:true,matchedStride:true,rejoining:true};
          if (approach.ready && !run.reviewed) run.reviewed=this.reviewDeparture=true;
        } else if (anticipate) this.stall=null;
        else if (entry) result = {geo:entry,corrected:true,matchedStride:true};
        else if (rejoin) result = rejoin;
        else if (!run.reviewed && at-run.since>=blockedReviewMs && drift>policy.route_window_m)
          run.reviewed = this.reviewDeparture = true;
        const decision=approach ? (approach.ready?'verify-door':'turn-approach')
          : entry?'approach':rejoin?'rejoin':this.reviewDeparture?'review':run.reviewed?'held':'waiting';
        if (decision!==run.decision || run.count%10===0)
          traceNavigation('dr.blockedRecovery',{offset,drift,steps:run.count,uncertainty,lag,
            measuredAlong:measured?.alongDistanceM,guideAlong,correctedAlong:this.along,decision,bearing,
            heading:point.heading,measuredHeading:measured?.heading,doorId:this.pendingDoor?.doorId,accessId:this.pendingDoor?.accessId});
        run.decision=decision;
      }
    } else this.stall = null;
    // A translated sensor stride may still be a legal observation. Never
    // use a wall slide, route projection or blocked position as evidence.
    const stride = result ? gap(previous, result.geo) : 0;
    this.validStride = Boolean(result && !result.corrected && point.trusted && !point.bridged
      && hasLiveFloor(areas, this.observationFloor)
      && stride > MIN_FORWARD_M && stride <= Math.min(meters, POLICY_FIELDS.step_length_m[2]) + STRIDE_MARGIN_M);
    if (!this.validStride) this.departureDoor = null;
    if (result?.crossing) {
      const {doorId, accessId} = result.crossing;
      const gate = this.pendingDoor;
      this.alternateCrossing = !this.liveDoor || gate?.doorId !== doorId || gate?.accessId !== accessId
        || !crossedDoor(previous, result.geo, gate, areas);
      this.departureDoor = this.alternateCrossing && this.validStride ? {
        areas, at:point.timestamp,
        observedBranch: !relative && !this.routeDoors?.some(door=>door.accessId===accessId)
          && Boolean(liveCrossingGrant(previous,point,areas,budget))
      } : null;
      this.drEvidence = null;
      traceNavigation('dr.crossing', {doorId, accessId, alternate:this.alternateCrossing});
    }
    if (!relative && result && !result.corrected) this.turnDoorGuard=null;
    // A translated step is already outside the raw stride budget. Closing
    // the remaining gap must not silently spend a second step.
    if (relative && result && !result.corrected && legalWalkableConnection(previous,point,areas)) {
      const measured = projectPointOnRoute([point.lng,point.lat],coordinates);
      const local = projectPointOnRoute([result.geo.lng,result.geo.lat],coordinates);
      const advance = measured && local ? Math.abs(measured.alongDistanceM-local.alongDistanceM) : Infinity;
      const distance = gap(result.geo,point);
      if (advance<=meters && distance>0 && distance<=policy.marker_snap_m
        && legalWalkableConnection(result.geo,point,areas)) {
        // At the same station, spend remaining stride length sideways.
        // The final geodesic check below also covers non-orthogonal motion.
        const lateralRoom = Math.sqrt(Math.max(0,(meters + MAX_CATCH_UP_M) ** 2 - stride ** 2));
        const fraction = Math.min(lateralRoom / distance, advance > MAX_CATCH_UP_M ? MAX_CATCH_UP_M / advance : 1);
        const geo={lat:result.geo.lat+(point.lat-result.geo.lat)*fraction,
          lng:result.geo.lng+(point.lng-result.geo.lng)*fraction};
        if (fraction > 0 && !result.crossing && !ambiguousRejoin(measured,policy.route_window_m)
          && !ambiguousRejoin(local,policy.route_window_m)
          && !boundaries.some(m=>m>=this.along-.05 && m<=measured.alongDistanceM+.05)
          && gap(previous,geo)<=budget && legalWalkableConnection(previous,geo,areas)) {
          result.geo=geo;
          result.corrected=true;
          this.validStride=false;
        }
      }
    }
    if (!ordered && relative && priorStride?.point === last && priorStride.samples >= options.heading_recovery_samples &&
        priorStride.floor === this.observationFloor && point.timestamp > last.timestamp &&
        isFresh(last.timestamp, this.observationNow, policy.heading_max_age_ms) && result &&
        !result.wallSlide && !result.rejoining && !result.approach && !this.alternateCrossing &&
        stride > MIN_FORWARD_M && stride <= budget && hasLiveFloor(areas, this.observationFloor)) {
      this.strideHandoff = {point, floor:this.observationFloor};
    }
    this.unmatchedDr = areas && (!result || result.matchedStride || relative) ? point : null;
    if (ordered && result && gap(ordered.geo,point)<=MIN_FORWARD_M) this.unmatchedDr = null;
    if (!result || result.corrected || relative) {
      const geo = result?.geo ?? previous;
      const correction = gap(point, geo);
      if (!result && !repeated) traceNavigation('dr.departureBlocked',{reason:'no-legal-step',previous,point,meters});
      this.geometryCorrection = { lat: geo.lat, lng: geo.lng, timestamp: point.timestamp, correction, expected: { lat: point.lat, lng: point.lng } };
      if (!this.validStride) this.drEvidence = this.drCourse = this.drDeparture = this.drOffset = null;
      if (!result) {
        this.walkIssue = 'waiting';
        this.walkDrAt = null;
        this.walkHeading = null;
        return null;
      }
    }
    const [guideStation] = result.orderedOpening && (!relative || corroboratedTurn)
      ? sliceLineByDistance(coordinates,this.along,this.along) : [];
    const orderedOpening = guideStation && hasLiveFloor(areas,this.observationFloor) && legalWalkableConnection(previous,
      {lng:guideStation[0],lat:guideStation[1]},areas) ? previous : null;
    const estimate = { ...point, ...result.geo, orderedOpening, corroboratedTurn:orderedOpening && corroboratedTurn, orderedStride:result.orderedStride, routePasses:result.routePasses, guideProjection:result.guideProjection, catchUp:result.catchUp, rejoining:result.rejoining, approach: result.approach, wallSlide: result.wallSlide === true,
      routeConstrained: areas === null, accuracy: point.accuracy + (this.geometryCorrection?.correction ?? 0) };
    this.drGeometryPosition = this.geometrySample = estimate;
    // Keep a legal corrected marker even before direction samples qualify to
    // advance the current instruction.
    if (result.corrected) this.snappedGeo = { ...result.geo };
    if (result.rejoining || result.guideProjection) {
      this.estimatedNear=false;
      this.walkIssue = null;
      this.walkDrAt = point.timestamp;
      // Following a measured stride already spent its distance. Keep the
      // observed course for the handoff back to ordinary step acceptance.
      this.walkHeading = result.guideProjection
        ? {...nextCourse(this.walkHeading, point.heading, point.timestamp, this.observationNow, policy), pending:0}
        : null;
      return null;
    }
    return estimate;
  }

  // Match progress within a short window, but measure departure from the whole
  // active floor leg. A window edge is not evidence that the user left the path.
  observeDrDeparture(point, heading, coordinates, policy, now, areas) {
    this.drOffset = null;
    if (!Number.isFinite(heading) || !isNavigationGeo(point) || point.trusted === false || point.bridged) {
      this.drEvidence = this.drCourse = null;
      this.drDeparture = null;
      traceNavigation('dr.departureBlocked',{reason:'untrusted-heading-or-position',heading,point});
      return null;
    }
    const { heading_recovery_samples } = getNavigationOptions();
    this.drCourse = nextCourse(this.drCourse, heading, point.timestamp, now, policy);
    const nearest = projectPointOnRoute([point.lng, point.lat], coordinates);
    // A lateral course can move the marker even when it cannot advance the
    // current instruction. Preserve reverse-walking protection on the line.
    const verified = this.geometrySample === point && !point.routeConstrained;
    const angle = nearest && headingDifference(heading, nearest.heading);
    // Display confirmed cross-track steps on verified ground without
    // granting them progress or relaxing the reroute uncertainty check.
    const lateral = verified && angle >= 75 && angle <= 105;
    const release = Math.min(policy.marker_snap_m,
      lateral ? policy.step_length_m * (heading_recovery_samples - 1) : Infinity);
    // A verified translated stride still has a legal physical position.
    // Track outward travel from the active leg, including the approach to
    // the corridor boundary, without authorizing a request inside it.
    const freshStride = this.validStride && verified && isFresh(point.timestamp,now,policy.heading_max_age_ms);
    const lateralCourse = freshStride && this.along>0
      && hasLiveFloor(areas,this.observationFloor) && !hasLeasedAccess(areas)
      && angle>policy.heading_tolerance_deg && angle<reverseLimit(policy);
    const station = lateralCourse && sliceLineByDistance(coordinates,this.along,this.along)[0];
    const departing = Boolean(station && legalWalkableConnection({lng:station[0],lat:station[1]},point,areas));
    this.translatedDeparture = departing && Boolean(this.geometryCorrection);
    if (this.translatedDeparture || (!this.geometryCorrection && nearest && nearest.lateralDistanceM > release
      && this.drCourse.samples >= heading_recovery_samples && (angle <= 90 || verified))) {
      this.drOffset = { lat: point.lat, lng: point.lng };
      this.snappedGeo = this.drOffset;
      this.walkIssue = null;
      this.walkDrAt = point.timestamp;
    }
    // Drift is accumulated in the sensor service only in GPS mode. In blind
    // mode the measurement carries anchor accuracy and walked distance.
    const uncertainty = stepUncertainty(point.accuracy,
      policy.gps_enabled ? 0 : point.distanceSinceAnchor, policy);
    const offset = nearest?.lateralDistanceM;
    const reliable = nearest && uncertainty !== null && uncertainty < policy.warning_uncertainty_m;
    const outside = reliable && offset > policy.reroute_distance_m;
    const clear = outside && offset - uncertainty > policy.reroute_distance_m;
    if (freshStride && reliable && !outside) this.departureReview = null;
    const observedBranch = this.departureDoor?.observedBranch && this.departureDoor.areas === areas
      && isFresh(this.departureDoor.at,now,policy.measurement_max_age_ms);
    const evidence = freshStride && reliable && (outside || departing || observedBranch)
      ? this.confirmDrDeparture(point, nearest, uncertainty, policy, areas, departing) : null;
    if (!evidence) this.drEvidence = null;
    const noLiveAccess = isLocalGeometry(areas) || hasLeasedAccess(areas);
    const earlyBranch = evidence?.reason === 'observed-branch-departure';
    const competing = evidence?.reason === 'competing-route-legs';
    if (noLiveAccess || competing || (!outside && !earlyBranch) || (!clear && !evidence?.confirmed)) {
      this.drDeparture = null;
      this.reviewDeparture = outside && Boolean(evidence?.review);
      if (this.reviewDeparture && competing && hasLiveFloor(areas,this.observationFloor)
        && !hasLeasedAccess(areas)) this.departureReview = areas;
      const reason = noLiveAccess ? 'no-live-access' : !nearest ? 'no-route-projection' : uncertainty === null ? 'invalid-uncertainty'
        : !reliable ? 'uncertainty-limit' : evidence?.reason ?? 'insufficient-offset';
      traceNavigation('dr.departureBlocked',{reason,offset,uncertainty,warningLimit:policy.warning_uncertainty_m,
        rerouteDistance:policy.reroute_distance_m,samples:this.drCourse.samples,review:this.reviewDeparture});
      return null;
    }
    // Motion perpendicular to the line can trigger a reroute, but cannot advance
    // an instruction along the old route. Never turn this estimate into a GPS fix.
    if (this.drCourse.samples < heading_recovery_samples) {
      traceNavigation('dr.departureBlocked',{reason:'course-samples',samples:this.drCourse.samples,required:heading_recovery_samples,offset:nearest.lateralDistanceM,uncertainty});return null;
    }
    this.snappedGeo = { lat: point.lat, lng: point.lng };
    this.walkDrAt = point.timestamp;
    this.walkIssue = null;
    this.walkEstimated = true;
    this.estimatedNear = false;
    this.drDeparture ??= { since: point.timestamp };
    this.drDeparture.corroborated = !clear;
    this.drDeparture.viaDoor = !clear && ['alternate-door-departure','observed-branch-departure'].includes(evidence.reason);
    this.drDeparture.latest = { ...this.snappedGeo, timestamp: point.timestamp, accuracy: uncertainty };
    this.drDeparture.nearest = nearest.geo;
    traceNavigation('dr.departureEligible',{reason:clear?'clear-offset':evidence.reason,origin:this.drDeparture.latest,nearest:nearest.geo,offset:nearest.lateralDistanceM,uncertainty,samples:this.drCourse.samples});
    return this.drDeparture.latest;
  }

  // Additional evidence when the absolute uncertainty overlaps the route.
  // Compare the increase in distance from the WHOLE leg with drift accrued
  // during this course. Never reset the sensor anchor or shrink its accuracy.
  confirmDrDeparture(point, nearest, uncertainty, policy, areas, departing) {
    const options = getNavigationOptions();
    const offset = nearest.lateralDistanceM;
    // Only a continuously connected lateral course may retain the in-room
    // part of the run. A revoked connector or return discards that history.
    const branch = this.departureDoor?.observedBranch && this.departureDoor.areas === areas
      && isFresh(this.departureDoor.at,point.timestamp,policy.measurement_max_age_ms);
    const prior = this.drEvidence?.fromLeg && !departing && !branch ? null : this.drEvidence;
    const at = point.timestamp;
    const moved = prior ? gap(prior.last, point) : 0;
    const continuous = prior && this.drCourse.samples > 1 && at > prior.last.timestamp
      && at - prior.last.timestamp <= policy.heading_max_age_ms && moved > MIN_FORWARD_M
      && moved <= POLICY_FIELDS.step_length_m[2] + STRIDE_MARGIN_M
      && headingDifference(point.heading, bearingAtRouteM([[prior.last.lng, prior.last.lat],
        [point.lng, point.lat]], 0)) <= options.heading_stability_deg;
    const run = continuous ? prior : { firstOffset:offset, uncertainty, distance:0, samples:0,
      fromLeg:offset<=policy.reroute_distance_m };
    if (continuous) run.distance += moved;
    run.last = point;
    this.drEvidence = run;
    // Below the ordinary corridor threshold require an independently
    // observed, non-route public access and outward motion after that access.
    const gain = offset - run.firstOffset;
    const drift = Math.max(uncertainty - run.uncertainty, run.distance * policy.drift_per_meter);
    if (branch && gain >= Math.min(OBSERVED_BRANCH_DISTANCE_M,policy.reroute_distance_m)
      && gain > drift && gain >= run.distance * Math.cos(Math.min(30,options.heading_stability_deg)*Math.PI/180)
      && departureReady(this.drCourse.samples,at-this.departureDoor.at,options.heading_recovery_samples)
      && !ambiguousProjection(nearest,nearest,policy.route_window_m)) {
      return {confirmed:true,review:false,reason:'observed-branch-departure'};
    }
    // Dwell and sample-count gates for uncorroborated motion start outside the corridor.
    if (offset<=policy.reroute_distance_m) {
      run.since=null;
      run.samples=0;
      return {confirmed:false,review:false,reason:'insufficient-offset'};
    }
    run.since??=at;
    run.samples++;
    // A recent alternate passage is supporting evidence only within its
    // own live snapshot. It never advances the ordered guide doors.
    const recentDoor = this.departureDoor && this.departureDoor.areas === areas
      && isFresh(this.departureDoor.at, at, policy.measurement_max_age_ms);
    const elapsed = at - run.since;
    const stable = departureReady(run.samples, elapsed, options.heading_recovery_samples);
    const ambiguous = ambiguousProjection(nearest, nearest, policy.route_window_m);
    // The offset test admits a sample. With overlapping uncertainty the
    // independent evidence must still demonstrate sustained outward travel.
    const outward = gain > policy.reroute_distance_m + drift
      && gain >= run.distance * Math.cos(Math.min(30, options.heading_stability_deg) * Math.PI / 180);
    const diverged = recentDoor && gain > policy.route_window_m + drift;
    const confirmed = stable && !ambiguous && (outward || Boolean(diverged));
    // Stable competing legs merit the existing review at the ordinary
    // confirmation dwell. This evidence cannot select a reroute origin.
    const review = !confirmed && stable
      && (ambiguous || (elapsed >= policy.measurement_max_age_ms && Math.abs(gain) <= policy.route_window_m));
    const reason = ambiguous ? 'competing-route-legs' : !confirmed ? 'awaiting-outward-motion'
      : diverged ? 'alternate-door-departure' : 'sustained-outward-motion';
    traceNavigation('dr.departureEvidence',{reason,offset,gain,drift,stable,elapsed,samples:run.samples,uncertainty});
    return { confirmed, reason, review };
  }

  confirmWalkingDeparture(fix, now, policy, offset = null) {
    if (!freshWalkingFix(fix.timestamp, now) || fix.accuracy > policy.reroute_gps_accuracy_m) {
      this.walkDeparture = null;
      return false;
    }
    const previous = this.walkDeparture;
    const seconds = previous ? (fix.timestamp - previous.timestamp) / 1000 : 0;
    const consistent = previous && seconds > 0 && seconds <= WALK_FIX_INTERVAL_MS / 1000
      && haversineMeters([fix.lng, fix.lat], [previous.lng, previous.lat])
        <= seconds * WALK_SPEED_MPS + fix.accuracy + previous.accuracy;
    const since = consistent ? previous.since : fix.timestamp;
    const samples = consistent ? previous.samples + 1 : 1;
    this.walkDeparture = { ...fix, since, samples, offset };
    // With only two observations, require a clean outward trend or a fix
    // whose accuracy circle is entirely outside the corridor. No extra timer.
    const uncertain = samples === 2 && offset !== null && offset - fix.accuracy <= policy.reroute_distance_m
      && (Math.max(previous.accuracy, fix.accuracy) > policy.reroute_gps_accuracy_m / 2 || offset <= previous.offset);
    return departureReady(samples, fix.timestamp - since, uncertain ? getNavigationOptions().gps_recovery_samples : 0);
  }

  trackGpsRun(fix, previous) {
    this.unmatchedDistance = 0;
    if (!this.withinStationaryRun(fix)
      || !freshWalkingFix(previous?.timestamp, fix.timestamp)) {
      this.stationary = { origin: fix, frozen: false, course: null, atStart: this.along <= STATIONARY_RADIUS_M && !previous && !this.walkFix };
    }
  }

  // After a GPS or geometry gap, rebuild the prefix using only current
  // grants. No straight-line shortcut from the stale marker to the new fix.
  recoverDoorPrefix(fix, nearest, areas, coordinates, total, steps, currentStep, policy) {
    const start = this.walkFix ?? (this.walkAnchor && this.walkTrustedPosition
      && {...this.walkTrustedPosition, ...this.walkAnchor});
    const pending = this.pendingDoor;
    const end = nearest?.alongDistanceM;
    const reject = () => { this.doorRun = null; return null; };
    if (!start || !pending || !this.liveDoor || !nearest || !hasLiveFloor(areas,this.observationFloor)
      || this.walkTrustedPosition?.timestamp !== start.timestamp
      || nearest.lateralDistanceM > Math.min(fix.accuracy,policy.marker_snap_m)
      || ambiguousProjection(nearest,nearest,fix.accuracy)
      || end <= pending.routeM*total + .75 || start.along >= pending.routeM*total
      || end <= this.along || total-end <= policy.arrival_radius_m
      || !canDisplayWalkableSnap(fix,nearest.geo,areas)) return reject();
    const elapsed = (fix.timestamp-start.timestamp)/1000;
    const budget = Math.min(60,elapsed)*WALK_SPEED_MPS + fix.accuracy + start.accuracy;
    if (elapsed<=0 || end-start.along>budget || gap(start,fix)>budget) return reject();
    const prefix = [];
    for (const door of this.routeDoors.slice(this.passedDoors)) {
      if (!Number.isFinite(door.routeM)) return reject();
      if (door.routeM*total>end) break;
      prefix.push(door);
    }
    const doors = certifiedRouteDoors(prefix,coordinates,pending.segmentId,this.observationFloor,areas,this.context);
    const last = prefix.at(-1);
    if (!last || doors.length!==prefix.length
      || !crossedDoor(start,fix,{fromAreaId:pending.fromAreaId,toAreaId:last.toAreaId},areas)
      || !legalWalkingFix(start,fix,coordinates,areas,doors,budget,policy.marker_snap_m)
      || !legalRouteInterval(coordinates,start.along,end,areas,doors,true)) return reject();
    const prior = this.doorRun;
    const dt = prior && fix.timestamp-prior.at;
    const sequence = prefix.map(doorIdentity).join('|');
    // A verified point just inside the last room may start the track, never
    // complete it. Require at least two further moving fixes clear of the seam.
    const clear = end-doors.at(-1)>.75;
    if (!clear && this.doorGap) return reject();
    const consistent = clear && prior && prior.areas===areas && prior.sequence===sequence && dt>0 && dt<=WALK_FIX_INTERVAL_MS
      && end>prior.end+.04 && end-prior.end<=dt*.001*WALK_SPEED_MPS+fix.accuracy;
    this.doorRun = {areas,sequence,at:fix.timestamp,end,count:consistent ? prior.count+1 : 1};
    if (this.doorRun.count < Math.max(3,getNavigationOptions().gps_recovery_samples))
      return { nextStep:currentStep, arrived:false };
    this.passedDoors += prefix.length;
    this.pendingDoor = this.routeDoors[this.passedDoors];
    this.liveDoor = this.doorGap = false;
    this.walkEstimated = true;
    this.walkDeparture = this.lateralFix = null;
    traceNavigation('door.recovered',{count:prefix.length,along:end,doorId:last.doorId});
    return this.applyWalkingFix({walkableAreas:areas,fix,projection:nearest,steps,currentStep,coordinates,total,policy});
  }

  applyWalkingFix({ walkableAreas, fix, projection, steps, currentStep, coordinates, total, policy }) {
    this.doorRun = null;
    if (this.liveDoor || !this.pendingDoor) this.doorGap = false;
    this.trackGpsRun(fix, this.walkFix);
    this.walkIssue = null;
    this.walkTrustedPosition = fix;
    this.drDeparture = null;
    this.drCourse = null;
    const recovering = this.walkEstimated;
    this.walkRecovery = null;
    this.walkHeading = null;
    this.walkDrAt = null;
    this.walkEstimated = false;
    this.walkFix = { ...fix, along: projection.alongDistanceM };
    const retreat = projection.alongDistanceM < this.along - policy.route_window_m;
    const lower = Math.min(this.routeM, projection.routeM);
    const upper = Math.max(this.routeM, projection.routeM);
    this.confirmedRouteM = recovering ? projection.routeM
      : Math.min(upper, Math.max(lower, this.confirmedRouteM ?? this.routeM));
    this.along = projection.alongDistanceM;
    this.routeM = projection.routeM;
    this.snappedGeo = { lat: fix.lat, lng: fix.lng };

    // Reconcile the instruction as well as the marker, staying on the current floor segment.
    const segmentId = steps[currentStep].segmentId;
    const sameSegment = (step) => step && step.segmentId === segmentId && step.type !== 'stepChangeFloor';
    const options = { projection, arrivalRadius: policy.arrival_radius_m };
    let index = currentStep;
    while (recovering && retreat && sameSegment(steps[index - 1])) index -= 1;
    let { nextStep } = getNavigationProgress(fix, steps, index, coordinates, options);
    while (recovering && nextStep !== index && sameSegment(steps[nextStep])) {
      index = nextStep;
      ({ nextStep } = getNavigationProgress(fix, steps, index, coordinates, options));
    }

    const remaining = total - projection.alongDistanceM;
    const endpoint = {lng:coordinates.at(-1)[0],lat:coordinates.at(-1)[1]};
    const direct = gap(fix,endpoint);
    const radius = policy.arrival_radius_m;
    const precise = fix.accuracy <= policy.gps_arrival_accuracy_m;
    const nearEnd = steps[nextStep]?.type === 'stepArriveDestination'
      && projection.lateralDistanceM <= Math.max(1,fix.accuracy)
      && remaining <= radius && direct <= radius;
    const live = hasLiveFloor(walkableAreas,this.observationFloor) && !hasLeasedAccess(walkableAreas);
    if (recovering || retreat || this.pendingDoor || !live || remaining > 3*radius || direct > 3*radius) this.approachAt = null;
    if (live && !this.pendingDoor && remaining >= 2 && remaining <= 3*radius && direct <= 3*radius
      && projection.lateralDistanceM <= 2 && !recovering && !retreat) this.approachAt = fix.timestamp;
    // A lower-quality fix needs independent approach evidence, a stable
    // endpoint cluster, and a clear final connection on this floor.
    const stable = !precise && nearEnd && !this.pendingDoor && live
      && this.approachAt !== null && fix.timestamp-this.approachAt <= 30000
      && fix.accuracy <= Math.min(10,policy.gps_progress_accuracy_m)
      && remaining <= .5 && direct <= 1
      && !ambiguousProjection(projectPointOnRoute([fix.lng,fix.lat],coordinates),projection,policy.route_window_m)
      && !ambiguousRejoin(projection,policy.route_window_m)
      && legalWalkableConnection(fix,endpoint,walkableAreas);
    if (isLocalGeometry(walkableAreas) || hasLeasedAccess(walkableAreas) || !nearEnd || (!precise && !stable)) this.walkArrival = null;
    else {
      const prior = this.walkArrival;
      if (!prior || prior.stable !== stable || (stable && (fix.timestamp-prior.last > 2500
        || gap(prior.first,fix)>1))) {
        this.walkArrival = {since:fix.timestamp,samples:0,first:fix,stable};
      }
      this.walkArrival.last = fix.timestamp;
      this.walkArrival.samples += 1;
    }
    return {
      nextStep,
      walkingFix: fix,
      preserveDr: Boolean(this.stationary.course),
      arrived: Boolean(this.walkArrival && this.walkArrival.samples >= Math.max(policy.arrival_samples,stable ? 4 : 0)
        && fix.timestamp - this.walkArrival.since >= Math.max(policy.arrival_dwell_ms,stable ? 3000 : 0))
    };
  }

  lateralOnly(fix, projection, lastLateral, policy) {
    if (projection.lateralDistanceM <= fix.accuracy || this.gpsTrend?.parallel) return false;
    const last = this.walkRecovery ?? lastLateral ?? this.walkFix;
    const advance = Math.abs(projection.alongDistanceM - (last?.along ?? this.along));
    if (!last || !freshWalkingFix(last.timestamp, fix.timestamp)) return advance < .05;
    const moved = gap(fix, last);
    if (moved < .05) return !this.walkFix || Boolean(lastLateral || this.walkRecovery?.lateral);
    return advance < moved * Math.cos(policy.heading_tolerance_deg * Math.PI / 180);
  }

  // The certified active server leg is a directed sequence of graph edges.
  // Arc distance includes bends and detours; a short straight chord is not
  // evidence that the pedestrian could have traversed those edges.
  withinRecoveryNetworkBudget(fix, projection, reference, trusted, coordinates) {
    if (!Number.isFinite(reference?.along) || !Number.isFinite(trusted?.accuracy)
      || !Number.isFinite(fix.accuracy)) return false;
    const elapsed = (fix.timestamp - trusted.timestamp) / 1000;
    const routeElapsed = (fix.timestamp - reference.timestamp) / 1000;
    if (elapsed < 0 || routeElapsed < 0) return false;
    const [start] = sliceLineByDistance(coordinates, reference.along, reference.along);
    if (!start) return false;
    const startOffset = haversineMeters([trusted.lng, trusted.lat], start);
    const networkDistance = startOffset + Math.abs(projection.alongDistanceM - reference.along)
      + projection.lateralDistanceM;
    const tolerance = trusted.accuracy + fix.accuracy;
    return gap(fix, trusted) <= elapsed * WALK_SPEED_MPS + tolerance
      && networkDistance <= routeElapsed * WALK_SPEED_MPS + tolerance;
  }

  // A larger elapsed-time budget is admissible on a unique continuous
  // server leg, including bends, but never by jumping to a parallel branch.
  longRecoveryProjection(fix, coordinates, total, policy, nearest, steps, currentStep, walkableAreas, doors) {
    const reference = this.walkFix ?? this.walkAnchor;
    const trusted = this.walkTrustedPosition;
    if (!this.walkEstimated || !reference || !trusted || !nearest || !(total > 0)
      || reference.timestamp !== trusted.timestamp
      || nearest.lateralDistanceM > Math.max(fix.accuracy, policy.marker_snap_m)
      || ambiguousProjection(nearest, nearest, fix.accuracy * 2)
      || fix.timestamp - reference.timestamp <= 5000
      || !this.withinRecoveryNetworkBudget(fix, nearest, reference, trusted, coordinates)) return null;
    // Do not accept a projection through a known wall. Offline, only an
    // effectively on-route fix can use the expanded network window.
    if (walkableAreas !== undefined && !canDisplayWalkableSnap(fix, nearest.geo, walkableAreas)) return null;
    const from = Math.min(reference.along, this.along, nearest.alongDistanceM);
    const to = Math.max(reference.along, this.along, nearest.alongDistanceM);
    if (Array.isArray(walkableAreas) && !legalRouteInterval(coordinates, from, to, walkableAreas, doors)) return null;
    if (steps.some(step => {
      if (step.segmentId !== steps[currentStep]?.segmentId
        || !['stepPassDoor', 'stepChangeFloor', 'stepUseStairs'].includes(step.type)) return false;
      const boundary = getStepStartRouteM(step, coordinates);
      if (step.type === 'stepPassDoor' && Array.isArray(walkableAreas) && Number.isFinite(boundary)
        && doors.some(d => Math.abs(d-boundary*total)<=.75)) return false;
      return boundary == null || (boundary * total >= from && boundary * total <= to);
    })) return null;
    return nearest;
  }

  projectWalkingFix(fix, coordinates, total, policy, nearest, supported, steps, currentStep) {
    const point = [fix.lng, fix.lat];
    const previous = this.walkFix ?? this.walkAnchor;
    const elapsed = previous ? Math.max(0, (fix.timestamp - previous.timestamp) / 1000) : 0;
    const reference = this.walkEstimated ? this.along : previous?.along ?? this.along;
    // Initial acquisition outside the base window requires three unambiguous fixes.
    const window = policy.route_window_m + (!this.walkFix ? 5 : Math.min(5, elapsed)) * WALK_SPEED_MPS;
    const forward = supported ? Math.max(window, this.unmatchedDistance + policy.route_window_m) : window;
    const bounds = { minAlong: Math.max(0, reference - window), maxAlong: reference + forward };
    const projection = total > 0 ? projectPointOnRoute(point, coordinates, bounds) : {
      alongDistanceM: 0, routeM: 0, lateralDistanceM: haversineMeters(point, coordinates[0])
    };
    if (!projection || projection.lateralDistanceM > policy.reroute_distance_m) return null;
    if (total > 0 && (projection.lateralDistanceM > fix.accuracy || this.walkEstimated || !this.walkFix || Math.abs(projection.alongDistanceM - this.along) > policy.route_window_m)) {
      // An equally plausible leg may be outside the acquisition window.
      if (ambiguousProjection(nearest, projection, fix.accuracy)) return null;
    }
    return projection;
  }

  confirmWalkingFix(fix, projection, lateral = false) {
    const previous = this.walkRecovery;
    const seconds = previous ? (fix.timestamp - previous.timestamp) / 1000 : 0;
    const maxMove = previous ? seconds * WALK_SPEED_MPS + fix.accuracy + previous.accuracy : 0;
    const consistent = previous && previous.lateral === lateral && seconds > 0 && seconds <= WALK_FIX_INTERVAL_MS / 1000
      && Math.abs(projection.alongDistanceM - previous.along) <= maxMove && (!lateral || gap(fix, previous) <= maxMove);
    this.walkRecovery = { ...fix, lateral, along: projection.alongDistanceM, samples: consistent ? previous.samples + 1 : 1 };
    return this.walkRecovery.samples >= getNavigationOptions().gps_recovery_samples;
  }

  updateBlind({ measurement, steps, currentStep, coordinates, total, mode, now, policy, walkableAreas, doors, boundaries }) {
    const unchanged = { nextStep: currentStep, arrived: false };
    if (!measurement || measurement.source !== 'dead_reckoning'
      || !isFresh(measurement.timestamp, now, policy.measurement_max_age_ms)
      || !Number.isFinite(measurement.distanceSinceAnchor)) {
      traceNavigation('dr.gate',{reason:'blind-invalid-or-stale-measurement',measurement,now,maxAge:policy.measurement_max_age_ms});return unchanged;
    }
    if (this.timestamp !== null && measurement.timestamp <= this.timestamp) return unchanged;
    const delta = measurement.distanceSinceAnchor - this.distance;
    if (walkableAreas !== undefined && (measurement.distanceSinceAnchor < 0 ||
      delta > Math.max(1.6, (measurement.timestamp - (this.timestamp ?? measurement.timestamp)) * WALK_SPEED_MPS / 1000 + .2))) {
      traceNavigation('dr.departureBlocked',{reason:'invalid-stride-or-time',delta,timestamp:measurement.timestamp});
      return unchanged;
    }
    this.timestamp = measurement.timestamp;
    this.distance = measurement.distanceSinceAnchor;
    if (delta <= 0 || !['walk', 'walking'].includes(mode) || steps?.[currentStep]?.type === 'stepChangeFloor') {
      traceNavigation('dr.gate',{reason:'blind-distance-mode-or-transfer',delta,mode,stepType:steps?.[currentStep]?.type});return unchanged;
    }
    if (walkableAreas !== undefined) {
      // With polygons, require a trusted anchor before applying area-level
      // movement. Without a snapshot, constrain DR to the active route only.
      if ((Array.isArray(walkableAreas) && !measurement.trusted)
        || measurement.positionTimestamp !== measurement.timestamp) {
        traceNavigation('dr.gate',{reason:'blind-untrusted-or-unpaired-step',measurement});return unchanged;
      }
      measurement = this.constrainDr(measurement, coordinates, delta, walkableAreas, doors, boundaries);
      if (!measurement) return unchanged;
    }
    const direction = measurement.positionTimestamp === measurement.timestamp && isNavigationGeo(measurement)
      && (measurement.trusted !== false || measurement.routeConstrained === true) ? measurement.heading : null;
    const accepted = this.acceptStep(measurement, direction, measurement.timestamp, coordinates, now, policy, delta);
    // Older distance-only events can advance the guide but cannot supply a new origin.
    if (measurement.routeConstrained || (this.geometryCorrection && !this.validStride)) traceNavigation('dr.departureBlocked',{reason:'geometry-constraint',routeConstrained:measurement.routeConstrained,correction:this.geometryCorrection});
    const drReroute = !measurement.routeConstrained && (!this.geometryCorrection || this.validStride) && this.observeDrDeparture(measurement,
      measurement.trusted === true ? direction : null, coordinates, policy, now, walkableAreas);
    if (drReroute) {
      this.updateDiscrepancy(measurement, coordinates, this.along, policy);
      return { ...unchanged, drReroute };
    }
    if (!accepted) {
      // A rejected heading cannot move the marker, but the raw discrepancy still matters.
      if (Number.isFinite(direction)) this.updateDiscrepancy(measurement, coordinates, this.along, policy);
      return unchanged;
    }

    // Only detected walking distance advances the display along the server line.
    const previousAlong = this.along;
    if (accepted.reverse) {
      if (!this.withinLocalLeg(walkableAreas,accepted.reverse)) return unchanged;
      if (Array.isArray(walkableAreas) && (!legalRouteInterval(coordinates, this.along, accepted.reverse.alongDistanceM, walkableAreas, doors)
        || !canDisplayWalkableSnap(measurement, accepted.reverse.geo, walkableAreas))) return unchanged;
      const progress = this.backtrack(accepted.reverse, steps, currentStep, coordinates);
      this.updateDiscrepancy(measurement, coordinates, this.along, policy);
      return progress;
    }
    // A small accumulated lag can put the directed endpoint on the wrong
    // side of a measured crossing. Use only the observed lead within budget.
    const observed = this.validStride && !this.geometryCorrection && !accepted.turn;
    const catchUp = observed ? MAX_CATCH_UP_M : (measurement.catchUp ?? 0);
    const constrainedProjection = this.geometrySample && projectPointOnRoute(
      [measurement.lng, measurement.lat], coordinates, {
        minAlong: previousAlong, maxAlong: previousAlong + accepted.meters + catchUp, clipToWindow: true
      });
    if (this.geometrySample && (!constrainedProjection || constrainedProjection.lateralDistanceM > policy.reroute_distance_m)) {
      traceNavigation('dr.gate',{reason:'blind-projection-outside',offset:constrainedProjection?.lateralDistanceM,limit:policy.reroute_distance_m});return unchanged;
    }
    const directedAlong = accepted.turn?.alongDistanceM ?? Math.min(total, previousAlong + accepted.meters);
    const [directedPoint] = sliceLineByDistance(coordinates, directedAlong, directedAlong);
    // In a known open area, retain the directed-step guide (including bends).
    // Only use it when the displayed point is reachable without a wall snap.
    // Corrected or offline movement advances solely by its bounded projection.
    const legalDirected = this.geometrySample && !this.geometryCorrection && !measurement.routeConstrained
      && directedPoint && canDisplayWalkableSnap(measurement,
        { lng: directedPoint[0], lat: directedPoint[1] }, walkableAreas);
    let proposedAlong = directedAlong;
    if (this.geometrySample && !legalDirected) proposedAlong = constrainedProjection.alongDistanceM;
    else if (observed) proposedAlong = Math.max(directedAlong, constrainedProjection.alongDistanceM);
    if (!this.withinLocalLeg(walkableAreas,{routeM:proposedAlong/total})) return unchanged;
    const [proposedPoint] = sliceLineByDistance(coordinates, proposedAlong, proposedAlong);
    if (Array.isArray(walkableAreas) && (!proposedPoint
      || !legalRouteInterval(coordinates, previousAlong, proposedAlong, walkableAreas, this.guideDoors)
      || !canDisplayWalkableSnap(measurement, {lng: proposedPoint[0],lat: proposedPoint[1]}, walkableAreas))) {
      traceNavigation('dr.gate',{reason:'blind-illegal-progress-or-snap',previousAlong,proposedAlong,proposedPoint,measurement});return unchanged;
    }
    this.along = proposedAlong;
    const [point] = sliceLineByDistance(coordinates, this.along, this.along);
    if (point) {
      const match = { lng: point[0], lat: point[1] };
      this.snappedGeo = this.drOffset ?? (this.geometrySample && !canDisplayWalkableSnap(measurement, match, walkableAreas)
        ? this.geometrySample : match);
    }
    if (total > 0) this.routeM = this.along / total;
    const displayProjection = total > 0
      ? { alongDistanceM: this.along, totalDistanceM: total, lateralDistanceM: 0 } : null;
    const displayProgress = getNavigationProgress(this.snappedGeo, steps, currentStep, coordinates,
      { projection: displayProjection, arrivalRadius: policy.arrival_radius_m });
    const atEnd = Boolean(point) && this.along >= total;
    const approachingEscalator = ['walk', 'walking'].includes(mode) && steps?.[currentStep + 1]?.timedEscalator;
    const nextStep = approachingEscalator ? currentStep + Number(atEnd) : displayProgress.nextStep;
    this.updateDiscrepancy(measurement, coordinates, previousAlong, policy);
    return { nextStep, arrived: false, estimate: measurement };
  }

  updateDiscrepancy(measurement, coordinates, previousAlong, policy) {
    const rawPoint = [measurement.lng, measurement.lat];
    const projection = projectPointOnRoute(rawPoint, coordinates, {
      minAlong: Math.max(0, previousAlong - policy.route_window_m),
      maxAlong: this.along + policy.route_window_m,
      clipToWindow: true,
    });
    this.routeDistance = projection ? haversineMeters(rawPoint, [projection.geo.lng, projection.geo.lat]) : null;
  }
}
