import { EARTH_RADIUS_METERS } from '../src/utils/routeSegments.js';
import { POLICY_FIELDS } from '../src/services/navigationPolicy.js';
import { PDR_DEFAULTS } from './particlePdr.js';

const rad = Math.PI / 180;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const transpose = a => a[0].map((_,j) => a.map(row => row[j]));
const multiply = (a,b) => a.map(row => transpose(b).map(col =>
  row.reduce((sum,v,i) => sum + v*col[i],0)));
const diagonal = values => values.map((v,i) => values.map((_,j) => i===j ? v : 0));

// Ignore sub-stride links when measuring the incoming and outgoing bearings.
// Retain the original route for display and door checks.
function corners(points, stride, tolerance) {
  const legs = [];
  for (let i=1; i<points.length; i++) {
    const [x,y] = points[i-1];
    const dx = points[i][0]-x, dy = points[i][1]-y;
    if (Math.hypot(dx,dy) >= stride) legs.push({i,x,y,angle:Math.atan2(dx,dy)});
  }
  const turns = [];
  for (let j=1; j<legs.length; j++) {
    const a=legs[j-1], b=legs[j];
    const [x,y] = points[a.i];
    const turn = wrap(b.angle-a.angle);
    if (Math.hypot(x-b.x,y-b.y) <= stride && Math.abs(turn)>tolerance) {
      turns.push({index:b.i-1,x:(x+b.x)/2,y:(y+b.y)/2,incoming:a.angle,outgoing:b.angle,turn});
    }
  }
  return turns;
}

// EKF state: east, north, stride multiplier, additive compass correction.
// Heading is the measured input plus the bias, not another independent state.
export function createLandmarkPdr(route, policy, model=PDR_DEFAULTS, start=route.coordinates[0]) {
  const [lng,lat] = start;
  const north = EARTH_RADIUS_METERS*rad, east = north*Math.cos(lat*rad);
  const points = route.coordinates.map(([x,y]) => [(x-lng)*east,(y-lat)*north]);
  const sigma = model.headingSigmaDeg*rad, scaleNoise = model.strideSigmaFraction;
  const tolerance = Math.min(policy.heading_tolerance_deg*rad, 3*sigma);
  const turns = corners(points,policy.step_length_m,tolerance);
  const origin = model.originSigmaM**2;
  let state = [0,0,1,0];
  let covariance = diagonal([origin,origin,scaleNoise**2,sigma**2]);
  let lastIndex = -1, history = [], pending;

  function predict(step) {
    const angle = step.heading*rad+state[3];
    const s = Math.sin(angle), c = Math.cos(angle), d = step.stride*state[2];
    const dx = d*s, dy = d*c;
    const F = [[1,0,step.stride*s,dy],[0,1,step.stride*c,-dx],[0,0,1,0],[0,0,0,1]];
    const P = multiply(multiply(F,covariance),transpose(F));
    const variance = d*d*(scaleNoise**2+sigma**2)/2;
    P[0][0] += variance;
    P[1][1] += variance;
    return {P, value:[state[0]+dx,state[1]+dy,state[2],state[3]]};
  }

  function observe(axis, measurement, variance) {
    const residual = measurement-state[axis];
    const gain = covariance.map(row => row[axis]/(covariance[axis][axis]+variance));
    state = state.map((v,i) => v+gain[i]*residual);
    covariance = covariance.map((row,i) => row.map((v,j) => v-gain[i]*covariance[axis][j]));
  }

  function match() {
    const [first,middle,c,d] = history.slice(-4).map(step => step.heading*rad);
    if (Math.abs(wrap(c-d))>tolerance) return null;
    const straddles = Math.abs(wrap(first-middle))>tolerance;
    if (straddles && history.length<5) return null;
    const [a,b] = straddles ? [history[0].heading*rad,first] : [first,middle];
    if (Math.abs(wrap(a-b))>tolerance) return null;
    const incoming = b+wrap(a-b)/2, outgoing = c+wrap(d-c)/2;
    const turn = wrap(outgoing-incoming);
    if (Math.abs(turn)<=tolerance) return null;
    const [x,y,,bias] = state;
    const radius = Math.min(policy.route_window_m,
      3*Math.sqrt(covariance[0][0]+covariance[1][1]+model.pathSigmaM**2));
    const candidates = turns.filter(t => t.index>lastIndex &&
      Math.hypot(t.x-x,t.y-y)<=radius && Math.abs(wrap(t.turn-turn))<=tolerance &&
      Math.abs(wrap(t.incoming-incoming-bias))<=tolerance &&
      Math.abs(wrap(t.outgoing-outgoing-bias))<=tolerance);
    if (candidates.length!==1) return null;
    const t = candidates[0];
    // A stride spanning both legs has no position sample at the corner.
    // Resolve its lengths from the measured chord for local verification
    // only. Do not feed a synthetic corner observation into the filter.
    if (straddles) {
      const before = wrap(middle-incoming), after = wrap(outgoing-middle);
      if (before*turn<=0 || after*turn<=0 || Math.abs(after)<=tolerance) return null;
      const stride = history[2].stride*state[2];
      const exit = stride*Math.sin(before)/(Math.sin(before)+Math.sin(after));
      const onLeg = (angle,length) => [lng+(t.x+length*Math.sin(angle))/east,lat+(t.y+length*Math.cos(angle))/north];
      return {split:{timestamp:history[2].timestamp,from:onLeg(t.incoming,exit-stride),to:onLeg(t.outgoing,exit)}};
    }
    const correction = (wrap(t.incoming-incoming-bias)+wrap(t.outgoing-outgoing-bias))/2;
    observe(0,t.x,model.pathSigmaM**2);
    observe(1,t.y,model.pathSigmaM**2);
    observe(3,bias+correction,sigma**2);
    const [,min,max] = POLICY_FIELDS.step_length_m;
    state[2] = Math.max(min/policy.step_length_m,Math.min(max/policy.step_length_m,state[2]));
    lastIndex = t.index;
    return {landmark:lastIndex};
  }

  // Commit one step late so two outgoing samples can confirm the turn at
  // the pre-turn state. Always report a prediction at the current frame.
  return step => {
    if (step.heading===null || step.bridged ||
        (pending && step.timestamp-pending.timestamp>policy.heading_max_age_ms)) history=[];
    else history = [...history.slice(-4),step];
    const observation = history.length>=4 ? match() : null;
    if (pending) {
      ({P:covariance,value:state} = predict(pending));
      pending = null;
    }
    if (step.heading===null) return null;
    pending = step;
    const {value:[x,y,scale,bias],P} = predict(step);
    return {marker:[lng+x/east,lat+y/north],landmark:null,...observation,strideM:step.stride*scale,
      headingCorrectionDeg:bias/rad, spreadM:Math.sqrt(P[0][0]+P[1][1])};
  };
}
