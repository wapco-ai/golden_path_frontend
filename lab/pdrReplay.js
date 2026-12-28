import { createLandmarkGuide } from './landmarkGuide.js';
import { createLandmarkPdr } from './landmarkPdr.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { getNavigationOptions, getNavigationPolicy, getRuntimeCapabilities, getWalkSpeedMps,
  setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { OPTIONS_VERSION } from '../src/services/navigationOptions.js';
import { haversineMeters } from '../src/utils/routeSegments.js';
import { headingDifference } from '../src/utils/walkingMotion.js';
import { bearingAtRouteM } from '../src/utils/rngNavigation.js';
import { createStepReader, prepare, validPoint } from './pdrInput.js';
import { restoreSnapshot } from './replay.js';
import deadReckoning from '../src/services/AdvancedDeadReckoningService.js';
import { ParticlePdr } from './particlePdr.js';

const xy = point => [point.lng,point.lat];
// Isolated copies of the application's integrator. Each replay step already
// carries its sampled heading. Bypass the wall-clock compass freshness check.
function odometer(origin,policy) {
  const sensor = new deadReckoning.constructor();
  sensor.walking = true;
  sensor.geoPosition = {...origin};
  sensor.positionAccuracy = policy.manual_accuracy_m;
  sensor.getHeading = () => sensor.heading;
  return {
    advance({heading,stride,timestamp,bridged}) {
      sensor.anchorTimestamp ??= timestamp;
      sensor.heading = heading;
      sensor.stepLengthMeters = stride;
      sensor._processStep();
      sensor.positionTimestamp = sensor.stepTimestamp = timestamp;
      return {...sensor.geoPosition, heading, timestamp, positionTimestamp:timestamp,
        accuracy:sensor.positionAccuracy, trusted:true, source:'dead_reckoning', bridged,
        distanceSinceAnchor:sensor.distanceSinceAnchor};
    },
    correct({lat,lng,timestamp,correction,expected}) {
      sensor.applyWalkableCorrection({lat,lng},timestamp,correction,expected);
    }
  };
}

function blindTracker(route, floor, policy, origin) {
  const tracker = new NavigationProgressTracker();
  const integrator = odometer(origin,policy);
  let currentStep = 0;
  tracker.snappedGeo = {...origin};
  return (step,areas) => {
    const measurement = integrator.advance(step);
    const progress = tracker.update({...route,context:'lab-dr',mode:'walk',floor,now:step.now,
      currentStep,walkableAreas:areas,measurement,gpsWalk:null});
    currentStep = progress.nextStep;
    if (progress.geometryCorrection && !progress.preserveDr) integrator.correct(progress.geometryCorrection);
    return {marker:xy(tracker.display?.geo ?? tracker.snappedGeo ?? origin), passed:tracker.passedDoors,
      along:tracker.along, review:!!tracker.reviewDeparture};
  };
}

function estimate(tape, route, floor, policy, model) {
  const filter = new ParticlePdr(route,floor,policy,model);
  const updateHybrid = createLandmarkPdr(route,policy,filter.model);
  const updateGuide = createLandmarkGuide(route,floor,policy,getNavigationOptions());
  const blind = blindTracker(route,floor,policy,filter.marker);
  const geometry = new Map(), rows = [];
  const origin = xy(filter.marker);
  const integrator = odometer(filter.marker,policy);
  // Group the model's persistent bias and independent step noise separately.
  // This is a linearised RMS spread, expressed in metres.
  const {originSigmaM, headingSigmaDeg, strideSigmaFraction} = filter.model;
  const motionNoise = Math.hypot(headingSigmaDeg*Math.PI/180,strideSigmaFraction);
  let strideSquares = 0;
  const readStep = createStepReader(policy);
  for (const [index, frame] of tape.frames.entries()) {
    const step = readStep(frame,index+1);
    if (!step) continue;
    const key = step.snapshot;
    const snapshot = key == null ? null : tape.snapshots[key];
    if (key != null && (!Number.isInteger(key) || snapshot?.floor !== floor)) {
      throw Error('هندسهٔ نامعتبر برای طبقهٔ فعال');
    }
    if (snapshot && !geometry.has(key)) geometry.set(key,restoreSnapshot(snapshot,tape.layouts));
    const areas = geometry.get(key) ?? null;
    const source = snapshot?.source ?? 'missing';
    const hybrid = updateHybrid(step);
    const guide = updateGuide(step,hybrid,areas);
    if (step.heading === null) {
      rows.push({...step,source, skipped:true});
      continue;
    }
    const marker = xy(integrator.advance(step));
    strideSquares += step.stride**2;
    const spreadM = Math.hypot(originSigmaM,motionNoise*Math.hypot(haversineMeters(origin,marker),Math.sqrt(strideSquares)));
    const tracker = blind(step,areas);
    // Keep particle.marker and particle.passed as the existing constrained
    // guide output. The independent location has no authorization state.
    const {estimate, ...particle} = filter.step({...step,areas});
    rows.push({...step,source,raw:{marker,spreadM},tracker,estimate,particle,hybrid,guide});
  }
  return {rows,model:filter.model};
}

function percentile95(values) {
  const sorted = values.slice().sort((a,b) => a-b);
  return sorted[Math.ceil(sorted.length*0.95)-1] ?? null;
}

function score(rows,key,origin) {
  let last = origin, maxJumpM = 0, held = 0, longestHoldSteps = 0;
  const errors = [];
  for (const row of rows) {
    const estimate = row[key];
    const jump = haversineMeters(last,estimate.marker);
    maxJumpM = Math.max(maxJumpM,jump);
    held = jump === 0 ? held+1 : 0;
    longestHoldSteps = Math.max(longestHoldSteps,held);
    last = estimate.marker;
    if (estimate.errorM != null) errors.push(estimate.errorM);
  }
  return {samples:errors.length, p95M:percentile95(errors), maxErrorM:errors.length ? errors.reduce((a,b) => Math.max(a,b)) : null,
    finalErrorM:rows.at(-1)[key].errorM, maxJumpM, longestHoldSteps, passes:rows.at(-1)[key].passed ?? null};
}

// Only this evaluation pass may see the virtual pedestrian.
function evaluate(tape, experiment, route) {
  const rows = experiment.rows.filter(row => !row.skipped);
  if (!rows.length) throw Error('قدم معتبر با جهت قابل استفاده ثبت نشده است.');
  const outputs = ['raw','tracker','estimate','particle','hybrid','guide'];
  const headings = [], lengths = [];
  for (const row of rows) {
    const person = tape.frames[row.frame-1].person;
    const previous = tape.frames[row.frame-2]?.person;
    for (const key of outputs) {
      row[key].errorM = validPoint(person) ? haversineMeters(person,row[key].marker) : null;
    }
    if (validPoint(previous) && validPoint(person) && haversineMeters(previous,person) > 0) {
      headings.push(headingDifference(bearingAtRouteM([previous,person],0),row.heading));
      lengths.push(Math.abs(haversineMeters(previous,person)-row.stride));
    }
  }
  const loss = rows.find(row => row.particle.state !== 'tracked');
  const firstLoss = loss ? {frame:loss.frame, state:loss.particle.state, source:loss.source,
    nextDoorId:route.doorPassages[loss.particle.passed]?.doorId ?? null} : null;
  const geometryReturns = rows.filter(r=>r.particle.deferredSteps).map(r=>({
    frame:r.frame, steps:r.particle.deferredSteps, reconciled:r.particle.reconciledSteps
  }));
  const summary = {firstLoss, geometryReturns, steps:rows.length, skipped:experiment.rows.length-rows.length,
    doors:route.doorPassages.length, referenceMoves:headings.length,
    headingErrorP95Deg:percentile95(headings), strideChordErrorP95M:percentile95(lengths),
    blocked:rows.filter(r=>r.particle.state === 'blocked').length,
    uncertain:rows.filter(r=>r.particle.state === 'uncertain').length,
    missingGeometry:rows.filter(r=>r.particle.state === 'no-geometry').length};
  for (const key of outputs) summary[key] = score(rows,key,route.coordinates[0]);
  summary.guide.reroutes = rows.filter(row => row.guide.state === 'reroute').map(row => row.frame);
  summary.guide.rejoins = rows.filter(row => row.guide.state === 'rejoined').map(row => row.frame);
  summary.guide.alternateDoors = rows.filter(row => row.guide.state === 'alternate-door')
    .map(({frame,guide}) => ({frame,doorId:guide.doorId,accessId:guide.accessId}));
  return {experiment:'pdr',frames:tape.frames.length,summary,...experiment};
}

export function comparePdr(report, model = {}) {
  const tape = report?.replay ?? report;
  const {route,settings,floor} = prepare(tape);
  const old = [getNavigationPolicy(),getWalkSpeedMps(),{options:getNavigationOptions(),
    options_version:OPTIONS_VERSION,capabilities:getRuntimeCapabilities()}];
  try {
    const policy = {...settings.policy,gps_enabled:false};
    if (settings.options_version !== OPTIONS_VERSION || !settings.options ||
        !setNavigationPolicy(policy,settings.speed,settings)) throw Error('تنظیمات نامعتبر سفر');
    return evaluate(tape,estimate(tape,route,floor,getNavigationPolicy(),model),route);
  } finally {
    setNavigationPolicy(...old);
  }
}
