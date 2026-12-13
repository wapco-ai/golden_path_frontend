// The area PUT replaces both rule collections. Do not send geometry by itself.
const invalidRules = () => new Error('اطلاعات محدودیت‌های محدوده کامل نیست. دوباره تلاش کنید.');

function values(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  const text = value.trim();
  if (text.startsWith('[')) return JSON.parse(text);
  // PostgreSQL array literals here contain just date, gender or event tokens.
  return text.replace(/^\{|\}$/g, '').split(',').map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

function attributes(row) {
  const attrs = typeof row.attrs === 'string' ? JSON.parse(row.attrs) : row.attrs;
  return { attrs: attrs ?? {}, gender: values(row.gender ?? row.gender_access) };
}

export function existingTimeRules(rows) {
  if (!Array.isArray(rows)) throw invalidRules();
  return rows.map(row => {
    const date_scope = row.specific_date ? [row.specific_date] : values(row.date_scope);
    const all_hours = [true, 1, '1', 'true', 't'].includes(row.all_hours);
    const time_ranges = row.time_ranges?.length ? row.time_ranges : [
      { start: row.start_time ?? null, end: row.end_time ?? null }
    ];
    if (!date_scope.length || (!all_hours && time_ranges.some(r => !r.start || !r.end))) throw invalidRules();
    return { ...attributes(row), date_scope, all_hours, time_ranges };
  });
}

export function existingPrayerRules(rows) {
  if (!Array.isArray(rows)) throw invalidRules();
  return rows.map(row => {
    const events = values(row.events ?? row.prayer_event);
    if (!events.length || !events.every(event => ['fajr', 'dhuhr', 'maghrib'].includes(event))) throw invalidRules();
    return {
      ...attributes(row), events, specific_date: row.specific_date ?? null,
      before_minutes: row.before_minutes ?? 0, after_minutes: row.after_minutes ?? 0
    };
  });
}

export function geometryUpdate(details, id, geometry) {
  if (!details?.area || String(details.area.id) !== String(id)) throw invalidRules();
  return {
    geom_geojson_4326: geometry,
    time_restrictions: existingTimeRules(details.time_restrictions),
    prayer_restrictions: existingPrayerRules(details.prayer_restrictions)
  };
}
