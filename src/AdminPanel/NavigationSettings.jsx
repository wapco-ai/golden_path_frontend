import './NavigationSettings.css';
import React, { useEffect, useState } from 'react';
import {
  POLICY_FIELDS, WALK_SPEED_FIELD, validWalkSpeed, validNavigationPolicy,
  navigationInputStep, navigationPolicyIssue
} from '../services/navigationPolicy.js';
import { OPTION_RULES, hasOptions, optionIssue, settingsPayload } from '../services/navigationOptions.js';
import appConfig from '../config/appConfig.js';

export default function NavigationSettings({ adminFetch, onClose }) {
  const [settings, setSettings] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const url = `${appConfig.apiBaseUrl}/api/v1/admin/navigation-settings`;
  useEffect(() => {
    let active = true;
    adminFetch(url).then(async response => {
      if (!response.ok) throw new Error();
      const value = await response.json();
      if (!validSettings(value, { allowLegacyReroute: true })) throw new Error();
      if (active) setSettings(value);
    }).catch(() => { if (active) setMessage('دریافت تنظیمات ممکن نشد یا دسترسی ندارید.'); });
    return () => { active = false; };
  }, [adminFetch, url]);
  const save = async event => {
    event.preventDefault();
    if (busy || !validSettings(settings)) return;
    setBusy(true); setMessage('');
    try {
      const response = await adminFetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settingsPayload(settings)) });
      if (!response.ok) {
        setMessage(response.status === 409 ? 'تنظیمات توسط فرد دیگری تغییر کرده است؛ پنجره را ببندید و دوباره باز کنید.' : 'ذخیره انجام نشد؛ دسترسی و مقادیر را بررسی کنید.');
        return;
      }
      const result = await response.json().catch(() => null);
      if (!validSettings(result) || (hasOptions(settings) && !hasOptions(result))) {
        setMessage('پاسخ ذخیره کامل نیست. پیش از تلاش دوباره، تنظیمات را بازخوانی کنید.');
        return;
      }
      setSettings(result);
      setMessage('ذخیره شد. تنظیمات در بارگذاری بعدی برنامه اعمال می‌شود.');
    } catch { setMessage('ارتباط برقرار نشد؛ تغییرات ذخیره نشده است.'); }
    finally { setBusy(false); }
  };
  const [tab, setTab] = useState(0);
  const [info, setInfo] = useState(null);
  const selectTab = index => { setTab(index); setInfo(null); };
  const change = (key, value) => {
    setMessage('');
    setSettings(current => {
      if (key === 'walk_speed_mps') return { ...current, walk_speed_mps: value };
      const section = OPTION_RULES[key] ? 'options' : 'policy';
      return { ...current, [section]: { ...current[section], [key]: value } };
    });
  };
  const extended = hasOptions(settings);
  const groups = extended ? allGroups : basicGroups;
  const invalid = settings && (navigationPolicyIssue(settings.policy) || (extended && optionIssue(settings.options)));
  return <form onSubmit={save} className="navigation-settings-form"
    onInvalidCapture={event => {
      const field = event.target;
      const index = groups.findIndex(([, keys]) => keys.includes(field.name));
      if (index >= 0 && index !== tab) {
        event.preventDefault();
        selectTab(index);
        requestAnimationFrame(() => field.reportValidity());
      }
    }}>
    {settings && <div className="ns-tabs" data-extended={extended}>
      {groups.map(([title], index) => <button key={title} type="button" aria-pressed={tab === index}
        onClick={() => selectTab(index)}>{title}</button>)}
    </div>}
    <div className="ns-scroll" key={settings ? 'ready' : 'loading'}>
      {settings && groups.map(([title, keys], index) =>
        <section key={title} hidden={index !== tab} aria-label={title}>
          {index === 2 && <p>در محیط دارای اختلال، GPS خاموش بماند.</p>}
          <div className="ns-grid" style={{ '--columns': keys.length > 6 ? 3 : 2 }}>
            {keys.map(key => {
              if (key === 'marker_snap_m' && !Object.hasOwn(settings.policy, key)) return null;
              if (key === 'guidance_local_north_offset_deg' && !Object.hasOwn(settings.options, key)) return null;
              const [, min, max, label] = fields[key];
              const id = 'ns-' + key;
              const gps = key === 'gps_enabled';
              const value = key === 'walk_speed_mps' ? settings[key] : OPTION_RULES[key] ? settings.options[key] : settings.policy[key];
              return <div key={key} className="ns-field">
                <div className="ns-label">
                  <label htmlFor={id}>{label}</label>
                  <button type="button" aria-label={'راهنمای ' + label} aria-expanded={info === key}
                    onClick={() => setInfo(info === key ? null : key)}>ⓘ</button>
                </div>
                {gps ? <input id={id} type="checkbox" checked={value} disabled={busy}
                  onChange={e => change(key, e.target.checked)} /> :
                  <input id={id} name={key} type="number" min={min} max={max} required disabled={busy}
                    step={key === 'guidance_local_north_offset_deg' ? 0.01 : navigationInputStep(key, value)}
                    value={value} onChange={e => change(key, e.target.value === '' ? '' : Number(e.target.value))} />}
              </div>;
            })}
          </div>
        </section>)}
      {invalid && <p role="alert">{validationMessage(invalid)}</p>}
      {message && <p role="status">{message}</p>}
    </div>
    {info && <aside className="ns-help" aria-live="polite">
      <strong>{fields[info][3]}</strong>
      <p>{help[info]}</p>
      {info === 'guidance_image_kb' && settings.capabilities?.guidance?.max_kb > 0 &&
        <p>سقف فنی سرور {settings.capabilities.guidance.max_kb} کیبی‌بایت است. سقف کوچک‌تر اعمال می‌شود.</p>}
      {info === 'gps_enabled' ? 'پیش‌فرض برنامه خاموش است.' :
        <span>بازه مجاز از {fields[info][1]} تا {fields[info][2]}
          {fields[info][0] != null && <> · پیش‌فرض برنامه {fields[info][0]}</>}</span>}
    </aside>}
    <div className="settings-actions">
      {settings && <button className="btn-primary" type="submit" disabled={busy || Boolean(invalid)}>{busy ? 'در حال ذخیره…' : 'ذخیره'}</button>}
      <button className="btn-primary" type="button" onClick={onClose}>بستن</button>
    </div>
  </form>;
}

const optionLabels = {
  max_alternatives: 'تعداد مسیرهای جایگزین',
  reroute_samples: 'نمونه‌های تأیید خروج',
  reroute_dwell_ms: 'مکث خروج (میلی‌ثانیه)',
  reroute_cooldown_ms: 'فاصلهٔ درخواست مجدد (میلی‌ثانیه)',
  gps_recovery_samples: 'نمونه‌های بازیابی GPS',
  heading_recovery_samples: 'نمونه‌های تأیید جهت',
  heading_stability_deg: 'تغییر مجاز جهت (درجه)',
  calibration_max_accuracy_m: 'حد خطای کالیبراسیون (متر)',
  calibration_max_turn_deg: 'چرخش مجاز (درجه)',
  calibration_min_steps: 'حداقل قدم برای کالیبراسیون',
  calibration_min_distance_m: 'حداقل مسافت (متر)',
  calibration_min_duration_ms: 'حداقل زمان (میلی‌ثانیه)',
  calibration_error_ratio: 'نسبت خطای دو موقعیت',
  calibration_stride_tolerance: 'تلورانس دو طول قدم',
  calibrated_drift_per_meter: 'رشد خطا پس از کالیبراسیون',
  map_label_radius_m: 'شعاع نام نزدیک (متر)',
  guidance_local_north_offset_deg: 'چرخش شمال محلی تصاویر راهنما (درجه)',
  guidance_default_radius_m: 'پوشش اولیهٔ نقطه (متر)',
  guidance_max_images: 'سقف تعداد تصویر هر نقطه',
  guidance_image_kb: 'حجم هر تصویر (کیبی‌بایت)',
};
const fields = {
  ...Object.fromEntries(Object.entries(OPTION_RULES).map(([field, rule]) =>
    [field, [rule.default, rule.min, rule.max, optionLabels[field]]])),
  ...POLICY_FIELDS,
  arrival_samples: [ ...POLICY_FIELDS.arrival_samples.slice(0, 3), 'تعداد نمونه معتبر GPS برای تأیید رسیدن' ],
  gps_enabled: [false, null, null, 'استفاده از GPS'],
  walk_speed_mps: WALK_SPEED_FIELD,
};
const basicGroups = [
  ['موقعیت و حرکت', ['walk_speed_mps', 'warning_uncertainty_m', 'qr_accuracy_m', 'manual_accuracy_m',
    'step_length_m', 'drift_per_meter', 'heading_max_age_ms', 'measurement_max_age_ms']],
  ['مسیر و رسیدن', ['snap_distance_m', 'route_window_m', 'marker_snap_m', 'heading_tolerance_deg', 'arrival_radius_m',
    'arrival_samples', 'arrival_dwell_ms']],
  ['GPS و مسیریابی مجدد', ['gps_enabled', 'gps_max_accuracy_m', 'gps_progress_accuracy_m',
    'gps_arrival_accuracy_m', 'reroute_gps_accuracy_m', 'reroute_distance_m']],
];
const allGroups = [
  ...basicGroups,
  ['پیشنهاد و انحراف', ['max_alternatives', 'reroute_samples', 'reroute_dwell_ms', 'reroute_cooldown_ms',
    'gps_recovery_samples', 'heading_recovery_samples', 'heading_stability_deg']],
  ['کالیبراسیون قدم', ['calibration_max_accuracy_m', 'calibration_max_turn_deg', 'calibration_min_steps',
    'calibration_min_distance_m', 'calibration_min_duration_ms', 'calibration_error_ratio',
    'calibration_stride_tolerance', 'calibrated_drift_per_meter']],
  ['نقشه و تصویر', ['map_label_radius_m', 'guidance_local_north_offset_deg', 'guidance_default_radius_m', 'guidance_max_images', 'guidance_image_kb']]
];
function validSettings(value, options) {
  return validNavigationPolicy(value?.policy, options) && validWalkSpeed(value.walk_speed_mps)
    && Number.isInteger(value.version) && (!hasOptions(value) || !optionIssue(value.options));
}

function validationMessage({ field, reason }) {
  if (field === 'guidance_local_north_offset_deg' && reason === 'precision') return 'زاویهٔ چرخش حداکثر دو رقم اعشار دارد.';
  if (OPTION_RULES[field] && reason === 'integer') return `مقدار «${fields[field][3]}» باید عدد صحیح باشد.`;
  if (reason === 'precision') return 'شعاع پوشش حداکثر دو رقم اعشار دارد.';
  if (reason === 'range') {
    const [group] = allGroups.find(([, keys]) => keys.includes(field));
    const [, min, max, label] = fields[field];
    return `در بخش «${group}»، مقدار «${label}» باید بین ${min} و ${max} باشد.`;
  }
  return {
    gps_enabled: 'وضعیت استفاده از GPS معتبر نیست.',
    arrival_samples: 'تعداد نمونه‌های معتبر GPS باید عدد صحیح باشد.',
    arrival_radius_m: 'شعاع رسیدن باید کمتر از حد هشدار خطای تجمعی باشد.',
    snap_distance_m: 'حد فاصله از مسیر نباید بیشتر از حد هشدار خطای تجمعی باشد.',
    gps_arrival_accuracy_m: 'حد خطای رسیدن GPS نباید بیشتر از حد خطای پیشروی باشد.',
    gps_progress_accuracy_m: 'حد خطای پیشروی GPS نباید بیشتر از حد خطای دریافت باشد.',
    reroute_gps_accuracy_m: 'حد خطای GPS برای مسیریابی مجدد نباید بیشتر از حد خطای دریافت باشد.'
  }[field];
}

const help = {
  max_alternatives: 'در انتخاب اولیه، عدد ۲ یعنی یک مسیر اصلی و حداکثر دو جایگزین. صفر یعنی فقط مسیر اصلی. هنگام اصلاح خودکار مسیر پیاده فقط مسیر اصلی درخواست می‌شود.',
  reroute_samples: 'حداقل تعداد موقعیت‌های معتبر و متوالی برای تأیید خروج پیاده است. اگر دو نمونه در مرز مسیر مبهم باشند، برنامه برای تأیید منتظر نمونهٔ بیشتر می‌ماند.',
  reroute_dwell_ms: 'حداقل فاصلهٔ زمانی بین اولین و آخرین نمونهٔ معتبر خروج است. تعداد نمونه‌ها هم باید کامل شود.',
  reroute_cooldown_ms: 'این زمان از محاسبهٔ تکراری برای همان انحراف جلوگیری می‌کند. بازگشت تأییدشده به مسیر یا انحرافی در موقعیت دورتر مستقل است.',
  gps_recovery_samples: 'پس از ضعیف شدن GPS، این تعداد نمونهٔ سازگار برای بازگشت از تخمین قدمی به موقعیت GPS لازم است.',
  heading_recovery_samples: 'پیش از پیشروی قدمی، جهت حرکت در این تعداد قدم متوالی باید پایدار باشد.',
  heading_stability_deg: 'حد اختلاف جهت بین دو قدم متوالی است. زاویهٔ حرکت نسبت به خود مسیر جداگانه بررسی می‌شود.',
  calibration_max_accuracy_m: 'برای تنظیم خودکار طول قدم، حداکثر خطای قابل قبول هر موقعیت GPS را مشخص می‌کند.',
  calibration_max_turn_deg: 'تغییر جهت بیشتر از این زاویه، اندازه‌گیری طول قدم در حرکت مستقیم را از نو آغاز می‌کند.',
  calibration_min_steps: 'حداقل تعداد قدم مستقیم برای هر نمونهٔ محاسبهٔ طول قدم است.',
  calibration_min_distance_m: 'نمونهٔ محاسبهٔ طول قدم فقط پس از پیمودن این مسافت و تکمیل تعداد قدم و زمان پذیرفته می‌شود.',
  calibration_min_duration_ms: 'حداقل زمان پیمایش برای معتبر بودن هر نمونهٔ طول قدم است.',
  calibration_error_ratio: 'مجموع خطای دو موقعیت GPS نباید از این نسبت مسافت پیموده‌شده بیشتر شود. ۰٫۱۵ معادل ۱۵ درصد است.',
  calibration_stride_tolerance: 'برای تأیید کالیبراسیون، اختلاف دو برآورد پیاپی طول قدم باید در این نسبت باشد.',
  calibrated_drift_per_meter: 'پس از کالیبراسیون در حالت GPS، به ازای هر متر حرکت تخمینی این مقدار به خطای موقعیت اضافه می‌شود.',
  map_label_radius_m: 'فقط برای انتخاب نام یا شناسهٔ نزدیک به نقطهٔ روی نقشه استفاده می‌شود و مختصات انتخابی جابه‌جا نمی‌شود.',
  guidance_local_north_offset_deg: 'زاویهٔ شمال محلی عکس‌ها نسبت به شمال جغرافیایی است. مقدار مثبت ساعت‌گرد و مقدار منفی پادساعت‌گرد است. پس از ذخیره، زاویه در درخواست بعدی انتخاب تصویر اعمال می‌شود. موقعیت نقاط و جهت ثبت‌شدهٔ عکس‌ها ثابت می‌ماند.',
  guidance_default_radius_m: 'مقدار اولیه برای نقطهٔ راهنمای جدید است. مقدار نقاط موجود حفظ می‌شود. در راهنمای هم‌صحن، محدوده و جهت تصویر ملاک انتخاب هستند.',
  guidance_max_images: 'تعداد عکس‌های موجود و تازه با هم سنجیده می‌شود. کاهش سقف عکس‌های ذخیره‌شده را حذف نمی‌کند.',
  guidance_image_kb: 'برای هر تصویر JPEG، PNG یا WebP است. هر ۱۰۲۴ کیبی‌بایت معادل یک مِبی‌بایت است. سقف اجرایی سرور هم رعایت می‌شود.',
  walk_speed_mps: 'مبنای محاسبهٔ زمان پیاده‌روی است. اگر سرور زمان مسیر را نفرستد، برنامه زمان را از روی مسافت و این سرعت برآورد می‌کند. طول قدم تغییری نمی‌کند.',
  warning_uncertainty_m: 'در اعتبارسنجی، این حد باید از شعاع رسیدن بیشتر و از حد فاصله از مسیر کمتر نباشد. هشدار فاصله از مسیر به گزینهٔ «حد فاصله از مسیر» وابسته است.',
  qr_accuracy_m: 'خطای موقعیت QR در شروع و ادامهٔ سفر است. مقدار بزرگ‌تر، تشخیص شاخهٔ درست در مسیرهای نزدیک به هم را سخت‌گیرانه‌تر می‌کند.',
  manual_accuracy_m: 'برای مبدأ انتخاب‌شده روی نقشه، خطای اولیه را مشخص می‌کند. مقدار کمتر یعنی اعتماد بیشتر به محل انتخابی زائر.',
  step_length_m: 'پیش از کالیبراسیون، مسافت تخمینی از تعداد قدم و این طول به دست می‌آید. با GPS روشن، طول قدم کالیبره‌شده در اولویت است.',
  drift_per_meter: 'ضریب رشد خطای موقعیت هنگام تخمین حرکت در حالت GPS است. در حالت تخمینی با GPS خاموش، این ضریب در محاسبهٔ خطای قدم‌ها اعمال نمی‌شود.',
  heading_max_age_ms: 'برای بررسی جهت حرکت، داده قدیمی‌تر از این زمان معتبر نیست. افزایش زمان ممکن است جهت قبلی را پس از چرخش هم معتبر نگه دارد.',
  measurement_max_age_ms: 'حداکثر عمر نمونهٔ موقعیت و قدم است. برای پیشروی پیاده با GPS، عمر نمونه علاوه بر این حد، حداکثر ۶ ثانیه است.',
  snap_distance_m: 'برای تشخیص فاصله زائر از مسیر استفاده می‌شود. حد بزرگ‌تر فاصله بیشتری را می‌پذیرد. از حد هشدار خطای تجمعی بیشتر نباشد.',
  marker_snap_m: 'حد انطباق اولیهٔ مارکر با مسیر پیاده است. بالاتر از ۵ متر به حرکت هم‌جهت در بخش مستقیم و دور از درها نیاز دارد. در صحن، نوسان GPS در محدودهٔ خطا می‌تواند انطباق قبلی را حفظ کند. این گزینه بر رسیدن و مسیریابی مجدد اثری ندارد.',
  route_window_m: 'هنگام تطبیق موقعیت با مسیر، محدوده جست‌وجو در امتداد مسیر را تنظیم می‌کند. افزایش آن امکان تغییر بیشتر در پیشروی را می‌دهد.',
  heading_tolerance_deg: 'در بررسی هم‌جهتی حرکت با مسیر، مقدار کمتر فقط جهت‌های نزدیک‌تر به مسیر را می‌پذیرد.',
  arrival_radius_m: 'در بررسی رسیدن با قدم، GPS و QR مقصد کاربرد دارد. افزایش آن بررسی رسیدن را از فاصله دورتری ممکن می‌کند. باید از حد هشدار خطای تجمعی کمتر باشد.',
  arrival_samples: 'در ناوبری پیاده با GPS، این تعداد نمونهٔ معتبر موقعیت در محدودهٔ مقصد و حداقل زمان تأیید لازم است. شمارنده با دریافت موقعیت معتبر افزایش می‌یابد.',
  arrival_dwell_ms: 'حداقل زمان بین نخستین و آخرین نمونه معتبر برای تأیید رسیدن است. افزایش زمان، تأیید فوری را کمتر می‌کند و تعداد نمونه هم همچنان مهم است.',
  gps_enabled: 'استفادهٔ پیوسته از GPS هنگام ناوبری را کنترل می‌کند. در محیط دارای اختلال خاموش بماند. انتخاب دستی موقعیت از روی نقشه و تعداد مسیرهای جایگزین مستقل از این گزینه‌اند.',
  gps_max_accuracy_m: 'سقف خطای GPS در دریافت موقعیت و انتخاب مبدأ یا مقصد است. از حد پیشروی و مسیریابی مجدد کمتر نباشد. پیام اضطراری محدودیت جداگانه دارد.',
  gps_progress_accuracy_m: 'در به‌روزرسانی پیشروی با GPS، مقدار کمتر دقت بیشتری می‌طلبد. بین حد خطای رسیدن و حد خطای دریافت باشد.',
  gps_arrival_accuracy_m: 'برای تأیید رسیدن با GPS، خطای گزارش‌شده باید در این حد باشد. مقدار کمتر سخت‌گیرانه‌تر است و نباید از حد پیشروی بیشتر باشد.',
  reroute_gps_accuracy_m: 'حداکثر خطای نمونهٔ GPS برای تأیید خروج از مسیر است. از حد خطای دریافت بیشتر نباشد. می‌تواند با حد خطای پیشروی متفاوت باشد.',
  reroute_distance_m: 'تا این فاصلهٔ جانبی، حرکت معتبر در امتداد مسیر می‌تواند راهنمایی را جلو ببرد. پس از عبور از این حد و تأیید انحراف، مسیریابی مجدد آغاز می‌شود.',
};
