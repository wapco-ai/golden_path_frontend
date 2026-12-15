import appConfig from '../config/appConfig.js';

export const fetchAreaDoors = async ({ areaGroupId, areaId, lat, lon, floor, lang, mode, gender, target, origin, signal }) => {
  const url = new URL(`${appConfig.apiBaseUrl}/api/v1/area-doors`);

  if (areaGroupId != null) {
    url.searchParams.set('area_group_id', areaGroupId);
  } else if (areaId != null) {
    url.searchParams.set('area_id', areaId);
  } else {
    url.searchParams.set('lat', lat);
    url.searchParams.set('lon', lon);
  }
  url.searchParams.set('floor', floor);

  if (lang) {
    url.searchParams.set('lang', lang);
  }

  if (mode) url.searchParams.set('mode', mode);
  if (gender) url.searchParams.set('gender', gender);
  if (target === 'destination') {
    url.searchParams.set('target', target);
    for (const [key, value] of Object.entries(origin ?? {})) {
      url.searchParams.set(`origin[${key}]`, value);
    }
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    },
    signal
  });

  const data = await response.json();

  if (!response.ok) {
    const error = new Error(data?.message || `area-doors request failed with status ${response.status}`);
    error.status = response.status;
    error.areaStatus = data?.status;
    throw error;
  }

  return data;
};

// Map bounds only decide when to ask. A new mapped area outside the tile
// envelope is valid. Only an explicit negative area lookup rules it out.
export async function gpsOriginCovered(fix, floor, bounds, signal, lookup = fetchAreaDoors) {
  const latMargin = fix.accuracy / 111195;
  const lonMargin = latMargin / Math.cos(fix.lat * Math.PI / 180);
  if (fix.lat >= bounds.minLat - latMargin && fix.lat <= bounds.maxLat + latMargin
    && fix.lng >= bounds.minLng - lonMargin && fix.lng <= bounds.maxLng + lonMargin) return true;
  const check = new AbortController();
  const cancel = () => check.abort();
  if (signal.aborted) return false;
  signal.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, 4000);
  try {
    await lookup({ lat: fix.lat, lon: fix.lng, floor, signal: check.signal });
    return !signal.aborted;
  } catch (error) {
    // On a transient error let the normal route request determine reachability.
    return !signal.aborted && !(error.status === 404 && error.areaStatus === 'not_found');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
}

export default fetchAreaDoors;
