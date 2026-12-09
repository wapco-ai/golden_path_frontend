import { getNavigationPolicy } from '../services/navigationPolicy.js';
import { normalizeFloor } from './floors.js';
import { isFresh } from './locationQuality.js';
import { getNavigationProgress, getStepStartRouteM, isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { getLineDistanceMeters, haversineMeters, sliceLineByDistance } from './routeSegments.js';

const WALK_FIX_INTERVAL_MS = 6000;
const WALK_RECOVERY_SAMPLES = 3;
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
  }

  constructor() { this.reset(); }

  walkingPositionSource(now, hasUsableDr) {
    if (isFresh(this.walkDeparture?.confirmedAt, now, WALK_FIX_INTERVAL_MS)
      || (!this.walkEstimated && isFresh(this.walkFix?.timestamp, now, WALK_FIX_INTERVAL_MS))) return 'gps';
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
    return { ...progress, arrived };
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

    const walked = this.walkDistance === null ? 0 : Math.max(0, distance - this.walkDistance);
    this.walkDistance = distance;
    if (!this.walkTrustedPosition && trustedAnchor) {
      this.walkTrustedPosition = { ...trustedAnchor, accuracy: policy.qr_accuracy_m };
    }
    if (!this.snappedGeo && anchor) {
      this.snappedGeo = { lat: anchor.lat, lng: anchor.lng };
      this.walkAnchor = { along: this.along, timestamp: anchor.timestamp };
      this.walkTrustedPosition = { lat: anchor.lat, lng: anchor.lng, timestamp: anchor.timestamp, accuracy: policy.qr_accuracy_m };
      this.confirmedRouteM = this.routeM;
    }
    const precise = isFresh(fix?.timestamp, now, WALK_FIX_INTERVAL_MS)
      && fix.accuracy <= policy.gps_progress_accuracy_m;
    if (this.walkFix && (!precise || !isFresh(this.walkFix.timestamp, now, WALK_FIX_INTERVAL_MS))) {
      this.walkEstimated = true;
      this.walkArrival = null;
    }

    if (fix && fix.timestamp !== this.walkGpsTimestamp) {
      this.walkGpsTimestamp = fix.timestamp;
      const trusted = this.walkTrustedPosition;
      const elapsed = trusted ? (fix.timestamp - trusted.timestamp) / 1000 : 0;
      const plausible = !trusted || (elapsed >= 0 && haversineMeters([fix.lng, fix.lat], [trusted.lng, trusted.lat])
        <= Math.min(elapsed, 60) * WALK_SPEED_MPS + trusted.accuracy + fix.accuracy);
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
          if (this.confirmWalkingDeparture(fix, now, policy)) {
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
          this.walkRecovery = null;
          this.walkArrival = null;
        } else if ((!this.walkEstimated && (this.walkFix || projection.alongDistanceM <= 6))
          || this.confirmWalkingFix(fix, projection)) {
          return this.applyWalkingFix({ fix, projection, steps, currentStep, coordinates, total, policy });
        }
      }
    }

    if ((!this.walkEstimated && isFresh(this.walkFix?.timestamp, now, WALK_FIX_INTERVAL_MS))
      || !this.snappedGeo || walked <= 0 || !isFresh(stepTimestamp, now, policy.measurement_max_age_ms)) return unchanged;
    this.walkEstimated = true;
    this.walkArrival = null;
    if (!dr || dr.timestamp !== stepTimestamp || !Number.isFinite(dr.heading)) {
      this.walkHeading = null;
      this.walkDrAt = null;
      return unchanged;
    }

    const previous = this.walkHeading;
    const stable = previous && isFresh(previous.timestamp, now, policy.heading_max_age_ms)
      && headingDifference(previous.heading, dr.heading) <= 30;
    this.walkHeading = { heading: dr.heading, timestamp: stepTimestamp, samples: stable ? previous.samples + 1 : 1 };
    if (this.walkHeading.samples < WALK_RECOVERY_SAMPLES) return unchanged;

    // Display the estimated location while keeping instructions tied to route progress.
    this.walkDrAt = stepTimestamp;
    this.snappedGeo = { lat: dr.lat, lng: dr.lng };
    const projection = projectPointOnRoute([dr.lng, dr.lat], coordinates, {
      minAlong: Math.max(0, this.along - policy.route_window_m),
      maxAlong: this.along + policy.route_window_m + walked,
      clipToWindow: true
    });
    if (!projection || projection.lateralDistanceM > policy.route_window_m
      || headingDifference(dr.heading, projection.heading) > policy.heading_tolerance_deg
      || projection.alongDistanceM <= this.along) return unchanged;
    this.along = projection.alongDistanceM;
    this.routeM = this.along / total;
    this.confirmedRouteM = this.routeM;
    const { nextStep } = getNavigationProgress(this.snappedGeo, steps, currentStep, coordinates, { projection });
    return { nextStep, arrived: false };
  }

  confirmWalkingDeparture(fix, now, policy) {
    if (!isFresh(fix.timestamp, now, WALK_FIX_INTERVAL_MS) || fix.accuracy > policy.reroute_gps_accuracy_m) {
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
    return samples >= WALK_RECOVERY_SAMPLES && fix.timestamp - since >= 3000;
  }

  applyWalkingFix({ fix, projection, steps, currentStep, coordinates, total, policy }) {
    this.walkTrustedPosition = fix;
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
    const reference = previous?.along ?? this.along;
    const window = 6 + (this.walkEstimated ? elapsed : Math.min(5, elapsed)) * WALK_SPEED_MPS;
    const bounds = { minAlong: Math.max(0, reference - window), maxAlong: reference + window };
    const projection = total > 0 ? projectPointOnRoute(point, coordinates, bounds) : {
      alongDistanceM: 0, routeM: 0, lateralDistanceM: haversineMeters(point, coordinates[0])
    };
    if (!projection || projection.lateralDistanceM > policy.gps_progress_accuracy_m) return null;
    if (this.walkEstimated && total > 0) {
      const before = projectPointOnRoute(point, coordinates, { ...bounds, maxAlong: projection.alongDistanceM - 15 });
      const after = projectPointOnRoute(point, coordinates, { ...bounds, minAlong: projection.alongDistanceM + 15 });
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
    return this.walkRecovery.samples >= WALK_RECOVERY_SAMPLES;
  }

  updateBlind({ measurement, steps, currentStep, coordinates, total, mode, now, policy }) {
    const unchanged = { nextStep: currentStep, arrived: false };
    if (!measurement || measurement.source !== 'dead_reckoning'
      || !isFresh(measurement.timestamp, now, policy.measurement_max_age_ms)
      || !Number.isFinite(measurement.distanceSinceAnchor)) return unchanged;
    if (this.timestamp !== null && measurement.timestamp <= this.timestamp) return unchanged;
    const walked = measurement.distanceSinceAnchor - this.distance;
    this.timestamp = measurement.timestamp;
    this.distance = measurement.distanceSinceAnchor;
    if (walked <= 0 || steps?.[currentStep]?.type === 'stepChangeFloor') return unchanged;

    // Only detected walking distance advances the display along the server line.
    const previousAlong = this.along;
    this.along = Math.min(total, previousAlong + walked);
    const [point] = sliceLineByDistance(coordinates, this.along, this.along);
    if (point) this.snappedGeo = { lng: point[0], lat: point[1] };
    if (total > 0) this.routeM = this.along / total;
    const displayProjection = total > 0
      ? { alongDistanceM: this.along, totalDistanceM: total, lateralDistanceM: 0 } : null;
    const displayProgress = getNavigationProgress(this.snappedGeo, steps, currentStep, coordinates,
      { projection: displayProjection, arrivalRadius: policy.arrival_radius_m });
    const atEnd = Boolean(point) && this.along >= total;
    const approachingEscalator = ['walk', 'walking'].includes(mode) && steps?.[currentStep + 1]?.timedEscalator;
    const nextStep = approachingEscalator ? currentStep + Number(atEnd) : displayProgress.nextStep;
    const next = { nextStep, arrived: atEnd };

    // Raw observations are used for the route discrepancy advisory.
    if (measurement.positionTimestamp !== measurement.timestamp
      || !isNavigationGeo(measurement) || !Number.isFinite(measurement.heading)) {
      return next;
    }
    const rawPoint = [measurement.lng, measurement.lat];
    const projection = projectPointOnRoute(rawPoint, coordinates, {
      minAlong: Math.max(0, previousAlong - policy.route_window_m),
      maxAlong: this.along + policy.route_window_m,
      clipToWindow: true,
    });
    const nearest = projection ? [projection.geo.lng, projection.geo.lat] : point;
    this.routeDistance = nearest ? haversineMeters(rawPoint, nearest) : null;
    return next;
  }
}
