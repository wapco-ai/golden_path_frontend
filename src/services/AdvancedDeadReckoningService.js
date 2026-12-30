import { getNavigationPolicy, getNavigationOptions, POLICY_FIELDS } from './navigationPolicy.js';
import { validGeo, validGps, isFresh, ANCHOR_MAX_AGE_MS } from '../utils/locationQuality.js';
import { haversineMeters } from '../utils/routeSegments.js';

export const DR_MAX_ANCHOR_AGE = ANCHOR_MAX_AGE_MS;
export const DR_MAX_DISTANCE = 3000;
export const DR_MAX_UNCERTAINTY = 1000;
// Some browsers emit orientation only when it changes. A short continuation
// requires uninterrupted gyro samples and a small net rotation from the last fix.
const MAX_GYRO_GAP_MS = 250;
const MAX_HEADING_ROTATION_DEG = 12;
const MAX_GYRO_DISTANCE_M = 5;
const distance = (a, b) => haversineMeters([a.lng, a.lat], [b.lng, b.lat]);

class AdvancedDeadReckoningService {
  constructor() {
    this.policy = getNavigationPolicy();
    this.options = getNavigationOptions();
    this.isActive = false;
    this._paused = false;
    this.stepCount = 0;
    this.motionSamples = 0;
    this.peakStepSignal = 0;
    this.heading = null;
    this._headingAt = null;
    this._headingMotion = null;
    this.positionTimestamp = null;
    this.stepTimestamp = null;
    this._lastGpsAt = null;
    this._lastMotionAt = null;
    this._sensorTimer = null;
    this._awaitingMotion = false;
    this.geoPosition = null;
    this.geoPath = [];
    this.listeners = new Map();
    this._lastMagnitude = 0;
    this._lastStepAt = 0;
    this._stepArmed = true;
    this._smoothedMagnitude = null;
    this._gravityBaseline = null;
    this._motionMode = null;
    this._sensorRequestId = 0;
    this.stepLengthMeters = this.policy.step_length_m;
    this.calibrated = false;
    this.anchorTimestamp = null;
    this.positionAccuracy = null;
    this.distanceSinceAnchor = 0;
    this.walkedDistance = 0;
    this._calibration = null;
    this._strideSample = null;
    this._lastGpsFix = null;
    // Thresholds are relative to gravity, not total acceleration (~9.81 m/s²).
    this.stepThresholdHigh = 0.95;
    this.stepThresholdLow = 0.2;
    this.linearStepThresholdHigh = 1.1;
    this.linearStepThresholdLow = 0.4;
    this.minStepIntervalMs = 380;

    this.motionHandler = this._handleMotion.bind(this);
    this.orientationHandler = this._handleOrientation.bind(this);
  }

  _normalizeHeading(value) {
    return ((value % 360) + 360) % 360;
  }

  _getScreenOrientationAngle() {
    if (typeof window === 'undefined') return 0;
    if (window.screen?.orientation?.angle !== undefined) {
      return window.screen.orientation.angle;
    }
    if (typeof window.orientation === 'number') {
      return window.orientation;
    }
    return 0;
  }

  _extractHeading(e) {
    // iOS Safari reports compass heading directly (clockwise from magnetic north).
    if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) {
      if (Number.isFinite(e.webkitCompassAccuracy) && (e.webkitCompassAccuracy < 0 || e.webkitCompassAccuracy > 30)) return null;
      return this._normalizeHeading(e.webkitCompassHeading);
    }

    // On most Android devices, only absolute events are reliable for true compass heading.
    const isAbsoluteEvent = e.type === 'deviceorientationabsolute' || e.absolute === true;
    if (!isAbsoluteEvent || typeof e.alpha !== 'number' || !Number.isFinite(e.alpha)) {
      return null;
    }

    // Alpha is clockwise around device Z-axis; convert to bearing clockwise from north.
    // Also account for screen rotation so heading follows the phone's "top" direction.
    const orientationOffset = this._getScreenOrientationAngle();
    return this._normalizeHeading(360 - e.alpha + orientationOffset);
  }

  getHeading(now = Date.now()) {
    if (!this.isActive || !Number.isFinite(this.heading)) return null;
    const maxAge = this.policy.heading_max_age_ms;
    if (isFresh(this._headingAt, now, maxAge)) return this.heading;
    if (this.walking && this._headingMotion?.tracked
      && this._headingMotion.extraMeters <= MAX_GYRO_DISTANCE_M
      && isFresh(this._headingAt, now, maxAge * 3)
      && isFresh(this._headingMotion.at, now, MAX_GYRO_GAP_MS)) return this.heading;
    return null;
  }

  _trackHeadingRotation(rotationRate, now) {
    const motion = this._headingMotion;
    if (!motion) return;
    const elapsed = now - motion.at;
    const rate = [rotationRate?.alpha, rotationRate?.beta, rotationRate?.gamma];
    if (elapsed < 0 || elapsed > MAX_GYRO_GAP_MS
      || !rate.every(Number.isFinite) || motion.screenAngle !== this._getScreenOrientationAngle()) {
      this._headingMotion = null;
      return;
    }
    const rotation = motion.rotation.map((degrees, i) => degrees + rate[i] * elapsed / 1000);
    if (Math.hypot(...rotation) > MAX_HEADING_ROTATION_DEG) {
      this._headingAt = null;
      this._headingMotion = null;
      return;
    }
    this._headingMotion = { ...motion, at: now, rotation, tracked: true };
  }

  getStepDiagnostics() {
    return {
      samples: this.motionSamples,
      steps: this.stepCount,
      signal: this.peakStepSignal,
      threshold: this._motionMode === 'linear' ? this.linearStepThresholdHigh : this.stepThresholdHigh,
      headingAvailable: this.getHeading() !== null,
      anchorAvailable: Number.isFinite(this.anchorTimestamp),
      distance: this.distanceSinceAnchor,
    };
  }

  addListener(fn, { includePath = true } = {}) {
    this.listeners.set(fn, includePath);
    return () => this.listeners.delete(fn);
  }

  _emit(type) {
    const data = {
      type,
      isActive: this.isActive,
      stepCount: this.stepCount,
      geoPosition: this.geoPosition,
      positionTimestamp: this.positionTimestamp,
      stepTimestamp: this.stepTimestamp,
      positionAccuracy: this.positionAccuracy,
      anchorTimestamp: this.anchorTimestamp,
      distanceSinceAnchor: this.distanceSinceAnchor,
      walkedDistance: this.walkedDistance,
      heading: this.getHeading()
    };
    // Navigation consumes only the current point. Snapshot the full path only
    // for clients that request it, once per event even with several clients.
    let snapshot;
    this.listeners.forEach((includePath, cb) => {
      if (includePath) snapshot ??= { ...data, geoPath: this.geoPath.slice() };
      cb(includePath ? snapshot : data);
    });
  }

  async start(initialPosition, quality = {}) {
    if (!validGeo(initialPosition)) throw new Error('Invalid initial position');
    this._stopSensors();
    this.policy = getNavigationPolicy();
    this.options = getNavigationOptions();
    this._paused = false;
    if (!this.policy.gps_enabled || !this.calibrated) {
      this.stepLengthMeters = this.policy.step_length_m;
      this.calibrated = false;
      this._strideSample = null;
    }
    this.heading = null;
    this._headingAt = null;
    this._headingMotion = null;
    this.positionTimestamp = null;
    this.stepTimestamp = null;
    this._lastGpsAt = null;
    this._lastMotionAt = null;
    const requestId = ++this._sensorRequestId;
    this.geoPosition = { ...initialPosition };
    this.geoPath = [this.geoPosition];
    this.stepCount = 0;
    this.motionSamples = 0;
    this.peakStepSignal = 0;
    this._setAnchor(quality);
    this._calibration = null;

    this._lastMagnitude = 0;
    this._lastStepAt = 0;
    this._stepArmed = true;
    this._smoothedMagnitude = null;
    this._gravityBaseline = null;
    this._motionMode = null;

    this.isActive = true;
    if (quality.allowPermissionPrompt === false && !quality.permissions) {
      this.isActive = false;
    } else await this._startSensors(requestId, quality.permissions);
    if (requestId === this._sensorRequestId) this._emit('serviceStateChanged');
  }

  stop() {
    ++this._sensorRequestId;
    this._stopSensors();
    this.isActive = false;
    this._paused = false;
    this.stepTimestamp = null;
    this._emit('serviceStateChanged');
  }

  pause() {
    if (!this.isActive) return;
    this._paused = true;
    this.positionTimestamp = null;
    this.stepTimestamp = null;
    this._emit('serviceStateChanged');
  }

  resume() {
    if (!this.isActive || !this._paused) return false;
    this._smoothedMagnitude = null;
    this._gravityBaseline = null;
    this._stepArmed = true;
    this._paused = false;
    this._emit('serviceStateChanged');
    return true;
  }

  reset(position, quality = {}) {
    this.heading = null;
    this._headingAt = null;
    this._headingMotion = null;
    this.positionTimestamp = null;
    this.stepTimestamp = null;
    this._lastGpsAt = null;
    this.stepCount = 0;
    this.motionSamples = 0;
    this.peakStepSignal = 0;
    this._lastStepAt = 0;
    this._stepArmed = true;
    this._smoothedMagnitude = null;
    this._gravityBaseline = null;
    this._motionMode = null;
    this._setAnchor(position ? quality : { trusted: false });
    this._calibration = null;
    if (position) {
      this.geoPosition = { ...position };
      this.geoPath = [this.geoPosition];
    } else {
      this.geoPath = [];
    }
    this._emit('serviceStateChanged');
  }

  _setAnchor({ timestamp = Date.now(), accuracy = this.policy.manual_accuracy_m, trusted = true, mode = 'walk', distanceSinceAnchor = 0 } = {}) {
    this.stepUsedGyro = false;
    this.walking = !['wheelchair', 'van', 'electric-car'].includes(mode);
    this.maxSpeed = ['van', 'electric-car'].includes(mode) ? 10 : 3;
    this.anchorTimestamp = trusted && isFresh(timestamp, Date.now(), DR_MAX_ANCHOR_AGE) ? timestamp : null;
    this.positionAccuracy = Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null;
    this.distanceSinceAnchor = Math.max(0, distanceSinceAnchor);
    this.walkedDistance = 0;
    this._lastGpsFix = null;
  }

  requestStartPermissions() {
    if (typeof DeviceMotionEvent === 'undefined') return;
    // Both requests must start synchronously within the same user gesture on iOS.
    const requestPermission = (EventType, ...args) => {
      if (!EventType || typeof EventType.requestPermission !== 'function') {
        return Promise.resolve('granted');
      }
      try {
        return Promise.resolve(EventType.requestPermission(...args));
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const hasOrientation = typeof DeviceOrientationEvent !== 'undefined';
    const motionPermission = requestPermission(DeviceMotionEvent);
    const orientationPermission = requestPermission(hasOrientation ? DeviceOrientationEvent : null, true);
    return Promise.allSettled([motionPermission, orientationPermission]);
  }

  async _startSensors(requestId, permissions) {
    if (typeof window === 'undefined') { this.isActive = false; return; }
    if (typeof DeviceMotionEvent === 'undefined') {
      this.isActive = false;
      this._emit('sensorsUnsupported');
      return;
    }
    const hasOrientation = typeof DeviceOrientationEvent !== 'undefined';
    const [motionResult, orientationResult] = await (permissions ?? this.requestStartPermissions());

    // A stopped or superseded session must never attach new listeners.
    if (!this.isActive || requestId !== this._sensorRequestId) return;
    if (motionResult.status !== 'fulfilled' || motionResult.value !== 'granted') {
      this.isActive = false;
      this._emit('permissionNeeded');
      return;
    }

    this.activePermissions = [motionResult, orientationResult];
    window.addEventListener('devicemotion', this.motionHandler);
    // Without GPS, the freshness checks gate progress while the listeners
    // remain available for browsers that temporarily suspend motion events.
    if (this.policy.gps_enabled) {
      const startedAt = Date.now();
      this._sensorTimer = setInterval(() => {
        if (!isFresh(this.anchorTimestamp, Date.now(), DR_MAX_ANCHOR_AGE) && this.positionTimestamp !== null) {
          this.positionTimestamp = null;
          this._emit('anchorNeeded');
        }
        if (this.isActive && Date.now() - (this._lastMotionAt ?? startedAt) >= 5000) {
          if (this.walking) {
            // Walking can resume after the browser goes quiet, so keep its listeners attached.
            this._awaitingMotion = true;
            this.isActive = false;
            this.positionTimestamp = null;
            this.stepTimestamp = null;
          } else this.stop();
          this._emit('sensorsUnsupported');
        }
      }, 5000);
      this._sensorTimer?.unref?.();
    }
    // Compass permission must not prevent step tracking.
    if (hasOrientation && orientationResult.status === 'fulfilled' && orientationResult.value === 'granted') {
      window.addEventListener('deviceorientationabsolute', this.orientationHandler);
      window.addEventListener('deviceorientation', this.orientationHandler);
    }
  }

  _stopSensors() {
    this.activePermissions = null;
    clearInterval(this._sensorTimer);
    this._sensorTimer = null;
    this._awaitingMotion = false;
    if (typeof window === 'undefined') return;
    window.removeEventListener('devicemotion', this.motionHandler);
    window.removeEventListener('deviceorientationabsolute', this.orientationHandler);
    window.removeEventListener('deviceorientation', this.orientationHandler);
  }

  _handleMotion(e) {
    if (!this.isActive && !this._awaitingMotion) return;
    const receivedAt = Date.now();
    if (this.walking) this._trackHeadingRotation(e.rotationRate, receivedAt);
    if (this._paused) return;

    const magnitudeOf = (acc) => acc
      && [acc.x, acc.y, acc.z].every(v => typeof v === 'number' && Number.isFinite(v))
      ? Math.hypot(acc.x, acc.y, acc.z)
      : null;
    const withGravity = magnitudeOf(e.accelerationIncludingGravity);
    const linear = magnitudeOf(e.acceleration);
    if (withGravity === null && linear === null) return;
    this.motionSamples += 1;
    this._lastMotionAt = receivedAt;
    if (this._awaitingMotion) {
      this._awaitingMotion = false;
      this.isActive = true;
      this._emit('serviceStateChanged');
    }

    const mode = withGravity !== null ? 'gravity' : 'linear';
    if (mode !== this._motionMode) {
      this._motionMode = mode;
      this._gravityBaseline = null;
      this._smoothedMagnitude = null;
      this._stepArmed = true;
    }

    const rawMagnitude = withGravity ?? linear;
    if (mode === 'gravity') {
      // Slowly track the gravity baseline; short walking peaks must not be smoothed away.
      this._gravityBaseline = this._gravityBaseline === null
        ? rawMagnitude
        : this._gravityBaseline * 0.98 + rawMagnitude * 0.02;
    }
    const motionMagnitude = mode === 'gravity'
      ? rawMagnitude - this._gravityBaseline
      : rawMagnitude;
    this._smoothedMagnitude = this._smoothedMagnitude === null
      ? motionMagnitude
      : this._smoothedMagnitude * 0.45 + motionMagnitude * 0.55;

    const magnitude = this._smoothedMagnitude;
    this.peakStepSignal = Math.max(this.peakStepSignal, magnitude);
    const low = mode === 'gravity' ? this.stepThresholdLow : this.linearStepThresholdLow;
    const high = mode === 'gravity' ? this.stepThresholdHigh : this.linearStepThresholdHigh;
    const now = Number.isFinite(e.timeStamp) ? e.timeStamp : Date.now();

    if (magnitude < low) this._stepArmed = true;
    const enoughTimePassed =
      !this._lastStepAt || now - this._lastStepAt >= this.minStepIntervalMs;
    if (this._stepArmed && enoughTimePassed && magnitude > high) {
      this._stepArmed = false;
      this._lastStepAt = now;
      this.stepCount += 1;
      this._processStep();
    }

    this._lastMagnitude = magnitude;
  }

  _handleOrientation(e) {
    if (!this.isActive) return;
    const nextHeading = this._extractHeading(e);
    if (nextHeading !== null) {
      if (this._calibration && Math.abs(((nextHeading - this._calibration.heading + 540) % 360) - 180) > this.options.calibration_max_turn_deg) {
        this._calibration = null;
      }
      this.heading = nextHeading;
      this._headingAt = Date.now();
      this._headingMotion = { at: this._headingAt, rotation: [0, 0, 0], extraMeters: 0,
        screenAngle: this._getScreenOrientationAngle() };
      this._emit('orientationChanged');
    } else if (e.type === 'deviceorientationabsolute' || e.absolute === true
      || Number.isFinite(e.webkitCompassHeading)) {
      // An explicitly unavailable absolute reading invalidates the old one.
      this.heading = null;
      this._headingAt = null;
      this._headingMotion = null;
      this._emit('orientationChanged');
    }
  }

  _processStep() {
    if (!this.walking) return;
    const now = Date.now();
    this.stepUsedGyro = false;
    this.stepTimestamp = now;
    this.walkedDistance += this.stepLengthMeters;
    if (!this.policy.gps_enabled) this.distanceSinceAnchor += this.stepLengthMeters;
    if (!Number.isFinite(this.anchorTimestamp) || !Number.isFinite(this.positionAccuracy)
      || (this.policy.gps_enabled && (!isFresh(this.anchorTimestamp, now, DR_MAX_ANCHOR_AGE)
        || this.distanceSinceAnchor + this.stepLengthMeters > DR_MAX_DISTANCE
        || this.positionAccuracy > DR_MAX_UNCERTAINTY))) {
      this.positionTimestamp = null;
      this._emit('anchorNeeded');
      return;
    }
    let heading = this.getHeading(now);
    if (heading !== null && this._headingMotion?.tracked && !isFresh(this._headingAt, now, this.policy.heading_max_age_ms)) {
      this._headingMotion.extraMeters += this.stepLengthMeters;
      if (this._headingMotion.extraMeters > MAX_GYRO_DISTANCE_M) heading = null;
      else this.stepUsedGyro = true;
    }
    if (!validGeo(this.geoPosition) || heading === null) {
      if (this.policy.gps_enabled) this.positionAccuracy += this.stepLengthMeters;
      this.positionTimestamp = null;
      this._emit('stepDetected');
      return;
    }
    const stepLength = this.stepLengthMeters; // meters
    const rad = (heading * Math.PI) / 180;
    const dLat = (stepLength * Math.cos(rad)) / 111111;
    const dLng = (stepLength * Math.sin(rad)) / (111111 * Math.cos(this.geoPosition.lat * Math.PI / 180));
    this.geoPosition = {
      lat: this.geoPosition.lat + dLat,
      lng: this.geoPosition.lng + dLng
    };
    this.positionTimestamp = now;
    if (this.policy.gps_enabled) {
      this.distanceSinceAnchor += stepLength;
      this.positionAccuracy += stepLength * (this.calibrated ? this.options.calibrated_drift_per_meter : this.policy.drift_per_meter);
      if (this.positionAccuracy > DR_MAX_UNCERTAINTY) this.positionTimestamp = null;
    }
    this.geoPath.push({ ...this.geoPosition });
    this._emit('stepDetected');
  }

  processGpsData(position, accuracy, timestamp = Date.now()) {
    if (!getNavigationPolicy().gps_enabled) return false;
    if (!this.isActive && !this._awaitingMotion) return true;
    if (validGps(position, accuracy, timestamp)
      && (this._lastGpsAt === null || timestamp > this._lastGpsAt)) {
      const anchored = isFresh(this.anchorTimestamp, Date.now(), DR_MAX_ANCHOR_AGE);
      if (anchored && this._lastGpsFix) {
        const seconds = Math.max(0, (timestamp - this._lastGpsFix.timestamp) / 1000);
        if (distance(position, this._lastGpsFix) > this.maxSpeed * seconds + accuracy + this._lastGpsFix.accuracy) return false;
      }
      // Consistent walking fixes within the progress budget can follow real motion
      // even when a new fix reports slightly lower accuracy than the last one.
      const preciseWalkingFix = this.walking && this._lastGpsFix && accuracy <= this.policy.gps_progress_accuracy_m;
      if (anchored && !preciseWalkingFix && this.positionAccuracy !== null && this.positionAccuracy < accuracy
        && (accuracy > Math.max(6, this.positionAccuracy * 1.5)
          || distance(position, this.geoPosition) > accuracy + this.positionAccuracy)) return false;
      this._calibrateStride(position, accuracy, timestamp);
      this._lastGpsAt = timestamp;
      this._lastGpsFix = { ...position, accuracy, timestamp };
      this.anchorTimestamp = timestamp;
      this.positionAccuracy = accuracy;
      this.distanceSinceAnchor = 0;
      this.positionTimestamp = timestamp;
      this.geoPosition = { ...position };
      this.geoPath.push({ ...position });
      this._emit('gpsCorrection');
      return true;
    }
    return false;
  }

  // A geometry correction is still an estimate, not a new trusted anchor.
  applyWalkableCorrection(position, timestamp, correction, expected) {
    if (!validGeo(position) || !validGeo(expected) || !validGeo(this.geoPosition)
      || timestamp !== this.positionTimestamp || timestamp !== this.stepTimestamp
      || timestamp === this._geometryCorrectionAt || !Number.isFinite(correction)
      || correction < 0 || !Number.isFinite(this.positionAccuracy)
      || distance(expected, position) > correction + .01
      || correction > 2 * this.stepLengthMeters + .15
      || distance(expected, this.geoPosition) > .01) return false;
    this._geometryCorrectionAt = timestamp;
    this.geoPosition = { ...position };
    this.positionAccuracy += correction;
    this.geoPath[this.geoPath.length - 1] = { ...position };
    if (this.positionAccuracy > DR_MAX_UNCERTAINTY) this.positionTimestamp = null;
    this._emit('geometryCorrection');
    return true;
  }

  // The walking tracker has already validated this fix. Re-anchor without
  // resetting the pedometer or calibrating from a conflicting observation.
  applyAcceptedWalkingGps(position, accuracy, timestamp) {
    if (!getNavigationPolicy().gps_enabled || !validGps(position, accuracy, timestamp)
      || timestamp <= (this._lastGpsAt ?? -Infinity)) return false;
    if (!this.isActive && !this._awaitingMotion) return true;
    if (this.processGpsData(position, accuracy, timestamp)) return true;
    this._calibration = null;
    this._strideSample = null;
    this._lastGpsAt = timestamp;
    this._lastGpsFix = { ...position, accuracy, timestamp };
    this.anchorTimestamp = timestamp;
    this.positionAccuracy = accuracy;
    this.distanceSinceAnchor = 0;
    this.positionTimestamp = timestamp;
    this.geoPosition = { ...position };
    this.geoPath.push({ ...position });
    this._emit('gpsCorrection');
    return true;
  }

  _calibrateStride(position, accuracy, timestamp) {
    if (!getNavigationPolicy().gps_enabled || accuracy > this.options.calibration_max_accuracy_m || !isFresh(this._headingAt, Date.now(), this.policy.heading_max_age_ms)) {
      this._calibration = null;
      return;
    }
    const baseline = this._calibration;
    const current = { ...position, accuracy, timestamp, steps: this.stepCount, heading: this.heading };
    if (!baseline) { this._calibration = current; return; }
    const headingChange = Math.abs(((this.heading - baseline.heading + 540) % 360) - 180);
    if (headingChange > this.options.calibration_max_turn_deg || timestamp - baseline.timestamp > DR_MAX_ANCHOR_AGE) {
      this._calibration = current;
      return;
    }
    const steps = this.stepCount - baseline.steps;
    const meters = distance(position, baseline);
    if (steps < this.options.calibration_min_steps || meters < this.options.calibration_min_distance_m
      || accuracy + baseline.accuracy > meters * this.options.calibration_error_ratio) return;
    const stride = meters / steps;
    const [, minStep, maxStep] = POLICY_FIELDS.step_length_m;
    if (stride >= minStep && stride <= maxStep && timestamp - baseline.timestamp >= this.options.calibration_min_duration_ms) {
      if (this._strideSample && Math.abs(stride - this._strideSample) <= this._strideSample * this.options.calibration_stride_tolerance) {
        this.stepLengthMeters = (stride + this._strideSample) / 2;
        this.calibrated = true;
      }
      this._strideSample = stride;
    }
    this._calibration = current;
  }
}

export default new AdvancedDeadReckoningService();
