import { traceNavigation } from './navigationTrace.js';
import { getLineDistanceMeters, haversineMeters, sliceLineByDistance } from './routeSegments.js';
import { bearingAtRouteM, projectPointOnRoute } from './rngNavigation.js';
import { normalizeFloor } from './floors.js';
import { ambiguousProjection, headingDifference, localRecoveryRadius, MIN_FORWARD_M, STRIDE_MARGIN_M } from './walkingMotion.js';

// Keep snapshot metadata attached to the exact geometry and route instances.
// A refresh, route change or revoked grant cannot reuse a previous credential.
const snapshots = new WeakMap();
const areaIds = new WeakMap();
const bounds = new WeakMap();
const credentials = new WeakMap();
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const validPoint = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
  && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

// Work in local metres for robust segment/polygon tests (WGS84 input).
const metric = ([lng, lat], origin) => [(lng - origin[0]) * 111195 * Math.cos(origin[1] * Math.PI / 180), (lat - origin[1]) * 111195];
const cross = (a, b) => a[0]*b[1]-a[1]*b[0];
const sub = (a,b) => [a[0]-b[0],a[1]-b[1]];
const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
const at = (a,b,t) => [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
const edges = ring => ring.slice(1).map((b,i)=>[ring[i],b]);
// Squared metres. Independent rounding can separate the two outer
// edges at a door by less than the precision of the segment tests.
const edgePrecision = 1e-8;
const onEdge = (p,a,b) => {
  const d=sub(b,a), q=sub(p,a), len=dot(d,d);
  return len > 0 && Math.abs(cross(d,q)) <= 1e-6*Math.sqrt(len) && dot(q,d)>=-edgePrecision && dot(q,d)<=len+edgePrecision;
};
function insideRing(p,ring) {
  let inside=false;
  for (const [a,b] of edges(ring)) {
    if (onEdge(p,a,b)) return 0;
    if ((a[1]>p[1]) !== (b[1]>p[1]) && p[0] < (b[0]-a[0])*(p[1]-a[1])/(b[1]-a[1])+a[0]) inside=!inside;
  }
  return inside?1:-1;
}
const covers = (p,poly) => insideRing(p,poly[0])>=0 && poly.slice(1).every(r=>insideRing(p,r)<0);
function cuts(a,b,poly) {
  const result=[0,1], d=sub(b,a);
  for (const ring of poly) for(const [p,q] of edges(ring)){
    const e=sub(q,p), den=cross(d,e);
    if(Math.abs(den)<1e-10) continue;
    const t=cross(sub(p,a),e)/den, u=cross(sub(p,a),d)/den;
    if(t>0&&t<1&&u>=0&&u<=1) result.push(t);
  }
  return result;
}
function coveredLine(a,b,polys) {
  if(!polys.some(p=>covers(a,p))||!polys.some(p=>covers(b,p)))return false;
  const ts=polys.flatMap(p=>cuts(a,b,p)).sort((x,y)=>x-y);
  return ts.slice(1).every((t,i)=>polys.some(p=>covers(at(a,b,t),p) && covers(at(a,b,(t+ts[i])/2),p)));
}
export function normalizeWalkableAreas(body) {
  if(!Array.isArray(body?.areas))return null;
  const result=[];
  for(const g of body.areas){
    const polygons=g?.type==='Polygon'?[g.coordinates]:g?.type==='MultiPolygon'?g.coordinates:null;
    if(!Array.isArray(polygons))return null;
    for(const poly of polygons){
      if(!Array.isArray(poly)||!poly.length||poly.some(r=>!Array.isArray(r)||r.length<4||r.some(p=>!validPoint(p))||r[0].some((v,i)=>v!==r.at(-1)[i])))return null;
      if (poly.some(r => !r.some((point,i) => i>0 && cross(sub(point,r[0]),sub(r[i-1],r[0])) !== 0))) return null;
      bounds.set(poly, polygonBounds(poly));
      areaIds.set(poly,g.areaId);
      result.push(poly);
    }
  }
  snapshots.set(result, {floor:body.floor, grants:Array.isArray(body.doors) ? body.doors : [], portals:body.portals});
  return result;
}

// A distinct array identity prevents even previously certified route doors
// from following the polygons into local guidance. Never copy credentials.
export function localWalkableGeometry(areas, floor) {
  if (!Number.isInteger(floor) || snapshots.get(areas)?.floor !== floor) return null;
  const local = areas.slice();
  snapshots.set(local, { floor, grants: [], local: true });
  return local;
}

export const isLocalGeometry = areas => snapshots.get(areas)?.local === true;

function polygonBounds(poly) {
  let west=Infinity,east=-Infinity,south=Infinity,north=-Infinity;
  for(const p of poly[0]){
    west=Math.min(west,p[0]); east=Math.max(east,p[0]);
    south=Math.min(south,p[1]); north=Math.max(north,p[1]);
  }
  return {west,east,south,north};
}

// Normalized snapshots are immutable. Scan their bounds, not every vertex,
// on each step. Legacy raw inputs retain their original mutable behavior.
function nearbyPolygons(areas, origin, distance) {
  const scale=111195*Math.cos(origin[1]*Math.PI/180);
  return (areas??[]).filter(poly=>{
    const { west, east, south, north } = bounds.get(poly) ?? polygonBounds(poly);
    return origin[0]>=west-distance/scale && origin[0]<=east+distance/scale
      && origin[1]>=south-distance/111195 && origin[1]<=north+distance/111195;
  }).map(poly=>{
    const local=poly.map(r=>r.map(p=>metric(p,origin)));
    areaIds.set(local,areaIds.get(poly));
    return local;
  });
}

// A point exactly on a shared wall has no unambiguous owning area.
function startingPolygons(point, polys) {
  const containing=polys.filter(poly=>covers(point,poly));
  const interior=containing.filter(poly=>insideRing(point,poly[0])>0);
  return interior.length ? interior : containing.length===1 ? containing : [];
}

export function canDisplayWalkableSnap(raw, target, areas) {
  const origin=[raw.lng,raw.lat], end=[target.lng,target.lat];
  const distance=haversineMeters(origin,end);
  if(distance<=.05 && !areas)return true;
  if(!areas)return false;
  return startingPolygons([0,0],nearbyPolygons(areas,origin,distance)).some(poly=>coveredLine([0,0],metric(end,origin),[poly]));
}

// A GPS point or a proposed connector must lie in an allowed area. Unlike
// visual snapping, even coincident points cannot bypass a known exclusion.
export function legalWalkableConnection(from, to, areas) {
  if (!Array.isArray(areas) || !from || !to) return false;
  const a=[from.lng,from.lat], b=[to.lng,to.lat];
  if (![...a,...b].every(Number.isFinite)) return false;
  const polys=nearbyPolygons(areas,a,haversineMeters(a,b));
  return startingPolygons([0,0],polys).some(poly=>coveredLine([0,0],metric(b,a),[poly]));
}

const doorToleranceM = .75;
const doorSetbackM = .1;
const denied = grant=>grant.authorized===false || grant.isAllowed===false || grant.services?.walking===false;

function liveDoorBetween(areas, originAreas, destinationAreas, origin, distanceToMotion, connects) {
  const snapshot = snapshots.get(areas);
  if (!snapshot) return false;
  const matches = snapshot.grants.filter(grant => {
    if (!grant || denied(grant) || (snapshot.leased && grant.offline!==true) || grant.floor !== snapshot.floor || !positiveId(grant.doorId) || !positiveId(grant.accessId)
      || !positiveId(grant.fromAreaId) || !positiveId(grant.toAreaId)
      || grant.fromAreaId === grant.toAreaId || !validPoint(grant.point)) return false;
    const point = metric(grant.point, origin);
    if (distanceToMotion(point) > doorToleranceM) return false;
    return originAreas.some(from => destinationAreas.some(to => {
      const source = areaIds.get(from), target = areaIds.get(to);
      const forward = source === grant.fromAreaId && target === grant.toAreaId;
      const reverse = grant.bidirectional === true && source === grant.toAreaId && target === grant.fromAreaId;
      return (forward || reverse) && connects(from, to, point);
    }));
  });
  return matches.length === 1 ? matches[0] : null;
}

function sameBoundary(exit, entry, source, target) {
  const offset = sub(exit,entry);
  return dot(offset,offset) <= edgePrecision && insideRing(exit,source[0]) === 0
    && insideRing(entry,target[0]) === 0 && covers(exit,source) && covers(entry,target);
}

// Work in metres around the *granted* DAP. An interval describes geometry
// only. It never creates a credential or changes a generic live crossing.
function accessInterval(areas, grant) {
  const snapshot = snapshots.get(areas);
  const cache = snapshot.intervals ??= new Map();
  if (!cache.has(grant)) cache.set(grant, buildInterval(areas, snapshot, grant));
  return cache.get(grant);
}

function buildInterval(areas, snapshot, grant) {
  const origin = grant.point, zero = [0,0];
  const explicit = grant.opening !== undefined;
  const ends = grant.opening?.endpoints;
  if (explicit && (grant.opening?.accessId !== grant.accessId ||
    grant.opening?.provenance!=='measured_verified' || !Array.isArray(ends)
    || ends.length !== 2 || !ends.every(validPoint))) return null;
  const measured = explicit && ends.map(p=>metric(p,origin));
  const radius = explicit ? Math.max(...measured.map(p=>Math.hypot(...p))) : 2;
  const polygons = nearbyPolygons(areas,origin,radius);
  const eps = 1e-6; // same on-edge precision as onEdge, in metres
  const pointPrecisionM = .001;
  const areaPair = [grant.fromAreaId,grant.toAreaId].map(id=>polygons.filter(poly=>areaIds.get(poly)===id));
  const candidates = predicate => areaPair.map(matches=>matches.flatMap(poly=>
    edges(poly[0]).filter(predicate).map(edge=>({poly,edge}))));
  let pair = candidates(([a,b])=>onEdge(zero,a,b));
  let center = zero;
  if (pair.some(matches=>matches.length!==1)) {
    if (explicit || pair.some(matches=>matches.length>1)) return null;
    // The exported point can be a fraction of a millimetre off an
    // otherwise exact shared boundary. Snap the interval centre only:
    // keep the grant coordinates and the original edge checks unchanged.
    const projectOrigin = ([a,b]) => {
      const d = sub(b,a);
      const t = -dot(a,d)/dot(d,d);
      return t>0 && t<1 ? at(a,b,t) : null;
    };
    pair = candidates(edge=>{
      const projected = projectOrigin(edge);
      return projected && Math.hypot(...projected)<=pointPrecisionM;
    });
    if (pair.some(matches=>matches.length!==1)) return null;
    center = projectOrigin(pair[0][0].edge);
  }
  const [[{poly:source,edge}],[{poly:target,edge:other}]] = pair;
  if (!covers(center,source) || !covers(center,target) || !onEdge(center,...other)
      || areaPair.some(matches=>matches.filter(poly=>covers(center,poly)).length!==1)) return null;
  const delta = sub(edge[1],edge[0]);
  const axis = delta.map(v=>v/Math.hypot(...delta));
  const station = p=>dot(axis,sub(p,center));
  const offset = p=>cross(axis,sub(p,center));
  const range = points=>points.map(station).sort((a,b)=>a-b);
  const left = range(edge), right = range(other);
  if (other.some(p=>Math.abs(offset(p))>eps)) return null;
  // Opposite interiors are required, regardless of ring winding.
  const side=(poly,[a,b])=>Math.sign(station(b)-station(a)) *
    Math.sign(edges(poly[0]).reduce((sum,[p,q])=>sum+cross(p,q),0));
  if (side(source,edge)*side(target,other)!==-1) return null;
  const start = Math.max(left[0],right[0]), end = Math.min(left[1],right[1]);
  let lo=start, hi=end;
  // Stop at every ring intersection, including collinear obstacles. Do not
  // extend past a vertex, even if the following edge happens to be straight.
  const clip = (min,max)=>{
    if (max < -eps) lo = Math.max(lo,max);
    else if (min > eps) hi = Math.min(hi,min);
    else lo = hi = 0;
  };
  for (const poly of polygons) {
    if (poly!==source && poly!==target && (insideRing(center,poly[0])>=0 || insideRing(zero,poly[0])>=0)) return null;
    for (const ring of poly) for (const [a,b] of edges(ring)) {
      if (a===edge[0] || a===other[0]) continue;
      const u=offset(a), v=offset(b);
      if (Math.abs(u)<=eps && Math.abs(v)<=eps) clip(...range([a,b]));
      else if (u*v<=0) {
        const s=station(at(a,b,u/(u-v)));
        clip(s,s);
      }
    }
  }
  // Layout points include adjacent accesses withheld from an offline lease.
  // Split unknown openings at their equidistant line. A measured neighbour
  // reserves its full opening, never just its centre.
  const neighbours = snapshot.portals ?? snapshot.grants;
  for (const neighbour of neighbours) {
    if (!neighbour || neighbour.accessId===grant.accessId || !validPoint(neighbour.point)) continue;
    const p=metric(neighbour.point,origin);
    // Treat rounded neighbours conservatively when reserving their space.
    if (Math.abs(offset(p))>(explicit ? eps : pointPrecisionM) || station(p)<start || station(p)>end) continue;
    if (neighbour.opening !== undefined) {
      const points=neighbour.opening?.endpoints;
      if (!Array.isArray(points) || points.length!==2 || !points.every(validPoint)) return null;
      const local=points.map(q=>metric(q,origin));
      if (local.some(q=>Math.abs(offset(q))>eps) || !onEdge(p,...local)) return null;
      clip(...range(local));
    } else {
      const stop=station(p)/(explicit ? 1 : 2);
      clip(stop,stop);
    }
  }
  if (lo>=-eps || hi<=eps) return null;
  if (explicit) {
    const [a,b]=range(measured);
    if (measured.some(p=>Math.abs(offset(p))>eps) || a>0 || b<0 || b-a<=eps
      || a<lo-eps || b>hi+eps) return null;
  }
  const [min,max]=explicit ? range(measured) : [-2,2];
  return {origin,source,target,offset,contains:p=>Math.abs(offset(p))<=eps &&
    station(p)>lo+eps && station(p)<hi-eps && station(p)>=min-eps && station(p)<=max+eps};
}

function throughInterval(from,to,grant,areas) {
  const interval=accessInterval(areas,grant);
  if (!interval) return false;
  const {origin,source,target,offset,contains}=interval;
  const a=metric([from.lng,from.lat],origin), b=metric([to.lng,to.lat],origin);
  const u=offset(a), v=offset(b);
  if (u*v>0 || u===v) return false;
  const p=at(a,b,u/(u-v));
  if (!contains(p)) return false;
  return (coveredLine(a,p,[source]) && coveredLine(p,b,[target])) ||
    (grant.bidirectional===true && coveredLine(a,p,[target]) && coveredLine(p,b,[source]));
}

// Some legacy points sit just inside one room. They keep the existing
// point-only policy, never a lateral interval at an ambiguous intersection.
function insetPoint(areas,grant) {
  const atPoint=nearbyPolygons(areas,grant.point,0).filter(p=>covers([0,0],p));
  return atPoint.length===1 && [grant.fromAreaId,grant.toAreaId].includes(areaIds.get(atPoint[0]));
}

// Geometric evidence for a motion hypothesis only. No credentials are
// issued here. The two parts of the step must meet on the same boundary
// near the route access point, with no uncovered gap or interior hole.
export function matchesAccessGeometry(from, to, gate, areas) {
  if (!from || !to || !gate || !Array.isArray(areas)) return false;
  const origin = [from.lng,from.lat];
  const target = [to.lng,to.lat];
  const access = [gate.coord?.lon,gate.coord?.lat];
  if (!validPoint(origin) || !validPoint(target) || !validPoint(access)
      || !positiveId(gate.fromAreaId) || !positiveId(gate.toAreaId)
      || gate.fromAreaId === gate.toAreaId) return false;
  const snapshot = snapshots.get(areas);
  const matching = snapshot?.grants.filter(g=>g?.accessId===gate.accessId);
  if (matching?.length) {
    const [grant]=matching;
    if (matching.length!==1 || denied(grant) || denied(gate) || grant.doorId!==gate.doorId || grant.floor!==snapshot.floor
      || normalizeFloor(gate.floor)!==snapshot.floor || !validPoint(grant.point)
      || haversineMeters(access,grant.point)>.15 || (snapshot.leased && grant.offline!==true)
      || !((grant.fromAreaId===gate.fromAreaId && grant.toAreaId===gate.toAreaId) ||
        (grant.bidirectional===true && grant.toAreaId===gate.fromAreaId && grant.fromAreaId===gate.toAreaId))) return false;
    if (grant.opening!==undefined || accessInterval(areas,grant))
      return crossedDoor(from,to,gate,areas) && throughInterval(from,to,grant,areas);
    // A legacy inset DAP has no extended interval. Preserve its original
    // point-only proof, never fall back at a shared corner or junction.
    if (!insetPoint(areas,grant)) return false;
  }
  return crossesAtAccessPoint(origin,target,access,gate,areas);
}

// Point evidence is stronger than permission to traverse an opening.
// Always require the actual (possibly narrower) opening as well.
export function matchesAccessLandmark(from,to,gate,areas) {
  return matchesAccessGeometry(from,to,gate,areas) && crossesAtAccessPoint(
    [from.lng,from.lat],[to.lng,to.lat],[gate.coord.lon,gate.coord.lat],gate,areas);
}

function crossesAtAccessPoint(origin,target,access,gate,areas) {
  const start = [0,0];
  const end = metric(target,origin);
  const point = metric(access,origin);
  const length = Math.hypot(...end);
  if (Math.hypot(...point) > length + doorToleranceM) return false;
  const polygons = nearbyPolygons(areas,origin,length + doorToleranceM);
  const sources = startingPolygons(start,polygons).filter(poly => areaIds.get(poly) === gate.fromAreaId);
  const targets = startingPolygons(end,polygons).filter(poly => areaIds.get(poly) === gate.toAreaId);
  return sources.some(source => cuts(start,end,source).some(t => {
    const boundary = at(start,end,t);
    return Math.hypot(...sub(point,boundary)) <= doorToleranceM
      && coveredLine(start,boundary,[source])
      && targets.some(target => coveredLine(boundary,end,[target]) || cuts(start,end,target).some(u => {
        if (u<=t) return false;
        const entry = at(start,end,u);
        return sameBoundary(boundary,entry,source,target) && coveredLine(entry,end,[target]);
      }));
  }));
}

// Accept a local crossing only when both sides connect to the same live
// access point. The observed displacement must pass near that access point.
export function legalLiveDoorCrossing(from, to, areas, budget) {
  return Boolean(liveCrossingGrant(from, to, areas, budget));
}

export function hasLiveFloor(areas, floor) {
  return Number.isInteger(floor) && snapshots.get(areas)?.floor === floor && !isLocalGeometry(areas);
}

export function liveCrossingGrant(from, to, areas, budget) {
  if (!from || !to || !snapshots.has(areas)) return false;
  const origin = [from.lng, from.lat], target = [to.lng, to.lat];
  if (!validPoint(origin) || !validPoint(target)) return false;
  const end = metric(target, origin), start = [0, 0];
  const length = Math.hypot(...end);
  if (!length || length > budget) return false;
  const polys = nearbyPolygons(areas, origin, length + doorToleranceM);
  let fromAreas = startingPolygons(start, polys);
  if (!fromAreas.length && validPoint(from.approach)) {
    const approach = metric(from.approach, origin);
    fromAreas = startingPolygons(approach, polys).filter(poly => coveredLine(approach, start, [poly]));
  }
  const toAreas = startingPolygons(end, polys);
  const live = liveDoorBetween(areas, fromAreas, toAreas, origin, point => {
    const fraction = Math.max(0, Math.min(1, dot(point, end) / (length * length)));
    return Math.hypot(...sub(point, at(start, end, fraction)));
  }, (source, target, point) =>
    Math.hypot(...point) + Math.hypot(...sub(end, point)) <= budget
    && coveredLine(start, point, [source]) && coveredLine(point, end, [target]));
  return live?.opening!==undefined && !throughInterval(from,to,live,areas) ? null : live;
}

// Only server route events carrying a real door identifier and coordinate
// may authorize a transition across distinct permitted polygons.
export function certifiedRouteDoors(steps, coordinates, segmentId, floor, areas, routeKey, expectedIndex, useLivePassages = false) {
  const total = getLineDistanceMeters(coordinates);
  const snapshot = snapshots.get(areas);
  const doors = [];
  const records = new Map();
  credentials.set(doors, {records, coordinates, areas, routeKey, useLivePassages});
  let index = 0, prior = -Infinity;
  for (const display of steps ?? []) {
    const step = display.routeStep ?? display;
    if (step.type !== 'stepPassDoor') continue;
    if (step.segmentId !== segmentId) {
      traceNavigation('door.rejected',{reason:'segment-mismatch',doorId:step.doorId,segmentId,floor});
      continue;
    }
    const {doorId, accessId, fromAreaId, toAreaId, routeM} = step;
    const detail = {doorId, accessId, fromAreaId, toAreaId, segmentId, floor, routeM, direction:'forward'};
    const reject = reason => traceNavigation('door.rejected',{...detail,reason});
    const stepFloor = normalizeFloor(step.floor);
    const point = [step.coord?.lon,step.coord?.lat];
    const along = routeM * total;
    // A bad event invalidates the remaining sequence, never skip to a later door.
    if (normalizeFloor(floor) === null || (step.floor != null || segmentId != null) && stepFloor !== normalizeFloor(floor)) {
      reject('floor-mismatch'); break;
    }
    if (!positiveId(doorId) || !validPoint(point) || !Number.isFinite(routeM) || routeM<0 || routeM>1
      || step.services?.walking === false || step.isAllowed === false || step.authorized === false) {
      reject('invalid-or-denied-door'); break;
    }
    if (along <= prior) { reject('out-of-order'); doors.length=0; break; }
    prior = along;
    if (expectedIndex !== undefined && index++ !== expectedIndex) continue;
    const [expected] = sliceLineByDistance(coordinates,along,along);
    if (!expected || haversineMeters(point,expected) > doorToleranceM) { reject('access-point-not-on-route'); break; }
    if (areas !== undefined) {
      const grants = snapshot?.grants.filter(g => g && !denied(g) && g.doorId===doorId && g.accessId===accessId
        && g.floor===floor && validPoint(g.point) && haversineMeters(point,g.point)<=.15
        && ((g.fromAreaId===fromAreaId && g.toAreaId===toAreaId)
          || (g.bidirectional===true && g.fromAreaId===toAreaId && g.toAreaId===fromAreaId)));
      if (snapshot?.floor!==floor || ![accessId,fromAreaId,toAreaId].every(positiveId)
        || fromAreaId===toAreaId || grants?.length!==1 || (snapshot.leased && grants[0].offline!==true)
        || snapshot.grants.some(g=>g!==grants[0] && g?.accessId===accessId)
        || (grants[0].opening!==undefined && !accessInterval(areas,grants[0]))) {
        reject('missing-directional-grant'); break;
      }
    }
    records.set(along,{...detail,coord:step.coord});
    doors.push(along);
  }
  // A rejected ordered credential cannot be replaced by a nearby live
  // point during a projection. Independent physical detours remain valid.
  if (steps?.length && !doors.length) credentials.get(doors).useLivePassages=false;
  return doors;
}

// A physical observation can explain one seam mismatch in the guide line.
// The rest of the line still needs the normal polygon and boundary audit.
export function legalMeasuredOpeningInterval(coordinates, from, to, areas, gate, routeKey, physicalFrom, physicalTo) {
  if (!hasLiveFloor(areas,gate.floor) || !matchesAccessGeometry(physicalFrom,physicalTo,gate,areas)) return false;
  const doors = certifiedRouteDoors([gate],coordinates,gate.segmentId,gate.floor,areas,routeKey);
  if (doors.length !== 1) return false;
  credentials.get(doors).measuredOpening = doors[0];
  return legalRouteInterval(coordinates,from,to,areas,doors,true);
}

function permitsTransition(doors, coordinates, areas, from, to, atM, owners, next, usedDoors) {
  const scope = credentials.get(doors);
  const matches = doors.filter(d => Math.abs(d-atM)<=doorToleranceM);
  const door = matches[0];
  const detail = scope?.records.get(door);
  const reject = reason => {
    traceNavigation('door.rejected',{...detail,reason,from,to,atM,direction:to<from?'reverse':'forward',
      originAreaIds:owners.map(p=>areaIds.get(p)), destinationAreaIds:next.map(p=>areaIds.get(p))});
    return false;
  };
  if (to<=from) return reject('reverse-crossing');
  if (matches.length!==1) return reject('missing-or-ambiguous-door');
  if (scope && (scope.coordinates!==coordinates || (scope.areas!==undefined && scope.areas!==areas)))
    return reject('stale-route-or-snapshot');
  if (snapshots.has(areas)) {
    if (!detail || scope.areas!==areas || !next.some(p=>areaIds.get(p)===detail.toAreaId)
      || !owners.some(p=>areaIds.get(p)===detail.fromAreaId)) return reject('wrong-area-or-access');
    const grant=snapshots.get(areas).grants.find(g=>g?.accessId===detail.accessId);
    if (scope.measuredOpening === door) {
      if (usedDoors.has(door) || owners.some(p=>areaIds.get(p)!==detail.fromAreaId)
        || next.some(p=>areaIds.get(p)!==detail.toAreaId)) return reject('ambiguous-measured-opening');
    } else if (grant && accessInterval(areas,grant)) {
      const [point]=sliceLineByDistance(coordinates,atM,atM);
      if (!accessInterval(areas,grant)?.contains(metric(point,grant.point))) return reject('outside-opening');
    }
    if (doors.some(d=>d<door && d>=from-.001 && !usedDoors.has(d))) return reject('skipped-door');
  }
  return true;
}

// Walk the certified polyline in order, splitting at polygon boundaries.
// Touching polygons alone are not connected: a switch requires a certified
// door at that exact crossing. An excluded interval can never be bridged.
export function legalRouteInterval(coordinates, from, to, areas, doors=[], requireAll=false, audit=null) {
  const reject=(reason,extra={})=>{
    if (audit) Object.assign(audit,{reason,...extra});
    traceNavigation('geometry.intervalRejected',{reason,from,to,doors,...extra});
    return false;
  };
  if(!Array.isArray(areas)||!Number.isFinite(from)||!Number.isFinite(to))return reject('invalid-context');
  const start=Math.min(from,to), end=Math.max(from,to);
  if (snapshots.has(areas) && doors.some(d=>d>start+.001 && d<end-.001) && to<from)
    return reject('reverse-door');
  const path=sliceLineByDistance(coordinates,start,end);
  if(!path.length)return reject('empty-route');
  const origin=path[0];
  const polys=nearbyPolygons(areas,origin,end-start+.1);
  const local=p=>metric(p,origin);
  const actualStart=from<=to ? path[0] : path.at(-1);
  const scope = credentials.get(doors);
  const useLivePassages = scope?.useLivePassages && scope.areas === areas && scope.coordinates === coordinates;
  if (!startingPolygons(local(actualStart),polys).length
    && !useLivePassages && !doors.some(d=>Math.abs(d-from)<=doorToleranceM))
    return reject('start-outside-or-ambiguous',{actualStart});
  const originOwners = polys.filter(p=>covers(local(actualStart),p));
  const ambiguousStart = !startingPolygons(local(actualStart),polys).length;
  let owners=null, along=start;
  const usedDoors=new Set();
  for(let i=1;i<path.length;i++){
    const a=local(path[i-1]),b=local(path[i]);
    const length=haversineMeters(path[i-1],path[i]);
    if(length<1e-6)continue;
    const ts=polys.flatMap(p=>cuts(a,b,p)).sort((x,y)=>x-y);
    let exit = null;
    for(let j=1;j<ts.length;j++){
      if(ts[j]-ts[j-1]<1e-9)continue;
      const mid=at(a,b,(ts[j]+ts[j-1])/2);
      const left = at(a,b,ts[j-1]), right = at(a,b,ts[j]);
      const next = polys.filter(p=>covers(mid,p) && covers(left,p) && covers(right,p));
      // Validate both ends of a rounding gap against distinct exterior
      // edges and require the usual directional authorization below.
      if (!next.length) {
        const offset = sub(right,left);
        if (!owners || exit || !scope || to<=from || dot(offset,offset)>edgePrecision || j===ts.length-1)
          return reject('uncovered-interval',{atM:along+ts[j-1]*length});
        exit = left;
        continue;
      }
      if (exit && (owners.some(p=>next.includes(p))
        || !owners.some(source=>next.some(target=>sameBoundary(exit,left,source,target)))))
        return reject('uncovered-interval',{atM:along+ts[j-1]*length});
      const compatible=owners?.filter(p=>next.includes(p));
      if((owners&&!compatible.length) || (!owners && ambiguousStart)){
        const crossing = along+ts[j-1]*length;
        const previous = owners ?? originOwners;
        let live = useLivePassages
          && liveDoorBetween(areas, from <= to ? previous : next, from <= to ? next : previous,
            origin, point => Math.hypot(...sub(point, at(a,b,ts[j-1]))),
            (source, target) => exit ? sameBoundary(exit,left,source,target) : covers(left,source) && covers(left,target));
        if (live && (live.opening!==undefined || accessInterval(areas,live))) {
          const [point]=sliceLineByDistance(coordinates,crossing,crossing);
          if (!accessInterval(areas,live)?.contains(metric(point,live.point))) live=null;
        }
        if(!live && !permitsTransition(doors,coordinates,areas,from,to,crossing,previous,next,usedDoors))
          return reject('no-certified-door',{atM:crossing,
            fromIds:previous.map(p=>areaIds.get(p)),toIds:next.map(p=>areaIds.get(p))});
        if (audit && live) audit.passages.push({atM:crossing,doorId:live.doorId,accessId:live.accessId});
        const door=doors.find(d=>!usedDoors.has(d)&&Math.abs(d-(along+ts[j-1]*length))<=doorToleranceM);
        if(door!==undefined)usedDoors.add(door);
      }
      owners=compatible?.length ? compatible : next;
      exit = null;
    }
    if (exit) return reject('uncovered-interval');
    along+=length;
  }
  if (snapshots.has(areas) && doors.some(d=>d>start+doorToleranceM && d<end-doorToleranceM && !usedDoors.has(d)))
    return reject('missing-area-transition');
  if (requireAll && usedDoors.size !== doors.length) return reject('incomplete-door-prefix');
  const covered=polys.some(p=>covers(local(path[0]),p))&&polys.some(p=>covers(local(path.at(-1)),p));
  return covered || reject('endpoint-outside');
}

// A bend around an obstacle can require a route connector within the
// same room. Only entering the expected destination area consumes a grant.
export function crossedDoor(from, to, gate, areas) {
  const origin=[from.lng,from.lat], end=[to.lng,to.lat];
  const polys=nearbyPolygons(areas,origin,haversineMeters(origin,end));
  return polys.some(p=>areaIds.get(p)===gate.fromAreaId && covers([0,0],p))
    && startingPolygons(metric(end,origin),polys).some(p=>areaIds.get(p)===gate.toAreaId);
}

export function legalWalkingFix(from, to, coordinates, areas, doors, budget=Infinity, tolerance=0) {
  if(!legalWalkableConnection(to,to,areas))return false;
  if(!from)return true;
  if(legalWalkableConnection(from,to,areas))return haversineMeters([from.lng,from.lat],[to.lng,to.lat])<=budget;
  const scope = credentials.get(doors);
  if (scope?.areas===areas && scope.coordinates===coordinates) {
    for (const gate of scope.records.values()) {
      if (!crossedDoor(from,to,gate,areas)) continue;
      const grant=snapshots.get(areas)?.grants.find(g=>g?.accessId===gate.accessId);
      if (grant && !matchesAccessGeometry(from,to,gate,areas)
          && (grant.opening!==undefined || !insetPoint(areas,grant))) return false;
    }
  }
  const a=projectPointOnRoute([from.lng,from.lat],coordinates);
  const b=projectPointOnRoute([to.lng,to.lat],coordinates);
  return Boolean(a&&b && b.alongDistanceM>a.alongDistanceM
    && a.lateralDistanceM<=tolerance && b.lateralDistanceM<=tolerance
    && !ambiguousProjection(a,a,1)&&!ambiguousProjection(b,b,1)
    && b.alongDistanceM-a.alongDistanceM<=budget && haversineMeters([from.lng,from.lat],[to.lng,to.lat])<=budget
    && (legalWalkableConnection(from,a.geo,areas) || (a.lateralDistanceM<.001 && doors.some(d=>Math.abs(d-a.alongDistanceM)<.01)))
    &&legalWalkableConnection(to,b.geo,areas)
    &&legalRouteInterval(coordinates,a.alongDistanceM,b.alongDistanceM,areas,doors));
}

// Never cross between different area polygons just because their boundaries touch.
// The active server route is the only permitted exception (e.g. at a door).
export function constrainWalkingDr({raw, previous, areas, coordinates, along, meters, doors=[], boundaries=doors, policy}) {
  const decision=(reason,result=null,extra={})=>{traceNavigation('geometry.step',{reason,raw,previous,along,meters,doors,boundaries,result,...extra});return result;};
  if(!raw||!previous||!Number.isFinite(raw.heading)||!Number.isFinite(meters)||meters<=0) return decision('invalid-step');
  const from=[previous.lng,previous.lat], target=[raw.lng,raw.lat];
  if(![...from,...target].every(Number.isFinite))return decision('invalid-coordinate');
  const local=p=>metric(p,from), a=[0,0], b=local(target);
  const localAreas=nearbyPolygons(areas,from,meters+.15);
  const startingAreas=startingPolygons(a,localAreas);
  const reachable=p=>startingAreas.some(poly=>coveredLine(a,local(p),[poly]));
  const heading=raw.heading*Math.PI/180, direction=[Math.sin(heading),Math.cos(heading)];
  const budget = meters + STRIDE_MARGIN_M;
  const plausible = p => {
    const d = local(p);
    return Math.hypot(...d) <= budget && dot(d,direction) > MIN_FORWARD_M;
  };
  const toGeo=p=>({lat:p[1],lng:p[0]});
  if (plausible(target) && reachable(target)) {
    const approach = snapshots.has(areas) && !startingPolygons(b, localAreas).length ? from : undefined;
    return decision('legal-raw', { geo: toGeo(target), corrected: false, approach });
  }
  const scope = credentials.get(doors);
  const pending = scope?.records.get(doors[0]);
  const observed = policy && raw.trusted && !raw.bridged && plausible(target);
  const crossing = observed && liveCrossingGrant(previous, raw, areas, budget);
  // Only the next current route credential can use an opening. A separate
  // point-authorized public detour must still be recognized as a detour.
  const ordered = pending && scope.areas===areas && scope.coordinates===coordinates;
  const transition = ordered && observed && crossedDoor(previous,raw,pending,areas);
  const routeGrant = transition && snapshots.get(areas)?.grants.find(g=>g?.accessId===pending.accessId);
  if (routeGrant && (!crossing || crossing.accessId===pending.accessId)) {
    if (!matchesAccessGeometry(previous,raw,pending,areas))
      return decision('outside-route-opening');
    const foot = projectPointOnRoute(from,coordinates);
    if (accessInterval(areas,routeGrant) && foot && startingAreas.length===1 && startingPolygons(b,localAreas).length===1
        && legalWalkableConnection(previous,foot.geo,areas)
        && Number.isFinite(raw.accuracy) && raw.accuracy>=0
        && headingDifference(raw.heading,bearingAtRouteM([from,target],0))<=policy.heading_tolerance_deg) {
      const {doorId,accessId}=pending;
      // A measured crossing of this exact opening can consume its route
      // grant. Accumulated uncertainty still gates detached reroute origins.
      return decision('ordered-opening',{geo:toGeo(target),corrected:false,orderedOpening:true,crossing:{doorId,accessId}});
    }
  }
  if (crossing) {
    const { doorId, accessId } = crossing;
    return decision('live-door-crossing',{geo:toGeo(target),corrected:false,crossing:{doorId,accessId}});
  }
  const window = policy?.route_window_m ?? 3;
  // At a bend the nearest projection of the source can already lie on
  // the outgoing leg. Start a measured crossing on its actual side.
  const entering = pending && scope.areas===areas && scope.coordinates===coordinates
    && raw.trusted && !raw.bridged && plausible(target) && matchesAccessGeometry(previous,raw,pending,areas);
  const maxAlong = entering ? Math.min(along+window,doors[0]) : along+window;
  const route=projectPointOnRoute(from,coordinates,{minAlong:Math.max(0,along-window),maxAlong,clipToWindow:true});
  // In a live walk, charge the step for distance along the certified
  // route. Lateral measurement error is bounded separately by the policy.
  const match = policy && areas && raw.trusted && !raw.bridged && plausible(target);
  const routeCandidates=[];
  const routeOffsetLimitM = match ? policy.marker_snap_m : .35;
  const ambiguous = route && (match
    ? ambiguousProjection(projectPointOnRoute(from,coordinates),route,meters)
    : route.candidates.some(p=>Math.abs(p.alongDistanceM-route.alongDistanceM)>1.5 && p.lateralDistanceM<=routeOffsetLimitM));
  const routeCorrection = {
    reason: !route ? 'no-route-projection' : route.lateralDistanceM > routeOffsetLimitM ? 'route-offset-exceeds-limit'
      : ambiguous ? 'ambiguous-route-projection' : 'candidates-evaluated',
    offsetLimitM: routeOffsetLimitM,
    attempts: []
  };
  if (routeCorrection.reason === 'candidates-evaluated') {
    for(const sign of [-1,1]){
      const next=Math.max(0,Math.min(route.totalDistanceM,route.alongDistanceM+sign*meters));
      const path=sliceLineByDistance(coordinates,Math.min(next,route.alongDistanceM),Math.max(next,route.alongDistanceM));
      if(sign<0)path.reverse();
      const attempt = { direction: sign < 0 ? 'reverse' : 'forward', targetAlongM: next };
      routeCorrection.attempts.push(attempt);
      let p=path.at(-1);
      if(areas===null){
        // With no area data, preserve only the measured longitudinal
        // component. Do not turn a diagonal step into a full forward stride.
        const projection=projectPointOnRoute(target,coordinates,{
          minAlong:Math.min(next,route.alongDistanceM),
          maxAlong:Math.max(next,route.alongDistanceM),clipToWindow:true
        });
        if (!projection) {
          attempt.reason = 'no-target-projection';
          continue;
        }
        p=[projection.geo.lng,projection.geo.lat];
      }
      const displacement = p && local(p);
      const distanceM = displacement && Math.hypot(...displacement);
      const forwardM = displacement && dot(displacement, direction);
      Object.assign(attempt,{ distanceM, forwardM, distanceLimitM: budget, minForwardM: MIN_FORWARD_M, minHeadingCosine: .5 });
      if (!p) attempt.reason = 'no-route-endpoint';
      else if (match && sign>0) {
        const heading = bearingAtRouteM([path[0],p],0);
        if (!Number.isFinite(heading) || headingDifference(raw.heading,heading)>policy.heading_tolerance_deg)
          attempt.reason = 'heading-disagrees-with-route';
        else if (haversineMeters(target,p)>routeOffsetLimitM) attempt.reason = 'outside-marker-tolerance';
        else if (!reachable(path[0]) && !(route.lateralDistanceM<.001 && doors.some(d=>Math.abs(d-route.alongDistanceM)<.01)))
          attempt.reason = 'route-projection-unreachable';
        else if (!legalRouteInterval(coordinates,route.alongDistanceM,next,areas,doors))
          attempt.reason = 'route-interval-rejected';
        else if (legalWalkingFix(previous,raw,coordinates,areas,doors,budget,routeOffsetLimitM)) {
          // Keep the actual observation for the next step and departure checks.
          return decision('matched-passage',{geo:toGeo(target),corrected:false},{routeCorrection});
        }
        else if (distanceM>budget && doors.some(d=>d>=route.alongDistanceM && d<=next))
          attempt.reason = 'needs-gradual-door-approach';
      }
      else if (!plausible(p)) attempt.reason = distanceM > budget ? 'step-distance-exceeds-limit' : 'insufficient-forward-motion';
      else if (forwardM < distanceM*.5) attempt.reason = 'heading-disagrees-with-route';
      else if (areas!==null && !startingAreas.length && route.lateralDistanceM>.01)
        attempt.reason = 'outside-starting-area';
      else if (areas!==null && !startingAreas.length && !doors.some(d=>Math.abs(d-route.alongDistanceM)<=doorToleranceM))
        attempt.reason = 'no-certified-door-at-start';
      else if (areas!==null && !(haversineMeters(from,path[0])<=.000001 || startingAreas.some(poly=>coveredLine(a,local(path[0]),[poly]))))
        attempt.reason = 'route-projection-unreachable';
      else if (areas!==null && !legalRouteInterval(coordinates,route.alongDistanceM,next,areas,doors))
        attempt.reason = 'route-interval-rejected';
      else if (areas===null && boundaries.some(d=>d>=Math.min(next,route.alongDistanceM)-.05
        &&d<=Math.max(next,route.alongDistanceM)+.05))
        attempt.reason = 'boundary-without-geometry';
      if (attempt.reason) continue;
      attempt.reason = 'eligible';
      routeCandidates.push({geo:toGeo(p),corrected:true,matchedStride:Boolean(match && sign>0)});
    }
  }
  const context={areas:areas===null?'unavailable':areas?.length,localAreas:localAreas.length,startingAreas:startingAreas.length,routeAlong:route?.alongDistanceM,routeOffset:route?.lateralDistanceM,routeCorrection};
  // Keep the sensor on the certified route only if the step agrees with its
  // direction, and the known current geometry does not prohibit the segment.
  if(routeCandidates.length===1)return decision('route-correction',routeCandidates[0],context);
  if(routeCandidates.length>1)return decision('ambiguous-route',null,context);
  // Only a trusted, live observation may look beyond a stride. The approach
  // below must stay in the source polygon and still spends at most one step.
  const approachRadius = match && Number.isFinite(raw.accuracy) && raw.accuracy >= 0 && raw.accuracy < policy.warning_uncertainty_m
    && !hasLeasedAccess(areas) && !isLocalGeometry(areas)
    ? Math.max(meters, localRecoveryRadius(policy)) : meters;
  const doorApproach = {
    reason: !route ? 'no-route-projection' : areas === null ? 'geometry-unavailable'
      : !startingAreas.length ? 'no-starting-area' : route.lateralDistanceM > approachRadius ? 'route-offset-exceeds-approach-limit'
      : ambiguousProjection(route,route,meters) ? 'ambiguous-route-projection' : 'doors-evaluated',
    routeOffsetLimitM: approachRadius,
    projectedAlongLimitM: meters,
    progressAlongLimitM: meters+doorToleranceM,
    entryDistanceLimitM: meters+.01,
    minForwardM: MIN_FORWARD_M,
    candidates: doors.map(door=>({
      ...credentials.get(doors)?.records.get(door),
      alongM: door,
      fromProjectionM: route ? Math.abs(door-route.alongDistanceM) : null,
      fromProgressM: Math.abs(door-along)
    }))
  };
  context.doorApproach = doorApproach;
  if (doorApproach.reason === 'doors-evaluated') {
    const nearby = doorApproach.candidates.filter(door=>
      door.fromProjectionM<=doorApproach.projectedAlongLimitM && door.fromProgressM<=doorApproach.progressAlongLimitM);
    if (!nearby.length) doorApproach.reason = doors.length ? 'certified-door-outside-window' : 'no-certified-door';
    else if (nearby.length>1) doorApproach.reason = 'multiple-certified-doors-in-window';
    else {
      const door=nearby[0].alongM;
      const [entry]=sliceLineByDistance(coordinates,door,door);
      doorApproach.entryDistanceM = entry ? Math.hypot(...local(entry)) : null;
      doorApproach.entryForwardM = entry ? dot(local(entry),direction) : null;
      if (!entry) doorApproach.reason = 'no-door-entry-point';
      else if (doorApproach.entryDistanceM>doorApproach.entryDistanceLimitM) {
        doorApproach.reason = 'entry-beyond-step-budget';
        const scope = credentials.get(doors);
        const grant = scope?.records.get(door);
        // For a wider search, require a unique source and a heading towards
        // the actual entrance, not just a forward component along the route.
        const nearbyEntry = route.lateralDistanceM <= meters || (
          startingAreas.length === 1 && doorApproach.entryDistanceM <= approachRadius
          && headingDifference(raw.heading,bearingAtRouteM([from,entry],0)) <= policy.heading_tolerance_deg
        );
        if (nearbyEntry && snapshots.has(areas) && scope?.areas===areas && scope.coordinates===coordinates
          && grant && route.alongDistanceM<door
          && doorApproach.entryForwardM>doorApproach.minForwardM
          && startingAreas.some(poly=>areaIds.get(poly)===grant.fromAreaId && coveredLine(a,local(entry),[poly]))
          && legalRouteInterval(coordinates,route.alongDistanceM,door,areas,doors)) {
          const approach=at(from,entry,meters/doorApproach.entryDistanceM);
          if (plausible(approach) && reachable(approach)) {
            return decision('door-partial-approach',{geo:toGeo(approach),corrected:true},{...context,door});
          }
        }
      }
      else if (!plausible(entry)) doorApproach.reason = 'entry-not-forward';
      else if (!reachable(entry)) doorApproach.reason = 'entry-unreachable-from-starting-area';
      else if (!legalRouteInterval(coordinates,route.alongDistanceM,door,areas,doors)) doorApproach.reason = 'entry-route-interval-rejected';
      else {
        doorApproach.reason = 'eligible';
        return decision('door-approach',{geo:toGeo(entry),corrected:true},{...context,door});
      }
    }
  }
  // Find the first wall actually hit by the proposed motion. Project only
  // onto that wall; other nearby boundaries may belong to a different
  // corridor. Keep the tangential component of the measured displacement
  // even when the compass points mostly into the wall.
  const candidates=[];
  if (Math.hypot(...b)>budget) return decision('step-budget-exceeded',null,context);
  for(const poly of startingAreas){
    if(coveredLine(a,b,[poly]))continue;
    const ts=cuts(a,b,poly).sort((x,y)=>x-y);
    const first=ts.findIndex((t,i)=>i>0 && !covers(at(a,b,(t+ts[i-1])/2),poly));
    if(first<0)continue;
    const contact=at(a,b,ts[first-1]);
    for(const ring of poly)for(const [p,q] of edges(ring)){
      if(!onEdge(contact,p,q))continue;
      const d=sub(q,p), len=dot(d,d);
      if(!len)continue;
      const length=Math.sqrt(len), tangent=d.map(v=>v/length);
      // A perpendicular impact supplies no evidence for choosing either
      // direction along the wall. Stop at contact instead of inventing a turn.
      const component=dot(sub(b,contact),tangent);
      const measured=dot(direction,tangent);
      const t=Math.max(0,Math.min(1,dot(sub(contact,p),d)/len));
      const slide=Math.abs(component)>=Math.min(.08,meters*.15)
        && Math.abs(measured)>=.15 && component*measured>0;
      const end=slide ? Math.max(0,Math.min(1,t+component/length)) : t;
      const on=at(p,q,end);
      // A fixed small inward clearance avoids repeatedly converging to the
      // boundary. Test both normals because hole rings may use either winding.
      for(const sign of [-1,1]){
        const inward=[on[0]-sign*.02*tangent[1],on[1]+sign*.02*tangent[0]];
        const geo=[from[0]+inward[0]/(111195*Math.cos(from[1]*Math.PI/180)),from[1]+inward[1]/111195];
        if(Math.hypot(...inward)<=budget && Math.hypot(...inward)>MIN_FORWARD_M
          && (slide ? dot(inward,direction)>0 : plausible(geo)) && coveredLine(a,inward,[poly])){
          // Movement along the wall must agree with the recorded tangential
          // direction, and the correction may never exceed the step budget.
          if(slide && dot(sub(inward,contact),tangent)*measured < -1e-6)continue;
          candidates.push(geo);
        }
      }
    }
  }
  candidates.sort((p,q)=>haversineMeters(p,target)-haversineMeters(q,target));
  if(candidates.length>1 && haversineMeters(candidates[0],candidates[1])>.35
    && Math.abs(haversineMeters(candidates[0],target)-haversineMeters(candidates[1],target))<.1)return decision('ambiguous-wall',null,context);
  if(candidates.length)return decision('wall-slide',{geo:toGeo(candidates[0]),corrected:true,wallSlide:true},context);

  // A wall slide may leave the estimate too far to resume a normal step on
  // the route. Correct only the lateral error, with no boundary in the way.
  if (previous.wallSlide && snapshots.has(areas) && route
    && route.lateralDistanceM>routeOffsetLimitM && route.lateralDistanceM<=meters+routeOffsetLimitM) {
    const tangent=route.heading*Math.PI/180;
    const headingCosine=dot(direction,[Math.sin(tangent),Math.cos(tangent)]);
    const projection=[route.geo.lng,route.geo.lat];
    const lateral=local(projection);
    const distance=Math.hypot(...lateral);
    // The projected foot can be slightly behind credited progress after a
    // wall slide. Check the enclosed interval in either order.
    const start=Math.min(along,route.alongDistanceM);
    const end=Math.max(along,route.alongDistanceM);
    const crossesBoundary=boundaries.some(m=>m>=start-.05 && m<=end+.05);
    const alongOffsetM=route.alongDistanceM-along;
    const reason = ambiguousProjection(route,route,meters) ? 'ambiguous-route-projection'
      : headingCosine<.5 ? 'heading-disagrees-with-route'
      : Math.abs(alongOffsetM)>meters ? 'projection-outside-step-window'
      : crossesBoundary ? 'route-boundary-in-recovery-interval'
      : Math.abs(dot(lateral,[Math.sin(tangent),Math.cos(tangent)]))>.05 ? 'correction-not-lateral'
      : !startingAreas.some(poly=>insideRing(lateral,poly[0])>0 && coveredLine(a,lateral,[poly]))
        ? 'route-projection-unreachable'
        : !legalRouteInterval(coordinates,start,end,areas) ? 'route-interval-rejected' : 'eligible';
    const recoveryContext={...context,wallRecovery:{reason,alongOffsetM,headingCosine}};
    if (reason==='eligible') {
      const correction=at(from,projection,Math.min(1,meters/distance));
      return decision('wall-slide-route-recovery',{geo:toGeo(correction),corrected:true},recoveryContext);
    }
    return decision('no-legal-candidate',null,recoveryContext);
  }
  return decision('no-legal-candidate',null,context);
}

// The short access stub can still point inbound. Use the first verified
// exit, but stop before BOTH the graph vertex and the live polygon seam.
export function approachTurnDoor(previous, measured, meters, along, coordinates, areas, doors, policy) {
  const scope=credentials.get(doors), door=doors[0], grant=scope?.records.get(door);
  if (!grant || doors.length!==1 || !scope.useLivePassages || scope.areas!==areas
    || scope.coordinates!==coordinates || door<=along || door-along>policy.route_window_m
    || measured.alongDistanceM<=door) return null;
  const corner=getLineDistanceMeters(coordinates.slice(0,measured.segmentIndex+1));
  if (Math.abs(door-corner)>doorToleranceM) return null;
  const audit={passages:[]};
  if (!legalRouteInterval(coordinates,along,measured.alongDistanceM,areas,doors,true,audit)) return null;
  const [passage]=audit.passages;
  if (audit.passages.length!==1 || passage.doorId!==grant.doorId || passage.accessId!==grant.accessId) return null;
  const stop=Math.min(door,passage.atM)-doorSetbackM;
  if (stop<along-.001) return null;
  const from=[previous.lng,previous.lat], [target]=sliceLineByDistance(coordinates,stop,stop);
  const distance=haversineMeters(from,target);
  if (distance>localRecoveryRadius(policy)) return null;
  if (!insideDoorSource(from,target,areas,distance,grant)) return null;
  const [lng,lat]=at(from,target,distance<=meters?1:meters/distance);
  const local=projectPointOnRoute([lng,lat],coordinates,{minAlong:along,maxAlong:Math.min(stop,along+meters),clipToWindow:true});
  if (!local || !canDisplayWalkableSnap({lng,lat},local.geo,areas)) return null;
  return {geo:{lng,lat},along:local.alongDistanceM,ready:distance<=meters+.001};
}

function insideDoorSource(from, target, areas, distance, grant) {
  const owners = startingPolygons([0,0],nearbyPolygons(areas,from,distance));
  return owners.length===1 && areaIds.get(owners[0])===grant.fromAreaId
    && coveredLine([0,0],metric(target,from),owners);
}

// Recover only inside the origin polygon. The next physical stride must
// independently cross the live access in the permitted direction.
export function recoverDoorApproach(previous, measured, heading, meters, along, coordinates, areas, doors, policy) {
  const scope = credentials.get(doors);
  const door = doors[0];
  const grant = scope?.records.get(door);
  if (!grant || doors.length!==1 || scope.coordinates!==coordinates || scope.areas!==areas
    || Math.abs(door-along)>policy.route_window_m || door<doorSetbackM
    || measured.alongDistanceM<door || measured.lateralDistanceM>policy.marker_snap_m
    || ambiguousProjection(measured,measured,policy.route_window_m)
    || headingDifference(heading,bearingAtRouteM(coordinates,grant.routeM))>Math.min(45,policy.heading_tolerance_deg)) return null;
  const from = [previous.lng,previous.lat];
  const [target] = sliceLineByDistance(coordinates,door-doorSetbackM,door);
  const distance = haversineMeters(from,target);
  if (distance<MIN_FORWARD_M || distance>policy.marker_snap_m) return null;
  if (!insideDoorSource(from,target,areas,distance,grant)) return null;
  const [lng,lat] = at(from,target,Math.min(1,meters/distance));
  return {lat,lng};
}

// Inspect the actual server polyline, not a straight chord between door labels.
// Stay just inside the two endpoints so the adjacent legs cannot supply access.
export function auditWalkingLeg(coordinates, areas, doors, from, to) {
  const report={from,to,passages:[]};
  const scope=credentials.get(doors);
  if (!scope?.useLivePassages || scope.areas!==areas || scope.coordinates!==coordinates
    || !snapshots.has(areas) || !(to>from+.04)) return {...report,ok:false,reason:'invalid-interval'};
  const grants=certifiedRouteDoors([],coordinates,null,snapshots.get(areas).floor,areas,scope.routeKey,undefined,true);
  const ownersAt=m=>{
    const [xy]=sliceLineByDistance(coordinates,m,m);
    return xy ? startingPolygons([0,0],nearbyPolygons(areas,xy,.1)).map(poly=>areaIds.get(poly)) : [];
  };
  report.startIds=ownersAt(from+.02);
  report.endIds=ownersAt(to-.02);
  report.ok=legalRouteInterval(coordinates,from+.02,to-.02,areas,grants,false,report);
  return report;
}

// A tight U-turn can put the opposite leg less than 15 m away along the
// route. Reject both candidates even inside the normal projection window.
export function ambiguousRejoin(projection, window) {
  return ambiguousProjection(projection,projection,window) || projection.candidates.some(other=>
    Math.abs(other.segmentIndex-projection.segmentIndex)>1
    && other.lateralDistanceM<=projection.lateralDistanceM+window
    && headingDifference(other.heading,projection.heading)>135);
}

// Within the current leg, find a short visible connection to a station on
// the line. A blocked perpendicular foot can still have a reachable bend.
// Only the verified route may continue through a live access point.
export function planWalkingRejoin(previous, measured, along, coordinates, areas, doors, boundaries, policy, observed = null) {
  const scope=credentials.get(doors);
  if (!scope?.useLivePassages || scope.areas!==areas || scope.coordinates!==coordinates
    || !snapshots.has(areas)) return null;
  const from=[previous.lng,previous.lat];
  const window=policy.route_window_m;
  const limit=localRecoveryRadius(policy);
  const local=projectPointOnRoute(from,coordinates);
  if (!local || local.lateralDistanceM>limit || ambiguousRejoin(local,window)
    || Math.abs(local.alongDistanceM-along)>window) return null;
  const floorM=Math.max(0,along-window,...boundaries.filter(d=>d<=along).map(d=>d+.05));
  const end=Math.min(measured.totalDistanceM-policy.arrival_radius_m,along+window,
    measured.alongDistanceM,...boundaries.filter(d=>d>along).map(d=>d-.05));
  if (end<=along+MIN_FORWARD_M || floorM>along || !legalRouteInterval(coordinates,along,end,areas,doors)) return null;
  const polys=nearbyPolygons(areas,from,window*2);
  const owners=startingPolygons([0,0],polys);
  if (owners.length!==1) return null;
  const owner=owners[0];
  const visible=(a,b)=>coveredLine(metric(a,from),metric(b,from),[owner]);
  const station=m=>sliceLineByDistance(coordinates,m,m)[0];
  const foot=[local.geo.lng,local.geo.lat];
  const offset=sub(from,foot);
  let best=null;
  const step=Math.min(policy.step_length_m,.5);
  for(let m=end;m>=floorM;m-=step){
    const target=station(m);
    if (!target || !covers(metric(target,from),owner)) continue;
    const corner=[target[0]+offset[0],target[1]+offset[1]];
    const path=visible(from,target) ? [target]
      : visible(from,corner) && visible(corner,target) ? [corner,target] : null;
    if (!path) continue;
    const length=getLineDistanceMeters([from,...path]);
    if (length<MIN_FORWARD_M || length>limit || length+end-m>2*window
      || (best && length+end-m>=best.cost)) continue;
    if (m<along && !legalRouteInterval(coordinates,m,along,areas,doors)) continue;
    best={path,cost:length+end-m,join:m,end};
  }
  if (best) return best;
  // A parallel corridor may reconnect around a wall tip. Stay inside
  // the original polygon and test both legs including any internal holes.
  const corners=owner.flat().filter(p=>Math.hypot(...p)<limit)
    .sort((a,b)=>Math.hypot(...a)-Math.hypot(...b)).slice(0,24);
  const vias=[];
  for (const [x,y] of corners) {
    for (const dx of [-.08,.08]) for (const dy of [-.08,.08]) {
      const via=[from[0]+(x+dx)/(111195*Math.cos(from[1]*Math.PI/180)),from[1]+(y+dy)/111195];
      if (visible(from,via)) vias.push(via);
    }
  }
  // Between separate rooms, replay only a measured, authorized crossing.
  const verified=observed?.areas===areas && observed.grant
    && liveCrossingGrant(observed.a,observed.b,areas,observed.budget)===observed.grant;
  for (let m=end;m>along+MIN_FORWARD_M;m-=step) {
    const target=station(m);
    if (!target) continue;
    if (covers(metric(target,from),owner)) {
      for (const via of vias) {
        const length=getLineDistanceMeters([from,via,target]);
        const cost=length+end-m;
        if (length>limit || (best && cost>=best.cost) || !visible(via,target)) continue;
        best={path:[via,target],cost,join:m,end};
      }
    } else if (verified) {
      const a=[observed.a.lng,observed.a.lat], b=[observed.b.lng,observed.b.lat];
      const length=haversineMeters(from,a)+observed.budget+haversineMeters(b,target);
      const cost=length+end-m;
      if (length<=limit && (!best || cost<best.cost) && visible(from,a)
        && legalWalkableConnection(observed.b,{lng:target[0],lat:target[1]},areas)) {
        best={path:[a,b,target],cost,join:m,end,observed};
      }
    }
  }
  return best;
}

// A new identity on each change of authority prevents previously certified
// route edges from authorizing a different movement. Reuse indexed polygons.
export function withDoorGrants(areas, floor, grants, leased = false) {
  if (snapshots.get(areas)?.floor !== floor || isLocalGeometry(areas)) return null;
  const copy = areas.slice();
  snapshots.set(copy, {floor, grants, leased, portals:snapshots.get(areas).portals});
  return copy;
}

export const hasLeasedAccess = areas => snapshots.get(areas)?.leased === true;

// Used only by Navigation Lab. A JSON round trip of the polygon array alone
// loses the WeakMap metadata needed to reproduce access decisions.
export function describeWalkableSnapshot(areas) {
  const snapshot = snapshots.get(areas);
  if (!snapshot) throw new Error('Unregistered walkable geometry');
  const { floor, grants, leased, local } = snapshot;
  return {
    floor, source: local ? 'local' : leased ? 'lease' : 'live',
    areas: areas.map(coordinates => ({ type: 'Polygon', areaId: areaIds.get(coordinates), coordinates })),
    ...(snapshot.portals ? {portals:snapshot.portals} : {}),
    doors: grants.map(({doorId, accessId, fromAreaId, toAreaId, floor, point, bidirectional, offline, opening}) =>
      ({doorId, accessId, fromAreaId, toAreaId, floor, point, bidirectional, offline,
        ...(opening===undefined ? {} : {opening})}))
  };
}
