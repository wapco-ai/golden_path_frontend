import { observeNavigation } from '../utils/navigationTrace.js';
import appConfig from '../config/appConfig.js';
import { useUserAuthStore } from '../auth/user/userAuthStore.js';

const deviceKey = 'gp-trip-device';
let watching = false;

// Cleanup is bundled with the app so a signed-out, offline restart does not
// need a recorder import, enrollment, or even an active navigation screen.
function purgeDevice(tester) {
  try {
    const open = indexedDB.open('gp-trip-evidence',1);
    open.onupgradeneeded = () => open.transaction.abort(); // Do not create a missing queue.
    open.onsuccess = () => {
      const conn = open.result;
      try {
        const tx = conn.transaction('pending','readwrite');
        const read = tx.objectStore('pending').openCursor();
        read.onsuccess = () => {
          const cursor = read.result;
          if (!cursor) return;
          const row = cursor.value;
          if (!(row.expires > Date.now()) || (tester && row.tester === tester)) cursor.delete();
          cursor.continue();
        };
      } catch { /* Missing or incompatible local queue. */ } finally { conn.close(); }
    };
  } catch { /* Browser storage is optional. */ }
}

export function watchPreviousDevice() {
  try {
    if (watching || localStorage.getItem(deviceKey) !== '1') return;
    watching = true;
    purgeDevice();
    setInterval(() => purgeDevice(), 60000);
    useUserAuthStore.subscribe((next, previous) => {
      const id = previous.user?.id;
      if (id && (!next.accessToken || id !== next.user?.id)) {
        try {
          const saved = JSON.parse(localStorage.getItem('gp-trip-membership-' + id) || 'null');
          purgeDevice(saved?.tester);
        } catch { /* Never delay logout. */ }
      }
    });
  } catch { /* No device marker or storage disabled. */ }
}

// Statically bundled in the internal build. No recorder import before approval.
// Only a previous participant needs local cleanup or pending deletion recovery.
export function install(frontend) {
  let session, generation = 0, context, store, retrying;
  const auth = () => useUserAuthStore.getState();
  const identity = () => ({ id:auth().user?.id, generation:auth().sessionGeneration });
  const current = owner => owner.id && owner.id === auth().user?.id
    && owner.generation === auth().sessionGeneration && auth().accessToken;
  const key = owner => 'gp-trip-membership-' + owner.id;
  const membership = owner => JSON.parse(localStorage.getItem(key(owner)) || 'null');
  const save = (owner,value) => localStorage.setItem(key(owner), JSON.stringify(value));
  async function local(tester, purge = false) {
    const { storage, compact } = await import('./outbox.js');
    store ??= storage();
    await store(rows => compact(rows.filter(row => !purge || row.tester !== tester),Date.now()));
  }

  function post(owner, action, body, grant) {
    const token = current(owner);
    if (!token) throw new Error('signed out');
    return fetch(appConfig.apiBaseUrl + '/api/v1/diagnostics/' + action, {
      method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json',
        ...(grant && { 'X-Trip-Consent':grant }) },
      body: JSON.stringify(body), keepalive: true, signal: AbortSignal.timeout(10000),
    });
  }

  function stop() {
    generation++;
    const old = session;
    session = undefined;
    if (!old) return;
    clearInterval(old.timer);
    old.listeners.abort();
    old.box.close();
  }

  // Persist intent before network I/O. Old responses cannot clear a new membership.
  async function recover(owner = identity()) {
    try {
      if (!current(owner)) return false;
      const saved = membership(owner);
      if (!saved) return false;
      if (!saved.pending) return false;
      if (retrying === saved.tester) return false;
      retrying = saved.tester;
      try {
        if (session?.tester === saved.tester) stop();
        await local(saved.tester, true);
        const response = await post(owner, 'withdraw', { tester:saved.tester });
        if (!response.ok || membership(owner)?.tester !== saved.tester) return false;
        localStorage.removeItem(key(owner));
        return true;
      } finally { retrying = undefined; }
    } catch { return false; }
  }

  function sync(next) {
    context = next;
    const s = session;
    if (!s) return;
    if (!next?.active) {
      if (s.record) {
        s.record('end');
        s.record = s.route = undefined;
        void s.box.flush();
      }
      return;
    }
    if (!s.record) {
      const trip = crypto.randomUUID();
      s.trip = trip;
      s.record = s.recorder(event => s.box.push(trip, event), undefined, s.box.drop);
      s.record('start', next);
      for (const [kind, data] of s.startup) s.record(kind, data);
      s.startup = [];
      if (next.qr) s.record('qr', next);
      s.paused = false;
    }
    if (s.route !== next.route) {
      s.record('route', [next.route, next.steps, next.floor, next.routeBuild]);
      s.route = next.route;
    }
    s.record('trip.step', next);
    if (s.paused !== next.paused) {
      s.paused = next.paused;
      s.record(next.paused ? 'pause' : 'resume', next);
      void s.box.flush();
    }
  }

  observeNavigation((kind, data) => {
    if (kind === 'trip.context') sync(data);
    else if (session && !session.record && (kind === 'geometry.start' || kind === 'navigation.start')) {
      if (data.stage === 'intent') session.startup = [];
      if (session.startup.length < 16) session.startup.push([kind, {stage:data.stage, status:data.status, elapsedMs:data.elapsedMs}]);
    }
    else if (!session?.paused || kind === 'qr') session?.record?.(kind, data);
  });
  useUserAuthStore.subscribe((next, previous) => {
    if (session && (!current(session.owner) || next.accessToken !== previous.accessToken)) stop();
    void recover();
  });
  window.addEventListener('storage', event => {
    if (event.key !== key(identity())) return;
    if (session) stop();
    void recover();
  });
  window.addEventListener('online', () => { void recover(); });
  setInterval(() => { void recover(); }, 60000);
  void recover();

  window.gpTripDiagnostics = {
    reference: () => session?.trip,
    async optIn() {
      if (session) return true;
      const owner = identity();
      if (!current(owner) || !/^[a-f0-9]{7,40}$/.test(frontend)) return false;
      const attempt = ++generation;
      try {
        if (membership(owner)?.pending) { await recover(owner); return false; }
        const token = current(owner);
        const response = await post(owner, 'enroll', {});
        if (!response.ok) return false;
        const { tester, grant, expires, backend } = await response.json();
        if (!tester || !grant || !(expires > Date.now())) return false;
        const [{ recorder }, { outbox, storage }] = await Promise.all([import('./capture.js'), import('./outbox.js')]);
        if (current(owner) !== token || generation !== attempt || membership(owner)?.pending) return false;
        localStorage.setItem(deviceKey,'1');
        save(owner,{tester});
        store ??= storage();
        watchPreviousDevice();
        const box = outbox({ tester, frontend, captureBackend:backend, change:store,
          send:(action,data) => post(owner,action,data,grant),
          stop:() => { if (session?.box === box) stop(); } });
        const listeners = new AbortController();
        const flush = () => { void box.flush(); };
        session = { owner, tester, box, listeners, recorder, startup: [], timer:setInterval(flush,40000) };
        const timeout = setTimeout(() => { if (session?.box === box) stop(); }, expires - Date.now());
        listeners.signal.addEventListener('abort', () => clearTimeout(timeout));
        for (const name of ['online','pageshow','pagehide']) window.addEventListener(name,flush,{signal:listeners.signal});
        window.addEventListener('error', () => session?.record?.('error'), {signal:listeners.signal});
        sync(context);
        flush();
        return true;
      } catch {
        if (generation === attempt) stop();
        return false;
      }
    },
    async withdraw() {
      const owner = identity();
      stop();
      try {
        const saved = membership(owner);
        if (!current(owner) || !saved) return false;
        save(owner, { tester:saved.tester, pending:true });
        return await recover(owner);
      } catch { return false; }
    },
  };
}
