import { MAX_BYTES } from './tape.js';

export function downloadJson(value,name) {
  const blob=new Blob([JSON.stringify(value)],{type:'application/json'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;
  a.download=name+'-'+Date.now()+'.json';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
  return blob.size;
}

const labels={
  maxLagM:'بیشترین عقب‌ماندگی راهنما از فرد (متر)',
  maxMarkerErrorM:'بیشترین فاصله مارکر از فرد (متر)',
  stalls:'دوره‌های توقف راهنما هنگام حرکت فرد',
  longestStallMs:'طولانی‌ترین توقف مشاهده‌شده (میلی‌ثانیه)',
  passes:'عبورهای ثبت‌شده از درب مسیر',
  reroutes:'آغاز تصمیم مسیریابی مجدد',
  arrivalPrompts:'درخواست تأیید رسیدن',
  arrivals:'اعلام رسیدن',
  reviews:'درخواست بازبینی موقعیت'
};
const number=v=>v==null?'—':v.toLocaleString('fa-IR',{maximumFractionDigits:3});
export function installReplayPanel(getTape) {
  const pdr = new URLSearchParams(location.search).get('pdr') === '1';
  const $=id=>document.getElementById(id);
  const status=msg=>{ $('replayStatus').textContent=msg; };
  let worker, result;
  function stop(){
    worker?.terminate();
    worker=null;
    $('cancelReplay').hidden=true;
  }
  function show(data){
    result=data;
    const table=$('comparison');
    table.replaceChildren();
    const row=(...values)=>{
      const tr=table.insertRow();
      for (const value of values) tr.insertCell().textContent=value;
    };
    if (data.experiment === 'pdr') {
      const summary = data.summary;
      row('بدون GPS','قدم خام','موتور فعلی','فیلتر ذره‌ای','موقعیت فرد با EKF و پیچ‌ها');
      for (const [key,label] of Object.entries({
        p95M:'صدک ۹۵ خطا (متر)', maxErrorM:'بیشترین خطا (متر)', finalErrorM:'خطای آخرین قدم (متر)',
        maxJumpM:'بیشترین جابه‌جایی در یک قدم (متر)', longestHoldSteps:'بیشترین قدم متوالی با مارکر ثابت',
        passes:'عبور تخمینی از درهای مسیر'
      })) {
        row(label,number(summary.raw[key]),number(summary.tracker[key]),number(summary.particle[key]),
          key === 'passes' ? '—' : number(summary.hybrid[key]));
      }
      status('آزمایش از مبدأ مسیر با '+number(summary.steps)+' قدم معتبر و '+number(summary.skipped)+
        ' قدم حذف‌شده. فیلتر در '+number(summary.blocked)+' قدم راه مجاز پیدا نکرد. '+
        number(summary.uncertain)+' قدم نامطمئن و '+number(summary.missingGeometry)+' قدم بدون هندسه بود.'+
        (summary.firstLoss ? ' از فریم '+number(summary.firstLoss.frame)+' به بعد، موقعیت نیاز به بازبینی دارد.' : ''));
      $('reportReplay').hidden=false;
      return;
    }
    row('شاخص','ضبط','بازپخش');
    for (const [k,label] of Object.entries(labels)) row(label,number(data.recorded[k]),number(data.replayed[k]));
    const first=data.changes[0];
    status(number(data.frames)+' فریم، '+number(data.snapshots)+' وضعیت هندسه، '+number(data.mismatches)+' فریم متفاوت. '+
      (first?'اولین اختلاف در فریم '+number(first.frame)+'، فیلدهای '+first.fields.join('، ')+'. ':'')+
      (data.missingGeometryFrames?number(data.missingGeometryFrames)+' فریم بدون هندسه ثبت شده است.':''));
    $('reportReplay').hidden=false;
  }
  function run(file) {
    stop();
    result=null;
    $('comparison').replaceChildren();
    $('reportReplay').hidden=true;
    if (file.size>MAX_BYTES) return status('حجم فایل بیش از ۶۴ مگابایت است. فایل ضبط جداگانه را انتخاب کنید.');
    status('در حال محاسبه دوباره تصمیم‌ها…');
    worker=new Worker(new URL('./replayWorker.js',import.meta.url),{type:'module'});
    $('cancelReplay').hidden=false;
    worker.onmessage=({data})=>{
      stop();
      if (data.error) status(data.error);
      else show(data.result);
    };
    worker.onerror=()=>{stop();status('اجرای موتور بازپخش ناموفق بود.');};
    worker.postMessage(pdr ? {file,pdr} : file);
  }
  $('openReplay').onchange=e=>{
    const file=e.target.files[0];
    e.target.value='';
    if (file) run(file);
  };
  $('currentReplay').onclick=()=>{
    const tape=getTape();
    if (tape?.error) return status(tape.error);
    if (!tape?.frames.length) return status('ابتدا مسیریابی را شروع کنید.');
    run(new Blob([JSON.stringify(tape)]));
  };
  $('saveReplay').onclick=()=>{
    const tape=getTape();
    if (tape?.error) return status(tape.error);
    if (!tape?.frames.length) return status('هنوز تصمیمی ثبت نشده است.');
    downloadJson(tape,'tracker');
  };
  $('reportReplay').onclick=()=>downloadJson(result,'comparison');
  $('cancelReplay').onclick=()=>{stop();status('بازپخش متوقف شد.');};
  return ()=>{
    const t=getTape();
    const note=t?.error || (number(t?.frames.length??0)+' فریم، '+number(t?.snapshots.length??0)+' وضعیت هندسه');
    if ($('recordCount').textContent!==note) $('recordCount').textContent=note;
  };
}
