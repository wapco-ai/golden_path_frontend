import { traceNavigation } from '../utils/navigationTrace.js';
import appConfig from '../config/appConfig.js';
import { createTripGeometry } from './tripGeometry.js';
import { normalizeFloor } from '../utils/floors.js';
import { normalizeWalkableAreas } from '../utils/walkableDr.js';

const REQUEST_TIMEOUT_MS = 6000;
const LIVE_MAX_AGE_MS = 30000;
class InvalidSnapshot extends Error {}

export async function fetchWalkableAreas(floor, gender, signal) {
  const started = Date.now();
  const snapshot = `${started}-${Math.random().toString(36).slice(2)}`;
  const query = new URLSearchParams({ floor: String(floor), gender, mode: 'walk', snapshot });
  traceNavigation('geometry.request',{floor,gender,snapshot});
  const response = await fetch(`${appConfig.apiBaseUrl}/api/v1/routing/walkable-areas?${query}`, { signal, cache: 'no-store' });
  traceNavigation('geometry.response',{floor,snapshot,status:response.status,ok:response.ok});
  if (!response.ok) {
    if (response.status >= 500 || [408,429].includes(response.status)) throw new Error('Walkable geometry unavailable');
    throw new InvalidSnapshot('Walkable access rejected');
  }
  const body = await response.json();
  if (body?.floor !== floor || body.gender !== gender || body.snapshot !== snapshot) throw new InvalidSnapshot('Walkable geometry context changed');
  const areas = normalizeWalkableAreas(body);
  if (!areas) throw new InvalidSnapshot('Invalid walkable geometry');
  const elapsed = Date.now() - started;
  if (signal?.aborted || elapsed < 0 || elapsed > REQUEST_TIMEOUT_MS) throw new Error('Late walkable geometry');
  traceNavigation('geometry.ready',{floor,snapshot,polygons:areas.length,grants:body.doors?.length??0});
  return areas;
}

// A failed access check immediately invalidates door permissions. Retry with
// a fresh snapshot and a bounded delay, never overlapping two requests.
export function watchWalkableAreas(floor, gender, onChange) {
  let stopped = false, retryMs = 1000, timer, controller;
  const refresh = async () => {
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let delay = 15000;
    let areas = null, invalidate = false;
    try {
      areas = await fetchWalkableAreas(floor, gender, controller.signal);
      if (controller.signal.aborted) areas = null;
    } catch (error) {
      invalidate = error instanceof InvalidSnapshot || error instanceof SyntaxError;
      traceNavigation('geometry.failed',{floor,reason:error?.message,name:error?.name,aborted:controller.signal.aborted});
      // Only a new validated response may restore access.
    } finally {
      clearTimeout(timeout);
    }
    if (stopped) return;
    if (areas === null) {
      delay = retryMs;
      retryMs = Math.min(15000, retryMs * 2);
    } else retryMs = 1000;
    traceNavigation('geometry.snapshot',{floor,available:areas!==null,polygons:areas?.length,nextRefreshMs:delay});
    onChange(areas, invalidate);
    if (!stopped) timer = setTimeout(refresh, delay);
  };
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    controller.abort();
  };
}

// A route owns its geometry. A single foreground watcher owns live grants.
// Other floors are prepared sequentially and can only supply local constraints.
export function createWalkableTrip(route, gender, steps = [], cache = createTripGeometry(), onPreparation = () => {}) {
  const floors = new Set();
  const segments = route?.properties?.segments;
  for (const step of [...(Array.isArray(segments) ? segments : []), ...(steps ?? [])]) {
    if (!step) continue;
    const item = step.routeStep ?? step;
    for (const value of [item.floor, item.toFloor]) {
      const floor = normalizeFloor(value);
      if (floor !== null) floors.add(floor);
    }
  }
  let active = null, closed = false, reported = null;
  const prepared = new Set(), failed = new Set();

  // Ready means nonempty local constraints for the selected trip, not
  // permission to cross a door or to calculate a new route offline.
  function preparation() {
    if (closed || !active) return 'preparing';
    if (active.local?.length && [...floors].every(floor => prepared.has(floor))) return 'ready';
    return [...floors].some(floor => !prepared.has(floor) && failed.has(floor))
      ? 'limited' : 'preparing';
  }

  function report() {
    const status = preparation();
    if (closed || status === reported) return;
    reported = status;
    traceNavigation('geometry.preparation',{status,floors:[...floors],prepared:[...prepared]});
    onPreparation(status, active.floor);
  }

  function record(floor, local) {
    if (local?.length) {
      prepared.add(floor);
      failed.delete(floor);
    } else {
      prepared.delete(floor);
      failed.add(floor);
    }
  }

  function watch(floor) {
    active?.stop();
    if (closed || !Number.isInteger(floor) || normalizeFloor(floor) === null) return;
    floors.add(floor);
    let pending = null, settled = false;
    const state = {floor, live:null, local:null, at:null};
    active = state;
    report();

    async function prepareFloors() {
      if (pending) return;
      for (const other of floors) {
        if (active !== state || !state.live) break;
        if (other === floor || prepared.has(other)) continue;
        const controller = new AbortController();
        pending = controller;
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
          const areas = await fetchWalkableAreas(other, gender, controller.signal);
          if (active !== state || controller.signal.aborted) break;
          record(other, cache.put(other, areas, Date.now()));
          traceNavigation('geometry.prepared',{floor:other,polygons:areas.length});
        } catch {
          if (active === state) failed.add(other);
          traceNavigation('geometry.prefetchFailed',{floor:other});
        } finally {
          clearTimeout(timer);
          pending = null;
          if (active === state) report();
        }
      }
    }

    // Disk reads race the network. A new snapshot (including an empty or
    // denied one) wins unconditionally, even if the older read finishes last.
    void cache.activate(floor).then(saved => {
      if (active !== state || settled) return;
      if (!saved) {
        if (prepared.has(floor)) record(floor, null);
        report();
        return;
      }
      state.local = saved.areas;
      state.at = saved.at;
      record(floor, state.local);
      report();
      traceNavigation('geometry.restored',{floor,polygons:state.local.length});
    });
    const cancel = watchWalkableAreas(floor, gender, (areas, invalidate) => {
      if (active !== state) return;
      state.live = areas;
      if (areas !== null) {
        settled = true;
        state.at = Date.now();
        state.local = cache.put(floor, areas, state.at);
        record(floor, state.local);
        void prepareFloors();
      } else if (invalidate) {
        settled = true;
        state.local = state.at = null;
        cache.remove(floor);
        record(floor, null);
      } else if (!state.local?.length) {
        record(floor, null);
      }
      report();
      traceNavigation('geometry.source',{floor,source:areas ? 'live' : state.local ? 'local' : 'unavailable'});
    });
    state.stop = () => {
      if (active !== state) return;
      active = null;
      reported = null;
      pending?.abort();
      cancel();
    };
    return state.stop;
  }

  return {
    watch,
    preparation,
    read(floor, currentGender, currentRoute, now = Date.now()) {
      if (!active || active.floor !== floor || currentGender !== gender || currentRoute !== route) return null;
      const age = now - active.at;
      if (active.live && (age < 0 || age > LIVE_MAX_AGE_MS)) active.live = null;
      const areas = active.live ?? active.local;
      return areas && { areas, at:active.at, live:Boolean(active.live) };
    },
    close() {
      closed = true;
      active?.stop();
      cache.close();
    }
  };
}
