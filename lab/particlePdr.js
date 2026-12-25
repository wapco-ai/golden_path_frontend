// Experimental, single-floor pedestrian dead reckoning for the replay worker.
// Priors describe the simulation, not new navigation or authorization rules.
import { EARTH_RADIUS_METERS, haversineMeters, getLineDistanceMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { bearingAtRouteM, projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { headingDifference, STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';
import { certifiedRouteDoors, crossedDoor, legalWalkableConnection, legalWalkingFix,
  liveCrossingGrant, hasLeasedAccess, hasLiveFloor } from '../src/utils/walkableDr.js';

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

// Both the proposed particles and the reported position must pass the same
// movement checks. A weighted mean alone can lie beyond a wall or locked gate.
function transitions(route, floor, areas, policy, budget) {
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
    const start = projectPointOnRoute(xy(from), coordinates);
    const end = projectPointOnRoute(xy(to), coordinates);
    const length = start.lateralDistanceM + end.alongDistanceM - start.alongDistanceM + end.lateralDistanceM;
    return length <= budget ? passed + 1 : null;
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
    this.pendingSteps = [];
    this.cloud = Array.from({length: particles}, () => ({
      point: displace(this.marker, uniform()*360, originSigmaM*normal()),
      bias: headingSigmaDeg*normal(), scale: 1 + strideSigmaFraction*normal(),
      along: originSigmaM ? null : 0, passed: 0, weight: 1/particles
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
    if (!areas?.length) {
      this.pendingSteps.push({heading, stride});
      return this.reading('no-geometry');
    }

    // Reconcile past motion using the restored floor geometry. The snapshot
    // cannot supply past door grants. Only the live step can advance the
    // displayed marker or consume a grant.
    const pending = this.pendingSteps;
    this.pendingSteps = [];
    let reconciledSteps = 0;
    for (const step of pending) {
      const withinArea = (from,to,passed) => distance(from,to) <= step.stride + STRIDE_MARGIN_M
        && legalWalkableConnection(from,to,areas) ? passed : null;
      if (this.predict(step,withinArea)) reconciledSteps++;
    }

    const budget = stride + STRIDE_MARGIN_M;
    const move = transitions(this.route, this.floor, areas, this.policy, budget);
    const prediction = this.predict({heading,stride,bridged},move);
    const result = prediction ? this.publish(prediction,move,stride,bridged) : this.reading('blocked');
    return pending.length ? {...result, deferredSteps:pending.length, reconciledSteps} : result;
  }

  predict({heading, stride, bridged}, move) {
    const budget = stride + STRIDE_MARGIN_M;
    const {normal, uniform} = this.random;
    const model = this.model;
    const candidates = [];
    let mass = 0;
    for (const p of this.cloud) {
      const length = stride * (p.scale + model.strideSigmaFraction * normal());
      if (length <= 0 || length > budget) continue;
      const {point,along,likelihood} = this.propose(p,heading,length);
      const passed = move(p.point, point, p.passed);
      if (passed === null || (bridged && passed !== p.passed)) continue;
      const weight = p.weight * likelihood;
      mass += weight;
      candidates.push({...p, point, passed, along, weight});
    }
    if (!mass) return null;
    let squareSum = 0, crossingMass = 0, bias = 0, scale = 0;
    const centre = {lat:0, lng:0};
    for (const p of candidates) {
      p.weight /= mass;
      squareSum += p.weight*p.weight;
      if (p.passed > this.passed) crossingMass += p.weight;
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
    return {candidates, centre, spreadM, ess, bias, scale, crossingMass};
  }

  publish({candidates, centre, spreadM, ess, bias, scale, crossingMass},move,stride,bridged) {
    const budget = stride + STRIDE_MARGIN_M;
    const targetPrefix = this.passed + (crossingMass > 0.5 && !bridged ? 1 : 0);
    const gap = distance(this.marker,centre);
    const fraction = Math.min(1, stride/gap);
    const mean = {
      lat: this.marker.lat + (centre.lat-this.marker.lat)*fraction,
      lng: this.marker.lng + (centre.lng-this.marker.lng)*fraction
    };
    let chosen = null;
    let prefix = this.passed;
    const accept = point => {
      const count = move(this.marker,point,this.passed);
      if (count === null || count > targetPrefix) return false;
      prefix = count;
      return true;
    };
    const aligned = candidates.filter(p => p.along != null);
    const routeWeight = aligned.reduce((sum,p) => sum+p.weight,0);
    if (routeWeight > 0.5) {
      const along = aligned.reduce((sum,p) => sum+p.weight*p.along,0)/routeWeight;
      const foot = projectPointOnRoute(xy(this.marker),this.route.coordinates);
      // Leave 1 mm for coordinate interpolation. The final movement check uses the exact budget.
      const room = Math.max(0,budget-foot.lateralDistanceM-0.001);
      const bounded = Math.min(foot.alongDistanceM+room, Math.max(foot.alongDistanceM-room,along));
      const target = this.at(bounded);
      if (room > 0 && accept(target)) chosen = target;
    }
    if (!chosen && accept(mean)) chosen = mean;
    if (!chosen) {
      const nearby = candidates.filter(p => p.passed === targetPrefix && distance(this.marker,p.point) <= budget);
      nearby.sort((a,b) => distance(a.point,centre)-distance(b.point,centre));
      chosen = nearby.find(p => accept(p.point))?.point;
    }
    if (chosen) {
      this.marker = chosen;
      this.passed = prefix;
    }
    return {...this.reading(chosen ? 'tracked' : 'uncertain'), spreadM, ess, bias, scale, crossingMass};
  }

  reading(state) {
    return {state, marker:xy(this.marker), passed:this.passed};
  }
}
