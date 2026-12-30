import { layoutStorage, LAYOUT_MAX_AGE_MS } from './tripGeometry.js';
import { normalizeWalkableAreas, withDoorGrants } from '../utils/walkableDr.js';
import appConfig from '../config/appConfig.js';

export class InvalidSnapshot extends Error {}
const maxLease = 3 * 3600000;
const positive = value => Number.isSafeInteger(value) && value > 0;
const validXY = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
  && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const check = valid => { if (!valid) throw new InvalidSnapshot('Invalid walking access'); };
const keyFor = (floor, gender) => JSON.stringify([appConfig.apiBaseUrl, 'walk', gender, floor]);

// An evidence scope survives only an explicit revalidation of both
// versions. Each response still owns distinct geometry and credentials.
const observedAccessScopes = new WeakMap();
export function sameObservedWalkingAccess(previous, current) {
  const scope = observedAccessScopes.get(previous);
  return Boolean(scope && scope === observedAccessScopes.get(current));
}

function decodeLayout(raw, floor) {
  const {areas, points, openings = []} = JSON.parse(raw);
  check(Array.isArray(areas) && areas.every(a=>positive(a?.areaId)) && Array.isArray(points));
  const coords = new Map();
  for (const pair of points) {
    check(Array.isArray(pair) && positive(pair[0]) && !coords.has(pair[0]) && validXY(pair[1]));
    coords.set(pair[0],pair[1]);
  }
  // Optional versioned survey data. A display line or a confidence score
  // is never evidence of width. A malformed survey cannot use the fallback.
  check(Array.isArray(openings));
  const measured = new Map();
  for (const item of openings) {
    check(Array.isArray(item) && item.length===3);
    const [accessId,endpoints,provenance] = item;
    check(coords.has(accessId) && !measured.has(accessId) && provenance==='measured_verified'
      && Array.isArray(endpoints) && endpoints.length===2 && endpoints.every(validXY));
    measured.set(accessId,{accessId,endpoints,provenance});
  }
  // Even points withheld from the lease can block expansion. They grant nothing.
  const portals=Array.from(coords, ([accessId,point])=>({accessId,point,opening:measured.get(accessId)}));
  const polygons = normalizeWalkableAreas({floor,areas,portals});
  check(polygons);
  return {polygons,coords,measured,ids:new Set(areas.map(a=>a.areaId))};
}

// The public endpoint authorizes a walking profile, never a private area.
// Keep grants in this tab only. A reload needs server validation again.
export function createWalkingSession(storage = layoutStorage()) {
  const records = new Map();
  let closed = false;
  function lookup(key, now = Date.now()) {
    const record = records.get(key);
    if (!record) return null;
    const age = now - record.at;
    if (closed || age < 0 || now < record.last || age >= LAYOUT_MAX_AGE_MS) {
      records.delete(key);
      return null;
    }
    record.last = now;
    return record;
  }
  return {
    known(floor, gender) {
      const key = keyFor(floor, gender);
      const cached = lookup(key);
      if (cached) return cached;
      if (closed || !globalThis.indexedDB) return null;
      // Disk contention must not hold up the first network request.
      let timer;
      return Promise.race([storage.read(key),new Promise(resolve=>{
        timer=setTimeout(()=>resolve(null),40);
      })]).finally(()=>clearTimeout(timer));
    },
    decode(body, known, started, monotonic) {
      const {floor,gender,issuedAt,expiresAt,layoutVersion:version,accessVersion} = body;
      check(body.protocol === 'walk-v1' && body.mode === 'walk' && positive(issuedAt)
        && Number.isSafeInteger(expiresAt) && expiresAt >= issuedAt
        && expiresAt-issuedAt <= maxLease && typeof version === 'string'
        && /^[a-f0-9]{64}$/.test(version)
        && (accessVersion === undefined || (typeof accessVersion === 'string' && /^[a-f0-9]{64}$/.test(accessVersion))));
      const hit = body.layout === null;
      check(hit ? known?.version === version : typeof body.layout === 'string');
      const layout = hit ? known.layout : body.layout;
      const decoded = hit && known.decoded ? known.decoded : decodeLayout(layout,floor);
      if (body.doors === null) check(hit && accessVersion && known.accessVersion === accessVersion);
      const doors = body.doors === null ? known.doors : body.doors;
      check(Array.isArray(doors));
      const seen = new Set();
      const grants = doors.map(g => {
        check(g?.floor === floor && positive(g.doorId) && decoded.coords.has(g.accessId)
          && !seen.has(g.accessId) && typeof g.bidirectional === 'boolean'
          && typeof g.offline === 'boolean' && g.fromAreaId !== g.toAreaId
          && decoded.ids.has(g.fromAreaId) && decoded.ids.has(g.toAreaId));
        seen.add(g.accessId);
        return {...g,point:decoded.coords.get(g.accessId),opening:decoded.measured.get(g.accessId)};
      });
      const offline = grants.filter(g=>g.offline);
      const live = withDoorGrants(decoded.polygons, floor, grants);
      const previousScope = hit && body.doors === null ? observedAccessScopes.get(known.live) : null;
      observedAccessScopes.set(live, previousScope ?? {});
      const ttl = expiresAt-issuedAt;
      const record = {version,layout,decoded,accessVersion,doors,live,at:hit ? known.at : started,last:started,
        started,monotonic,ttl,offline};
      return {live, count:grants.length, offlineCount:offline.length, commit() {
        if (closed) return;
        const key = keyFor(floor,gender);
        records.delete(key);
        records.set(key,record);
        // Keep only a handful of decoded floors in RAM.
        if (records.size > 4) records.delete(records.keys().next().value);
        if (!hit) void storage.save(key,{version,layout,at:started});
      }};
    },
    lease(floor,gender,now=Date.now()) {
      const r = lookup(keyFor(floor,gender),now);
      if (!r || !r.offline.length) return null;
      const elapsed = performance.now()-r.monotonic;
      if (elapsed < 0 || elapsed >= r.ttl || now-r.started >= r.ttl) {
        r.offline = [];
        return null;
      }
      return r;
    },
    forget(floor,gender) { records.delete(keyFor(floor,gender)); },
    close() { closed=true;records.clear();storage.close(); }
  };
}

let session, owner;
export function walkingSessionFor(generation, userId, gender) {
  const key = JSON.stringify([generation,userId,gender]);
  if (owner !== key) {
    session?.close();
    owner=key;
    session=createWalkingSession();
  }
  return session;
}
