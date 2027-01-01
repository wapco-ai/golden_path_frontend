import { traceNavigation } from '../utils/navigationTrace.js';
import appConfig from '../config/appConfig.js';
import { createTripGeometry, LAYOUT_MAX_AGE_MS } from './tripGeometry.js';
import { normalizeFloor } from '../utils/floors.js';
import { createWalkingSession, InvalidSnapshot } from './walkingAccess.js';
import { normalizeWalkableAreas, withDoorGrants, localWalkableGeometry } from '../utils/walkableDr.js';

const versions = new WeakMap();
export const accessVersions = areas => versions.get(areas);
const REQUEST_TIMEOUT_MS = 10000;
const REFRESH_MS = 15000;
const LIVE_MAX_AGE_MS = 30000;


// Transport time consumes freshness. Neither clock may extend a snapshot.
function requestClock() {
  const monotonic = performance.now(), started = Date.now();
  let lastWall = started, lastMono = monotonic;
  return {started, monotonic, elapsed(now = Date.now()) {
    const mono = performance.now();
    if (now < lastWall || mono < lastMono) return Infinity;
    lastWall = now;
    lastMono = mono;
    return Math.max(now-started, mono-monotonic);
  }};
}

export async function fetchWalkableAreas(floor, gender, signal, session, clock = requestClock()) {
  const {started, monotonic} = clock;
  const snapshot = `${started}-${Math.random().toString(36).slice(2)}`;
  const query = new URLSearchParams({ floor: String(floor), gender, mode: 'walk', snapshot });
  const pending = session?.known(floor,gender);
  const known = pending?.then ? await pending : pending;
  if (signal?.aborted) throw signal.reason;
  if (session) query.set('protocol','walk-v1');
  if (known) query.set('layoutVersion',known.version);
  if (known?.accessVersion) query.set('accessVersion',known.accessVersion);
  traceNavigation('geometry.request',{floor,gender,snapshot,conditional:Boolean(known)});
  const response = await fetch(`${appConfig.apiBaseUrl}/api/v1/routing/walkable-areas?${query}`, { signal, cache: 'no-store' });
  traceNavigation('geometry.response',{floor,snapshot,status:response.status,ok:response.ok});
  if (!response.ok) {
    if (response.status >= 500 || [408,429].includes(response.status)) throw new Error('Walkable geometry unavailable');
    throw new InvalidSnapshot('Walkable access rejected');
  }
  const body = await response.json();
  if (body?.floor !== floor || body.gender !== gender || body.snapshot !== snapshot) throw new InvalidSnapshot('Walkable geometry context changed');
  let decoded;
  if (body.protocol !== undefined) {
    if (!session) throw new InvalidSnapshot('Unexpected access protocol');
    try { decoded = session.decode(body,known,started,monotonic); }
    catch { throw new InvalidSnapshot('Invalid versioned snapshot'); }
  }
  const areas = decoded ? decoded.live : normalizeWalkableAreas(body);
  if (!areas) throw new InvalidSnapshot('Invalid walkable geometry');
  const elapsed = clock.elapsed();
  if (signal?.aborted) throw signal.reason;
  if (!(elapsed < REQUEST_TIMEOUT_MS)) throw new InvalidSnapshot('Late walkable geometry');
  // walk-v1's server timestamps define only the offline lease duration.
  // The session checks that duration from request start, even for zero TTL.
  if (decoded) decoded.commit();
  else session?.forget(floor,gender);
  if (import.meta.env?.VITE_TRIP_DIAGNOSTICS === 'true' && decoded) {
    versions.set(areas, { layoutVersion:body.layoutVersion, accessVersion:body.accessVersion });
  }
  traceNavigation('geometry.ready',{floor,snapshot,polygons:areas.length,grants:decoded?.count??body.doors?.length??0,
    layoutReused:body.layout===null,accessRevalidated:body.doors===null,offlineGrants:decoded?.offlineCount??0});
  return areas;
}

// Transport failure keeps only explicit unexpired offline grants. Retry with
// a fresh snapshot and a bounded delay, never overlapping two requests.
export function watchWalkableAreas(floor, gender, onChange, session, beforeRefresh) {
  let stopped = false, retryMs = 1000, timer, controller;
  let busy = false, reconnect = false;
  const refresh = async () => {
    if (busy || stopped) return;
    busy = true;
    const wait = beforeRefresh?.();
    if (wait) await wait;
    if (stopped) return;
    const clock = requestClock();
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let delay;
    let areas = null, invalidate = false;
    try {
      areas = await fetchWalkableAreas(floor, gender, controller.signal, session, clock);
      if (controller.signal.aborted) areas = null;
    } catch (error) {
      invalidate = error instanceof InvalidSnapshot || error instanceof SyntaxError;
      traceNavigation('geometry.failed',{floor,reason:error?.message,name:error?.name,aborted:controller.signal.aborted});
      // Only a new validated response may restore access.
    } finally {
      busy = false;
      clearTimeout(timeout);
    }
    if (stopped) return;
    if (invalidate) session?.forget(floor,gender);
    if (areas === null) {
      delay = retryMs;
      retryMs = Math.min(15000, retryMs * 2);
    } else {
      retryMs = 1000;
      // Two 8 s transfers plus a post-response 15 s delay would exceed 30 s.
      delay = Math.max(0, REFRESH_MS - Math.floor(performance.now()-clock.monotonic));
    }
    traceNavigation('geometry.snapshot',{floor,available:areas!==null,polygons:areas?.length,nextRefreshMs:delay});
    onChange(areas, invalidate, clock);
    if (!stopped) timer = setTimeout(refresh, reconnect && !areas ? 0 : delay);
    reconnect = false;
  };
  const online = () => {
    if (busy) { reconnect = true; return; }
    clearTimeout(timer);
    void refresh();
  };
  globalThis.addEventListener?.('online', online);
  void refresh();
  return () => {
    globalThis.removeEventListener?.('online', online);
    stopped = true;
    clearTimeout(timer);
    controller.abort();
  };
}

// A route owns its geometry. A single foreground watcher owns live grants.
// Prefetched floors can supply scoped offline grants until the next live check.
export function createWalkableTrip(route, gender, steps = [], cache = createTripGeometry(), onPreparation = () => {}, sharedSession) {
  const session = sharedSession ?? createWalkingSession();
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

  function leaseFor(state, now) {
    const record = session.lease(state.floor, gender, now);
    if (!record) {
      state.lease = null;
      return null;
    }
    if (state.lease?.record !== record) {
      state.lease = {record, areas:withDoorGrants(record.decoded.polygons,state.floor,record.offline,true)};
    }
    return state.lease;
  }

  function watch(floor) {
    active?.stop();
    if (closed || !Number.isInteger(floor) || normalizeFloor(floor) === null) return;
    floors.add(floor);
    let pending = null, settled = false, refreshing = false;
    const state = {floor, live:null, local:null, at:null};
    active = state;
    const savedLease = leaseFor(state,Date.now());
    if (savedLease) {
      state.local = localWalkableGeometry(savedLease.areas,floor);
      state.at = savedLease.record.started;
      record(floor,state.local);
    }
    report();

    async function prepareFloors() {
      if (pending) return;
      for (const other of floors) {
        if (active !== state || !state.live || refreshing) break;
        if (other === floor || prepared.has(other)) continue;
        // Reserve one deadline each for this prefetch and the next refresh.
        if (state.clock.elapsed() + 2 * REQUEST_TIMEOUT_MS >= LIVE_MAX_AGE_MS) break;
        const controller = new AbortController();
        const clock = requestClock();
        pending = {controller};
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
          pending.done = fetchWalkableAreas(other, gender, controller.signal, session, clock);
          const areas = await pending.done;
          if (active !== state || controller.signal.aborted) break;
          record(other, cache.put(other, areas, clock.started));
          traceNavigation('geometry.prepared',{floor:other,polygons:areas.length});
        } catch (error) {
          if (active === state && (error instanceof InvalidSnapshot || error instanceof SyntaxError)) {
            session.forget(other,gender);
            cache.remove(other);
          }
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
      if (active !== state || settled || savedLease) return;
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
    const cancel = watchWalkableAreas(floor, gender, (areas, invalidate, clock) => {
      refreshing = false;
      if (active !== state) return;
      state.live = areas;
      state.lease = null;
      if (areas !== null) {
        settled = true;
        state.at = clock.started;
        state.clock = clock;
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
      const source = areas ? 'live' : leaseFor(state,Date.now()) ? 'lease' : state.local ? 'local' : 'unavailable';
      traceNavigation('geometry.source',{floor,source});
    }, session, () => {
      // Finish at most the current prefetch before foreground revalidation.
      refreshing = true;
      return pending?.done.catch(() => {});
    });
    state.stop = () => {
      if (active !== state) return;
      active = null;
      reported = null;
      pending?.controller.abort();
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
      if (active.at !== null && (age < 0 || age >= LAYOUT_MAX_AGE_MS)) {
        session.forget(floor,gender);
        active.live = active.lease = active.local = null;
        cache.remove(floor);
        active.at = null;
        return null;
      }
      if (active.live && !(active.clock.elapsed(now) < LIVE_MAX_AGE_MS)) active.live = null;
      if (globalThis.navigator?.onLine === false) active.live = null;
      const live = active.live;
      const lease = !live && leaseFor(active,now);
      const areas = live ?? lease?.areas ?? active.local;
      return areas && {areas, at:active.at, live:Boolean(live), leased:Boolean(lease)};
    },
    close() {
      closed = true;
      active?.stop();
      cache.close();
      if (!sharedSession) session.close();
    }
  };
}
