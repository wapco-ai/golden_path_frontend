import { haversineMeters } from '../utils/routeSegments.js';
import { kinds, reasons, steps } from './schema.js';

const number = (v, min = -1e6, max = 2147483647) =>
  Number.isFinite(v) && v >= min && v <= max ? v : undefined;
const floor = v => number(v, -100, 500);
const bool = v => typeof v === 'boolean' ? v : undefined;
const point = (lon, lat) => number(lon, -180, 180) != null && number(lat, -90, 90) != null
  ? [lon, lat] : undefined;
const geo = p => point(p?.lng ?? p?.lon, p?.lat);
const version = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) ? v : undefined;
const sources = new Set(['live','lease','local','unavailable']);
const decisions = new Set(['arrival','reroute','gps','step','hold']);
const identifiers = d => ({
  floor: floor(d.floor), segment: number(d.segmentId ?? d.segment),
  door: number(d.doorId), access: number(d.accessId), routeM: number(d.routeM),
});

// GeoJSON is lon/lat. Navigation request origins are lat/lon.
export function project(kind, d = {}) {
  const reason = d.reason ?? d.issue ?? d.decision ?? d.status ?? d.stage;
  const code = reason == null ? undefined : reasons.has(reason) ? reason : 'unknown';
  if (kind === 'marker.frame') return {
    kind, seq:0, at:0, mono:0, revision:0, floor:floor(d.floor), reason:code, routeM:number(d.routeM),
    marker:geo(d.geo), markerM:number(d.markerRouteM), matched:bool(d.matched),
  };
  if (kind === 'gps.sample') return {
    kind, seq:0, at:0, mono:0, revision:0, gps:point(d.longitude,d.latitude), accuracy:number(d.accuracy),
  };
  if (kind === 'sensor.event') return {
    kind, seq:0, at:0, mono:0, revision:0, raw:geo(d.geoPosition), count:number(d.stepCount),
    accuracy:number(d.positionAccuracy), heading:number(d.heading),
  };
  if (kind === 'walking.decision') return {
    kind, seq:0, at:0, mono:0, revision:0, floor:floor(d.floor), reason:code, routeM:number(d.routeM),
    segment:number(d.segment), step:number(d.step), nextStep:number(d.nextStep), along:number(d.along),
    heading:number(d.heading), routeDistance:number(d.routeDistance), uncertainty:number(d.uncertainty),
    accuracy:number(d.accuracy), enabled:bool(d.gpsEnabled), policyVersion:number(d.policyVersion),
    geometrySource:sources.has(d.geometrySource) ? d.geometrySource : 'unavailable',
    decision:decisions.has(d.decision) ? d.decision : undefined, snapshotAge:number(d.snapshotAge),
    layoutVersion:version(d.layoutVersion), accessVersion:version(d.accessVersion),
  };
  const event = {
    kind, seq:0, at:0, mono:0, revision:0,
    floor: floor(d.floor), segment: number(d.segmentId ?? d.segment),
    door: number(d.doorId), access: number(d.accessId), routeM: number(d.routeM),
    reason: code,
    step: number(d.step), count: number(d.stepCount ?? d.count), heading: number(d.heading),
    stepFloor: floor(d.stepFloor), measurementFloor: floor(d.measurementFloor),
    anchorFloor: floor(d.anchorFloor), fixFloor: floor(d.fixFloor),
    estimated: bool(d.estimated), enabled: bool(d.gpsEnabled), elapsed: number(d.elapsedMs),
  };
  event.policyVersion = number(d.policyVersion);
  if (kind === 'reroute.failed') {
    event.status = number(d.status,100,599);
    event.aborted = bool(d.aborted);
    event.reason = d.aborted ? 'aborted' : event.status ? 'http' : 'network';
  }
  if (kind === 'reroute.request') {
    const [lat, lon] = d.origin.coordinates;
    event.origin = point(lon, lat);
    event.floor = floor(d.origin.floor);
  }
  if (kind === 'geometry.step') {
    event.raw = geo(d.raw);
    event.corrected = geo(d.result?.geo);
  }
  if (kind === 'geometryCorrection') event.corrected = geo(d);
  return event;
}

// Retain both ends of a long route. Original indices distinguish gaps from
// adjacent segments and prevent inventing straight lines across transfers.
const indices = (length, cap) => Array.from({length:Math.min(length,cap)},(_,i) =>
  length <= cap ? i : Math.floor(i*(length-1)/(cap-1)));
const type = s => steps.has(s?.type) ? s.type : 'unknown';
const partsOf = (route,currentFloor) => route.properties?.segments ??
  [{geometry:route.geometry, floor:route.properties?.floor ?? currentFloor}];

export function snapshot(route, routeSteps, currentFloor, routeBuild = 'unknown') {
  const parts = partsOf(route,currentFloor);
  let truncated = parts.length > 24 || routeSteps.length > 128;
  const ids = indices(parts.length,24);
  const cap = Math.floor(512 / Math.max(ids.length,1));
  const segments = ids.map(index => {
    const p = parts[index];
    const transfer = Boolean(p.kind && p.kind !== 'walk');
    const line = transfer ? [] : p.geometry?.coordinates ?? [];
    if (line.length > cap) truncated = true;
    const points = indices(line.length,cap).map(i => point(line[i]?.[0],line[i]?.[1])).filter(Boolean);
    return { floor:floor(p.floor ?? p.fromFloor), toFloor:floor(p.toFloor), segment:number(p.id), index, transfer, points };
  });
  return { kind:'route', routeBuild:/^[a-f0-9]{7,40}$/.test(routeBuild) ? routeBuild : 'unknown', segments, truncated, steps:indices(routeSteps.length,128).map(index => {
    const s = routeSteps[index].routeStep ?? routeSteps[index];
    return { ...identifiers(s), index, type:type(s), toFloor:floor(s.toFloor), point:geo(s.coord) };
  }) };
}

// routeM measures distance on the original walk segment, not vertex count.
// Keep distance computation bounded. For oversized or unknown geometry preserve
// the authoritative step point without inventing a surrounding polyline.
function neighboringVertices(line, fraction) {
  if (!line.length || line.length > 4096 || number(fraction,0,1) == null) return { points:[] };
  const distance = new Float64Array(line.length);
  for (let i=1;i<line.length;i++) {
    distance[i] = distance[i-1] + haversineMeters(line[i-1],line[i]);
  }
  const target = distance.at(-1) * fraction;
  const end = distance.findIndex(m => m >= target);
  if (end < 0) return { points:[] };
  const offset = Math.max(0, Math.min(end-6, line.length-12));
  const points = line.slice(offset,offset+12).map(p=>point(p[0],p[1])).filter(Boolean);
  return { offset, points };
}

function routeWindow(ctx, event) {
  const index = event.step ?? ctx.step;
  const item = ctx.steps[index];
  const s = item?.routeStep ?? item;
  if (!s) return;
  const parts = partsOf(ctx.route,ctx.floor);
  const id = event.segment ?? s.segmentId;
  const part = parts.length === 1 ? parts[0] : parts[id]?.id === id ? parts[id]
    : parts.slice(0,256).find(p => p.id === id);
  const line = part?.kind && part.kind !== 'walk' ? [] : part?.geometry?.coordinates ?? [];
  const sameSegment = id == null || s.segmentId == null || s.segmentId === id;
  const fraction = event.routeM ?? (sameSegment ? s.routeM : undefined);
  const details = { ...identifiers(s), segment:number(id), routeM:number(fraction), type:type(s),
    toFloor:floor(s.toFloor), index:number(index), point:geo(s.coord) };
  if (line.length > 4096) return {...details, points:[]};
  return deferredFields(details, ['offset','points'], () => neighboringVertices(line, fraction));
}

// Plan arrays belong to an immutable route revision. Only retain references
// until the deferred pack reads the projected fields. Never retain sensor data.
function deferredFields(event, fields, compute) {
  let value;
  for (const field of fields) Object.defineProperty(event,field,{
    enumerable:true,
    get() {
      if (compute) {
        try { value = compute(); } catch { value = {}; }
        compute = undefined;
      }
      return value[field];
    },
  });
  return event;
}

function deferredPlan(plan) {
  return deferredFields({kind:'route'}, ['routeBuild','segments','truncated','steps'], () => snapshot(...plan));
}

const sparse = new Set(['gps.sample','marker.frame','sensor.event','walking.decision','geometry.step','geometryCorrection']);
const failure = /rejected|Rejected|blocked|Blocked|failed|^error$|^dr.gate$|unavailable/;
const lifecycle = new Set(['start','pause','resume','end','arrival','arrival.confirmed','route']);

export function recorder(push, clock = () => performance.now(), drop = () => {}) {
  let context, windows = 0, lastWindow = -Infinity;
  let draining = false, hold;
  // A repeated hold can be normal waiting. Preserve evidence once, without
  // classifying it as a fault or extending the existing detailed window.
  function persistentHold(event) {
    if (event.kind === 'route' || event.kind === 'pause') hold = undefined;
    if (event.kind !== 'walking.decision') return false;
    if (event.decision !== 'hold') { hold = undefined; return false; }
    if (!hold || event.mono - hold.last > 5000 || event.step !== hold.step || event.floor !== hold.floor
      || event.routeM !== hold.routeM) {
      hold = { since:event.mono, step:event.step, floor:event.floor, routeM:event.routeM };
    }
    hold.last = event.mono;
    if (hold.promoted || event.mono - hold.since < 8000) return false;
    hold.promoted = true;
    return true;
  }
  function drain(history, cutoff) {
    // At most one deferred history. Never enqueue the whole ring on a sensor callback.
    draining = true;
    let index = 0;
    function chunk() {
      const end = Math.min(history.length,index+24);
      try {
        for (;index<end;index++) if (history[index].mono >= cutoff) push(history[index]);
      } catch { draining = false; return; }
      if (index < history.length) setTimeout(chunk,0);
      else draining = false;
    }
    setTimeout(chunk,0);
  }
  let seq = 0, revision = 0, until = -1, second = -1, rate = 0;
  let ring = [];
  const streams = Object.create(null);
  return function record(kind, data) {
    if (kind === 'trip.step') { context = data; return; }
    if (typeof kind !== 'string') return;
    let stream = streams[kind];
    if (!stream) {
      if (!kinds.has(kind)) return;
      stream = streams[kind] = {
        sparse:sparse.has(kind), failure:failure.test(kind),
        limited:!lifecycle.has(kind) && kind !== 'navigation.start',
        recent:-Infinity, sent:-Infinity,
      };
    }
    const mono = Math.trunc(clock());
    const bucket = Math.floor(mono / 1000);
    if (second !== bucket) { second = bucket; rate = 0; }
    if (stream.limited) {
      if (rate >= 12 || mono - stream.recent < (stream.sparse ? 1000 : 250)) {
        drop();
        return;
      }
      rate++;
      stream.recent = mono;
    }
    const event = kind === 'route' ? deferredPlan(data) : project(kind, data);
    if (kind === 'route') revision++;
    event.seq = ++seq;
    event.at = Date.now();
    event.mono = mono;
    event.revision = revision;
    const held = (kind === 'walking.decision' || kind === 'route' || kind === 'pause') && persistentHold(event);
    if (held || stream.failure || event.reason === 'geometry-timeout' || (kind === 'geometry.step' && !data.result)) {
      if (context && mono - lastWindow >= 10000) {
        event.window = routeWindow(context,event);
        lastWindow = mono;
      }
      if (windows < 3 && !draining && (!windows || mono > until + 120000)) {
        windows++;
        until = mono + 60000;
        if (ring.length) drain(ring,mono-60000);
        ring = [];
      }
    }
    if (stream.sparse && mono > until && mono - stream.sent < 4000) {
      if (ring.length === 360) ring.shift();
      ring.push(event);
      return;
    }
    stream.sent = mono;
    push(event);
  };
}
