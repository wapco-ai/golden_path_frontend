import { getNavigationOptions, getNavigationPolicy } from '../services/navigationPolicy.js';
import { normalizeFloor } from './floors.js';
import { isFresh } from './locationQuality.js';
import { bearingAtRouteM, getNavigationProgress, getStepStartRouteM, isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { getLineDistanceMeters, haversineMeters, sliceLineByDistance } from './routeSegments.js';

import { WALK_FIX_MS as WALK_FIX_INTERVAL_MS } from './navigationDecisions.js';
const freshWalkingFix = (timestamp, now) => isFresh(timestamp, now,
  Math.min(WALK_FIX_INTERVAL_MS, getNavigationPolicy().measurement_max_age_ms));
const WALK_SPEED_MPS = 3;
const headingDifference = (a, b) => Math.abs((a - b + 540) % 360 - 180);

// Tracks observations on a server-provided line; never builds or edits route geometry.
export class NavigationProgressTracker {
  reset(initialRouteM = null, initialDistance = 0) {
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
    this.walkArrival = null;
    this.walkEstimated = false;
    this.walkHeading = null;
    this.walkDrAt = null;
    this.walkDeparture = null;
    this.walkTrustedPosition = null;
    this.drDeparture = null;
    this.drCourse = null;
    this.drOffset = null;
    this.walkIssue = null;
    this.estimatedNear = false;
    this.nearDismissed = false;
  }

  constructor() { this.reset(); }

  walkingPositionSource(now, hasUsableDr) {
    if (freshWalkingFix(this.walkDeparture?.confirmedAt, now)
      || (!this.walkEstimated && freshWalkingFix(this.walkFix?.timestamp, now))) return 'gps';
    if (this.walkIssue) return this.walkIssue;
    return hasUsableDr && isFresh(this.walkDrAt, now) ? 'dr' : 'waiting';
  }

  update(input) {
    const { steps, currentStep, coordinates, floor } = input;
    const total = getLineDistanceMeters(coordinates);
    const progress = this.updateObservation({ ...input, total });
    const terminal = steps?.[progress.nextStep];
    const terminalFloor = normalizeFloor(terminal?.floor);
    const arrived = progress.arrived && terminal?.type === 'stepArriveDestination'
      && progress.nextStep === steps.length - 1
      && terminal.segmentId === steps[currentStep]?.segmentId
      && (terminalFloor === null || terminalFloor === normalizeFloor(floor));
    const end = steps?.at(-1);
    const estimated = progress.estimate;
    if (estimated) {
      const remaining = total - this.along;
      const direct = haversineMeters([estimated.lng, estimated.lat], coordinates.at(-1));
      const radius = getNavigationPolicy().arrival_radius_m;
      this.estimatedNear = end?.type === 'stepArriveDestination'
        && end.segmentId === steps[currentStep]?.segmentId && !steps.slice(currentStep).some(s => s.type === 'stepChangeFloor')
        && normalizeFloor(floor) !== null && (normalizeFloor(end.floor) ?? normalizeFloor(floor)) === normalizeFloor(floor)
        && remaining <= radius && direct <= radius;
      if (direct > radius + 1 || remaining > radius + 1) this.nearDismissed = false;
    } else if (this.walkIssue || progress.walkingFix || progress.rerouteFix || progress.drReroute || arrived) {
      this.estimatedNear = false;
    }
    return this.estimatedNear && !this.nearDismissed ? { ...progress, arrived, askArrival: true } : { ...progress, arrived };
  }

  dismissArrival() {
    this.nearDismissed = true;
  }

  acceptsDirection(heading, timestamp, coordinates, now, policy, walked) {
    const bearing = bearingAtRouteM(coordinates, this.routeM);
    const known = Number.isFinite(heading) && Number.isFinite(bearing);
    if (!known || headingDifference(heading, bearing) > policy.heading_tolerance_deg) {
      this.walkIssue = known ? 'reverse' : 'direction';
      this.walkHeading = null;
      this.walkDrAt = null;
      return 0;
    }
    const { heading_stability_deg, heading_recovery_samples } = getNavigationOptions();
    const last = this.walkHeading;
    const stable = last && timestamp > last.timestamp && isFresh(last.timestamp, now, policy.heading_max_age_ms)
      && headingDifference(last.heading, heading) <= heading_stability_deg;
    const samples = stable ? last.samples + 1 : 1;
    const pending = walked + (stable ? last.pending : 0);
    this.walkHeading = { heading, timestamp, samples, pending: samples < heading_recovery_samples ? pending : 0 };
    if (samples < heading_recovery_samples) return 0;
    this.walkIssue = null;
    this.walkDrAt = timestamp;
    return pending;
  }

  updateObservation({ measurement, gpsWalk, steps, currentStep, coordinates, total, context, mode, now = Date.now() }) {
    const policy = getNavigationPolicy();
    const blind = !policy.gps_enabled;
    const unchanged = { nextStep: currentStep, arrived: false };
    if (this.context !== context) {
      if (this.context !== null) {
        const enteringTransfer = (blind || gpsWalk) && steps?.[currentStep]?.type === 'stepChangeFloor';
        const displayGeo = this.snappedGeo;
        const discrepancy = this.routeDistance;
        const trustedPosition = this.walkTrustedPosition;
        this.reset(null, measurement?.distanceSinceAnchor ?? 0);
        this.walkTrustedPosition = trustedPosition;
        if (enteringTransfer) {
          this.snappedGeo = displayGeo;
          this.routeDistance = discrepancy;
        }
      }
      this.context = context;
    }
    const startM = this.initialRouteM ?? getStepStartRouteM(steps?.[currentStep], coordinates) ?? 0;
    if (this.along === null) { this.along = startM * total; this.routeM = startM; }
    if (blind) return this.updateBlind({ measurement, steps, currentStep, coordinates, total, mode, now, policy });
    if (gpsWalk) return this.updateGpsWalk({ ...gpsWalk, steps, currentStep, coordinates, total, now, policy });
    if (!measurement || !isFresh(measurement.timestamp, now)
      || !Number.isFinite(measurement.accuracy) || measurement.accuracy < 0
      || measurement.accuracy > policy.gps_progress_accuracy_m) return unchanged;
    // React rerenders and the age timer must not count as new observations.
    if (this.timestamp !== null && measurement.timestamp <= this.timestamp) return unchanged;
    const seconds = this.timestamp === null ? 0 : Math.min(5, (measurement.timestamp - this.timestamp) / 1000);
    const speed = ['van', 'electric-car'].includes(mode) ? 10 : 3;
    const window = 6 + seconds * speed;
    this.timestamp = measurement.timestamp;
    const projection = projectPointOnRoute([measurement.lng, measurement.lat], coordinates,
      { minAlong: Math.max(0, this.along - window), maxAlong: this.along + window });
    if (total > 0 && (!projection || projection.lateralDistanceM > policy.gps_progress_accuracy_m)) return unchanged;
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

  updateGpsWalk({ fix, anchor, trustedAnchor, dr, distance, stepTimestamp, steps, currentStep, coordinates, total, now, policy }) {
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
      this.walkAnchor = { along: this.along, timestamp: anchor.timestamp };
      this.walkTrustedPosition = { lat: anchor.lat, lng: anchor.lng, timestamp: anchor.timestamp, accuracy: anchor.accuracy ?? policy.qr_accuracy_m };
      this.confirmedRouteM = this.routeM;
    }
    const precise = freshWalkingFix(fix?.timestamp, now)
      && fix.accuracy <= policy.gps_progress_accuracy_m;
    if (this.walkFix && (!precise || !freshWalkingFix(this.walkFix.timestamp, now))) {
      this.walkEstimated = true;
      this.walkArrival = null;
    }

    if (fix && fix.timestamp > (this.walkGpsTimestamp ?? -Infinity)) {
      this.walkGpsTimestamp = fix.timestamp;
      const trusted = this.walkTrustedPosition;
      const elapsed = trusted ? (fix.timestamp - trusted.timestamp) / 1000 : 0;
      const plausible = isNavigationGeo(fix) && Number.isFinite(fix.accuracy) && fix.accuracy >= 0 && (!trusted || (elapsed >= 0 && haversineMeters([fix.lng, fix.lat], [trusted.lng, trusted.lat])
        <= Math.min(elapsed, 60) * WALK_SPEED_MPS + trusted.accuracy + fix.accuracy));
      if (!plausible) {
        this.walkDeparture = null;
        this.walkRecovery = null;
        this.walkEstimated = true;
        this.walkArrival = null;
      } else {
        const nearest = projectPointOnRoute([fix.lng, fix.lat], coordinates);
        if (nearest?.lateralDistanceM > policy.reroute_distance_m) {
          this.walkRecovery = null;
          this.walkArrival = null;
          this.walkEstimated = true;
          if (precise) this.drDeparture = null;
          if (this.confirmWalkingDeparture(fix, now, policy)) {
            this.drDeparture = null;
            this.drCourse = null;
            this.walkDeparture.confirmedAt = fix.timestamp;
            this.snappedGeo = { lat: fix.lat, lng: fix.lng };
            this.walkTrustedPosition = fix;
            return { ...unchanged, rerouteFix: fix };
          }
          return unchanged;
        }
        this.walkDeparture = null;
        const projection = precise ? this.projectWalkingFix(fix, coordinates, total, policy) : null;
        if (!projection) {
          this.walkEstimated = true;
          this.walkRecovery = null;
          this.walkArrival = null;
        } else if ((!this.walkEstimated && (this.walkFix || projection.alongDistanceM <= policy.route_window_m))
          || this.confirmWalkingFix(fix, projection)) {
          return this.applyWalkingFix({ fix, projection, steps, currentStep, coordinates, total, policy });
        }
      }
    }

    if ((!this.walkEstimated && freshWalkingFix(this.walkFix?.timestamp, now))
      || !this.snappedGeo || walked <= 0 || !isFresh(stepTimestamp, now, policy.measurement_max_age_ms)) return unchanged;
    this.walkEstimated = true;
    this.walkArrival = null;
    const direction = dr && dr.timestamp === stepTimestamp ? dr.heading : null;
    const accepted = this.acceptsDirection(direction, stepTimestamp, coordinates, now, policy, walked);
    if (!freshWalkingFix(this.walkRecovery?.timestamp, now) && !freshWalkingFix(this.walkDeparture?.timestamp, now)) {
      const drReroute = this.observeDrDeparture(dr, direction, coordinates, policy, now);
      if (drReroute) return { ...unchanged, drReroute };
    }
    if (!accepted) return unchanged;

    const projection = projectPointOnRoute([dr.lng, dr.lat], coordinates, {
      minAlong: Math.max(0, this.along - policy.route_window_m),
      maxAlong: this.along + policy.route_window_m + accepted,
      clipToWindow: true
    });
    if (!projection || projection.lateralDistanceM > policy.reroute_distance_m
      || headingDifference(dr.heading, projection.heading) > policy.heading_tolerance_deg
      || projection.alongDistanceM < this.along) {
      this.walkDrAt = null;
      this.walkIssue = 'waiting';
      return unchanged;
    }
    this.snappedGeo = { lat: dr.lat, lng: dr.lng };
    this.along = projection.alongDistanceM;
    this.routeM = this.along / total;
    this.confirmedRouteM = this.routeM;
    const { nextStep } = getNavigationProgress(this.snappedGeo, steps, currentStep, coordinates, { projection });
    return { nextStep, arrived: false, estimate: dr };
  }

  // Match progress within a short window, but measure departure from the whole
  // active floor leg. A window edge is not evidence that the user left the path.
  observeDrDeparture(point, heading, coordinates, policy, now) {
    this.drOffset = null;
    if (!Number.isFinite(heading) || !isNavigationGeo(point) || point.trusted === false) {
      this.drCourse = null;
      this.drDeparture = null;
      return null;
    }
    const { heading_stability_deg, heading_recovery_samples } = getNavigationOptions();
    const previous = this.drCourse;
    const stable = previous && point.timestamp > previous.timestamp
      && isFresh(previous.timestamp, now, policy.heading_max_age_ms)
      && headingDifference(previous.heading, heading) <= heading_stability_deg;
    this.drCourse = { heading, timestamp: point.timestamp, samples: stable ? previous.samples + 1 : 1 };
    const nearest = projectPointOnRoute([point.lng, point.lat], coordinates);
    // A lateral course can move the marker even when it cannot advance the
    // current instruction. Preserve reverse-walking protection on the line.
    if (nearest && nearest.lateralDistanceM > policy.route_window_m
      && this.drCourse.samples >= heading_recovery_samples
      && headingDifference(heading, nearest.heading) <= 90) {
      this.drOffset = { lat: point.lat, lng: point.lng };
      this.snappedGeo = this.drOffset;
      this.walkIssue = null;
      this.walkDrAt = point.timestamp;
    }
    if (!nearest || nearest.lateralDistanceM <= policy.reroute_distance_m) {
      this.drDeparture = null;
      return null;
    }
    // Motion perpendicular to the line can trigger a reroute, but cannot advance
    // an instruction along the old route. Never turn this estimate into a GPS fix.
    if (this.drCourse.samples < heading_recovery_samples) return null;
    this.snappedGeo = { lat: point.lat, lng: point.lng };
    this.walkDrAt = point.timestamp;
    this.walkIssue = null;
    this.walkEstimated = true;
    this.estimatedNear = false;
    this.drDeparture ??= { since: point.timestamp };
    this.drDeparture.latest = { ...this.snappedGeo, timestamp: point.timestamp, accuracy: point.accuracy };
    this.drDeparture.nearest = nearest.geo;
    return this.drDeparture.latest;
  }

  confirmWalkingDeparture(fix, now, policy) {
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
    this.walkDeparture = { ...fix, since, samples };
    const { reroute_samples, reroute_dwell_ms } = getNavigationOptions();
    return samples >= reroute_samples && fix.timestamp - since >= reroute_dwell_ms;
  }

  applyWalkingFix({ fix, projection, steps, currentStep, coordinates, total, policy }) {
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
    while (recovering && sameSegment(steps[index - 1])) index -= 1;
    let { nextStep } = getNavigationProgress(fix, steps, index, coordinates, options);
    while (recovering && nextStep !== index && sameSegment(steps[nextStep])) {
      index = nextStep;
      ({ nextStep } = getNavigationProgress(fix, steps, index, coordinates, options));
    }

    const nearEnd = steps[nextStep]?.type === 'stepArriveDestination'
      && fix.accuracy <= policy.gps_arrival_accuracy_m
      && projection.alongDistanceM >= total - policy.arrival_radius_m
      && haversineMeters([fix.lng, fix.lat], coordinates.at(-1)) <= policy.arrival_radius_m;
    if (!nearEnd) this.walkArrival = null;
    else {
      this.walkArrival ??= { since: fix.timestamp, samples: 0 };
      this.walkArrival.samples += 1;
    }
    return {
      nextStep,
      walkingFix: fix,
      arrived: Boolean(this.walkArrival && this.walkArrival.samples >= policy.arrival_samples
        && fix.timestamp - this.walkArrival.since >= policy.arrival_dwell_ms)
    };
  }

  projectWalkingFix(fix, coordinates, total, policy) {
    const point = [fix.lng, fix.lat];
    const previous = this.walkFix ?? this.walkAnchor;
    const elapsed = previous ? Math.max(0, (fix.timestamp - previous.timestamp) / 1000) : 0;
    const reference = this.walkEstimated ? this.along : previous?.along ?? this.along;
    // Initial acquisition outside the base window requires three unambiguous fixes.
    const window = policy.route_window_m + (!this.walkFix ? 5 : Math.min(5, elapsed)) * WALK_SPEED_MPS;
    const bounds = { minAlong: Math.max(0, reference - window), maxAlong: reference + window };
    const projection = total > 0 ? projectPointOnRoute(point, coordinates, bounds) : {
      alongDistanceM: 0, routeM: 0, lateralDistanceM: haversineMeters(point, coordinates[0])
    };
    if (!projection || projection.lateralDistanceM > policy.gps_progress_accuracy_m) return null;
    if ((this.walkEstimated || !this.walkFix) && total > 0) {
      // An equally plausible leg may be outside the acquisition window.
      const before = projectPointOnRoute(point, coordinates, { maxAlong: projection.alongDistanceM - 15 });
      const after = projectPointOnRoute(point, coordinates, { minAlong: projection.alongDistanceM + 15 });
      if ([before, after].some(p => p && p.lateralDistanceM <= projection.lateralDistanceM + fix.accuracy)) return null;
    }
    return projection;
  }

  confirmWalkingFix(fix, projection) {
    const previous = this.walkRecovery;
    const seconds = previous ? (fix.timestamp - previous.timestamp) / 1000 : 0;
    const consistent = previous && seconds > 0 && seconds <= WALK_FIX_INTERVAL_MS / 1000
      && Math.abs(projection.alongDistanceM - previous.along) <= seconds * WALK_SPEED_MPS + fix.accuracy + previous.accuracy;
    this.walkRecovery = { ...fix, along: projection.alongDistanceM, samples: consistent ? previous.samples + 1 : 1 };
    return this.walkRecovery.samples >= getNavigationOptions().gps_recovery_samples;
  }

  updateBlind({ measurement, steps, currentStep, coordinates, total, mode, now, policy }) {
    const unchanged = { nextStep: currentStep, arrived: false };
    if (!measurement || measurement.source !== 'dead_reckoning'
      || !isFresh(measurement.timestamp, now, policy.measurement_max_age_ms)
      || !Number.isFinite(measurement.distanceSinceAnchor)) return unchanged;
    if (this.timestamp !== null && measurement.timestamp <= this.timestamp) return unchanged;
    const delta = measurement.distanceSinceAnchor - this.distance;
    this.timestamp = measurement.timestamp;
    this.distance = measurement.distanceSinceAnchor;
    if (delta <= 0 || !['walk', 'walking'].includes(mode) || steps?.[currentStep]?.type === 'stepChangeFloor') return unchanged;
    const direction = measurement.positionTimestamp === measurement.timestamp && isNavigationGeo(measurement)
      && measurement.trusted !== false ? measurement.heading : null;
    const walked = this.acceptsDirection(direction, measurement.timestamp, coordinates, now, policy, delta);
    // Older distance-only events can advance the guide but cannot supply a new origin.
    const drReroute = this.observeDrDeparture(measurement,
      measurement.trusted === true ? direction : null, coordinates, policy, now);
    if (drReroute) {
      this.updateDiscrepancy(measurement, coordinates, this.along, policy);
      return { ...unchanged, drReroute };
    }
    if (!walked) {
      // A rejected heading cannot move the marker, but the raw discrepancy still matters.
      if (Number.isFinite(direction)) this.updateDiscrepancy(measurement, coordinates, this.along, policy);
      return unchanged;
    }

    // Only detected walking distance advances the display along the server line.
    const previousAlong = this.along;
    this.along = Math.min(total, previousAlong + walked);
    const [point] = sliceLineByDistance(coordinates, this.along, this.along);
    if (point) this.snappedGeo = this.drOffset ?? { lng: point[0], lat: point[1] };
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
