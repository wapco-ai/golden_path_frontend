// Local field diagnostics. One immutable JSON line per event, for DevTools
// filtering/export. No storage, network transmission, or navigation state changes.
// Only the separately authorized recorder can consume these in-memory signals.
let observer;
export function observeNavigation(next) { observer = next; }
export function signalNavigation(event, details) {
  try { observer?.(event, details); } catch { /* never affect guidance */ }
}

let sequence = 0;
let sessions = 0;
export function beginWalkingTrace() {
  sessions++;
  return () => { sessions--; };
}
export const navigationTraceEnabled = () => typeof window !== 'undefined'
  && (sessions > 0 || new URLSearchParams(window.location?.search).get('nav-debug') === '1');

export function traceNavigation(event, details) {
  signalNavigation(event, details);
  if (!navigationTraceEnabled()) return;
  try {
    const at = Date.now();
    const seq = ++sequence;
    const category = event.startsWith('reroute.') ? 'reroute' : event;
    console.info('[GP-NAV] ' + JSON.stringify({ ...details, seq, at, event, category, eventId: `${at}-${seq}` }));
  } catch {
    // Diagnostic output must never interrupt a navigation decision.
  }
}
