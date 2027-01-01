import { kinds, reasons, steps } from './schema.js';

const number = (v, min = -1e6, max = 2147483647) =>
  Number.isFinite(v) && v >= min && v <= max ? v : undefined;
const floor = v => number(v, -100, 500);
const bool = v => typeof v === 'boolean' ? v : undefined;
const point = (lon, lat) => number(lon, -180, 180) != null && number(lat, -90, 90) != null
  ? [lon, lat] : undefined;
const geo = p => point(p?.lng ?? p?.lon, p?.lat);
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
  if (kind === 'gps.sample') {
    event.gps = point(d.longitude, d.latitude);
    event.accuracy = number(d.accuracy);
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
  if (kind === 'sensor.event') event.raw = geo(d.geoPosition);
  if (kind === 'geometryCorrection') event.corrected = geo(d);
  return event;
}

export function snapshot(route, routeSteps, currentFloor) {
  const parts = route.properties?.segments ?? [{ geometry: route.geometry, floor: route.properties?.floor ?? currentFloor }];
  let remaining = 512;
  let truncated = parts.length > 24 || routeSteps.length > 128;
  const segments = parts.slice(0, 24).filter(p => !p.kind || p.kind === 'walk').map(p => {
    const line = p.geometry?.coordinates ?? [];
    if (line.length > remaining) truncated = true;
    const points = line.slice(0, remaining).map(([lon, lat]) => point(lon, lat)).filter(Boolean);
    remaining -= points.length;
    return { floor: floor(p.floor), segment: number(p.id), points };
  });
  return { kind: 'route', segments, truncated, steps: routeSteps.slice(0, 128).map(item => {
    const s = item.routeStep ?? item;
    return { ...identifiers(s), type: steps.has(s.type) ? s.type : 'unknown', toFloor: floor(s.toFloor), point: geo(s.coord) };
  }) };
}

const sparse = new Set(['gps.sample','marker.frame','sensor.event','walking.decision','geometry.step','geometryCorrection']);
const failure = /rejected|Rejected|blocked|Blocked|failed|^error$|^dr.gate$|unavailable/;
const lifecycle = new Set(['start','pause','resume','end','arrival','arrival.confirmed','route']);

export function recorder(push, clock = () => performance.now()) {
  let seq = 0, revision = 0, until = -1, second = -1, rate = 0;
  let ring = [];
  const recent = new Map(), sent = new Map();
  return function record(kind, data) {
    if (!kinds.has(kind)) return;
    const mono = Math.trunc(clock());
    if (second !== Math.floor(mono / 1000)) { second = Math.floor(mono / 1000); rate = 0; }
    if (!lifecycle.has(kind) && kind !== 'navigation.start') {
      if (rate >= 12 || mono - (recent.get(kind) ?? -Infinity) < (sparse.has(kind) ? 1000 : 250)) return;
      rate++;
      recent.set(kind, mono);
    }
    const event = kind === 'route' ? snapshot(...data) : project(kind, data);
    if (kind === 'route') revision++;
    event.seq = ++seq;
    event.at = Date.now();
    event.mono = mono;
    event.revision = revision;
    if (failure.test(kind) || event.reason === 'geometry-timeout' || (kind === 'geometry.step' && !data.result)) {
      until = mono + 60000;
      for (const prior of ring) if (mono - prior.mono <= 60000) push(prior);
      ring = [];
    }
    if (sparse.has(kind) && mono > until && mono - (sent.get(kind) ?? -Infinity) < 4000) {
      if (ring.length === 360) ring.shift();
      ring.push(event);
      return;
    }
    sent.set(kind, mono);
    push(event);
  };
}
