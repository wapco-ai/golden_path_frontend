import { createEkfNavigation } from './ekfNavigation.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { localWalkableGeometry, normalizeWalkableAreas, withDoorGrants } from '../src/utils/walkableDr.js';
import { getNavigationOptions, getNavigationPolicy, getRuntimeCapabilities, getWalkSpeedMps,
  setNavigationPolicy } from '../src/services/navigationPolicy.js';
import { OPTIONS_VERSION } from '../src/services/navigationOptions.js';
import { haversineMeters } from '../src/utils/routeSegments.js';
import { projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { FORMAT, INITIAL_FIELDS, outcome } from './tape.js';

const requireData = (valid, label) => { if (!valid) throw Error('دادهٔ نامعتبر در '+label); };
const coordinate = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])
  && Math.abs(p[0])<=180 && Math.abs(p[1])<=90;
function item(table,key) {
  requireData(Number.isSafeInteger(key) && key>=0 && key<table.length && table[key], 'ارجاع رکورد');
  return table[key];
}
export function restoreSnapshot(s, layouts) {
  requireData(Number.isInteger(s.floor) && ['live','local','lease'].includes(s.source)
    && Array.isArray(s.doors), 'مجوز طبقه');
  requireData(s.source!=='local' || !s.doors.length,'مجوز محلی');
  const areas=normalizeWalkableAreas({floor:s.floor,areas:item(layouts,s.layout),doors:s.doors,portals:s.portals});
  requireData(areas,'هندسه');
  if (s.source==='local') return localWalkableGeometry(areas,s.floor);
  return s.source==='lease' ? withDoorGrants(areas,s.floor,s.doors,true) : areas;
}
// Different JS math libraries can disagree in the last bit of a distance.
// Keep discrete events and identifiers exact. Never change tracker inputs.
const sameNumber=(a,b)=>a===b || (Number.isFinite(a) && Number.isFinite(b)
  && Math.abs(a-b)<=Number.EPSILON*(Math.abs(a)+Math.abs(b)));
function sameField(key,a,b) {
  if (['along','correction','originError'].includes(key)) return sameNumber(a,b);
  if (['position','marker','origin'].includes(key) && Array.isArray(a) && Array.isArray(b)) {
    return a.length===b.length && a.every((v,i)=>sameNumber(v,b[i]));
  }
  return JSON.stringify(a)===JSON.stringify(b);
}
function metrics() {
  const values={maxLagM:null,maxMarkerErrorM:null,stalls:0,longestStallMs:0,passes:0,
    reroutes:0,arrivalPrompts:0,arrivals:0,reviews:0};
  let last, stalledMs;
  return {values, add(f,o,projected) {
    if (f.start || last?.context!==f.context || last?.floor!==f.floor || last?.route!==f.route) {
      last=null;
      stalledMs=null;
    }
    if (projected && Number.isFinite(o.along)) {
      values.maxLagM=Math.max(values.maxLagM??0,projected.alongDistanceM-o.along);
    }
    if (f.person && o.marker) values.maxMarkerErrorM=Math.max(values.maxMarkerErrorM??0,haversineMeters(f.person,o.marker));
    if (last && f.person && last.person && (f.person[0]!==last.person[0] || f.person[1]!==last.person[1])) {
      if (Number.isFinite(o.along) && o.along===last.o.along) {
        if (stalledMs==null) { stalledMs=0; values.stalls++; }
        stalledMs+=Math.max(0,f.now-last.now);
        values.longestStallMs=Math.max(values.longestStallMs,stalledMs);
      } else stalledMs=null;
    } else if (last?.o.along!==o.along) stalledMs=null;
    if (last && o.passed>last.o.passed) values.passes+=o.passed-last.o.passed;
    if (o.decision==='reroute' && last?.o.decision!=='reroute') values.reroutes++;
    if (o.decision==='arrival' && last?.o.decision!=='arrival') values.arrivals++;
    if (o.askArrival && !last?.o.askArrival) values.arrivalPrompts++;
    if (o.review && !last?.o.review) values.reviews++;
    last={...f,o};
  }};
}

// Run synchronously inside a disposable worker or CLI. Recorded results are
// comparison targets only. They are never applied as tracker state.
export function replay(report) {
  const tape=report?.replay ?? report;
  if (tape?.format!==FORMAT) throw Error('این فایل ضبط ورودی موتور را ندارد. با نسخه جدید آزمایشگاه یک سفر تازه ضبط کنید.');
  if (tape.error) throw Error('ضبط ناقص است. '+tape.error);
  const {frames,settings,routes,layouts,snapshots}=tape;
  requireData([frames,settings,routes,layouts,snapshots].every(Array.isArray) && frames.length && frames[0].start,'آغاز سفر');
  for (const r of routes) requireData(Array.isArray(r.coordinates) && r.coordinates.every(coordinate)
    && Array.isArray(r.steps) && r.steps.length,'مسیر');
  const old=[getNavigationPolicy(),getWalkSpeedMps(),{options:getNavigationOptions(),
    options_version:OPTIONS_VERSION,capabilities:getRuntimeCapabilities()}];
  const geometry=new Map(), baseline=metrics(), actual=metrics(), changes=[];
  const navigate = tape.engine === 'ekf' ? createEkfNavigation() : null;
  let tracker, setting, lastLine, coordinates, mismatches=0, missing=0, episodes=0;
  try {
    for (const [index,f] of frames.entries()) {
      if (f.start) {
        tracker=new NavigationProgressTracker();
        for (const key of INITIAL_FIELDS) {
          if (Object.hasOwn(f.start,key)) tracker[key]=structuredClone(f.start[key]);
        }
        tracker.confirmedRouteM=tracker.initialRouteM;
        episodes++;
      }
      if (f.dismiss) tracker.dismissArrival();
      const route=item(routes,f.route);
      requireData(Number.isInteger(f.currentStep) && route.steps[f.currentStep] && Number.isFinite(f.now)
        && Number.isInteger(f.line) && (f.person==null || coordinate(f.person)) && typeof f.context==='string'
        && f.expected && typeof f.expected.decision==='string','فریم '+(index+1));
      if (f.settings!==setting) {
        const s=item(settings,f.settings);
        requireData(s.options_version===OPTIONS_VERSION && s.options && Number.isFinite(s.speed)
          && setNavigationPolicy(s.policy,s.speed,s),'تنظیمات');
        setting=f.settings;
      }
      if (f.snapshot!=null && !geometry.has(f.snapshot)) {
        geometry.set(f.snapshot,restoreSnapshot(item(snapshots,f.snapshot),layouts));
      }
      if (f.snapshot==null) missing++;
      // Keep consecutive identity changes visible to the connector planner.
      if (f.line!==lastLine) coordinates=route.coordinates.slice();
      lastLine=f.line;
      const {now,currentStep,context,mode,floor,measurement,gpsWalk}=f;
      const input={steps:route.steps,routeSteps:route.routeSteps,
        doorPassages:route.doorPassages,coordinates,now,currentStep,context,mode,floor,
        measurement,gpsWalk,reroutePending:f.reroutePending,walkableAreas:f.snapshot==null?f.snapshot:geometry.get(f.snapshot)};
      const progress=navigate?.(tracker,input,index+1) ?? tracker.update(input);
      const result=outcome(tracker,progress);
      const projected=f.person && projectPointOnRoute(f.person,coordinates);
      baseline.add(f,f.expected,projected);
      actual.add(f,result,projected);
      const fields=Object.keys(result).filter(k=>!sameField(k,result[k],f.expected[k]));
      if (fields.length) {
        mismatches++;
        if (changes.length<20) changes.push({frame:index+1,now,route:f.route,floor,fields,
          expected:f.expected,actual:result});
      }
    }
    return {format:FORMAT,frames:frames.length,episodes,routes:routes.length,layouts:layouts.length,
      snapshots:snapshots.length,missingGeometryFrames:missing,mismatches,changes,
      recorded:baseline.values,replayed:actual.values};
  } finally { setNavigationPolicy(...old); }
}
