// Local field diagnostics. One immutable JSON line per event, for DevTools
// filtering/export. No storage, network transmission, or navigation state changes.
let sequence = 0;
let sessions = 0;
export function beginWalkingTrace() {
  sessions++;
  return () => { sessions--; };
}
export const navigationTraceEnabled = () => typeof window !== 'undefined'
  && (sessions > 0 || new URLSearchParams(window.location?.search).get('nav-debug') === '1');

export function traceNavigation(event, details) {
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
