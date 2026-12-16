// Run from the repository root with the local Vite + routing servers running.
const { chromium } = require('playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const accepts = require('./origin-acceptance.cjs');
const host = 'http://127.0.0.1:' + Number(process.env.GP_TEST_PORT || 5173);
const output = process.argv[2] || 'origin-results.json';
const cases = process.argv.slice(3).map(Number);
const sleep = n => new Promise(resolve => setTimeout(resolve, n));

async function replay(page, frame, id, config) {
  const button = id >= 33 && id <= 45;
  const setup = [31,32,50].includes(id);
  await page.evaluate(async ({id,button,setup}) => {
    const lab = window.navigationLab;
    document.querySelector('#interval').value = '60';
    const {synthetic,shift} = await import('/lab/geometry.js');
    let {geo,steps} = synthetic(120,false);
    const pairs = {
      17:[[59.615489572,36.287699989],[59.615464924,36.28772323]],
      18:[[59.6151777,36.287341804],[59.615248967,36.287327512]],
      19:[[59.619396191,36.28786296],[59.619398902,36.287944014]]
    };
    const open = [59.61282138,36.28858146], blocked = [59.61513906186962,36.28900677858845];
    const a = pairs[id]?.[0] || (id===47 ? [59.613503539540126,36.28915016341097] : id===32 ? blocked : open);
    const b = pairs[id]?.[1] || (id===44 ? blocked : shift(a,({
      2:8,3:20,4:5000,14:3,15:5,16:9,20:12,21:5000,22:9,23:2,29:3,30:2,35:5000,46:3,47:45,
      57:0.1,58:1,59:5,60:5,61:5,62:5,63:5,65:5,66:5
    })[id] || 0,0));
    if(id===17||id===18){
      const {haversineMeters}=await import('/src/utils/routeSegments.js');
      const factor=(id===17?4:8)/haversineMeters(a,b);
      b.forEach((v,i)=>b[i]=a[i]+factor*(v-a[i]));
    }
    lab.physicalPosition=id===34?shift(b,5000,0):button?b:a;
    const end = [53,54].includes(id) ? a : [59.61256273,36.289251892];
    const origin = {coordinates:[...a].reverse(),floor:id===31?null:id===11?-1:0,name:'مبدأ'};
    const destination = {coordinates:[...end].reverse(),floor:id===54?-1:0,name:'مقصد'};
    if(id<=12) Object.assign(origin,{source:'qr',qrCode:'lab'});
    if(id===46) Object.assign(origin,{name:'صحن غدیر',poiId:'ghadir'});
    if(id===47) origin.door={accessId:2200076,selectedAreaId:1000288};
    if([48,49,51].includes(id)) Object.assign(origin,{source:'gps',timestamp:Date.now()-(id===49?86400000:2000),accuracy:3});
    if(id===50) Object.assign(destination,{source:'gps',timestamp:Date.now(),accuracy:4});
    if(id===52) Object.assign(destination,{source:'share',name:'اشتراک'});
    const signal = (acc,pos=b,age=0) => acc < 0 ? {code:-acc} : {lat:pos[1],lng:pos[0],accuracy:acc,age};
    const series = ({5:[65],6:[-2],23:[9],24:[45],26:[-2],27:[-1],28:[3],29:[28],36:[25,3,3,3],64:[-2],
      37:[65,8,8,8],38:[22,18,21],39:[55],42:[-1],48:[-2],49:[-2],50:[-2],51:[-2],52:[-2],54:[-2],56:[-2]})[id]||[id===22?6:3];
    lab.samples = Array.from({length:Math.max(3,series.length)},(_,i)=>
      signal(series[i]??series.at(-1),[7,25,40].includes(id)&&i===1?shift(b,500,0):b,id===41&&i===0?60000:0));
    if(id===41) lab.samples.push(signal(3));
    lab.sample = () => ({...lab.samples[0],timestamp:Date.now()-4000-(lab.samples[0].age||0)});
    lab.routeRequested = () => {};
    geo.geometry.coordinates=[a,end];
    geo.properties.floor=origin.floor;
    steps.forEach((s,i)=>{s.coord={lat:(i?end:a)[1],lon:(i?end:a)[0]};s.floor=i?destination.floor:origin.floor});
    if(id===54||id===11) {

     const [x,y]=a,u=[x,y],v=[x,y+12/111195],w=end;
     geo={type:'Feature',geometry:{type:'MultiLineString',coordinates:[[u,v],[v,w]]},properties:{floor:origin.floor,multifloor:true,distanceMeters:32,durationSeconds:68,segments:[
     {id:0,kind:'walk',floor:origin.floor,geometry:{type:'LineString',coordinates:[u,v]},distance_m:12,duration_s:12},
     {id:1,kind:'elevator',floor:origin.floor,fromFloor:origin.floor,toFloor:destination.floor,fromPoint:v,toPoint:v,geometry:null,distance_m:0,duration_s:36},
     {id:2,kind:'walk',floor:destination.floor,geometry:{type:'LineString',coordinates:[v,w]},distance_m:20,duration_s:20}]}};
     const coord=([lon,lat])=>({lon,lat});
     steps=[{type:'stepStart',coord:coord(u),routeM:0,floor:origin.floor,segmentId:0,instruction:'شروع'},
      {type:'stepChangeFloor',coord:coord(v),endCoord:coord(v),coordinates:[v,v].map(([x,y])=>[y,x]),floor:origin.floor,fromFloor:origin.floor,toFloor:destination.floor,segmentId:1,instruction:'تغییر طبقه'},
      {type:'stepStart',floor:destination.floor,segmentId:2,routeM:0,coord:coord(v),instruction:'ادامه'},
      {type:'stepArriveDestination',floor:destination.floor,segmentId:2,routeM:1,coord:coord(w),instruction:'مقصد'}];

    }
    if(id===59) {
      geo.properties.labRoute='second';
      geo.geometry.coordinates.splice(1,0,shift(a,-12,25));
    }
    lab.seed=button?null:{origin,destination,routeGeo:setup?null:geo,routeSteps:setup?[]:steps,alternativeRoutes:[],gender:'both',transportMode:'walk'};
    document.querySelector('#preview').src='/lab/preview.html?step-test=1&case='+id+'#/'+(button||id===64?'mpr':setup?'fs':'rng');
  },{id,button,setup});
  await frame.waitForURL('**/preview.html?step-test=1&case='+id+'#/**',{waitUntil:'domcontentloaded'});
  await frame.waitForSelector(button||id===64?'.map-gps-button':setup?'.swap-btn':'.start-routing-button',{state:'attached'});
  const policy=await frame.evaluate(async id=>{
    const loaded=path=>performance.getEntriesByType('resource').find(e=>new URL(e.name).pathname===path)?.name || path;
    window.store=(await import(loaded('/src/store/routeStore.js'))).useRouteStore;
    window.dr=(await import(loaded('/src/services/AdvancedDeadReckoningService.js'))).default;
    const start=dr.start.bind(dr);
    window.starts=[];
    dr.start=(geo,opts)=>{
      starts.push({geo,...opts});
      if(id===56 && starts.length===1) return Promise.reject(Error('test sensor retry'));
      return start(geo,opts);
    };
    window.send=window.injectGps;
    window.injectGps=()=>{};
    if(id===59) sessionStorage.setItem('manualRouteSelected','true');
    if([61,62,63,66].includes(id)){
      const api=(await import(loaded('/src/api/apiUser.js'))).default;
      api.interceptors.request.use(config=>{
        if(config.url.endsWith('/routing/route')){
          config.signal?.addEventListener('abort',()=>{window.cancelled=true;window.markDecision()});
          config.labStart=performance.now();
        }
        return config;
      });
      api.interceptors.response.use(async response=>{
        const sent=response.config.labStart;
        if(sent!=null){
          if(id===61||id===62){
            // Hold the real response even if the caller cancelled after the HTTP transfer.
            await new Promise(done=>setTimeout(done,Math.max(0,6500-(performance.now()-sent))));
          }
          clockLog.delivered=Math.round(performance.now()-sent);
        }
        return response;
      });
    }
    if(id===8||id===12) sessionStorage.setItem('qrCapturedAt',Date.now()-(id===8?1100000:121000));
    if(id===9) sessionStorage.removeItem('qrVerified');
    if(id===10) sessionStorage.setItem('qrEntry','link');
    if(id===11) sessionStorage.setItem('qrFloor','-1');
    window.feed=()=>parent.navigationLab.samples.forEach((f,i,arr)=>send({...f,timestamp:Date.now()-(arr.length-i)*350-(f.age||0)}));
    return {policy:policy(),options:(await import(loaded('/src/services/navigationPolicy.js'))).getNavigationOptions()};
  },id);
  assert.deepEqual(policy.policy,{...config.policy,...(id===28?{gps_enabled:false}:{})});
  assert.deepEqual(policy.options,config.options);
  if(id===64){
    await frame.evaluate(()=>{
      for(const k of ['routeGeo','routeSteps','alternativeRoutes'])sessionStorage.removeItem(k);
      store.setState({routeGeo:null,routeSteps:[],alternativeRoutes:[]});
      const qr={qrLat:36.28858146,qrLng:59.61292179469856,qrId:'old',qrFloor:0,qrCapturedAt:Date.now()-200000,
        qrVerified:'36.28858146|59.61292179469856|old'};
      for(const [k,v] of Object.entries(qr))sessionStorage.setItem(k,v);
      location.hash='/rng';
    });
    await frame.waitForSelector('.start-routing-button',{timeout:35000});
    await frame.waitForFunction(()=>calls.length&&calls.every(c=>c.status!==undefined));
  }
  const snapshot=()=>frame.evaluate(()=>{
    const s=store.getState(),o=s.origin;
    return {mode:document.querySelector('.routing-page')?.dataset.navigationMode,times:{...clockLog},
      chosen:s.routeGeo?.properties?.labRoute, destination:s.destination, cancelled:window.cancelled,
      dialog:document.querySelector('.nav-decision')?.dataset.kind,start:starts.at(-1),count:starts.length,
      url:location.hash,floor:sessionStorage.haramCurrentFloor,origin:o,selected:JSON.parse(sessionStorage.currentOrigin||'null'),
      floorMenu:!!document.querySelector('.gp-floor-menu'),calls:window.calls,route:!!s.routeGeo,
      nearby:s.routeGeo?.properties?.nearbyOrigin,snapshot:s.routeGeo,first:s.routeSteps?.[0]?.coord,
      physicalPosition:parent.navigationLab.physicalPosition,gps:parent.navigationLab.samples.at(-1)};
  });
  if(setup){
    if(id===50) await frame.locator('.swap-btn').evaluate(b=>b.click());
    await sleep(400);
    if(id!==31) await frame.waitForFunction(()=>store.getState().routeSteps?.length>0,null,{timeout:34000});
    await sleep(220);
    if(id===31||id===50) return snapshot();
    await frame.evaluate(()=>location.hash='/rng');
    await frame.waitForSelector('.start-routing-button');
  }
  if(button){
    await frame.locator('.map-gps-button').evaluate(b=>b.click());
    await sleep(60);
    await frame.evaluate(()=>feed());
    await frame.waitForFunction(()=>document.querySelector('.map-gps-button')?.getAttribute('aria-busy')!=='true',null,{timeout:33000});
    const selected=await frame.evaluate(()=>JSON.parse(sessionStorage.currentOrigin||'null'));
    if(!selected) return snapshot();
    await frame.evaluate(o=>{
      const s=store.getState(),d={name:'مقصد',floor:0,coordinates:[36.289251892,59.61256273]};
      const coords=[o.coordinates,d.coordinates].map(([y,x])=>[x,y]);
      const geo={type:'Feature',geometry:{type:'LineString',coordinates:coords},properties:{floor:0,distanceMeters:100,durationSeconds:85}};
      const steps=coords.map(([lon,lat],i)=>({coord:{lon,lat},floor:0,instruction:'مسیر',routeM:i,type:i?'stepArriveDestination':'stepStart'}));
      s.setOrigin(o);s.setDestination(d);s.setTransportMode('walk');s.setRouteGeo(geo);s.setRouteSteps(steps);
      for(const [k,v] of Object.entries({origin:o,destination:d,routeGeo:geo,routeSteps:steps}))sessionStorage.setItem(k,JSON.stringify(v));
      if(parent.navigationLab.samples && location.search.endsWith('=43'))parent.navigationLab.sample=()=>({code:2});
      if(location.search.endsWith('=44')) {
        s.setRouteGeo(null);s.setRouteSteps([]);
        location.hash='/fs';
      } else location.hash='/rng';
    },selected);
    if(id===44){
      await frame.waitForFunction(()=>store.getState().routeSteps?.length>0,null,{timeout:30000});
      await frame.evaluate(()=>location.hash='/rng');
    }
    await frame.waitForSelector('.start-routing-button');
  }
  if(id!==43) await frame.evaluate(()=>feed());
  if(id===55) return snapshot();
  const begin=()=>frame.locator('.start-routing-button').evaluate((b,id)=>{
    b.click();
    if(id===65){b.click();b.click();}
  },id);
  await begin();
  if(id===63||id===66){
    await frame.waitForFunction(()=>calls.some(c=>c.route),null,{timeout:6000});
    await frame.evaluate(id=>{
      if(id===66){
        const s=store.getState();
        s.setDestination({...s.destination,coordinates:[36.2891,59.61263],name:'مقصد دوم'});
      }else{
        // Move 8 m from the candidate, now 13 m away from the original point.
        const gps=parent.navigationLab.samples.at(-1);
        gps.lng+=8/(111195*Math.cos(gps.lat*Math.PI/180));
        for(const age of [90,60,30])send({...gps,timestamp:Date.now()-age});
      }
    },id);
  }
  if(id===29){
    for(let i=0;i<3;i++){
      await sleep(350);
      await frame.evaluate(()=>{parent.navigationLab.samples.forEach(x=>x.accuracy=3);
        send({...parent.navigationLab.samples.at(-1),timestamp:Date.now()})});
    }
  }
  if([14,15,16,22,29,46,57,58,59,60,61,62,63,65,66].includes(id)) await frame.evaluate(()=>{
    window.refresh=setInterval(()=>send({...parent.navigationLab.samples.at(-1),timestamp:Date.now()}),900);
  });
  if(id===66){
    await frame.waitForFunction(()=>window.cancelled||clockLog.delivered||starts.length);
    await sleep(600);
  }else if(id===53) await sleep(1200);
  else await frame.waitForFunction(()=>starts.length||document.querySelector('.nav-decision')||location.hash!=='#/rng',null,{timeout:41000});
  await frame.evaluate(()=>clearInterval(window.refresh));
  if(id===56){
    await frame.locator('.nav-primary').evaluate(b=>b.click());
    await sleep(250);
    await begin();
    await sleep(220);
  }
  await sleep(120);
  const result=await snapshot();
  result.ms=result.times.decision;
  if(result.dialog==='start'){
    await frame.locator('.nav-primary').evaluate(b=>b.click());
    await sleep(180);
    result.confirmed=(await snapshot()).start;
  }
  if([60,61,62].includes(id)){
    await frame.waitForFunction(()=>clockLog.delivered!=null,null,{timeout:10000});
    await sleep(350);
    const last=await snapshot();
    result.late={origin:last.origin,first:last.first,count:last.count,start:last.start,mode:last.mode,
      delivered:last.times.delivered};
  }
  return result;
}

(async()=>{
  const browser=await chromium.launch({args:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--enable-unsafe-swiftshader']});
  try {
    const page=await browser.newPage({viewport:{width:1380,height:910}});
    page.setDefaultTimeout(32000);
    await page.addInitScript(()=>{
      if(parent===window)return;
      const id=Number(new URLSearchParams(location.search).get('case'));
      window.calls=[];
      // Browser clock. Exclude Playwright polling, deliberate observation delays and user response time.
      window.clockLog={};
      const now=()=>performance.now();
      const elapsed=t=>Math.round((now()-t)*10)/10;
      const visible=selector=>document.querySelector(selector);
      let startAt,buttonAt,swapAt;
      document.addEventListener('click',e=>{
        if(e.target.closest('.map-gps-button')) buttonAt=now();
        if(e.target.closest('.swap-btn')) swapAt=now();
        if(e.target.closest('.start-routing-button')&&(!startAt||id===56)){
          if(id===56&&startAt)clockLog.initial=clockLog.decision;
          startAt=now();
          delete clockLog.decision;
        }
      },true);
      const observe=()=>{
        if(!document.body)return;
        if(visible('.start-routing-button'))clockLog.preview??=elapsed(0);
        if(id===31&&visible('.gp-floor-menu'))clockLog.floor??=elapsed(0);
        if(buttonAt && visible('.map-gps-button')?.getAttribute('aria-busy')==='true')clockLog.pending=true;
        if(buttonAt && clockLog.pending && visible('.map-gps-button')?.getAttribute('aria-busy')!=='true')
          clockLog.button??=elapsed(buttonAt);
        if(startAt && (visible('.nav-decision[data-kind=start]')||visible('.routing-page[data-navigation-mode=live]')||location.hash!=='#/rng'))
          clockLog.decision??=elapsed(startAt);
      };
      new MutationObserver(observe).observe(document,{subtree:true,childList:true,attributes:true,
        attributeFilter:['data-navigation-mode','aria-busy','data-kind']});
      window.addEventListener('hashchange',observe);
      window.markDecision=()=>{if(startAt) clockLog.decision??=elapsed(startAt)};
      const {open,send}=XMLHttpRequest.prototype;
      XMLHttpRequest.prototype.open=function(method,url,...args){
        const u=new URL(url,location.href);
        if(u.origin!==location.origin)throw Error('Local requests only');
        this.isRoute=u.pathname.endsWith('/routing/route');
        return open.call(this,method,url,...args);
      };
      XMLHttpRequest.prototype.send=function(data){
        if(this.isRoute){
          const item={route:true,origin:JSON.parse(data).origin};
          calls.push(item);
          const sent=now();
          this.addEventListener('loadend',()=>{
            item.status=this.status;
            item.ms=elapsed(sent);
            if(this.status===200) item.payload=this.responseType==='json'?this.response:JSON.parse(this.responseText);
            if(id===50&&swapAt&&this.status===200)clockLog.swap=elapsed(swapAt);
          });
        }
        return send.call(this,data);
      };
      const request=window.fetch.bind(window);
      window.fetch=async (input,opts)=>{
        const u=new URL(input.url??input,location.href);
        if(u.origin!==location.origin)throw Error('Local requests only');
        if(u.pathname.endsWith('/navigation-settings')&&id===28){
          const cfg=await (await request(input,opts)).json();
          cfg.policy.gps_enabled=false;
          return Response.json(cfg);
        }
        const route=u.pathname.endsWith('/routing/route'), access=u.pathname.endsWith('/routing/start-access');
        if(!route&&!access)return request(input,opts);
        const info={route,query:u.search,origin:route?JSON.parse(opts.body).origin:null};
        calls.push(info);
        if(access&&id===30)return new Response(null,{status:503});
        const sent=now();
        const resp=await request(input,opts);
        info.status=resp.status;
        info.ms=elapsed(sent);
        if(route)info.payload=await resp.clone().json();
        if(access)info.check=await resp.clone().json().catch(()=>null);
        if(access&&id===60){
          await new Promise(done=>setTimeout(done,Math.max(0,6500-elapsed(sent))));
          clockLog.delivered=elapsed(sent);
        }
        return resp;
      };
    });
    const config=await (await page.request.get(host+'/api/v1/navigation-settings')).json();
    await page.goto(host+'/navigation-lab.html',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>document.querySelector('#preview')?.contentWindow?.document.querySelector('.start-routing-button'),null,{timeout:60000});
    const frame=await (await page.locator('#preview').elementHandle()).contentFrame();
    const rows=[];
    for(const id of cases.length?cases:Array.from({length:66},(_,i)=>i+1)){
      // Changing only the hash reuses the preceding run's store and clock.
      if(rows.at(-1)?.id===id) await frame.goto('about:blank');
      const r=await replay(page,frame,id,config).catch(error=>({error:error.message.slice(0,350)}));
      rows.push({id,...r,passed:Boolean(accepts({id,...r}))});
      fs.writeFileSync(output,JSON.stringify({config,rows},null,2));
      console.log(id,r.error||r.dialog||r.mode||r.url,r.start?.accuracy,r.selected?.accuracy,r.ms,r.calls?.map(x=>x.status));
    }
    assert.deepEqual(await (await page.request.get(host+'/api/v1/navigation-settings')).json(),config);
    const failed=rows.filter(r=>!r.passed).map(r=>r.id);
    if(failed.length){ console.error('Check scenarios', failed); process.exitCode=1; }
  } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
