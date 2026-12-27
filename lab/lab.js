import { MAX_BYTES } from './tape.js';
import { downloadJson, installReplayPanel } from './replayPanel.js';
import { getLineDistanceMeters, haversineMeters } from '../src/utils/routeSegments.js';
import { bearingAtRouteM, projectPointOnRoute } from '../src/utils/rngNavigation.js';
import { start, advance, at, shift, synthetic, serverRoute, diagram } from './geometry.js';

if (!import.meta.env.DEV) throw Error('Development only');
const $ = id => document.getElementById(id);
const value = id => $(id).value;
const num = id => {
  const input = $(id);
  return Math.max(input.min || -Infinity, Math.min(input.max || Infinity, input.valueAsNumber || 0));
};
const put = (id, text) => { if ($(id).textContent !== String(text)) $(id).textContent = text; };
const format = n => n.toLocaleString('fa-IR', { maximumFractionDigits: 1 });
const coords = p => p[1].toFixed(7) + ', ' + p[0].toFixed(7);
const meters = n => format(n) + ' متر';
const child = () => $('preview')?.contentWindow;
const find = selector => child()?.document.querySelector(selector);
const status = message => put('status', message);
const startButton = '.start-routing-button';
const acceptButton = '.nav-decision[data-kind="start"] .nav-primary';
let line = synthetic(60, false).geo.geometry.coordinates;
let person = start, fixed = start, driftAt = 0, gps = null, lastSent = 0;
let movePerson = false, fit = false, playing = false, nextStep = 0, requests = 0;
let lastDecision, phase, journey, samples = [], log = [];
const draw = diagram($('diagram'), point => {
  if (movePerson) person = point;
  else lockGps(point);
  send();
});
function record(message) {
  const time = new Date();
  log.push({ time, message });
  const li = document.createElement('li');
  li.textContent = time.toLocaleTimeString('fa-IR') + ' · ' + message;
  $('events').prepend(li);
  if ($('events').children.length > 60) $('events').lastChild.remove();
}
function resetLog() {
  samples = [];
  log = [];
  $('events').replaceChildren();
}
$('clear').onclick = resetLog;
const recording = () => window.navigationLab?.recording;
const updateRecording = installReplayPanel(recording);
$('export').onclick = () => {
  const size=downloadJson({ journey, policy: child()?.policy?.(), samples, log, replay:recording(), livePdr:window.navigationLab?.livePdr }, 'navigation');
  if (size>MAX_BYTES) status('برای بازپخش از گزینه ذخیره ضبط استفاده کنید.');
};

function sample() {
  const mode = value('mode');
  const timestamp = Date.now() - (mode === 'stale' ? 60000 : 0);
  if (['lost','denied'].includes(mode)) return { code: mode === 'lost' ? 2 : 1, timestamp };
  const base = mode === 'fixed' ? fixed : mode === 'drift' ? at(line, driftAt) : person;
  const r = Math.sqrt(Math.random()) * num('jitter'), a = Math.random() * Math.PI * 2;
  const [lng,lat] = shift(base, num('east') + r * Math.cos(a), num('north') + r * Math.sin(a));
  return { lat, lng, accuracy: num('accuracy'), timestamp };
}
function send() {
  lastSent = performance.now();
  const reading = sample();
  gps = reading.code ? null : [reading.lng, reading.lat];
  child()?.injectGps?.(reading);
  samples.push({ time: Date.now(), mode: value('mode'), reading, person });
  if (samples.length > 20000) samples.splice(0, 1000);
  put('quality', gps ? meters(reading.accuracy) : 'بدون داده');
  put('gap', gps ? meters(haversineMeters(person, gps)) : '—');
  put('fixText', gps ? coords(gps) : '—');
  if (gps && !editingFix) {
    $('gpsLat').value = reading.lat.toFixed(7);
    $('gpsLng').value = reading.lng.toFixed(7);
  }
  redraw();
}
let editingFix = false;
for (const id of ['gpsLat', 'gpsLng']) $(id).oninput = () => { editingFix = true; };
function readPoint(lat, lng) {
  const x = $(lng).valueAsNumber, y = $(lat).valueAsNumber;
  if (!(Math.abs(x) <= 180 && Math.abs(y) <= 90)) throw Error('مختصات نامعتبر است.');
  return [x, y];
}
function lockGps(point) {
  fixed = point;
  editingFix = false;
  $('mode').value = 'fixed';
  $('east').value = $('north').value = $('jitter').value = 0;
}
$('setFix').onclick = () => {
  try {
    lockGps(readPoint('gpsLat', 'gpsLng'));
    send();
    record('تثبیت GPS در مختصات واردشده');
  } catch (e) { status(e.message); }
};
$('send').onclick = send;
$('precision').oninput = () => { $('accuracy').value = value('precision'); send(); };
for (const id of ['east','north','accuracy','jitter']) {
  $(id).oninput = () => {
    if (!Number.isFinite($(id).valueAsNumber)) return;
    $('precision').value = num('accuracy');
    send();
  };
}
function changeMode() {
  fixed = person;
  driftAt = projectPointOnRoute(person, line)?.alongDistanceM ?? 0;
  record('GPS · ' + $('mode').selectedOptions[0].textContent);
  send();
}
$('mode').onchange = changeMode;
for (const button of document.querySelectorAll('[data-offset],[data-preset]')) {
  button.onclick = () => {
    const { offset, preset } = button.dataset;
    editingFix = false;
    $('east').value = offset || 0;
    $('north').value = $('jitter').value = 0;
    $('mode').value = offset ? 'fixed' : preset === 'reset' ? 'follow' : preset;
    if (offset || preset === 'reset') $('accuracy').value = $('precision').value = 3;
    if (preset === 'drift') play(false);
    changeMode();
    if (offset) record('جابجایی به شرق · ' + meters(+offset));
  };
}
function redraw() {
  put('userText', coords(person));
  draw(line, person, gps, num('accuracy'), fit);
}
$('moveUser').onclick = () => {
  movePerson = !movePerson;
  $('moveUser').setAttribute('aria-pressed', movePerson);
  put('moveUser', movePerson ? 'بازگشت به کنترل GPS' : 'کلیک برای جابه‌جایی فرد');
};
$('fit').onclick = () => { fit = true; redraw(); };
$('focus').onclick = () => { fit = false; redraw(); };

function play(on) {
  playing = on;
  nextStep = performance.now();
  put('walkStatus', on ? 'در حال حرکت' : 'توقف');
  put('play', on ? 'توقف حرکت' : 'حرکت خودکار');
}
function step(angle) {
  const dir = value('direction'), stride = num('stride');
  if (angle === undefined && dir === 'free') angle = num('angle');
  const radians = angle * Math.PI / 180;
  const point = angle === undefined ? advance(line, person, stride, dir === 'path' ? 1 : -1)
    : shift(person, stride * Math.sin(radians), stride * Math.cos(radians));
  if (haversineMeters(person, point) < .001) {
    play(false);
    return;
  }
  const heading = ((angle ?? bearingAtRouteM([person, point], 0)) + num('bias') + 360) % 360;
  person = point;
  const sensor = value('sensor');
  const compass = ['noHeading', 'none'].includes(sensor) ? null : heading;
  const motion = ['both', 'noHeading'].includes(sensor);
  child()?.injectStep?.(compass, motion);
  samples.push({ time: Date.now(), person, compass, motion });
  redraw();
}
$('play').onclick = () => play(!playing);
$('step').onclick = () => step();
for (const button of document.querySelectorAll('[data-angle]')) button.onclick = () => step(+button.dataset.angle);
window.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea')) return;
  const angle = { ArrowUp: 0, ArrowRight: 90, ArrowDown: 180, ArrowLeft: 270 }[e.key];
  if (angle !== undefined) { e.preventDefault(); step(angle); }
});
$('begin').onclick = () => find(startButton)?.click();
$('accept').onclick = () => find(acceptButton)?.click();

function setLine(geo, moveToStart) {
  if (geo?.geometry?.type !== 'LineString') {
    play(false);
    status('حرکت روی خط برای مسیر تک‌طبقه در دسترس است.');
    return;
  }
  const drift = !moveToStart && value('mode') === 'drift' ? at(line, driftAt) : null;
  line = geo.geometry.coordinates;
  driftAt = drift ? projectPointOnRoute(drift, line)?.alongDistanceM ?? 0 : 0;
  put('total', meters(getLineDistanceMeters(line)));
  if (moveToStart) {
    play(false);
    person = fixed = line[0];
    send();
  } else redraw();
}
const sources = { dr: 'قدم', gps: 'GPS', waiting: 'انتظار', heading: 'جهت نامعتبر' };
function decision(d) {
  samples.push({ time: Date.now(), decision: d });
  const summary = [d.source, d.decision, d.position, d.step, d.arrived].join('/');
  if (summary === lastDecision) return;
  lastDecision = summary;
  put('tracking', sources[d.source] ?? d.source);
  record([sources[d.source] ?? d.source, d.decision, d.position, meters(d.along ?? 0)].filter(Boolean).join(' · '));
}

async function load() {
  if ($('load').disabled) return;
  play(false);
  $('load').disabled = true;
  $('begin').disabled = $('accept').disabled = $('indoor').disabled = true;
  status('در حال بارگذاری…');
  const route = value('route'), source = value('source');
  try {
    let seed = null;
    if (route !== 'app') {
      const result = route === 'server' ? await serverRoute(readPoint('aLat','aLng'), readPoint('bLat','bLng'))
        : synthetic(num('length'), route === 'bend');
      const points = result.geo.geometry.coordinates;
      const origin = { name: 'مبدأ', coordinates: [...points[0]].reverse(), floor: 0 };
      if (source !== 'manual') origin.source = source;
      if (source === 'gps') Object.assign(origin, { accuracy: num('accuracy'), timestamp: Date.now() });
      seed = { origin, destination: { name: 'مقصد', coordinates: [...points.at(-1)].reverse(), floor: 0 },
        routeGeo: result.geo, routeSteps: result.steps, alternativeRoutes: [], transportMode: 'walk', gender: 'both' };
    }
    $('screen').replaceChildren();
    resetLog();
    editingFix = false;
    phase = lastDecision = null;
    requests = 0;
    put('requests', '۰');
    put('tracking', '—');
    put('policy', 'دریافت تنظیمات…');
    setLine(seed?.routeGeo ?? synthetic(60, false).geo, true);
    if (!seed) put('total', '—');
    journey = { route, source, seed };
    window.navigationLab = {
      seed, sample, decision, failed: status, person: () => person,
      routeRequested() { put('requests', format(++requests)); record('درخواست مسیر از سرور'); },
      routeChanged(geo, continuing) {
        setLine(geo, !continuing);
        record('مسیر برنامه به‌روز شد');
      }
    };
    const frame = document.createElement('iframe');
    frame.id = 'preview';
    frame.title = 'برنامه با ورودی شبیه‌سازی‌شده';
    frame.src = '/lab/preview.html?step-test=1#/' + (seed ? 'rng' : 'mpr');
    $('screen').append(frame);
    record('بارگذاری · ' + $('route').selectedOptions[0].textContent);
    status(seed ? 'مسیریابی را شروع کنید و در صورت درخواست، مبدأ را تأیید کنید. سپس حرکت را بزنید.'
      : 'در پیش‌نمایش، مبدأ و مقصد را انتخاب کنید. مسیر نمونه تا انتخاب مسیر واقعی فقط در نمودار است.');
  } catch (e) {
    status(e.message);
  } finally {
    $('load').disabled = $('indoor').disabled = false;
  }
}
$('load').onclick = $('restart').onclick = load;
$('indoor').onclick = () => {
  const settings = { route: 'straight', source: 'manual', length: 60, direction: 'path', speed: 1.5,
    stride: .7, bias: 7, sensor: 'both', mode: 'fixed', east: 5000, north: 0, jitter: 0,
    interval: 1, accuracy: 3, precision: 3 };
  for (const [id, setting] of Object.entries(settings)) $(id).value = setting;
  $('route').onchange();
  fit = false;
  load();
};
$('route').onchange = () => {
  $('custom').hidden = value('route') !== 'server';
  $('lengthGroup').hidden = ['server','app'].includes(value('route'));
  $('originGroup').hidden = value('route') === 'app';
  status('برای اعمال انتخاب، بارگذاری سفر را بزنید.');
};
const modes = { live: 'مسیریابی', preview: 'پیش‌نمایش', paused: 'توقف موقت', arrived: 'رسیده' };
const prompts = { start: 'تأیید مبدأ', arrival: 'تأیید رسیدن' };
function monitor() {
  updateRecording();
  const page = find('.routing-page');
  const mode = page?.dataset.navigationMode;
  const dialog = find('.nav-decision')?.dataset.kind;
  const policy = child()?.policy?.();
  if (policy && (page || find('#root')?.childElementCount)) {
    put('policy', policy.gps_enabled ? 'GPS فعال' : 'GPS غیرفعال');
  }
  $('begin').disabled = $('load').disabled || !find(startButton) || Boolean(dialog);
  $('accept').disabled = $('load').disabled || !find(acceptButton);
  const label = prompts[dialog] ?? dialog ?? modes[mode] ?? mode ?? (find('#root')?.childElementCount ? 'انتخاب مسیر' : 'بارگذاری');
  if (phase !== label) {
    phase = label;
    put('phase', label);
    record(label);
  }
  if (dialog || mode === 'paused' || mode === 'arrived') play(false);
  for (const [id, key] of [['steps','steps'], ['along','progress']]) {
    put(id, find('[data-testid="step-diagnostic-' + key + '"]')?.textContent ?? '۰');
  }
}
let previous = performance.now();
setInterval(() => {
  const time = performance.now();
  const elapsed = Math.min(300, time - previous);
  previous = time;
  if (document.hidden || !child()) return;
  if (value('mode') === 'drift') driftAt = Math.min(getLineDistanceMeters(line), driftAt + num('speed') * elapsed / 1000);
  if (playing && time >= nextStep && find('.routing-page')?.dataset.navigationMode === 'live'
    && !find('.nav-decision')) {
    step();
    nextStep = time + num('stride') * 1000 / num('speed');
  }
  if (time - lastSent >= num('interval') * 1000) send();
}, 40);
setInterval(monitor, 160);
load();
