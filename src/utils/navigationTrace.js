// Opt-in field diagnostics. One immutable JSON line per event, for DevTools
// filtering/export. No storage, network transmission, or navigation state changes.
let sequence = 0;
export const navigationTraceEnabled = () => typeof window !== 'undefined'
  && new URLSearchParams(window.location?.search).get('nav-debug') === '1';

export function traceNavigation(event, details) {
  if (!navigationTraceEnabled()) return;
  try {
    console.info('[GP-NAV] ' + JSON.stringify({ seq: ++sequence, at: Date.now(), event, ...details }));
  } catch {
    // Diagnostic output must never interrupt a navigation decision.
  }
}
