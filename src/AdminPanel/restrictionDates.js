import jalaali from 'jalaali-js';
import { currentTehranJalali, jalaliMonthLength, jalaliToGregorianDay } from '../utils/signedUserDates.js';

// Use the shrine's civil time even when the administrator is in a different zone.
const tehran = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const parts = value => Object.fromEntries(tehran.formatToParts(value).map(p => [p.type, p.value]));
const isoDay = date => date.toISOString().slice(0, 10);

export function convertIsoToJalaliDateTime(value) {
  const instant = new Date(value);
  if (!value || !Number.isFinite(instant.getTime())) return { date: null, time: '' };
  const t = parts(instant);
  const date = currentTehranJalali(instant);
  return { date, time: t.hour + ':' + t.minute };
}

export function buildIsoFromJalaliDateTime(date, time, original) {
  if (!date || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !jalaali.isValidJalaaliDate(date.year, date.month, date.day)) return '';
  // The form only displays minutes. Preserve an untouched timestamp down to milliseconds.
  if (original) {
    const prior = convertIsoToJalaliDateTime(original);
    if (prior.time === time && ['year', 'month', 'day'].every(k => prior.date[k] === date[k])) {
      return new Date(original).toISOString();
    }
  }
  const { gy, gm, gd } = jalaali.toGregorian(date.year, date.month, date.day);
  const [hour, minute] = time.split(':').map(Number);
  const wall = Date.UTC(gy, gm - 1, gd, hour, minute);
  let instant = wall;
  for (let i = 0; i < 3; i++) {
    const t = parts(instant);
    const delta = wall - Date.UTC(+t.year, +t.month - 1, +t.day, +t.hour, +t.minute);
    if (!delta) return new Date(instant).toISOString();
    instant += delta;
  }
  return ''; // Non-existent wall time during a historical DST change.
}

export function getCurrentWeekBounds(now = new Date()) {
  const t = parts(now);
  const day = new Date(Date.UTC(+t.year, +t.month - 1, +t.day));
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 1) % 7);
  const first = isoDay(day);
  day.setUTCDate(day.getUTCDate() + 6);
  return [first, isoDay(day)];
}

export function getCurrentJalaliMonthBounds(now = new Date()) {
  const { year, month } = currentTehranJalali(now);
  return [1, jalaliMonthLength(year, month)].map(day => jalaliToGregorianDay({ year, month, day }));
}

export function presetScope(label, now) {
  switch (label?.trim()) {
    case 'کل روز': case 'همه روزه': case 'کل روزها': case 'همه روزها': case 'ALL_DAYS':
      return ['ALL_DAYS'];
    case 'این ماه': case 'تمام این ماه':
      return getCurrentJalaliMonthBounds(now);
    case 'این هفته': case 'کل این هفته':
      return getCurrentWeekBounds(now);
    default: return null;
  }
}

export function tempAreaTimes(validFrom, validTo) {
  const start = convertIsoToJalaliDateTime(validFrom);
  const end = convertIsoToJalaliDateTime(validTo);
  const first = jalaliToGregorianDay(start.date);
  const last = jalaliToGregorianDay(end.date);
  if (!first || !last || Date.parse(validFrom) >= Date.parse(validTo)) {
    throw new Error('زمان پایان محدوده باید بعد از شروع باشد.');
  }

  // Send explicit Tehran calendar days. The API's inferred first and last rows
  // otherwise overlap for a single day, and may use a different time zone.
  const rows = [];
  for (let d = new Date(first); isoDay(d) <= last; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = isoDay(d);
    const allHours = day !== first && day !== last;
    const from = day === first ? start.time : '00:00';
    const to = day === last ? end.time : '23:59';
    if (day === last && day !== first && to === '00:00') break;
    rows.push({
      date_scope: [day], all_hours: allHours, gender: ['both'],
      time_ranges: [{ start: allHours ? null : from, end: allHours ? null : to }],
      attrs: { mode: 'derived_from_valid_from_to' }
    });
  }
  return rows;
}
