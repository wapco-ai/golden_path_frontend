const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const hash=o=>require('node:crypto').createHash('sha256').update(JSON.stringify(o)).digest('hex');
const folder=process.argv[2], out=process.argv[3];
const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const base=read(path.join(out,'start-p0-66.json')).rows;
const before=read(path.join(folder,'before.json')),after=read(path.join(folder,'after.json'));
if(fs.existsSync(path.join(folder,'remaining.json'))){
 const part=read(path.join(folder,'remaining.json'));
 assert.deepEqual(part.config,before.config);
 before.rows.push(...part.rows);
}
assert.deepEqual(before.config,after.config);
const retryPath=path.join(folder,'isolated.json');
const recheck=fs.existsSync(retryPath)?read(retryPath):{rows:[]};
if(recheck.rows.length){
 assert.deepEqual(before.config,recheck.config);
 assert.equal(recheck.rows.length,5);
}
assert(recheck.rows.every(x=>x.id===62));
const heavy=[29,32,44,46,50];
const fa=x=>String(x).replace(/[0-9]/g,n=>'۰۱۲۳۴۵۶۷۸۹'[+n]).replace(/\./g,'٫');
const esc=x=>String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const sec=x=>Number.isFinite(x)?fa((x/1000).toFixed(3)):'—';
const med=a=>{a=a.filter(Number.isFinite).sort((a,b)=>a-b);return a.length?(a[Math.floor(a.length/2)]+a[Math.floor((a.length-1)/2)])/2:null};
const range=a=>a.length>1?sec(med(a))+' ('+sec(Math.max(...a))+')':sec(a[0]);
const projection=p=>[p.geo?.geometry,p.distanceMeters,p.geo?.properties?.nearbyOrigin?.coordinates,p.geo?.properties?.nearbyDestination?.coordinates,
 (p.segments||[]).map(s=>[s.kind,s.floor,s.fromFloor,s.toFloor,s.geometry,s.distance_m,s.connector_id]),
 (p.steps||[]).map(s=>[s.floor,s.type,s.coord,s.doorId,s.connectorId,s.routeM])];
function measure(x){
 const routes=(x.calls||[]).filter(c=>c.route);
 const returned=routes.filter(c=>c.status===200).at(-1);
 const paths=returned?.payload?[returned.payload,...(returned.payload.alternatives||[])]:[];
 const t=x.times||{};
 const kind=x.id===31?'floor':x.id===50?'swap':[53,55].includes(x.id)?'preview':[35,39,40,42].includes(x.id)?'button':'decision';
 return {passed:x.passed,kind,wait:t[kind],preview:t.preview,button:t.button,http:returned?.ms,all:routes.map(c=>[c.status,c.ms]),
  route:paths.length?hash(paths.map(projection)):null,lengths:paths.map(p=>p.distanceMeters),
  snapshot:x.snapshot?.geometry?hash(x.snapshot.geometry):null,
  state:x.error?'خطا':x.dialog==='start'?'تأیید دستی':x.mode==='live'?('شروع '+({gps:'GPS',manual:'دستی',qr:'QR'}[x.start?.source]||'')):x.floorMenu?'طبقه':x.id===50?'تعویض':x.id===66?'لغو':x.mode==='preview'?'پیش‌نمایش':'بازگشت به نقشه'};
}
function summarize(rows,id){
 const tests=rows.filter(x=>x.id===id).map(measure);
 assert.equal(tests.length,heavy.includes(id)?5:1,'repetitions '+id);
 const api=tests.map(x=>x.http).filter(Number.isFinite);
 const times=tests.map(x=>x.wait).filter(Number.isFinite);
 const successful=tests.filter(x=>x.passed).length;
 return {tests,api,times,successful,median:med(api),max:api.length?Math.max(...api):null,
 result:[...new Set(tests.map(x=>x.state))].join(' / ')+' ('+fa(successful)+' از '+fa(tests.length)+')'};
}
const labels={floor:'نمایش طبقه',swap:'تعویض',preview:'پیش‌نمایش',button:'دکمه GPS',decision:'تصمیم شروع'};
const rows=base.map(({id,fields,group})=>{
 const a=summarize(before.rows,id),b=summarize(after.rows,id);
 const all=[...a.tests,...b.tests],payloads=all.filter(t=>t.route);
 const sameAPI=a.api.length&&b.api.length&&new Set(payloads.map(t=>t.route)).size===1;
 const snapshots=new Set(all.map(t=>t.snapshot));
 const line=payloads.length?(sameAPI?'یکسان در پاسخ‌های موفق':a.api.length&&b.api.length?'اختلاف مسیر':'مقایسه ناقص')+
   ' · '+[...new Set(payloads.map(t=>t.lengths.map(n=>fa(n.toFixed(2))).join(' / ')))].join(' یا ')+' متر':
   snapshots.size===1?(all[0].snapshot?'خط آزمایشی یکسان':'بدون خط'):'اختلاف خط آزمایشی';
 let risk=fields.at(-1);
 if(id===24)risk='زمان تصمیم با همان GPS ضعیف تغییر کرد. در این ردیف هیچ درخواستی برای مسیر ارسال نشد.';
 if([32,44].includes(id))risk='نقطهٔ مجاز ممکن است آن سوی مانع باشد. تأیید کاربر حفظ شد.'+(b.max>5000?' انتظار بالای ۵ ثانیه هم ثبت شد.':'');
 if(id===50)risk='درخواست قبلی ممکن است پس از لغو در سرور ادامه پیدا کند.';
 if(id===29)risk='با دیر رسیدن مسیر، GPS جای خود را به تأیید دستی می‌دهد.';
 if(id===46)risk='کندی شبکه یا محاسبه می‌تواند زمان تصمیم را به مرز پنج ثانیه برساند. مختصات مکان نیز ممکن است با ورودی فاصله داشته باشد.';
 if(id===66)risk='مرورگر درخواست قبلی را لغو می‌کند. مسیر جدید باید جداگانه محاسبه شود.';
 if([39,40].includes(id))risk='انتظار دکمهٔ GPS تا حدود ۳۰ ثانیه جدا از محاسبهٔ مسیر است.';
 const wait=x=>{
   const parts=[range(x.times)];
   if([32,44,64].includes(id))parts.push('پیش‌نمایش '+range(x.tests.map(t=>t.preview).filter(Number.isFinite)));
   if(x.tests[0].button&&x.tests[0].kind!=='button')parts.push('GPS '+range(x.tests.map(t=>t.button).filter(Number.isFinite)));
   return parts.join(' · ');
 };
 const api=x=>x.api.length?range(x.api)+(x.api.length!==x.tests.length?' · '+fa(x.api.length)+' پاسخ':''):x.tests.some(t=>t.all.length)?'لغو':'—';
 const change=a.median&&b.median?100*(a.median-b.median)/a.median:null;
 const display=[fa(id),fields[1],a.result,b.result,api(a),api(b),change==null?'—':fa(Math.abs(change).toFixed(1))+'٪ '+(change>=0?'کاهش':'افزایش'),
 labels[all[0].kind],wait(a),wait(b),line+(snapshots.size>1&&payloads.length?' · خط نمایش متغیر':''),risk];
 if(id===62 && !b.successful && recheck.rows.length){
   const again=recheck.rows.map(measure);
   const valid=again.filter(t=>t.passed);
   const http=again.map(t=>t.http).filter(Number.isFinite);
   display[3]+=' · بازآزمایی جداگانه '+fa(valid.length)+' از ۵';
   display[5]='ثبت نشد · بازآزمایی '+range(http);
   display[9]='ثبت نشد · بازآزمایی '+range(again.map(t=>t.wait).filter(Number.isFinite));
   display[10]='اجرای اول نامشخص · '+fa(again.filter(t=>t.route&&t.route===a.tests[0].route).length)+' پاسخ یکسان در بازآزمایی';
   display[11]='در اجرای اصلی سرور پاسخ ۲۰۰ داد ولی تحویل دیرهنگام تا پایان مهلت شبیه‌ساز ثبت نشد. نتایج بازآزمایی جایگزین اجرای اول نشده‌اند.';
 }
 return {id,group,a,b,change,sameAPI:!!sameAPI,snapshots:snapshots.size,display};
});
assert.equal(rows.length,66);
const headers=['ردیف','سناریو','پیش از اصلاح · قبولی','پس از اصلاح · قبولی','درخواست قبل','درخواست بعد','تغییر میانهٔ درخواست','مرحلهٔ کاربر','انتظار قبل','انتظار بعد','مسیر اصلی و جایگزین‌ها','ریسک باقی‌مانده'];
const file=path.join(out,'local-a123-66');
const write=(ext,body)=>fs.writeFileSync(file+'.'+ext,body);
write('json',JSON.stringify({headers,rows,config:before.config,before:before.rows,after:after.rows,recheck:recheck.rows}));
write('csv','\uFEFF'+[headers,...rows.map(x=>x.display)].map(r=>r.map(s=>'"'+String(s).replaceAll('"','""')+'"').join(',')).join('\r\n'));
const count=s=>rows.filter(r=>r[s].successful===r[s].tests.length).length;
const detail=(t,i)=>[fa(i+1),t.state,sec(t.wait),t.all.map(([s,ms])=>sec(ms)+(s===200?'':' (لغو یا خطا)')).join('، ')||'—',t.route?.slice(0,12)||'—'].join(' · ');
const pass=r=>r.b.successful===r.b.tests.length;
const table=rows.map(r=>'<tr data-heavy="'+Number(heavy.includes(r.id))+'" data-api="'+Number(!!(r.a.api.length||r.b.api.length))+'" class="'+(!pass(r)?'bad':heavy.includes(r.id)?'heavy':'')+'">'+
 r.display.map((s,i)=>'<td>'+esc(s)+(i===1&&heavy.includes(r.id)?'<details><summary>پنج اجرا</summary><small>شماره · رفتار · انتظار · درخواست‌ها · اثرانگشت</small>'+['a','b'].map(k=>'<strong>'+(k==='a'?'قبل':'بعد')+'</strong>'+r[k].tests.map((t,i)=>'<div>'+esc(detail(t,i))+'</div>').join('')).join('')+'</details>':'')+'</td>').join('')+'</tr>').join('');
const pairs=rows.filter(r=>r.a.api.length&&r.b.api.length);
write('html',`<!doctype html><html dir="rtl" lang="fa"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ارزیابی محلی مسیریابی · ۶۶ سناریو</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f6f7;color:#173643;font:14px/1.85 Tahoma,Arial,sans-serif}
main{max-width:1850px;margin:auto;padding:2vw}h1{font-size:clamp(20px,2vw,32px);margin:0}header{color:white;background:#123943;padding:22px;border-radius:12px}
h2{font-size:18px}p{margin:6px 0}.box{overflow:auto;max-height:73vh;border-radius:10px;border:1px solid #c9dada;background:white}
table{width:100%;border-spacing:0;font-size:13px}th,td{padding:10px 8px;text-align:right;vertical-align:top;min-width:80px;border-bottom:1px solid #d5e0e1}
th{position:sticky;top:0;background:#125d60;color:white;z-index:1}td:first-child,th:first-child{min-width:45px}td:nth-child(2){min-width:165px;font-weight:bold}td:last-child{min-width:185px}td:nth-last-child(2){min-width:135px}
tr:nth-child(even){background:#f5f9fa}tr.heavy{background:#e2f6f0}tr.bad{background:#ffe5d9}tr:hover{background:#fff7d9}
details{font-weight:normal}details[open]{min-width:380px}summary{cursor:pointer;color:#085e6b}strong{display:block}input,select{font:inherit;padding:5px 10px;border:1px solid #b5caca;border-radius:7px;margin:9px 0}
@media print{@page{size:A3 landscape;margin:9mm}.box{overflow:visible;max-height:none}table{font-size:10px}th,td{min-width:0!important;padding:5px}input,select,summary{display:none}tr{break-inside:avoid}th{position:static;color:#123943}header{color:#123943}}
</style><main><header><div>لوکال · ۲۴ آذر ۱۴۰۵ · A1 / A2 / A3</div><h1>زمان محاسبه و سلامت مسیر در ۶۶ سناریوی انتخاب مبدأ</h1>
<p>قبولی در تمام تکرارهای هر سناریو از ${fa(count('a'))} به ${fa(count('b'))} مورد رسید. در ${fa(pairs.filter(x=>x.sameAPI).length)} مورد از ${fa(pairs.length)} سناریوی دارای پاسخ قابل مقایسه، مسیر اصلی و گزینه‌های جایگزین یکسان بودند.</p></header>
<p>زمان‌ها بر حسب ثانیه‌اند. برای ردیف‌های ۲۹، ۳۲، ۴۴، ۴۶ و ۵۰ میانه و داخل پرانتز بیشینه آمده است. با بازکردن «پنج اجرا» زمان تک‌تک درخواست‌ها و لغوها را ببینید. پیش و پس از اصلاح هر کدام ۸۶ اجرا دارند.</p>
<p>زمان درخواست از ارسال تا پاسخ موفق مسیر در مرورگر است. لغوها در میانهٔ درخواست وارد نشده‌اند. انتظار کاربر شامل رویداد مشخص‌شده در جدول است و می‌تواند با درخواست هم‌پوشانی داشته باشد. در ۳۲ و ۴۴ پیش‌نمایش مسیر قبل از تصمیم شروع آماده می‌شود. در ۵۰ پاسخ نهایی تعویض محاسبه شده است.</p>
<p>خط آزمایشی از دادهٔ شبیه‌ساز می‌آید. خط تیره یعنی زمان درخواست موفق موجود نیست. برای پاسخ واقعی، هندسه، فاصله، طبقات، ترتیب قطعات، نقاط مراحل و ترتیب گزینه‌ها با SHA-256 مقایسه شده‌اند. تغییر خط نمایش می‌تواند نتیجهٔ بازگشت به مبدأ دستی پس از لغو باشد.</p>
<p>تنظیمات ادمین هر دو دوره یکسان بود. ردیف ۲۸ خاموش بودن GPS را فقط در مرورگر شبیه‌سازی می‌کند. در ۶۰ تا ۶۲ پاسخ عمداً تا حدود ۶٫۵ ثانیه نگه داشته شد. آزمون مربوط به انتخاب مبدأ است و حرکت واقعی یا مسیرهای همهٔ طبقات را پوشش نمی‌دهد.</p>
<p>خط مبنای این جدول مجدداً اندازه‌گیری شد. اجرای پیش از اصلاح پس از ردیف ۶۰ در نشست دیگری از ردیف ۶۱ ادامه یافت. مقدار تاریخی ۲۲٫۹۳۲ ثانیه در میانه‌ها وارد نشده است. بار محلی سیستم در دو دوره ثابت نبود. زمان دکمهٔ GPS و پیش‌نمایش را با زمان درخواست جمع نکنید.</p>
<details ${recheck.rows.length?'':'hidden'}><summary>پنج بازآزمایی تکمیلی ردیف ۶۲ بعد از اصلاح</summary>
<p>در تلاش اولیه برای تکرار پیاپی یک شماره، مرورگر وضعیت نمونهٔ قبلی را نگه می‌داشت. آن دسته برای مقایسه معتبر نبود. در پنج اجرای زیر قاب شبیه‌ساز بین تکرارها از نو بارگذاری شد. در آزمون اصلی هیچ دو ردیف پیاپی شمارهٔ یکسان نداشتند.</p>شماره · رفتار · انتظار · درخواست‌ها · اثرانگشت
${recheck.rows.map((x,i)=>'<div>'+esc(detail(measure(x),i))+' · '+(x.passed?'قبول':'ناموفق')+'</div>').join('')}</details>
<input placeholder="جست‌وجوی عنوان یا ریسک" aria-label="جست‌وجو"><select aria-label="فیلتر"><option value="all">همهٔ سناریوها</option><option value="heavy">پنج تکرار</option><option value="api">پاسخ واقعی مسیر</option><option value="bad">دارای خطا پس از اصلاح</option></select>
<div class="box"><table><thead><tr>${headers.map(h=>'<th>'+h+'</th>').join('')}</tr></thead><tbody>${table}</tbody></table></div></main>
<script>const input=document.querySelector('input'),s=document.querySelector('select');input.oninput=s.onchange=()=>{for(const r of document.querySelectorAll('tbody tr'))r.hidden=!r.textContent.includes(input.value)||!(s.value==='all'||(s.value==='bad'?r.classList.contains('bad'):r.dataset[s.value]==='1'))}</script></html>`);
console.log(count('a'),count('b'),pairs.length,pairs.filter(x=>x.sameAPI).length);
for(const r of rows.filter(x=>x.a.api.length||x.b.api.length||!pass(x)||x.snapshots>1)) console.log(r.id,r.a.successful,r.b.successful,r.a.api,r.b.api,r.change?.toFixed(1),r.sameAPI,r.snapshots);
