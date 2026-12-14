import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NAVIGATION_POLICY as base, getNavigationOptions, setNavigationPolicy, loadNavigationPolicy } from '../src/services/navigationPolicy.js';
import { OPTION_RULES, OPTION_DEFAULTS, optionIssue, settingsPayload } from '../src/services/navigationOptions.js';
import { guidanceLimits, guidanceUploadIssue, operationFloor, operationFloors, readGuidanceImages } from '../src/utils/operationLimits.js';
import { coverageRadiusForForm } from '../src/utils/guidanceCoverage.js';
import { closestSelectableMapPoint } from '../src/utils/loadGeoJsonData.js';
import { dashboardBars } from '../src/AdminPanel/dashboardBars.js';
import { NavigationProgressTracker } from '../src/utils/navigationProgressTracker.js';
import sensor from '../src/services/AdvancedDeadReckoningService.js';
import {requestRouting} from '../src/services/routingService.js';
import api from '../src/api/apiUser.js';

const policy = {...base,gps_enabled:true};
const legacy = {version:4,walk_speed_mps:1.2,policy};
function settings(options = {}, capabilities = {}) {
  return {...legacy, options_version:1,options:{...OPTION_DEFAULTS,...options},capabilities};
}
const configure = (options, capabilities) => setNavigationPolicy(policy,1.2,settings(options,capabilities));
test.beforeEach(() => setNavigationPolicy(base));

test('old servers get the original payload, extended servers get only writable options',()=>{
  assert.deepEqual(settingsPayload(legacy),legacy);
  const extended = settings({max_alternatives:1},{guidance:{max_kb:700}});
  const body = settingsPayload(extended);
  assert.equal(Object.keys(body.options).length,20);
  assert.equal(body.capabilities,undefined);
  assert.equal(body.options.max_alternatives,1);
  assert.deepEqual(settingsPayload({...extended,options_version:2}),legacy);
  assert.equal(configure({max_alternatives:0}),true);
  assert.equal(getNavigationOptions().max_alternatives,0);
  setNavigationPolicy(policy,1.2,legacy);
  assert.equal(getNavigationOptions().max_alternatives,2);
});

test('guidance rotation accepts signed angles and does not add fields to older v1 servers', () => {
  const original = settings();
  assert.equal(original.options.guidance_local_north_offset_deg, 49);
  assert.equal(optionIssue(settings({ guidance_local_north_offset_deg: 49.001 }).options).reason, 'precision');
  for (const degrees of [-180, -10.25, 0, 30, 49.02, 180]) {
    const data = settings({ guidance_local_north_offset_deg: degrees });
    assert.equal(optionIssue(data.options), null);
    assert.equal(settingsPayload(data).options.guidance_local_north_offset_deg, degrees);
  }
  delete original.options.guidance_local_north_offset_deg;
  assert.equal(optionIssue(original.options), null);
  assert.deepEqual(settingsPayload(original).options, original.options);
});

test('each field accepts its boundaries and rejects out-of-range values without replacing active options',()=>{
  configure({max_alternatives:1});
  for(const [key,rule] of Object.entries(OPTION_RULES)){
    for(const n of [rule.min,rule.max,rule.default]) assert.equal(optionIssue({...OPTION_DEFAULTS,[key]:n}),null,key);
    for(const n of [null,NaN,'',rule.min-1,rule.max+1,...(rule.integer?[rule.min+.5]:[])]){
      assert.equal(configure({[key]:n}),false,key);
      assert.equal(getNavigationOptions().max_alternatives,1);
    }
  }
  assert.equal(configure({guidance_default_radius_m:50.333}),false);
  assert.equal(Object.isFrozen(getNavigationOptions()),true);
});

test('options are cached together with the speed and policy, corrupt response does not split the snapshot',async()=>{
  let saved=null;
  const storage={getItem:()=>saved,setItem:(_,s)=>{saved=s}};
  const load = json=>loadNavigationPolicy({storage,fetcher:async()=>({ok:true,json:async()=>json})});
  await load(settings({reroute_samples:6,max_alternatives:1}));
  await load(settings({reroute_samples:1,max_alternatives:0}));
  assert.equal(getNavigationOptions().reroute_samples,6);
  assert.equal(getNavigationOptions().max_alternatives,1);
  await loadNavigationPolicy({storage,fetcher:async()=>{throw Error('offline')}});
  assert.equal(getNavigationOptions().reroute_samples,6);
  await load(legacy);
  assert.deepEqual(getNavigationOptions(),OPTION_DEFAULTS);
});

test('GPS, QR and map use the selected number of alternatives, coverage still requests none',async t=>{
  const original=api.defaults.adapter;
  t.after(()=>{api.defaults.adapter=original});
  const received=[];
  api.defaults.adapter=async config=>{
    received.push(JSON.parse(config.data).maxAlternatives);
    const alternatives=Array.from({length:received.at(-1)},(_,i)=>({steps:[],distance_m:110+i,duration_s:90+i}));
    return {status:200,config,data:{steps:[],distance_m:100,alternatives}};
  };
  const destination={floor:0,coordinates:[36.28,59.617]};
  for(const value of [0,1,2,3]){
    configure({max_alternatives:value});
    for(const source of ['gps','qr','map']) {
      const origin={source,coordinates:[36.29,59.613],floor:0};
      const response=await requestRouting({origin,destination,mode:'walk'});
      assert.equal(response.distanceMeters,100);
      assert.equal(response.alternatives.length,value);
      assert.deepEqual(response.alternatives.map(route=>[route.distanceMeters,route.durationSeconds]),
        Array.from({length:value},(_,i)=>[110+i,90+i]));
      assert.equal(received.at(-1),value);
    }
    await requestRouting({origin:destination,destination,maxAlternatives:0});
    assert.equal(received.at(-1),0);
  }
  assert.equal(received.length,16);
});

test('GPS recovery, departure, heading recovery and arrival are independent',()=>{
  configure({reroute_samples:4,reroute_dwell_ms:4500,gps_recovery_samples:2,heading_recovery_samples:4});
  const t=new NavigationProgressTracker();
  const fix=timestamp=>({lat:36.287,lng:59.615,accuracy:2,timestamp});
  for(const at of [1000,2000,3000,4000]) assert.equal(t.confirmWalkingDeparture(fix(at),at,policy),false);
  assert.equal(t.confirmWalkingDeparture(fix(5500),5500,policy),true);
  assert.equal(t.confirmWalkingFix(fix(1000),{alongDistanceM:1}),false);
  assert.equal(t.confirmWalkingFix(fix(2000),{alongDistanceM:1}),true);
  const line=[[59.615,36.287],[59.615,36.288]];
  t.routeM=0;
  for(const at of [1,2,3]) assert.equal(t.acceptsDirection(0,at,line,at,policy,.7),0);
  assert.equal(t.acceptsDirection(0,4,line,4,policy,.7),2.8);
  assert.equal(policy.arrival_samples,2);
});

test('stride calibration respects sample quality and the calibrated uncertainty coefficient', async()=>{
  configure({calibration_max_accuracy_m:1,calibrated_drift_per_meter:.22});
  const dr=new sensor.constructor();
  dr._startSensors=async()=>{};
  dr._stopSensors=()=>{};
  const start={lat:36.287,lng:59.615};
  await dr.start(start,{accuracy:2});
  const now=Date.now();
  dr.heading=0; dr._headingAt=now;
  dr._calibrateStride(start,2,now-48000);
  assert.equal(dr._calibration,null);
  for(let i=0;i<3;i++){
    dr.stepCount=i*30;
    dr._calibrateStride({...start,lat:start.lat+24*i/111195},1,now-(2-i)*24000);
  }
  assert.equal(dr.calibrated,true);
  assert.ok(Math.abs(dr.stepLengthMeters-.8)<.001);
  dr._processStep();
  assert.ok(Math.abs(dr.positionAccuracy-(2+dr.stepLengthMeters*.22))<.0001);
  dr.stop();
});

test('map naming and existing guidance points keep their own radii',()=>{
  configure({map_label_radius_m:15,guidance_default_radius_m:72.25});
  assert.equal(coverageRadiusForForm('10.00'),'10.00');
  assert.equal(coverageRadiusForForm(null),72.25);
  const p={geometry:{type:'Point',coordinates:[59.61,36.29]}};
  assert.equal(closestSelectableMapPoint([p],{lng:59.61,lat:36.2902}),null);
  assert.equal(closestSelectableMapPoint([p],{lng:59.61,lat:36.2901}),p);
});

test('upload caps intersect the server limits, reject overflows and preserve multi-image order',async()=>{
  configure({guidance_image_kb:4096,guidance_max_images:3},{guidance:{max_kb:1024,max_images:4,extensions:['png','jpg']}});
  const limits=guidanceLimits();
  assert.equal(limits.count,3);
  assert.equal(limits.kilobytes,1024);
  const file={name:'1.PNG',type:'image/png',size:1024*1024};
  assert.equal(guidanceUploadIssue([file],2),null);
  assert.ok(guidanceUploadIssue([file],3));
  assert.ok(guidanceUploadIssue([{...file,size:file.size+1}],0));
  assert.ok(guidanceUploadIssue([{...file,type:'image/webp'}],0));
  assert.ok(guidanceUploadIssue([{...file,name:'invalid.svg'}],0));
  const other={...file,name:'2.png'};
  const result=await readGuidanceImages([file,other],f=>new Promise(resolve=>setTimeout(()=>resolve(f.name),f===file?10:1)));
  assert.deepEqual(result.map(r=>r.url),[file.name,other.name]);
  await assert.rejects(readGuidanceImages([other],()=>Promise.reject(Error('invalid'))));
});

test('sharing and guidance reject unknown floors without silently using ground',()=>{
  configure({},{floors:{guidance:[0,-1,1],share:[-1,2]}});
  assert.deepEqual(operationFloors('guidance'),[0,-1]);
  assert.equal(operationFloor('2','share'),2);
  assert.equal(operationFloor(0,'share'),null);
  for(const v of [1,null,' ',undefined,true])assert.equal(operationFloor(v,'guidance'),null);
  configure({},{floors:{share:[]}});
  assert.equal(operationFloor(-1,'share'),null);
});

test('monthly visit totals retain two partial days, quarter contains six partial days',()=>{
  const counts=Array.from({length:30},(_,i)=>i+1);
  const bars=dashboardBars({labels:counts,data:counts},'month');
  assert.deepEqual(bars.map(b=>b.count),[28,77,126,175,59]);
  assert.match(bars.at(-1).label,/۲ روز/);
  const bucket={from:'2026-12-08',to:'2026-12-13',days:6};
  const quarter=dashboardBars({labels:['هفته ۱۳'],data:['7'],buckets:[bucket]},'quarter');
  assert.equal(quarter[0].count,7);
  assert.match(quarter[0].label,/۶ روز/);
  assert.equal(quarter[0].period,'2026-12-08 تا 2026-12-13');
  assert.throws(()=>dashboardBars({labels:[1],data:[null]},'week'));
  assert.throws(()=>dashboardBars({labels:[1],data:[]},'week'));
});
