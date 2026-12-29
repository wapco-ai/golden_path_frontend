import test from 'node:test';
import assert from 'node:assert/strict';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import { DEFAULT_NAVIGATION_POLICY, setNavigationPolicy, getNavigationPolicy, getNavigationOptions,
  getWalkSpeedMps } from '../src/services/navigationPolicy.js';
import { OPTION_DEFAULTS } from '../src/services/navigationOptions.js';
import { normalizeWalkableAreas, withDoorGrants, localWalkableGeometry } from '../src/utils/walkableDr.js';
import { attachRecorder, createRecorder } from '../lab/record.js';
import { replay } from '../lab/replay.js';

const xy=(x,y)=>[59.615+x/89700,36.287+y/111195];
const geo=y=>({lng:xy(0,y)[0],lat:xy(0,y)[1]});
const rect=(a,b,c,d)=>[xy(a,b),xy(c,b),xy(c,d),xy(a,d),xy(a,b)];
const door={type:'stepPassDoor',segmentId:0,doorId:21,accessId:23,fromAreaId:1,toAreaId:2,
  floor:0,routeM:.35,coord:{lon:geo(7).lng,lat:geo(7).lat}};
const grants=[{...door,point:xy(0,7),bidirectional:false,offline:true}];
const ground=()=>normalizeWalkableAreas({floor:0,doors:grants,areas:[
  {type:'Polygon',areaId:1,coordinates:[rect(-3,-3,3,7),rect(1,1,2,2)]},
  {type:'Polygon',areaId:2,coordinates:[rect(-3,7,3,24)]}
]});
const copy=x=>JSON.parse(JSON.stringify(x));
function journey(change=()=>{},count=23,gps=true) {
  const recorder=createRecorder(), t=new NavigationProgressTracker(), areas=ground();
  const options={...OPTION_DEFAULTS,reroute_samples:2,reroute_dwell_ms:1500};
  assert.ok(setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:gps},1.6,{options,options_version:1}));
  const route={coordinates:[xy(0,0),xy(0,20)], doorPassages:[door],steps:[
    {type:'stepStart',floor:0,segmentId:0,fromM:0,name:'private label'},
    {type:'stepArriveDestination',floor:0,segmentId:0,fromM:1}
  ]};
  const anchor={...geo(0),accuracy:3,timestamp:100000};
  if (!gps) t.snappedGeo=geo(0);
  for(let i=0;i<count;i++) {
    const now=100000+i*600;
    const dr={...geo(i*.7),accuracy:3+i*.21,trusted:true,timestamp:now,heading:0,
      source:'dead_reckoning',distanceSinceAnchor:i*.7,positionTimestamp:now};
    const input={...route,now,context:'private context',currentStep:0,mode:'walk',floor:0,
      walkableAreas:areas,measurement:gps?null:dr,
      gpsWalk:gps?{anchor,distance:i*.7,stepTimestamp:now,dr}:null};
    change(input,i,t,areas);
    recorder.record(t,input,xy(0,i*.7),()=>t.update(input));
  }
  assert.equal(recorder.tape.error,undefined);
  return copy(recorder.tape);
}

for(const gps of [true,false]) test('live geometry, interior hole, door and step timing round-trip, GPS='+gps,()=>{
  const tape=journey(undefined,23,gps);
  assert.equal(tape.routes.length,1);
  assert.equal(tape.layouts[0][0].coordinates.length,2);
  assert.equal(tape.snapshots[0].doors[0].accessId,23);
  assert.ok(!JSON.stringify(tape).includes('private'));
  const r=replay({replay:tape});
  assert.equal(r.mismatches,0);
  assert.equal(r.replayed.passes,1);
  assert.deepEqual(replay(tape),r);
});

test('same layout with changed grants, local fallback and missing data stay distinct',()=>{
  let lease,local,revoked;
  const tape=journey((f,i,t,a)=>{
    if (i===0) {
      lease=withDoorGrants(a,0,grants,true);
      local=localWalkableGeometry(a,0);
      revoked=withDoorGrants(a,0,[]);
    }
    if (i>=4) f.walkableAreas=i<6?lease:i<8?local:i===8?null:revoked;
  });
  assert.equal(tape.layouts.length,1);
  assert.deepEqual(tape.snapshots.map(s=>s.source),['live','lease','local','live']);
  const result=replay(tape);
  assert.equal(result.missingGeometryFrames,1);
  assert.equal(result.replayed.passes,0);
  assert.equal(result.mismatches,0);
});

test('equal data on renewed geometry keeps a new authority identity',()=>{
  const tape=journey((f,i)=>{ if (i===8) f.walkableAreas=ground(); });
  assert.equal(tape.snapshots.length,2);
  assert.equal(tape.frames[7].snapshot,tape.frames[9].snapshot);
  assert.notEqual(tape.frames[8].snapshot,tape.frames[9].snapshot);
  assert.equal(replay(tape).mismatches,0);
});

test('the replay runs the engine rather than copying the saved decisions',()=>{
  const tape=journey();
  tape.frames[4].expected.along=987;
  const diff=replay(tape);
  assert.equal(diff.mismatches,1);
  assert.equal(diff.changes[0].frame,5);
  assert.deepEqual(diff.changes[0].fields,['along']);
  tape.snapshots[0].doors=[];
  assert.equal(replay(tape).replayed.passes,0);
});

test('reset and resume preserve ordered passage history without replaying it as a new crossing',()=>{
  const tape=journey((f,i,t)=>{
    if (i===15) {
      t.reset(.525,10.5,true);
      t.snappedGeo=t.drGeometryPosition=geo(10.5);
      t.walkDistance=10.5;
      t.walkStepAt=f.now;
    }
  });
  const result=replay(tape);
  assert.equal(result.episodes,2);
  assert.equal(result.mismatches,0);
  assert.equal(result.replayed.passes,1);
});

test('route replacement, settings change and repeated timestamps use recorded values and restore policy',()=>{
  const tape=journey((f,i,t)=>{
    if (i===7) {
      t.reset();
      t.snappedGeo=geo(4.9);
      t.walkDistance=4.9;
      assert.ok(setNavigationPolicy({...DEFAULT_NAVIGATION_POLICY,gps_enabled:true,marker_snap_m:9}));
    }
    if(i>=7) { f.context='rerouted'; f.coordinates=[xy(0,4.9),xy(0,22)]; f.doorPassages=[]; }
    if(i===9) {f.gpsWalk.stepTimestamp-=600;f.gpsWalk.dr.timestamp-=600;}
  });
  assert.equal(tape.settings.length,2);
  assert.equal(tape.routes.length,2);
  setNavigationPolicy(DEFAULT_NAVIGATION_POLICY);
  assert.equal(replay(tape).mismatches,0);
  assert.deepEqual(getNavigationPolicy(),DEFAULT_NAVIGATION_POLICY);
  assert.deepEqual(getNavigationOptions(),OPTION_DEFAULTS);
  assert.equal(getWalkSpeedMps(),1.2);
  tape.frames[5].route=-1;
  assert.throws(()=>replay(tape));
  assert.deepEqual(getNavigationPolicy(),DEFAULT_NAVIGATION_POLICY);
});

test('recorder hook observes dismissal and never duplicates an update',()=>{
  const lab={person:()=>xy(0,0)};
  const undo=attachRecorder(lab);
  try {
    const t=new NavigationProgressTracker();
    const f={coordinates:[xy(0,0),xy(0,20)],steps:[{type:'stepStart',floor:0,segmentId:0}],
      context:'lab',floor:0,currentStep:0,walkableAreas:null,now:1234,mode:'walk'};
    t.update(f);
    t.dismissArrival();
    t.update({...f,now:1456});
    assert.equal(lab.recording.frames.length,2);
    assert.ok(lab.recording.frames[1].dismiss);
  } finally { undo(); }
  assert.equal(replay(copy(lab.recording)).mismatches,0);
});

test('rejects legacy, truncated, invalid settings and unusable polygons',()=>{
  assert.throws(()=>replay({samples:[],log:[]}),/ضبط/);
  const tape=journey();
  assert.throws(()=>replay({...tape,error:'incomplete'}));
  assert.throws(()=>replay({...tape,frames:tape.frames.slice(1)}));
  assert.throws(()=>replay({...tape,settings:[{}]}));
  tape.layouts[0][0].coordinates[0].pop();
  assert.throws(()=>replay(tape));
});

test('time spent stationary between moving observations does not inflate stalled time',()=>{
  const tape=journey(undefined,4);
  for(const f of tape.frames) f.expected.along=1;
  tape.frames[2].person=tape.frames[1].person;
  tape.frames[2].now+=60000;
  tape.frames[3].now+=60000;
  const {recorded}=replay(tape);
  assert.equal(recorded.stalls,1);
  assert.equal(recorded.longestStallMs,1200);
});

test('ignore last-bit distance noise but detect changed decisions and real distance differences',()=>{
  const tape=journey();
  const e=tape.frames[3].expected;
  assert.ok(e.along>0);
  const value=e.along;
  e.along+=value*Number.EPSILON;
  assert.notEqual(value,e.along);
  assert.equal(replay(tape).mismatches,0);
  e.along+=0.000001;
  e.decision='arrival';
  assert.deepEqual(replay(tape).changes[0].fields,['decision','along']);
});

test('parallel lab sends each directed stride once with its own grants and no reference positions', () => {
  const packets = [];
  let stopped = false;
  const worker = {
    postMessage(data) { packets.push(structuredClone(data)); },
    terminate() { stopped = true; }
  };
  const lab = {person: () => xy(0,40)};
  const undo = attachRecorder(lab,{pdr:true, createWorker:() => worker});
  try {
    const tracker = new NavigationProgressTracker();
    const areas = ground();
    const revoked = withDoorGrants(areas,0,[]);
    const route = {coordinates:[xy(0,0),xy(0,20)], doorPassages:[door],
      steps:[{type:'stepStart',floor:0,segmentId:0}], currentStep:0, mode:'walk', floor:0, context:'test'};
    const tick = (i, walkableAreas) => {
      const now = 100000+i*600;
      const dr = {...geo(i*.7), timestamp:now, heading:0, trusted:true, accuracy:3};
      tracker.update({...route, walkableAreas, now, gpsWalk:{
        dr, stepTimestamp:now, distance:i*.7, fix:{...geo(42),accuracy:3,timestamp:now}
      }});
    };
    tick(0,areas);
    tick(1,areas);
    tick(1,revoked);
    tick(2,revoked);
    tick(3,null);
    tick(4,areas);
    assert.deepEqual(packets.slice(1).map(p=>p.step.frame),[2,4,5,6]);
    assert.deepEqual(packets.slice(1).map(p=>p.snapshot?.doors.length),[1,0,undefined,1]);
    assert.equal(packets[3].snapshot,null);
    assert.equal(packets.filter(p=>p.layout).length,1);
    assert.equal(lab.livePdr.submitted,4);
    assert.doesNotMatch(JSON.stringify(packets),/"(person|expected|fix|measurement|gpsWalk|anchor)"/);
    const before = copy(lab.recording);
    worker.onmessage({data:{frame:2,estimate:{marker:xy(0,30)}}});
    assert.equal(lab.livePdr.rows.length,1);
    assert.deepEqual(copy(lab.recording),before);
    route.context = 'another trip';
    tick(5,areas);
    assert.ok(lab.livePdr.error);
    assert.ok(stopped);
    assert.equal(lab.recording.frames.length,7);
  } finally { undo(); }
});

test('a failed live filter cannot interrupt the original tracker or its recording', () => {
  const lab = {person: () => xy(0,0)};
  const undo = attachRecorder(lab,{pdr:true,createWorker:()=>{throw Error('worker unavailable');}});
  try {
    const tracker = new NavigationProgressTracker();
    const input = {coordinates:[xy(0,0),xy(0,20)],steps:[{type:'stepStart',floor:0,segmentId:0}],
      context:'lab',floor:0,currentStep:0,walkableAreas:null,now:1234,mode:'walk'};
    tracker.update(input);
    tracker.update({...input,now:1456});
    assert.equal(lab.livePdr.error,'worker unavailable');
    assert.equal(lab.recording.frames.length,2);
  } finally { undo(); }
  assert.equal(replay(copy(lab.recording)).mismatches,0);
});

test('live EKF uses only new steps, preserves verified doors on resume and replays the marker',()=>{
  const lab={person:()=>xy(30,30)};
  const detach=attachRecorder(lab,{pdr:true,ekf:true});
  try {
    const tracker=new NavigationProgressTracker(), walkableAreas=ground();
    const input={coordinates:[xy(0,0),xy(0,20)], doorPassages:[door], walkableAreas,
      steps:[{type:'stepStart',floor:0,segmentId:0},door,{type:'stepArriveDestination',floor:0,routeM:1}],
      mode:'walk',floor:0,context:'lab',currentStep:0};
    function advance(i) {
      const now=100000+i*600;
      const progress=tracker.update({...input,now,gpsWalk:{distance:i*.7,stepTimestamp:now,
        dr:{trusted:true,timestamp:now,heading:0}}});
      input.currentStep=progress.nextStep;
      return progress;
    }
    for(let i=0;i<=15;i++) advance(i);
    assert.equal(tracker.passedDoors,1);
    assert.ok(Math.abs(tracker.along-10.5)<.01);
    tracker.reset(tracker.routeM,10.5,true);
    tracker.walkDistance=10.5;
    advance(15);
    assert.equal(tracker.passedDoors,1);
    for(let i=16;i<=27;i++) advance(i);
    assert.equal(advance(27).askArrival,true);
    tracker.dismissArrival();
    assert.equal(advance(27).askArrival,false);
    assert.equal(lab.livePdr.rows.length,27);
    assert.deepEqual(lab.recording.frames.at(-1).expected.marker,lab.livePdr.rows.at(-1).guide.marker);
    tracker.reset(tracker.routeM,27*.7,true);
    tracker.walkDistance=27*.7;
    input.doorPassages=[{...door,accessId:99}];
    advance(27);
    assert.equal(tracker.passedDoors,0);
  } finally { detach(); }
  assert.equal(replay(lab.recording).mismatches,0);
});

test('live detour keeps the authorized marker separate from a reroute across a closed boundary',()=>{
  const alternate={...grants[0],doorId:51,accessId:52,point:xy(3,0),toAreaId:3};
  const areas=[{type:'Polygon',areaId:1,coordinates:[rect(-3,-3,3,7)]},
    {type:'Polygon',areaId:3,coordinates:[rect(3,-3,55,7)]}];
  for (const allowed of [true,false]) {
    const lab={person:()=>null}, detach=attachRecorder(lab,{pdr:true,ekf:true});
    try {
      const tracker=new NavigationProgressTracker();
      const input={coordinates:[xy(0,0),xy(0,20)],doorPassages:[door],
        steps:[{type:'stepStart',floor:0,segmentId:0}],currentStep:0,mode:'walk',floor:0,context:'lab',
        walkableAreas:normalizeWalkableAreas({floor:0,areas,doors:allowed?[alternate]:[]})};
      const requests=[];
      for(let i=0;i<60;i++) {
        const now=100000+i*600;
        const {drReroute}=tracker.update({...input,now,measurement:{timestamp:now,heading:90,
          source:'dead_reckoning',distanceSinceAnchor:i*.7,positionTimestamp:now,trusted:true}});
        if(drReroute) requests.push(drReroute);
      }
      assert.equal(requests.length,1);
      assert.equal(tracker.drDeparture.requiresReview,!allowed);
      assert.equal(tracker.display.geo.lng>xy(3,0)[0],allowed);
      assert.equal(tracker.passedDoors,0);
      assert.equal(tracker.pendingDoor.accessId,door.accessId);
      assert.equal(lab.livePdr.rows.some(r=>r.guide?.accessId===52),allowed);
    } finally { detach(); }
    assert.equal(replay(lab.recording).mismatches,0);
  }
});

test('EKF retries a released request after cooldown, never while pending or after returning',()=>{
  const lab={person:()=>null}, detach=attachRecorder(lab,{pdr:true,ekf:true});
  try {
    const tracker=new NavigationProgressTracker();
    const input={coordinates:[xy(0,0),xy(0,40)],doorPassages:[],
      steps:[{type:'stepStart',floor:0,segmentId:0}],currentStep:0,mode:'walk',floor:0,context:'lab',
      walkableAreas:normalizeWalkableAreas({floor:0,areas:[
        {type:'Polygon',areaId:1,coordinates:[rect(-50,-10,100,60)]}]})};
    let i=0;
    function tick(heading,reroutePending) {
      const now=100000+(++i)*600;
      return tracker.update({...input,now,reroutePending,gpsWalk:{distance:i*.7,stepTimestamp:now,
        dr:{trusted:true,timestamp:now,heading}}}).drReroute;
    }
    let first;
    while(!first && i<60) first=tick(90,false);
    assert.ok(first);
    const cooldown=getNavigationOptions().reroute_cooldown_ms;
    for(let n=0;n<Math.ceil(cooldown/600);n++) assert.equal(tick(90,true),undefined);
    const retry=tick(90,false);
    assert.ok(retry.lng>first.lng);
    assert.equal(tick(90,false),undefined);
    for(let n=0;n<Math.ceil(cooldown/600)-2;n++) assert.equal(tick(90,false),undefined);
    assert.ok(tick(90,false));
    const steps=i;
    for(let n=0;n<steps;n++) assert.equal(tick(270,true),undefined);
    assert.equal(tracker.drDeparture,null);
    for(let n=0;n<20;n++) assert.equal(tick(0,false),undefined);
    assert.equal(tracker.drDeparture,null);
    assert.ok(tracker.along>10);
  } finally { detach(); }
  assert.equal(replay(lab.recording).mismatches,0);
});

test('EKF ignores stationary rotation and wrong-floor samples during GPS loss and recovery',()=>{
  const lab={person:()=>null}, detach=attachRecorder(lab,{pdr:true,ekf:true});
  try {
    const tracker=new NavigationProgressTracker();
    const input={coordinates:[xy(0,0),xy(0,20)],doorPassages:[door],walkableAreas:ground(),
      steps:[{type:'stepStart',floor:0,segmentId:0},door,{type:'stepArriveDestination',floor:0,routeM:1}],
      currentStep:0,context:'lab',floor:0,mode:'walk'};
    let time=100000;
    function tick(i,heading=0,floor=0) {
      const now=time+=600;
      const result=tracker.update({...input,now,gpsWalk:{distance:i*.7,stepTimestamp:now,
        dr:{trusted:true,timestamp:now,heading,floor},
        fix:i<5||i>13?{...geo(i*.7),floor:0,timestamp:now,accuracy:3}:null}});
      input.currentStep=result.nextStep;
      assert.equal(result.arrived,false);
      return result;
    }
    for(let i=0;i<=9;i++) tick(i);
    const position=tracker.along;
    for(const heading of [90,180,270,0]) assert.ok(!tick(9,heading).askArrival);
    assert.ok(!tick(10,0,1).askArrival);
    assert.equal(tracker.along,position);
    assert.equal(tracker.passedDoors,0);
    for(let i=10;i<=26;i++) tick(i);
    assert.equal(tracker.passedDoors,1);
    assert.ok(tick(27).askArrival);
    assert.equal(lab.livePdr.rows.length,27);
  } finally { detach(); }
  assert.equal(replay(lab.recording).mismatches,0);
});

test('EKF cannot ask for arrival across a wall even within the arrival radius',()=>{
  const lab={person:()=>null}, detach=attachRecorder(lab,{pdr:true,ekf:true});
  try {
    const tracker=new NavigationProgressTracker();
    const input={coordinates:[xy(0,0),xy(0,20)],doorPassages:[],
      walkableAreas:normalizeWalkableAreas({floor:0,areas:[
        {type:'Polygon',areaId:1,coordinates:[rect(-3,-3,.3,25)]},
        {type:'Polygon',areaId:2,coordinates:[rect(.4,-3,3,25)]}]}),
      steps:[{type:'stepStart',floor:0,segmentId:0},{type:'stepArriveDestination',floor:0,routeM:1}],
      currentStep:0,context:'lab',floor:0,mode:'walk'};
    for(let i=0;i<=28;i++) {
      const now=100000+i*600;
      const result=tracker.update({...input,now,gpsWalk:{distance:i*.7,stepTimestamp:now,
        dr:{trusted:true,timestamp:now,heading:5}}});
      assert.ok(!result.arrived && !result.askArrival);
    }
    assert.ok(tracker.along>19);
    assert.ok(tracker.drGeometryPosition.lng>xy(.4,0)[0]);
    assert.ok(tracker.snappedGeo.lng<xy(.3,0)[0]);
  } finally { detach(); }
  assert.equal(replay(lab.recording).mismatches,0);
});
