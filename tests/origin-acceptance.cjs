// Acceptance checks run against the measured start, not against a copy of the decision logic.
const same = (geo, coords) => geo && coords && Math.abs(geo.lat-coords[0])<1e-8
  && Math.abs((geo.lng ?? geo.lon)-coords[1])<1e-8;
function accepts(row) {
  const {id,mode,dialog,start,confirmed,selected,calls,origin,gps,nearby,count} = row;
  if(row.error) return false;
  const live = mode === 'live' && !dialog && Boolean(start);
  const manual = dialog === 'start' && !count && confirmed?.source === 'manual';
  if(![31,35,39,40,42,50,53,55].includes(id)
    && (!Number.isFinite(row.times?.decision)||row.times.decision>5000))return false;
  const routes=calls.filter(c=>c.route);
  const access=calls.filter(c=>!c.route);
  if([57,58,59].includes(id))return live && start.source==='gps' && same(start.geo,[gps.lat,gps.lng])
    && !routes.length && access.length===1 && access[0].check?.direct===true
    && same(row.first,origin.coordinates) && (id!==59||row.chosen==='second');
  if([60,61,62].includes(id))return manual && row.late?.delivered>=6000 && row.late.count===1
    && row.late.start?.source==='manual' && row.late.mode==='live' && same(confirmed.geo,[36.28858146,59.61282138])
    && same(row.late.first,origin.coordinates) && same(confirmed.geo,row.late.origin.coordinates)
    && routes.length===(id===60?0:1);
  if(id===63)return manual && routes.length===1 && same(confirmed.geo,[36.28858146,59.61282138])
    && same(row.first,origin.coordinates);
  if(id===64)return manual && routes.length===1 && same(row.first,[36.28858146,59.61282138])
    && same(confirmed.geo,origin.coordinates);
  if(id===65)return live && count===1 && routes.length===1 && access.length===1 && same(start.geo,[gps.lat,gps.lng]);
  if(id===66)return !count && !dialog && row.cancelled && row.destination?.name==='مقصد دوم'
    && same(row.first,origin.coordinates) && routes.length===1;
  if(id<=7||id===11) return live && start.source==='qr' && same(start.geo,origin.coordinates) && +row.floor===origin.floor;
  if(id===9) return !count && row.url==='#/mpr';
  if([13,14,15,16,22,29,46].includes(id)){
    return live && start.source==='gps' && same(start.geo,[gps.lat,gps.lng]) && start.accuracy===gps.accuracy
      && calls.some(x=>x.check?.direct===true) && (id===13||calls.some(c=>c.route&&c.status===200
        && same({lat:c.origin.lat,lng:c.origin.lon},origin.coordinates)&&same(row.first,origin.coordinates)));
  }
  if([17,18,19].includes(id)) return manual && same(confirmed.geo,origin.coordinates) && calls.some(c=>c.check?.direct===false);
  if(id===31) return row.floorMenu && !row.route && !calls.some(c=>c.route);
  if([32,44].includes(id)) return manual && same(confirmed.geo,nearby?.coordinates) && same(row.first,nearby.coordinates);
  if([35,39,40,42].includes(id)) return !selected && !count && row.url==='#/mpr';
  if(id>=33&&id<=45) return live && start.source==='gps' && selected?.accuracy===({37:8,38:18}[id]||3)
    && start.accuracy===selected.accuracy && same(start.geo,selected.coordinates) && +row.floor===selected.floor;
  if(id===47) return manual && origin.door?.accessId===2200076 && same(confirmed.geo,origin.coordinates);
  if(id===50) return row.route && origin.source!=='gps' && calls.some(c=>c.status===200&&same({lat:c.origin.lat,lng:c.origin.lon},origin.coordinates));
  if(id===53||id===55) return mode==='preview' && !dialog && !count;
  if(id===54) return manual && row.route && same(confirmed.geo,origin.coordinates);
  if(id===56) return live && count===2 && start.source==='manual';
  return manual && same(confirmed.geo,origin.coordinates);
}
module.exports=accepts;
