import React, { useEffect, useRef, useState } from 'react';
import http from '../api/http';
import './DiagnosticTrips.css';

const time = at => new Date(at).toLocaleString('fa-IR',{hour12:false});
const reasonTitle = {
  'competing-route-legs':'چند شاخهٔ محتمل مسیر',
  'awaiting-outward-motion':'در انتظار حرکت رو به بیرون',
  'floor-mismatch':'ناسازگاری طبقه',
  'missing-directional-grant':'مجوز عبور در این جهت وجود ندارد',
};
const issues = new Set(['dr.departureBlocked','door.rejected','error','reroute.failed','dr.gate']);
const colors = {gps:'#2275cf',raw:'#b46404',marker:'#008565',origin:'#b32562'};
const labels = {gps:'GPS',raw:'تخمین حرکت',marker:'نشانگر',origin:'مبدأ مسیریابی مجدد'};

function Trace({events,index}) {
  const current=events[index];
  const revision=events.filter(e=>e.revision===current.revision);
  const plan=revision.find(e=>e.kind==='route');
  const floor=current.floor ?? revision.filter(e=>e.seq<=current.seq && e.floor!=null).at(-1)?.floor;
  const lines=(plan?.segments||[]).filter(s=>!s.transfer && (floor==null || s.floor===floor));
  const dots=revision.flatMap(e=>Object.keys(colors).filter(k=>e[k] && (floor==null || e.floor==null || e.floor===floor))
    .map(k=>({k,p:e[k],seq:e.seq})));
  const points=lines.flatMap(s=>s.points).concat(dots.map(d=>d.p));
  if (!points.length) return <p>مختصات این بخش در دسترس نیست.</p>;
  const xs=points.map(p=>p[0]), ys=points.map(p=>p[1]);
  const x=(Math.min(...xs)+Math.max(...xs))/2, y=(Math.min(...ys)+Math.max(...ys))/2;
  const factor=Math.cos(y*Math.PI/180);
  const scale=Math.min(540/Math.max(1e-7,(Math.max(...xs)-Math.min(...xs))*factor),
    185/Math.max(1e-7,Math.max(...ys)-Math.min(...ys)));
  const xy=([lon,lat])=>[300+(lon-x)*scale*factor,110-(lat-y)*scale];
  const visible=dots.filter(d=>d.seq<=current.seq);
  return <div>
    <svg viewBox="0 0 600 220" role="img" aria-label="مسیر برنامه‌ریزی شده و شواهد موقعیت">
      {lines.map((s,i)=>plan.truncated ? s.points.map((p,j)=><circle key={i+'-'+j} cx={xy(p)[0]} cy={xy(p)[1]} r="2" fill="#8495aa"/>) :
        <polyline key={i} points={s.points.map(xy).join(' ')} fill="none" stroke="#aab9cd" strokeWidth="6"/>)}
      {visible.map(({p,k,seq})=><circle key={seq+k} cx={xy(p)[0]} cy={xy(p)[1]} r={seq===current.seq?7:4} fill={colors[k]} stroke="white"/>)}
    </svg>
    <div className="dt-row">طرح مسیر {plan?.truncated?'نمونه‌برداری شده':!plan?'ناموجود':''}
      {Object.keys(colors).map(k=><strong key={k} style={{color:colors[k]}}>{labels[k]}</strong>)}</div>
    <small>طبقه {floor??'نامشخص'} · نسخهٔ مسیر {current.revision} · نمونه‌های بدون طبقه، از جمله GPS، تعیین طبقه نمی‌کنند.</small>
  </div>;
}

function Replay({rows,at,more,load}) {
  const events=rows.map(r=>r.payload);
  const [index,setIndex]=useState(()=>at ? events.reduce((best,e,i)=>Math.abs(e.at-at)<Math.abs(events[best].at-at)?i:best,0):0);
  const [play,setPlay]=useState(false);
  const e=events[index];
  const list=useRef();
  useEffect(()=>{const row=list.current?.children[index]; if(row)list.current.scrollTop=row.offsetTop-60;},[index]);
  const counts=new Map();
  for(const event of events) if(issues.has(event.kind)) {
    const reason=event.reason||event.kind;
    counts.set(reason,(counts.get(reason)||0)+1);
  }
  useEffect(()=>{
    if(!play)return;
    const timer=setInterval(()=>setIndex(i=>Math.min(i+1,events.length-1)),650);
    return ()=>clearInterval(timer);
  },[play,events.length]);
  useEffect(()=>{if(index===events.length-1)setPlay(false);},[index,events.length]);
  return <div className="dt-replay">
    <h3>بازپخش سفر · <bdi>{rows[0].trip}</bdi></h3>
    <div className="dt-row">اولویت بررسی بر اساس تعداد رخدادهای بارگیری‌شده
      {[...counts].sort((a,b)=>b[1]-a[1]).map(([r,n])=><button key={r} onClick={()=>{setPlay(false);setIndex(events.findIndex(v=>(v.reason||v.kind)===r));}}>{reasonTitle[r]||r} × {n}</button>)}
    </div>
    <Trace events={events} index={index}/>
    <div className="dt-row">
      <button onClick={()=>{if(index===events.length-1)setIndex(0);setPlay(!play);}}>{play?'مکث':'پخش گام‌به‌گام'}</button>
      <input aria-label="رخداد" type="range" min="0" max={events.length-1} value={index} onChange={v=>{setPlay(false);setIndex(+v.target.value);}}/>
      <span>{time(e.at)} · {index+1} از {events.length}</span>
    </div>
    <p>{reasonTitle[e.reason]||e.reason||e.kind} · گام {e.step??e.window?.index??'—'} · درگاه {e.door??e.window?.door??'—'} · دقت {e.accuracy??'—'} متر · حذف‌شده {rows[index].dropped}</p>
    <details><summary>جزئیات ثبت‌شده</summary><pre dir="ltr">{JSON.stringify(e,null,2)}</pre></details>
    <div ref={list} className="dt-list">{events.map((item,i)=><button key={item.seq} aria-current={i===index} onClick={()=>{setPlay(false);setIndex(i);}}>
      <span>{time(item.at)}</span><bdi>{item.kind}</bdi><bdi>{item.reason||'—'}</bdi>
    </button>)}</div>
    {more && <button onClick={load}>ادامهٔ خط زمانی</button>}
  </div>;
}

export default function DiagnosticTrips(){
  const [trips,setTrips]=useState([]),[rows,setRows]=useState([]),[more,setMore]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[at,setAt]=useState();
  const request=useRef();
  async function lookup(filters={},append=false){
    request.current?.abort();
    const ctl=request.current=new AbortController();
    setBusy(true);setError('');
    if(!append)setRows([]);
    if(filters.list){setTrips([]);setAt(filters.at);}
    try{
      const {data}=await http.post('/api/v1/diagnostics/lookup',filters,{signal:ctl.signal});
      if(ctl.signal.aborted)return;
      if(filters.list)setTrips(data);
      else {setRows(prev=>append?prev.concat(data):data);setMore(data.length===100);}
    }catch{
      if(!ctl.signal.aborted){setRows([]);setTrips([]);setError('دسترسی یا دریافت اطلاعات ممکن نیست.');}
    }finally{if(!ctl.signal.aborted)setBusy(false);}
  }
  useEffect(()=>{lookup({list:true});return ()=>request.current?.abort();},[]);
  return <div className="dt" dir="rtl">
    <h2>بررسی سفرهای آزمایشی</h2>
    <p>برای پیگیری گزارش، کد سفر یا شناسهٔ مستعار تستر و زمان محلی را وارد کنید. بازهٔ جست‌وجو ۳۰ دقیقه قبل و بعد است.</p>
    <form className="dt-row" onSubmit={ev=>{
      ev.preventDefault();
      const params=Object.fromEntries([...new FormData(ev.currentTarget)].filter(([,v])=>v));
      if(params.at)params.at=new Date(params.at).getTime();
      lookup({...params,list:true});
    }}>
      <input name="trip" placeholder="کد سفر" dir="ltr"/>
      <input name="tester" placeholder="شناسه مستعار تستر" dir="ltr"/>
      <input name="at" aria-label="زمان گزارش" type="datetime-local"/>
      <input name="version" placeholder="نسخه FE یا BE" dir="ltr"/>
      <select name="status" aria-label="وضعیت"><option value="">همهٔ وضعیت‌ها</option><option value="incident">نیازمند بررسی</option><option value="arrived">رسیدن تأیید شد</option><option value="ended">پایان بدون تأیید</option><option value="open">بدون پایان ثبت‌شده</option></select>
      <button disabled={busy}>جست‌وجو</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {busy && <p>در حال دریافت…</p>}
    {!busy&&!error&&!trips.length&&<p>سفری یافت نشد.</p>}
    {!!trips.length&&<><p>حداکثر ۱۰۰ سفر اخیر · شناسه سفر و تستر / زمان / نسخه / وضعیت / رخداد قابل بررسی</p>
      <div className="dt-list">{trips.map(t=><button key={t.tester+t.trip} onClick={()=>lookup({trip:t.trip,tester:t.tester})}>
        <span><bdi>{t.trip}</bdi><br/><small><bdi>{t.tester}</bdi></small></span><span>{time(t.first_ms)}</span>
        <bdi>{t.frontend.slice(0,7)} / {t.capture_backend.slice(0,7)}</bdi><span>{t.arrived?'رسیدن تأیید شد':t.ended?'پایان بدون تأیید':'بدون پایان ثبت‌شده'}</span><strong>{t.incidents}</strong>
      </button>)}</div></>}
    {!!rows.length&&<Replay rows={rows} at={at} more={more} load={()=>lookup({trip:rows[0].trip,tester:rows[0].tester,after:rows.at(-1).seq},true)}/>}
  </div>;
}
