// Experimental, single-floor pedestrian dead reckoning for the replay worker.
// Priors describe the simulation, not new navigation or authorization rules.
import { EARTH_RADIUS_METERS, haversineMeters, getLineDistanceMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { bearingAtRouteM, projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { headingDifference, STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';
import { certifiedRouteDoors, crossedDoor, legalWalkableConnection, legalWalkingFix,
  liveCrossingGrant, hasLeasedAccess, hasLiveFloor, matchesAccessGeometry } from '../src/utils/walkableDr.js';

export const PDR_DEFAULTS = Object.freeze({
  particles: 200, seed: 1, headingSigmaDeg: 5, strideSigmaFraction: 0.05,
  originSigmaM: 0, pathSigmaM: 1, resampleFraction: 0.5, routePrior: 0.9
});

const rad = Math.PI / 180;
const metres = EARTH_RADIUS_METERS * rad;
const xy = p => [p.lng, p.lat];
const distance = (a,b) => haversineMeters(xy(a), xy(b));

export function displace(origin, heading, stride) {
  return {
    lat: origin.lat + Math.cos(heading * rad) * stride / metres,
    lng: origin.lng + Math.sin(heading * rad) * stride / (metres * Math.cos(origin.lat * rad))
  };
}

function randomStream(seed) {
  let state = seed >>> 0;
  function uniform() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  }
  const normal = () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
  return {uniform, normal};
}

function systematicResample(states, count, uniform) {
  const offset = uniform();
  const sampled = [];
  let index = 0, cumulative = states[0].weight;
  for (let i=0; i<count; i++) {
    const target = (i + offset) / count;
    while (target > cumulative && index < states.length - 1) {
      cumulative += states[++index].weight;
    }
    sampled.push({...states[index], weight: 1/count});
  }
  return sampled;
}

function routeStepFits(from, to, coordinates, budget) {
  const start = projectPointOnRoute(xy(from), coordinates);
  const end = projectPointOnRoute(xy(to), coordinates);
  const advance = end.alongDistanceM - start.alongDistanceM;
  return advance > 0 && start.lateralDistanceM + advance + end.lateralDistanceM <= budget;
}

// The motion index records a hypothesis, never a confirmed passage.
function motionTransition(route, floor, areas, budget) {
  return (from, to, index) => {
    if (distance(from,to) > budget) return null;
    if (legalWalkableConnection(from,to,areas)) return index;
    const gate = route.doorPassages[index];
    if (gate?.floor !== floor || !matchesAccessGeometry(from,to,gate,areas)) return null;
    const access = {lat:gate.coord.lat, lng:gate.coord.lon};
    const direct = distance(from,access) + distance(access,to) <= budget
      && legalWalkableConnection(from,access,areas) && legalWalkableConnection(to,access,areas);
    return direct || routeStepFits(from,to,route.coordinates,budget) ? index + 1 : null;
  };
}

// The guide must validate its own movement and the next directional grant
// against the current snapshot even when the estimated pedestrian is ahead.
function guideTransition(route, floor, areas, policy, budget) {
  const {coordinates, doorPassages} = route;
  const certified = new Map();
  return function transition(from, to, passed) {
    if (distance(from, to) > budget) return null;
    if (legalWalkableConnection(from, to, areas)) return passed;
    const gate = doorPassages[passed];
    if (!gate || !hasLiveFloor(areas, floor) || hasLeasedAccess(areas)) return null;
    if (!certified.has(passed)) {
      certified.set(passed, certifiedRouteDoors(doorPassages, coordinates, gate.segmentId,
        floor, areas, route, passed));
    }
    const doors = certified.get(passed);
    if (doors.length !== 1 || !crossedDoor(from, to, gate, areas)) return null;
    const direct = liveCrossingGrant(from, to, areas, budget);
    if (direct) {
      return direct.accessId === gate.accessId && direct.doorId === gate.doorId ? passed + 1 : null;
    }
    // A bend can require the certified route through the access point.
    if (!legalWalkingFix(from, to, coordinates, areas, doors, budget, policy.marker_snap_m)) return null;
    return routeStepFits(from,to,coordinates,budget) ? passed + 1 : null;
  };
}

export class ParticlePdr {
  constructor(route, floor, policy, options = {}) {
    const model = {...PDR_DEFAULTS, ...options};
    const {particles, seed, headingSigmaDeg, strideSigmaFraction, originSigmaM, pathSigmaM, resampleFraction} = model;
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(key => !Object.hasOwn(PDR_DEFAULTS,key)) ||
        !Number.isInteger(particles) || particles < 2 || particles > 4096 ||
        !Number.isSafeInteger(seed) || ![headingSigmaDeg, strideSigmaFraction, originSigmaM, pathSigmaM, resampleFraction]
          .every(x => Number.isFinite(x) && x >= 0) || headingSigmaDeg === 0 || pathSigmaM === 0 || !resampleFraction || resampleFraction > 1
        || !Number.isFinite(model.routePrior) || !(model.routePrior >= 0 && model.routePrior <= 1)) {
      throw Error('پارامترهای فیلتر ذره‌ای نامعتبرند.');
    }
    this.model = model;
    this.route = route;
    this.total = getLineDistanceMeters(route.coordinates);
    this.floor = floor;
    this.policy = policy;
    this.random = randomStream(seed);
    const {normal, uniform} = this.random;
    const [lng, lat] = route.coordinates[0];
    this.marker = {lng, lat};
    this.passed = 0;
    this.motion = {point:this.marker, index:0};
    this.estimate = {marker:xy(this.marker), spreadM:originSigmaM, state:'origin'};
    this.pendingSteps = [];
    this.cloud = Array.from({length: particles}, () => ({
      point: displace(this.marker, uniform()*360, originSigmaM*normal()),
      bias: headingSigmaDeg*normal(), scale: 1 + strideSigmaFraction*normal(),
      along: originSigmaM ? null : 0, index: 0, weight: 1/particles
    }));
  }

  at(along) {
    const [lng,lat] = sliceLineByDistance(this.route.coordinates,along,along)[0];
    return {lat,lng};
  }

  // Mixture of a free pedestrian step and an arc-length step on the planned
  // polyline. Compare with the chord across the step so a real turn can span
  // two segments. Use a free step when the measured direction leaves the route.
  propose(p, heading, length) {
    const line = this.route.coordinates;
    const course = heading + p.bias;
    const foot = p.along == null ? projectPointOnRoute(xy(p.point),line) : null;
    const station = foot?.alongDistanceM ?? p.along;
    const room = length - (foot?.lateralDistanceM ?? 0);
    const sigma = this.model.headingSigmaDeg;
    if (room > 0 && this.random.uniform() < this.model.routePrior) {
      const along = Math.min(this.total,station+room);
      const point = this.at(along);
      const bearing = bearingAtRouteM([xy(p.point),xy(point)],0);
      const delta = headingDifference(course,bearing);
      if (along>station && delta <= this.policy.heading_tolerance_deg) {
        const likelihood = Math.exp(-0.5*(delta/sigma)**2);
        return {point, along, likelihood};
      }
    }
    const point = displace(p.point,course+sigma*this.random.normal(),length);
    const offset = projectPointOnRoute(xy(point),line).lateralDistanceM/this.model.pathSigmaM;
    // Uniform heading versus the peak of the on-route Gaussian.
    const likelihood = (sigma*Math.sqrt(2*Math.PI)/360)/(1+offset*offset);
    return {point, along:null, likelihood};
  }

  step({heading, stride, areas, bridged}) {
    if (!Number.isFinite(heading) || !Number.isFinite(stride) || stride <= 0) return this.reading('invalid-step');
    const step = {heading,stride};
    if (!areas?.length) {
      this.pendingSteps.push(step);
      this.advanceInertial(step);
      return this.reading('no-geometry');
    }

    // Only the motion model sees deferred steps. A new snapshot is never
    // used as authority for a previous crossing.
    const pending = this.pendingSteps;
    this.pendingSteps = [];
    // Retain the same-area reconciliation count. A hypothesized crossing
    // during the gap is excluded even if its geometry is plausible.
    let reconciledSteps = 0;
    for (const past of pending) {
      const before = this.motion.index;
      const matched = this.matchMotion(past,areas);
      if (matched && this.motion.index === before) reconciledSteps++;
    }

    const previous = this.estimate;
    let prediction = null;
    if (previous.state !== 'inertial' || pending.length) {
      prediction = this.matchMotion(step,areas);
    }
    const [lng,lat] = previous.marker;
    const offset = distance({lng,lat},this.motion.point);
    if (prediction && offset <= stride + STRIDE_MARGIN_M) {
      this.estimate = {marker:xy(this.motion.point), state:'matched', spreadM:prediction.spreadM};
    } else {
      this.advanceInertial(step);
      prediction = this.reacquire(areas);
    }
    const result = prediction ? this.publish(prediction,areas,stride,bridged) : this.reading('blocked');
    return pending.length ? {...result, deferredSteps:pending.length, reconciledSteps} : result;
  }

  advanceInertial({heading,stride}) {
    const [lng,lat] = this.estimate.marker;
    const point = displace({lng,lat},heading,stride);
    const noise = stride * Math.hypot(this.model.headingSigmaDeg * rad,this.model.strideSigmaFraction);
    this.estimate = {marker:xy(point), state:'inertial', spreadM:Math.hypot(this.estimate.spreadM,noise)};
  }

  // With no surviving hypotheses, keep integrating measured steps until
  // the estimate can reconnect within the last mapped area. Reacquisition
  // is never a door event. The guide still has a one-step movement budget.
  reacquire(areas) {
    const [lng,lat] = this.estimate.marker;
    const point = {lng,lat};
    if (!legalWalkableConnection(this.motion.point,point,areas)) return null;
    const {point:anchor,index} = this.motion;
    const {spreadM} = this.estimate;
    // Translate the prior within this area, retaining learned heading and
    // stride errors. A blocked particle cannot migrate across a boundary.
    const deltaLat = point.lat - anchor.lat;
    const deltaLng = point.lng - anchor.lng;
    this.cloud = this.cloud.map(p => {
      const shifted = {lat:p.point.lat + deltaLat, lng:p.point.lng + deltaLng};
      const valid = p.index === index && legalWalkableConnection(point,shifted,areas);
      return {...p,point:valid ? shifted : point, index, along:null};
    });
    this.motion = {point,index};
    this.estimate = {...this.estimate,state:'reacquired'};
    return {centre:point, candidates:[{point,index,weight:1}], spreadM};
  }

  matchMotion(step,areas) {
    const move = motionTransition(this.route,this.floor,areas,step.stride + STRIDE_MARGIN_M);
    const prediction = this.predict(step,move);
    if (!prediction) return null;
    const {point,index} = this.motion;
    const next = this.select(prediction,move,step.stride,point,index);
    if (!next) return null;
    this.motion = next;
    return prediction;
  }

  predict({heading, stride}, move) {
    const budget = stride + STRIDE_MARGIN_M;
    const {normal, uniform} = this.random;
    const model = this.model;
    const candidates = [];
    let mass = 0;
    for (const p of this.cloud) {
      const length = stride * (p.scale + model.strideSigmaFraction * normal());
      if (length <= 0 || length > budget) continue;
      const {point,along,likelihood} = this.propose(p,heading,length);
      const index = move(p.point, point, p.index);
      if (index === null) continue;
      const weight = p.weight * likelihood;
      mass += weight;
      candidates.push({...p, point, index, along, weight});
    }
    if (!mass) return null;
    let squareSum = 0, bias = 0, scale = 0;
    const centre = {lat:0, lng:0};
    for (const p of candidates) {
      p.weight /= mass;
      squareSum += p.weight*p.weight;
      centre.lng += p.point.lng*p.weight;
      centre.lat += p.point.lat*p.weight;
      bias += p.bias*p.weight;
      scale += p.scale*p.weight;
    }
    const ess = 1/squareSum;
    const spreadM = Math.sqrt(candidates.reduce((s,p) => s + p.weight*distance(p.point,centre)**2, 0));
    const needResampling = ess < model.particles*model.resampleFraction;
    this.cloud = needResampling ? systematicResample(candidates, model.particles, uniform) : candidates;
    // Rejuvenate the bias and stride hypotheses after replication.
    if (needResampling) {
      const diffusion = Math.sqrt(ess);
      for (const p of this.cloud) {
        p.bias += model.headingSigmaDeg*normal()/diffusion;
        p.scale += model.strideSigmaFraction*normal()/diffusion;
      }
    }
    return {candidates, centre, spreadM, ess, bias, scale};
  }

  publish(prediction,areas,stride,bridged) {
    const move = guideTransition(this.route,this.floor,areas,this.policy,stride + STRIDE_MARGIN_M);
    const {spreadM,ess,bias,scale} = prediction;
    const crossingMass = this.crossingMass(prediction,this.passed);
    const next = this.select(prediction,move,stride,this.marker,this.passed,bridged ? 0 : crossingMass);
    if (next) {
      this.marker = next.point;
      this.passed = next.index;
    }
    return {...this.reading(next ? 'tracked' : 'blocked'), spreadM, ess, bias, scale, crossingMass};
  }

  crossingMass({candidates},index) {
    return candidates.reduce((sum,p) => p.index > index ? sum + p.weight : sum,0);
  }

  select(prediction,move,stride,marker,index,crossingMass=this.crossingMass(prediction,index)) {
    const {candidates,centre} = prediction;
    const budget = stride + STRIDE_MARGIN_M;
    const targetPrefix = index + (crossingMass > 0.5 ? 1 : 0);
    const gap = distance(marker,centre);
    const fraction = Math.min(1, stride/gap);
    const mean = {
      lat: marker.lat + (centre.lat-marker.lat)*fraction,
      lng: marker.lng + (centre.lng-marker.lng)*fraction
    };
    let chosen = null;
    let prefix = index;
    const accept = point => {
      const count = move(marker,point,index);
      if (count === null || count > targetPrefix) return false;
      prefix = count;
      return true;
    };
    const aligned = candidates.filter(p => p.along != null);
    const routeWeight = aligned.reduce((sum,p) => sum+p.weight,0);
    if (routeWeight > 0.5) {
      const along = aligned.reduce((sum,p) => sum+p.weight*p.along,0)/routeWeight;
      const foot = projectPointOnRoute(xy(marker),this.route.coordinates);
      // Leave 1 mm for coordinate interpolation. The final movement check uses the exact budget.
      const room = Math.max(0,budget-foot.lateralDistanceM-0.001);
      const bounded = Math.min(foot.alongDistanceM+room, Math.max(foot.alongDistanceM-room,along));
      const target = this.at(bounded);
      if (room > 0 && accept(target)) chosen = target;
    }
    if (!chosen && accept(mean)) chosen = mean;
    if (!chosen) {
      const nearby = candidates.filter(p => p.index === targetPrefix && distance(marker,p.point) <= budget);
      nearby.sort((a,b) => distance(a.point,centre)-distance(b.point,centre));
      chosen = nearby.find(p => accept(p.point))?.point;
    }
    return chosen ? {point:chosen, index:prefix} : null;
  }

  reading(state) {
    return {state, marker:xy(this.marker), passed:this.passed, estimate:this.estimate};
  }
}
