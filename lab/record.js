import { createEkfNavigation } from './ekfNavigation.js';
import { observePdr } from './livePdr.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { describeWalkableSnapshot } from '../src/utils/walkableDr.js';
import { getNavigationOptions, getNavigationPolicy, getWalkSpeedMps } from '../src/services/navigationPolicy.js';
import { OPTIONS_VERSION } from '../src/services/navigationOptions.js';
import { FORMAT, INITIAL_FIELDS, MAX_BYTES, outcome } from './tape.js';

const select = (value, fields) => Object.fromEntries(fields.filter(k => value[k] !== undefined).map(k => [k,value[k]]));
const stepKeys = ['type','floor','segmentId','doorId','accessId','fromAreaId','toAreaId','routeM',
  'fromM','toM','endRouteM','previewAt','heading','coordinates','isAllowed','authorized'];
function step(value) {
  const s = select(value,stepKeys);
  if (value.coord) s.coord = select(value.coord,['lat','lon']);
  if (value.services) s.services = {walking:value.services.walking};
  if (value.routeStep) s.routeStep = step(value.routeStep);
  return s;
}

export function createRecorder() {
  const tape = {format:FORMAT, settings:[], routes:[], layouts:[], snapshots:[], frames:[]};
  const contexts = new Map(), routeIds = new Map(), layoutIds = new Map(), settingsIds = new Map();
  const geometryIds = new WeakMap(), lineIds = new WeakMap();
  let nextLine = 0, bytes = 0, lastRoute, lastSettings, current;
  const encoder = new TextEncoder();
  const contextId = value => {
    if (value == null) return value;
    if (!contexts.has(value)) contexts.set(value,'segment-'+contexts.size);
    return contexts.get(value);
  };
  function append(table, value, ids) {
    const json = JSON.stringify(value);
    if (ids?.has(json)) return ids.get(json);
    bytes += encoder.encode(json).length+1;
    if (bytes > MAX_BYTES - 1024) throw Error('ظرفیت ضبط تکمیل شد. سفر کوتاه‌تری ضبط کنید.');
    const id = table.push(JSON.parse(json))-1;
    ids?.set(json,id);
    return id;
  }
  function geometry(areas) {
    if (areas == null) return areas;
    if (!geometryIds.has(areas)) {
      const {areas:polygons,...metadata} = describeWalkableSnapshot(areas);
      const layout = append(tape.layouts,polygons,layoutIds);
      // A fresh grant array must stay a fresh snapshot, even for equal data.
      geometryIds.set(areas,append(tape.snapshots,{...metadata,layout}));
    }
    return geometryIds.get(areas);
  }
  function route(input) {
    const {steps, routeSteps, coordinates, doorPassages} = input;
    if (!Array.isArray(coordinates) || !steps?.[input.currentStep]) {
      throw Error('مختصات یا دستور فعال مسیر در دسترس نیست.');
    }
    if (!lineIds.has(coordinates)) lineIds.set(coordinates,nextLine++);
    if (lastRoute?.steps !== steps || lastRoute?.routeSteps !== routeSteps ||
        lastRoute?.coordinates !== coordinates || lastRoute?.doorPassages !== doorPassages) {
      const id = append(tape.routes,{coordinates,steps:steps.map(step),
        routeSteps:routeSteps?.map(step),doorPassages:doorPassages?.map(step)},routeIds);
      lastRoute={steps,routeSteps,coordinates,doorPassages,id};
    }
    return lastRoute.id;
  }
  function settings() {
    const policy=getNavigationPolicy(), options=getNavigationOptions(), speed=getWalkSpeedMps();
    if (lastSettings?.policy!==policy || lastSettings.options!==options || lastSettings.speed!==speed) {
      const id=append(tape.settings,{policy,options,speed,options_version:OPTIONS_VERSION},settingsIds);
      lastSettings={policy,options,speed,id};
    }
    return lastSettings.id;
  }
  function begin(tracker,input,person) {
    const {context,now,currentStep,mode,floor,measurement,gpsWalk}=input;
    const frame={now,currentStep,mode,floor,context:contextId(context),measurement,gpsWalk,person,
      settings:settings(),route:route(input),line:lineIds.get(input.coordinates),snapshot:geometry(input.walkableAreas)};
    if (tape.engine==='ekf' && typeof input.reroutePending==='boolean') frame.reroutePending=input.reroutePending;
    if (current!==tracker || tracker.context===null) {
      if (tracker.context!==null) throw Error('ضبط از میانهٔ سفر ممکن نیست. سفر را دوباره شروع کنید.');
      frame.start=select(tracker,INITIAL_FIELDS);
      if (frame.start.resumeHistory) {
        const h=frame.start.resumeHistory;
        frame.start.resumeHistory={...h,context:contextId(h.context)};
      }
      current=tracker;
    }
    return structuredClone(frame);
  }
  function record(tracker,input,person,update) {
    if (tape.error) return update();
    let frame;
    try { frame=begin(tracker,input,person); }
    catch (e) { tape.error=e.message; }
    // Never swallow application errors or run an update twice.
    const result=update();
    if (frame) {
      try { append(tape.frames,{...frame,expected:outcome(tracker,result)}); }
      catch (e) { tape.error=e.message; }
    }
    return result;
  }
  return {tape,record};
}

// Installed only in the isolated development iframe, before React mounts.
export function attachRecorder(lab, {pdr = false, ekf = false, createWorker} = {}) {
  const recorder=createRecorder();
  const proto=NavigationProgressTracker.prototype;
  const update=proto.update, dismiss=proto.dismissArrival;
  lab.recording=recorder.tape;
  let live, navigate;
  if (pdr) {
    lab.livePdr = {submitted:0, rows:[]};
    if (ekf) {
      recorder.tape.engine = 'ekf';
      navigate = createEkfNavigation(lab.livePdr);
    } else live = observePdr(recorder.tape, lab.livePdr, createWorker);
  }
  const dismissed=new WeakSet();
  proto.dismissArrival=function() {
    dismissed.add(this);
    return dismiss.call(this);
  };
  proto.update=function(input) {
    const at=recorder.tape.frames.length;
    const result=recorder.record(this,input,lab.person(),()=>
      navigate?.(this,input,at+1) ?? update.call(this,input));
    live?.observe();
    if (dismissed.delete(this) && recorder.tape.frames[at]) recorder.tape.frames[at].dismiss=true;
    return result;
  };
  return () => {
    live?.stop();
    proto.update=update;
    proto.dismissArrival=dismiss;
  };
}
