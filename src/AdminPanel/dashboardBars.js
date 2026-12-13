// The monthly endpoint sends individual days. Older servers lack bucket metadata.
export function dashboardBars({labels, data, buckets}, range) {
  if (!Array.isArray(labels) || !Array.isArray(data) || labels.length !== data.length
    || (buckets != null && (!Array.isArray(buckets) || buckets.length !== data.length))) {
    throw new Error('آمار مسیریابی کامل نیست.');
  }
  const counts = data.map(count => {
    if (!['number','string'].includes(typeof count) || String(count).trim() === ''
        || !Number.isSafeInteger(Number(count)) || Number(count) < 0) throw new Error('تعداد درخواست معتبر نیست.');
    return Number(count);
  });
  const monthly = range === 'month' && (!buckets || buckets.every(b => b?.days === 1));
  const size = monthly ? 7 : 1;
  const bars = [];
  for (let start = 0; start < counts.length; start += size) {
    const end = Math.min(start + size, counts.length);
    const first = buckets?.[start], last = buckets?.[end - 1];
    const days = monthly ? end - start : first?.days;
    const partial = (monthly || range === 'quarter') && days > 0 && days < 7;
    const name = monthly ? 'هفته ' + (bars.length+1).toLocaleString('fa-IR') : labels[start];
    const label = partial ? name + ' (' + days.toLocaleString('fa-IR') + ' روز)' : name;
    bars.push({day:label, label, count:counts.slice(start,end).reduce((sum,n) => sum + n, 0),
      period:first?.from && last?.to ? first.from + ' تا ' + last.to : undefined});
  }
  return bars;
}
