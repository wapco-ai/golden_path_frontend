import test from 'node:test';
import assert from 'node:assert/strict';
import {
  convertIsoToJalaliDateTime, buildIsoFromJalaliDateTime, presetScope, tempAreaTimes
} from '../src/AdminPanel/restrictionDates.js';
import { geometryUpdate } from '../src/AdminPanel/tempAreaRules.js';
import { collectUserRows, todayCommentStats } from '../src/AdminPanel/adminReports.js';
import { jalaliMonthStart, jalaliMonthLength } from '../src/utils/signedUserDates.js';

const day = { year: 1405, month: 9, day: 21 };
const at = (time, date = day) => buildIsoFromJalaliDateTime(date, time);

test('Tehran time survives repeated edits, including midnight, seconds and milliseconds', () => {
  assert.equal(at('10:00'), '2026-12-12T06:30:00.000Z');
  assert.equal(at('12:00'), '2026-12-12T08:30:00.000Z');
  assert.equal(at('00:00'), '2026-12-11T20:30:00.000Z');
  for (const original of [at('00:00'), at('23:59'), '2026-12-12T06:30:42.987Z', '2020-07-14T01:00:00.000Z']) {
    const { date, time } = convertIsoToJalaliDateTime(original);
    assert.equal(buildIsoFromJalaliDateTime(date, time, original), original);
    assert.equal(at(time, date), original.slice(0, 16) + ':00.000Z');
  }
  assert.equal(at('24:00'), '');
  assert.equal(at('10:30', {year: 1405, month: 12, day: 30}), '');
});

test('same-day and cross-midnight rules never cover unintended hours', () => {
  const single = tempAreaTimes(at('10:00'), at('12:00'));
  assert.equal(single.length, 1);
  assert.deepEqual(single[0].date_scope, ['2026-12-12']);
  assert.deepEqual(single[0].time_ranges, [{start:'10:00', end:'12:00'}]);
  assert.throws(() => tempAreaTimes(at('12:00'), at('10:00')));
  assert.throws(() => tempAreaTimes(at('10:00'), at('10:00')));
  const multi = tempAreaTimes(at('22:00'), at('01:00', {...day, day:23}));
  assert.deepEqual(multi.map(r => [r.date_scope[0],r.all_hours]), [
    ['2026-12-12',false],['2026-12-13',true],['2026-12-14',false]
  ]);
  assert.equal(multi[2].time_ranges[0].end,'01:00');
  assert.equal(tempAreaTimes(at('22:00'), at('00:00', {...day, day:22})).length, 1);
});

test('presets interpret the same day and Saturday to Friday in every admin form', () => {
  for (const label of ['همه روزه', 'کل روز ', 'همه روزها', 'کل روزها','ALL_DAYS']) {
    assert.deepEqual(presetScope(label), ['ALL_DAYS']);
  }
  for (const time of ['00:00','01:00','12:00','23:59']) {
    for (const label of ['این هفته','کل این هفته']) {
      assert.deepEqual(presetScope(label, new Date(at(time))), ['2026-12-12','2026-12-18']);
    }
    assert.deepEqual(presetScope('تمام این ماه', new Date(at(time))), ['2026-11-22','2026-12-21']);
  }
  assert.deepEqual(presetScope('این هفته', new Date('2026-12-11T20:29:59Z')),['2026-12-05','2026-12-11']);
  assert.deepEqual(presetScope('این ماه', new Date('2025-03-19T13:00:00Z')),['2025-02-19','2025-03-20']);
  assert.equal(jalaliMonthLength(1403,12), 30);
  for (let month=1;month<=12;month++) {
    const offset = (month-1)*30 + Math.min(6, month-1);
    const start = new Date(Date.UTC(2026,2,21+offset));
    assert.equal(jalaliMonthStart(1405,month), (start.getUTCDay()+1)%7);
  }
});

test('editing vertices keeps existing restrictions and never forces a penalty area closed', () => {
  const detail = {
    area:{ id:4, restrict_type:'penalty' },
    time_restrictions:[{date_scope:'{"2026-12-12"}',gender:'{female}',start_time:'10:00:00',end_time:'12:00:00',all_hours:false,attrs:'{"title":"test"}'}],
    prayer_restrictions:[{prayer_event:'fajr',before_minutes:10,after_minutes:15,gender:'{both}',specific_date:'2026-12-12'}]
  };
  const geometry = { type: 'Polygon', coordinates: [] };
  const result = geometryUpdate(detail,4,geometry);
  assert.equal(result.geom_geojson_4326, geometry);
  assert.ok(!('restrict_type' in result));
  assert.deepEqual(result.time_restrictions[0], {date_scope:['2026-12-12'],gender:['female'],all_hours:false,
    time_ranges:[{start:'10:00:00',end:'12:00:00'}],attrs:{title:'test'}});
  assert.deepEqual(result.prayer_restrictions[0], {events:['fajr'],gender:['both'],before_minutes:10,after_minutes:15,
    specific_date:'2026-12-12',attrs:{}});
  assert.throws(()=>geometryUpdate(detail,5,geometry));
  assert.throws(()=>geometryUpdate({...detail, prayer_restrictions:undefined},4,geometry));
});

test('both user exports include all pages and keep filters even when the server caps page size', async ()=>{
  for (const size of [6,20]) {
    const result = await collectUserRows(async ({page, search, startDate})=>{
      assert.equal(search,'الف');
      assert.equal(startDate,'2026-10-01');
      const data = Array.from({length:30},(_,i)=>({id:i+1})).slice((page-1)*size,page*size);
      return size===6 ? {data,pagination:{total:30,page,pages:5}} : {data,meta:{total:30,current_page:page,last_page:2}};
    }, {search:'الف',startDate:'2026-10-01'});
    assert.equal(result.length,30);
    assert.equal(result.at(-1).id,30);
  }
  await assert.rejects(collectUserRows(async({page})=>({data:[{id:1}],pagination:{total:2,page,pages:2}})));
  await assert.rejects(collectUserRows(async()=>({data:[],meta:{current_page:1,total:10}})));
});

test('today uses Tehran date and does not request week totals', async ()=>{
  const counts = await todayCommentStats(async params=>{
    assert.equal(params.dateFrom,'2026-12-12');
    assert.equal(params.dateTo,params.dateFrom);
    return {pagination:{total:({approved:3,rejected:2})[params.status] ?? 9}};
  }, new Date('2026-12-11T21:30:00Z'));
  assert.deepEqual(counts,{total:9,approved:3,rejected:2});
});
