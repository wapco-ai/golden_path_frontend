import { haversineMeters } from './routeSegments.js';
import { getNavigationOptions, getNavigationPolicy } from '../services/navigationPolicy.js';

// Start-only limits. Live corrections keep their own anchor lifetime and recovery.
export const START = Object.freeze({ accuracy: 6, waitMs: 5000, qrMs: 120000 });
export const WALK_FIX_MS = 6000;
export const accurateLimit = policy => Math.min(START.accuracy, policy.gps_max_accuracy_m, policy.gps_progress_accuracy_m);
export const startDistance = (a,b) => haversineMeters([a.lng,a.lat],[b.lng,b.lat]);

// Keep the checked coordinate as the anchor. A newer nearby reading is evidence of
// consistency, not a way of giving an old or unchecked coordinate a new timestamp.
export function consistentFix(fix, latest, origin, policy) {
  if (!fix || !latest || latest.floor !== fix.floor) return null;
  const offset = startDistance(fix, latest);
  if (offset > Math.min(fix.accuracy, latest.accuracy, policy.gps_progress_accuracy_m)
    || startDistance(origin, latest) > policy.gps_progress_accuracy_m) return null;
  return offset === 0 ? latest : fix;
}

// Use the original first leg only after direct access has been proved.
// Round the separation up to avoid treating a boundary fix as a sub-accuracy shift.
export function canKeepFirstLeg(origin, fix, first, policy) {
  if (!first || !Number.isFinite(first.lat) || !Number.isFinite(first.lon)) return false;
  const distance = Math.ceil(startDistance(origin, fix));
  return distance < fix.accuracy && distance + fix.accuracy <= policy.route_window_m
    && startDistance(origin, {lat:first.lat,lng:first.lon}) < policy.step_length_m;
}

export function collectFixes() {
  let samples = [];
  let last = -Infinity;
  function reset() { samples = []; }
  function push(fix) {
    if (!Number.isFinite(fix?.timestamp) || fix.timestamp <= last) return;
    last = fix.timestamp;
    const policy = getNavigationPolicy();
    if (!Number.isFinite(fix.accuracy) || fix.accuracy < 0 || fix.accuracy > policy.gps_max_accuracy_m) {
      reset();
      return;
    }
    const count = getNavigationOptions().gps_recovery_samples;
    samples = [...samples,fix].slice(-count);
  }
  function read(now = Date.now(), explicit = false) {
    const policy = getNavigationPolicy();
    const maxAge = Math.min(policy.measurement_max_age_ms, explicit ? Infinity : WALK_FIX_MS);
    const fresh = samples.filter(s => now-s.timestamp <= maxAge && s.timestamp <= now+1000);
    const latest = fresh.at(-1);
    const stable = fresh.length >= getNavigationOptions().gps_recovery_samples && fresh.every(s =>
      s.floor === latest.floor && fresh.every(p => startDistance(s,p) <= policy.gps_progress_accuracy_m));
    const precise = stable && fresh.every(f => f.accuracy <= accurateLimit(policy));
    const best = stable ? fresh.reduce((a,b) => b.accuracy <= a.accuracy ? b : a) : null;
    return { latest, precise, best };
  }
  return { push, read, reset };
}
