import { recorder } from './capture.js';
import { outbox } from './outbox.js';
import { observeNavigation } from '../utils/navigationTrace.js';
import appConfig from '../config/appConfig.js';
import { useUserAuthStore } from '../auth/user/userAuthStore.js';

// Internal tester builds only. Consent is explicit for each authenticated session.
export function install(frontend) {
  let session, generation = 0, context;
  const auth = () => useUserAuthStore.getState();
  const current = owner => owner.user?.id && owner.user.id === auth().user?.id
    && owner.sessionGeneration === auth().sessionGeneration && auth().accessToken;

  function post(owner, action, body) {
    const token = current(owner);
    if (!token) throw new Error('signed out');
    return fetch(appConfig.apiBaseUrl + '/api/v1/diagnostics/' + action, {
      method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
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
    old.box.close(true).catch(() => {});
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
      s.record = recorder(event => s.box.push(trip, event));
      s.record('start', next);
      for (const [kind, data] of s.startup) s.record(kind, data);
      s.startup = [];
      if (next.qr) s.record('qr', next);
      s.paused = false;
    }
    if (s.route !== next.route) {
      s.record('route', [next.route, next.steps, next.floor]);
      s.route = next.route;
    }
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
  useUserAuthStore.subscribe(() => { if (session && !current(session.owner)) stop(); });

  window.gpTripDiagnostics = {
    reference: () => session?.trip,
    async optIn() {
      if (session) return true;
      const owner = auth();
      if (!current(owner) || !/^[a-f0-9]{7,40}$/.test(frontend)) return false;
      const attempt = ++generation;
      try {
        const response = await post(owner, 'enroll', {});
        if (!response.ok) return false;
        const { tester } = await response.json();
        if (!tester || !current(owner) || generation !== attempt) return false;
        const box = outbox({ tester, frontend, send: (action, data) => post(owner, action, data), stop });
        const listeners = new AbortController();
        const flush = () => { void box.flush(); };

        session = { owner, tester, box, listeners, startup: [], timer: setInterval(flush, 40000) };
        for (const name of ['online','pageshow','pagehide']) window.addEventListener(name, flush, { signal: listeners.signal });
        window.addEventListener('error', () => session?.record?.('error'), { signal: listeners.signal });
        sync(context);
        flush();
        return true;
      } catch {
        if (generation === attempt) stop();
        return false;
      }
    },
    async withdraw() {
      const owner = auth();
      const tester = session?.tester;
      stop();
      try {
        return (await post(owner, 'withdraw', { tester })).ok;
      } catch { return false; }
    },
  };
}
