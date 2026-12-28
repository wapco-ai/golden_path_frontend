import test from 'node:test';
import assert from 'node:assert/strict';
import { createLandmarkGuide } from '../lab/landmarkGuide.js';
import { createLandmarkPdr } from '../lab/landmarkPdr.js';
import { ParticlePdr, displace } from '../lab/particlePdr.js';
import { comparePdr } from '../lab/pdrReplay.js';
import { FORMAT } from '../lab/tape.js';
import { normalizeWalkableAreas, legalWalkableConnection, matchesAccessGeometry } from '../src/utils/walkableDr.js';
import { DEFAULT_NAVIGATION_POLICY, getNavigationPolicy, getNavigationOptions,
  getWalkSpeedMps } from '../src/services/navigationPolicy.js';
import { OPTION_DEFAULTS, OPTIONS_VERSION } from '../src/services/navigationOptions.js';
import { bearingAtRouteM } from '../src/utils/rngNavigation.js';
import { haversineMeters } from '../src/utils/routeSegments.js';
import { STRIDE_MARGIN_M } from '../src/utils/walkingMotion.js';

const origin = {lat:36.287,lng:59.615};
const step = .7;
const model = {particles:48,seed:42};
const policy = {...DEFAULT_NAVIGATION_POLICY,step_length_m:step};
const point = (n,e=0) => {
  const pos = displace(displace(origin,0,n),90,e);
  return [pos.lng,pos.lat];
};
const rect = (w,s,e,n) => [point(s,w),point(s,e),point(n,e),point(n,w),point(s,w)];
const areas = [
  {type:'Polygon',areaId:1,coordinates:[rect(-6,-4,6,5)]},
  {type:'Polygon',areaId:2,coordinates:[rect(-6,5,6,20)]}
];
const gate = {type:'stepPassDoor',floor:0,segmentId:0,doorId:101,accessId:112,fromAreaId:1,toAreaId:2,
  routeM:5/14,coord:{lon:point(5)[0],lat:point(5)[1]}};
const grant = {...gate,point:point(5),bidirectional:false,offline:false};
const route = {coordinates:[point(0),point(14)],doorPassages:[gate],steps:[
  {type:'stepStart',floor:0,segmentId:0,fromM:0},
  {type:'stepArriveDestination',floor:0,segmentId:0,fromM:1}
]};

function recording(blind=false) {
  const frames = Array.from({length:18},(_,i) => {
    const now = 100000+i*600;
    const dr = {timestamp:now,heading:0,positionTimestamp:now,source:'dead_reckoning',trusted:true,
      distanceSinceAnchor:i*step,...displace(origin,0,i*step)};
    return {now,mode:'walk',floor:0,context:'route',route:0,settings:0,snapshot:0,
      ...(i===0?{start:{}}:{}),person:point(i*step),measurement:dr,
      gpsWalk:blind?null:{distance:i*step,stepTimestamp:now,dr}};
  });
  return structuredClone({format:FORMAT,settings:[{policy:{...policy,gps_enabled:!blind},speed:1.2,
    options:OPTION_DEFAULTS,options_version:OPTIONS_VERSION}],layouts:[areas],snapshots:[
    {layout:0,floor:0,source:'live',doors:[grant]},
    {layout:0,floor:0,source:'live',doors:[]}
  ],routes:[route],frames});
}

test('reproducible, step-only and GPS-wrapper recordings give the same estimates',()=>{
  const tape=recording();
  const copy=structuredClone(tape);
  const a=comparePdr(tape,model);
  assert.deepEqual(tape,copy);
  assert.deepEqual(a,comparePdr({replay:tape},model));
  assert.deepEqual(a,comparePdr(recording(true),model));
  assert.equal(a.summary.particle.passes,1);
  assert.equal(a.summary.guide.passes,1);
  assert.equal(a.rows.find(row=>row.guide.passed).frame,9);
  assert.equal(a.summary.steps,17);
  assert.ok(a.summary.particle.maxJumpM<=step+STRIDE_MARGIN_M);
  assert.ok(a.summary.particle.p95M<step);
  assert.ok(a.rows.every(r=>r.particle.spreadM>=0 && r.particle.ess>0));
});

test('resuming a walk resets only the step counter and preserves ordered crossings',()=>{
  const tape = recording();
  const reference = comparePdr(tape,model);
  const resume = structuredClone(tape.frames[9]);
  resume.start = {display:{reason:'resume'}};
  resume.gpsWalk = {distance:0,stepTimestamp:null,dr:null};
  for (const [i,frame] of tape.frames.slice(10).entries()) frame.gpsWalk.distance = (i+1)*step;
  tape.frames.splice(10,0,resume);
  const result = comparePdr(tape,model);
  assert.equal(result.summary.steps,reference.summary.steps);
  assert.deepEqual(result.rows.map(r=>r.particle.passed),reference.rows.map(r=>r.particle.passed));
  assert.equal(result.rows[9].frame,12);
  resume.start = {};
  assert.throws(()=>comparePdr(tape,model));
});

test('scoring only sees the reference after estimation, ignoring GPS fixes and stored decisions',()=>{
  const t=recording();
  const a=comparePdr(t,model);
  for (const f of t.frames) {
    f.person=null;
    f.expected={passed:999,marker:point(40)};
    f.gpsWalk.fix=f.gpsWalk.anchor={lng:0,lat:0,timestamp:f.now,accuracy:1};
    f.gpsWalk.dr.lat=0;
    f.gpsWalk.dr.lng=0;
    f.currentStep=99;
  }
  const b=comparePdr(t,model);
  assert.equal(b.summary.particle.p95M,null);
  for (const key of ['particle','tracker','raw','estimate']) {
    assert.deepEqual(b.rows.map(r=>r[key].marker),a.rows.map(r=>r[key].marker));
  }
});

test('repeated timers, stale and unpaired headings do not generate steps',()=>{
  const t=recording();
  const f=t.frames;
  f[2].gpsWalk.dr.heading=null;
  f[4].gpsWalk.dr.timestamp--;
  f[6].gpsWalk.dr.trusted=false;
  f[8].gpsWalk.dr.timestamp=f[8].gpsWalk.stepTimestamp=f[8].now-30000;
  f.splice(2,0,structuredClone(f[1]));
  const result=comparePdr(t,model);
  assert.equal(result.summary.steps,12);
  assert.equal(result.rows[0].frame,2);
  assert.ok(result.rows.every(r=>r.frame!==3));
});

test('access is evaluated against the current snapshot, including revocation and wrong direction',()=>{
  for (const change of ['revoked','reversed','wrongId','local','lease','missing','denied']) {
    const t=recording();
    if (change==='revoked') t.frames.slice(5).forEach(f=>f.snapshot=1);
    if (change==='reversed') Object.assign(t.snapshots[0].doors[0],{fromAreaId:2,toAreaId:1});
    if (change==='wrongId') t.snapshots[0].doors[0].accessId++;
    if (change==='local') Object.assign(t.snapshots[0],{source:'local',doors:[]});
    if (change==='lease') Object.assign(t.snapshots[0],{source:'lease',doors:[]});
    if (change==='missing') t.frames.slice(5).forEach(f=>f.snapshot=null);
    if (change==='denied') t.routes[0].doorPassages[0].authorized=false;
    const r=comparePdr(t,model);
    assert.equal(r.summary.particle.passes,0,change);
    assert.equal(r.summary.guide.passes,0,change);
    assert.ok(r.rows.every(x=>x.guide.marker[1]<=point(5)[1]),change);
    assert.ok(r.rows.at(-1).hybrid.marker[1]>point(5)[1],change);
    assert.ok(r.rows.every(x=>x.particle.marker[1]<=point(5)[1]),change);
  }
});

test('the published marker cannot cut through a hole or jump through a wall',()=>{
  const map=normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(-9,-5,9,15),rect(-4,3,4,4)]}
  ]});
  const filter=new ParticlePdr({...route,doorPassages:[]},0,policy,model);
  let prev=origin;
  for(let i=0;i<14;i++){
    const pose=filter.step({areas:map,stride:step,heading:0});
    const geo={lng:pose.marker[0],lat:pose.marker[1]};
    assert.ok(legalWalkableConnection(prev,geo,map));
    assert.ok(geo.lat<point(3)[1]);
    prev=geo;
  }
});

test('free movement can leave the line and reverse direction',()=>{
  const map=normalizeWalkableAreas({floor:0,areas});
  const filter=new ParticlePdr(route,0,policy,model);
  for(let i=0;i<5;i++) filter.step({areas:map,stride:step,heading:90});
  assert.ok(haversineMeters(point(0,3.5),filter.reading().marker)<step);
  for(let i=0;i<5;i++) filter.step({areas:map,stride:step,heading:270});
  assert.ok(haversineMeters(point(0),filter.reading().marker)<step);
});

test('unsupported journeys and invalid options fail explicitly and restore settings',()=>{
  const prev=[getNavigationPolicy(), getNavigationOptions(),getWalkSpeedMps()];
  const t=recording();
  assert.throws(()=>comparePdr(t,{particles:-1}));
  assert.throws(()=>comparePdr(t,{particleCount:10}));
  t.frames[5].floor=2;
  assert.throws(()=>comparePdr(t));
  t.frames[5].floor=0;
  t.frames[5].snapshot=400;
  assert.throws(()=>comparePdr(t));
  assert.deepEqual([getNavigationPolicy(),getNavigationOptions(),getWalkSpeedMps()],prev);
});

test('malformed evaluation points do not turn into zero error',()=>{
  const t=recording();
  t.frames.at(-1).person=[9,100];
  const r=comparePdr(t,model);
  assert.equal(r.summary.particle.samples,16);
  assert.equal(r.summary.particle.finalErrorM,null);
  assert.equal(r.summary.firstLoss,null);
});

test('a later live grant cannot conceal an earlier hold or trigger a jump',()=>{
  const t=recording();
  t.frames.slice(5,13).forEach(f=>f.snapshot=1);
  const r=comparePdr(t,model);
  // The EKF crossed while access was revoked. A later grant is not evidence.
  assert.equal(r.summary.guide.passes,0);
  const loss=r.summary.firstLoss;
  assert.ok(loss.frame<=13);
  assert.equal(loss.nextDoorId,gate.doorId);
  assert.equal(r.summary.particle.passes,1);
  assert.ok(r.rows.filter(row=>row.frame<=13).every(row=>row.particle.passed===0));
  assert.ok(r.summary.particle.maxJumpM<=step+STRIDE_MARGIN_M);
});

test('startup steps survive missing geometry and the marker catches up within the stride budget',()=>{
  const t=recording();
  t.frames.slice(0,5).forEach(f=>f.snapshot=null);
  const r=comparePdr(t,model);
  assert.deepEqual(r.summary.geometryReturns,[{frame:6,steps:4,reconciled:4}]);
  // The physical crossing precedes the delayed guide. Both must be authorized.
  assert.equal(r.summary.guide.passes,1);
  assert.ok(r.rows.find(row=>row.guide.passed).frame > 9);
  assert.ok(r.summary.guide.maxJumpM <= step+STRIDE_MARGIN_M+1e-8);
  const revoked = structuredClone(t);
  revoked.frames.slice(9).forEach(f=>f.snapshot=1);
  assert.equal(comparePdr(revoked,model).summary.guide.passes,0);
  let last=point(0), spread=0;
  for (const row of r.rows) {
    const {particle, raw}=row;
    if (row.frame<6) {
      assert.equal(particle.state,'no-geometry');
      assert.deepEqual(particle.marker,point(0));
      assert.equal(particle.passed,0);
      assert.ok(haversineMeters(last,raw.marker)>0);
      assert.ok(raw.spreadM>spread);
      spread=raw.spreadM;
    }
    assert.ok(haversineMeters(last,particle.marker)<=row.stride+STRIDE_MARGIN_M);
    last=particle.marker;
  }
  assert.equal(r.summary.particle.passes,1);
  assert.ok(r.rows.at(-1).particle.errorM<r.rows[4].particle.errorM);
});

test('motion persists during a later outage and restored grants cannot certify past steps',()=>{
  const t=recording();
  t.frames.slice(4,13).forEach(f=>f.snapshot=null);
  // A grant returns during a timer tick. Nothing new can be certified then.
  const timer={...t.frames[12],now:t.frames[12].now+1,snapshot:0};
  t.frames.splice(13,0,timer);
  // At the next real step, the snapshot has the geometry but no grant.
  t.frames.slice(14).forEach(f=>f.snapshot=1);
  const r=comparePdr(t,model);
  const [{frame,steps,reconciled}]=r.summary.geometryReturns;
  assert.equal(frame,15);
  assert.equal(steps,9);
  assert.ok(reconciled<steps);
  assert.ok(r.rows.every(row=>row.particle.passed===0 && row.particle.marker[1]<=point(5)[1]));
  assert.ok(haversineMeters(r.rows[2].raw.marker,r.rows[11].raw.marker)>5);
  assert.ok(r.summary.particle.maxJumpM<=step+STRIDE_MARGIN_M);
});

test('a grant outage only stops the guide, including across two successive access points',()=>{
  const t=recording();
  const second={...gate,doorId:102,accessId:113,fromAreaId:2,toAreaId:3,
    routeM:8/14,coord:{lon:point(8)[0],lat:point(8)[1]}};
  t.layouts[0][1].coordinates=[rect(-6,5,6,8)];
  t.layouts[0].push({type:'Polygon',areaId:3,coordinates:[rect(-6,8,6,20)]});
  t.routes[0].doorPassages.push(second);
  t.snapshots[0].doors.push({...second,point:point(8),bidirectional:false});
  const reference=comparePdr(t,model);
  const gap=structuredClone(t);
  gap.frames.slice(5,13).forEach(f=>f.snapshot=1);
  const recovered=comparePdr(gap,model);
  assert.deepEqual(recovered.rows.map(r=>r.estimate),reference.rows.map(r=>r.estimate));
  const held=recovered.rows.find(r=>r.frame===13);
  assert.ok(held.estimate.marker[1]>point(8)[1]);
  assert.ok(held.particle.marker[1]<point(5)[1]);
  assert.equal(held.particle.passed,0);
  assert.equal(recovered.summary.estimate.passes,null);
  assert.ok(recovered.summary.estimate.p95M<step);
  assert.equal(recovered.summary.particle.passes,2);
  assert.ok(recovered.summary.particle.maxJumpM<=step+STRIDE_MARGIN_M);
  const crossings=recovered.rows.filter((r,i)=>r.particle.passed>(recovered.rows[i-1]?.particle.passed??0));
  assert.equal(crossings.length,2);
  assert.ok(crossings.every(r=>r.frame>13 && r.snapshot===0));
  // Restoring only the first grant cannot approve the intervening second door.
  gap.snapshots[0].doors.pop();
  const partial=comparePdr(gap,model);
  assert.deepEqual(partial.rows.map(r=>r.estimate),reference.rows.map(r=>r.estimate));
  assert.equal(partial.summary.particle.passes,1);
  assert.ok(partial.rows.every(r=>r.particle.marker[1]<=point(8)[1]));
});

test('motion still has an uncertainty estimate during a gap and cannot create a bridged passage',()=>{
  const t=recording();
  t.frames.slice(0,6).forEach(f=>f.snapshot=null);
  t.frames.slice(6).forEach(f=>f.gpsWalk.dr.bridged=true);
  const r=comparePdr(t,model);
  assert.ok(r.rows.slice(0,5).every(row=>row.estimate.state==='inertial' && row.estimate.spreadM>0));
  assert.ok(r.rows[4].estimate.spreadM>r.rows[0].estimate.spreadM);
  assert.ok(r.rows.at(-1).estimate.marker[1]>point(5)[1]);
  assert.ok(r.summary.estimate.maxJumpM<=step+STRIDE_MARGIN_M);
  assert.equal(r.summary.particle.passes,0);
  assert.equal(r.summary.guide.passes,0);
});

test('a physical door hypothesis requires the correct shared boundary and access location',()=>{
  const map=normalizeWalkableAreas({floor:0,areas,doors:[]});
  const from=displace(origin,0,4.7);
  const to=displace(origin,0,5.4);
  assert.ok(matchesAccessGeometry(from,to,gate,map));
  assert.equal(matchesAccessGeometry(to,from,gate,map),false);
  assert.equal(matchesAccessGeometry(from,to,{...gate,coord:{lon:point(5,4)[0],lat:point(5)[1]}},map),false);
  const gap=structuredClone(areas);
  gap[1].coordinates=[rect(-6,5.1,6,20)];
  assert.equal(matchesAccessGeometry(from,to,gate,normalizeWalkableAreas({floor:0,areas:gap})),false);
});

test('rounding at an access point preserves motion but still requires a current grant',()=>{
  const tape = recording();
  tape.layouts[0][1].coordinates = [rect(-6,5.00003,6,20)];
  tape.frames.slice(6,10).forEach(f=>f.snapshot=1);
  const result = comparePdr(tape,model);
  assert.ok(result.rows.slice(0,9).every(r=>r.tracker.passed===0 && r.particle.passed===0));
  assert.equal(result.summary.tracker.passes,1);
  assert.equal(result.summary.particle.passes,1);
  tape.layouts[0][1].coordinates = [rect(-6,5.01,6,20)];
  const gap = comparePdr(tape,model);
  assert.equal(gap.summary.tracker.passes,0);
  assert.equal(gap.summary.particle.passes,0);
});

test('a stride spanning a bend only crosses with the current directional grant', () => {
  for (const sign of [-1, 1]) {
    const tape = recording();
    tape.routes[0].coordinates = [point(0),point(5),point(5+9/2,sign*9*Math.sqrt(3)/2)];
    const at = distance => distance<=5 ? point(distance)
      : point(5+(distance-5)/2,sign*(distance-5)*Math.sqrt(3)/2);
    for (const [i,f] of tape.frames.entries()) {
      // The sensor sees one chord on the step split between two legs.
      const distance = i*step;
      f.person = at(distance);
      if (i) f.gpsWalk.dr.heading = bearingAtRouteM([at(distance-step),f.person],0);
    }
    const stationary = structuredClone(tape.frames[7]);
    stationary.now++;
    stationary.gpsWalk.dr.heading = 180;
    tape.frames.splice(8,0,stationary);
    const open = comparePdr(tape,model);
    assert.equal(open.summary.steps,17);
    assert.equal(open.summary.particle.passes,1);
    assert.equal(open.summary.guide.passes,1);
    assert.ok(open.summary.guide.maxJumpM <= step+STRIDE_MARGIN_M);
    assert.ok(open.summary.particle.maxJumpM <= step+STRIDE_MARGIN_M);
    assert.ok(haversineMeters(open.rows.at(-1).particle.marker,at(17*step)) < step);
    for (const f of tape.frames.slice(8)) f.snapshot = 1;
    const closed = comparePdr(tape,model);
    assert.equal(closed.summary.particle.passes,0);
    assert.equal(closed.summary.guide.passes,0);
    assert.deepEqual(closed.rows.map(r=>r.hybrid),open.rows.map(r=>r.hybrid));
    assert.deepEqual(closed.rows.map(r=>r.estimate),open.rows.map(r=>r.estimate));
  }
});

test('EKF requests one reroute on sustained departure and rejoins behind the old station', () => {
  const path = {coordinates:[point(0),point(70)],doorPassages:[]};
  const geometry = normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(-40,-10,40,90)]}
  ]});
  const settings = {...policy,reroute_distance_m:15,marker_snap_m:10,route_window_m:6};
  const update = createLandmarkGuide(path,0,settings);
  const estimate = createLandmarkPdr(path,settings);
  const rows = [];
  function walk(heading,count) {
    for (let i=0;i<count;i++) {
      const timestamp = 100000+rows.length*600;
      const sample = {timestamp,now:timestamp,stride:step,heading};
      rows.push(update(sample,estimate(sample),geometry));
    }
  }
  walk(0,20);
  walk(90,6);
  assert.ok(rows.every(row=>row.state!=='reroute'));
  walk(90,33);
  walk(180,10);
  walk(270,39);
  walk(0,20);
  const requests = rows.filter(row=>row.state==='reroute');
  assert.equal(requests.length,1);
  assert.ok(haversineMeters(requests[0].origin,point(14))>settings.reroute_distance_m);
  assert.ok(rows.find(row=>row.state==='rejoined').along<14);
  assert.ok(Math.abs(rows.at(-1).along-21)<step);
  for (let i=1;i<rows.length;i++) {
    assert.ok(haversineMeters(rows[i-1].marker,rows[i].marker)<=step+STRIDE_MARGIN_M+1e-8);
  }
});

test('EKF crosses a live alternate access without consuming a planned door', () => {
  const alternate = {...grant,doorId:202,accessId:203,point:point(2.8,2),toAreaId:3};
  const layout = [
    {type:'Polygon',areaId:1,coordinates:[rect(-6,-4,2,5)]},
    {type:'Polygon',areaId:3,coordinates:[rect(2,-4,8,5)]},areas[1]
  ];
  for (const [doors,allowed] of [[[alternate],true],[[],false],
    [[{...alternate,fromAreaId:3,toAreaId:1}],false],[[alternate,alternate],false]]) {
    const geometry = normalizeWalkableAreas({floor:0,areas:layout,doors});
    const update = createLandmarkGuide(route,0,policy);
    const estimate = createLandmarkPdr(route,policy);
    const rows = [0,0,0,0,90,90,90,90].map((heading,i)=>{
      const sample = {heading,stride:step,timestamp:100000+i*600};
      return update(sample,estimate(sample),geometry);
    });
    assert.equal(rows.at(-1).passed,0);
    assert.equal(rows.some(row=>row.accessId===203),allowed);
    assert.equal(rows.at(-1).marker[0]>point(2.8,2)[0],allowed);
  }
});

test('EKF checks the explicit offline flag on leased grants', () => {
  for (const offline of [false,true]) {
    const tape = recording();
    tape.snapshots[0].source = 'lease';
    tape.snapshots[0].doors[0].offline = offline;
    assert.equal(comparePdr(tape,model).summary.guide.passes,offline ? 1 : 0);
  }
});

test('live guide follows corrected stride and compass bias across successive turns',()=>{
  const length=21, actual=.75, bias=5;
  const path={coordinates:[point(0),point(length),point(length,length),
    point(2*length,length),point(2*length,2*length),point(3*length,2*length)],doorPassages:[]};
  const geometry=normalizeWalkableAreas({floor:0,areas:[
    {type:'Polygon',areaId:1,coordinates:[rect(-10,-10,60,80)]}
  ]});
  const estimate=createLandmarkPdr(path,policy), update=createLandmarkGuide(path,0,policy);
  let pose, guide, count=0;
  const matches=[];
  for(const direction of [0,90,0,90,0]) {
    for(let i=0;i<length/actual;i++) {
      const sample={timestamp:100000+count++*600,stride:step,heading:direction+bias};
      pose=estimate(sample);
      if (pose.landmark!==null) matches.push(pose.landmark);
      guide=update(sample,pose,geometry);
      assert.notEqual(guide.state,'reroute');
    }
  }
  assert.deepEqual(matches,[1,2,3,4]);
  assert.ok(Math.abs(pose.strideM-actual)<Math.abs(step-actual));
  assert.ok(Math.abs(pose.headingCorrectionDeg+bias)<bias);
  assert.ok(haversineMeters(guide.marker,path.coordinates.at(-1))<step);
});
