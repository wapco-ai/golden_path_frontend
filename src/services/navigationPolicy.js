import appConfig from '../config/appConfig.js';
import { OPTION_DEFAULTS, OPTION_RULES, hasOptions, optionIssue, optionsPayload } from './navigationOptions.js';

// Units are explicit. These are conservative offline defaults, not GNSS integrity claims.
export const POLICY_FIELDS = {
  warning_uncertainty_m: [20, 5, 100, 'حد هشدار خطای تجمعی (متر)'],
  snap_distance_m: [20, 1, 100, 'حد فاصله از مسیر (متر)'],
  arrival_radius_m: [3, 1, 5, 'شعاع رسیدن (متر)'],
  qr_accuracy_m: [2, 0.5, 5, 'خطای اولیه QR (متر)'],
  manual_accuracy_m: [5, 1, 10, 'خطای مبدأ انتخابی (متر)'],
  step_length_m: [0.7, 0.35, 1.1, 'طول قدم پیش‌فرض (متر)'],
  drift_per_meter: [0.3, 0.05, 1, 'افزایش خطا به ازای هر متر'],
  heading_max_age_ms: [5000, 500, 10000, 'عمر جهت معتبر (میلی‌ثانیه)'],
  measurement_max_age_ms: [15000, 1000, 30000, 'عمر موقعیت معتبر (میلی‌ثانیه)'],
  marker_snap_m: [5, 1, 10, 'تلورانس انطباق مارکر با مسیر (متر)'],
  route_window_m: [3, 1, 6, 'تلورانس پیشروی روی مسیر (متر)'],
  heading_tolerance_deg: [60, 15, 90, 'حد اختلاف جهت با مسیر (درجه)'],
  arrival_samples: [2, 2, 5, 'تعداد قدم معتبر برای تأیید رسیدن'],
  arrival_dwell_ms: [500, 300, 3000, 'زمان تأیید رسیدن (میلی‌ثانیه)'],
  gps_max_accuracy_m: [25, 3, 50, 'حد خطای دریافت GPS (متر)'],
  gps_progress_accuracy_m: [6, 1, 10, 'حد خطای پیشروی GPS (متر)'],
  gps_arrival_accuracy_m: [3, 1, 5, 'حد خطای رسیدن GPS (متر)'],
  reroute_gps_accuracy_m: [6, 1, 20, 'حد خطای GPS برای مسیریابی مجدد (متر)'],
  reroute_distance_m: [12, 3, 60, 'فاصله از مسیر برای مسیریابی مجدد (متر)'],
};
export const DEFAULT_NAVIGATION_POLICY = Object.freeze({ gps_enabled: false,
  ...Object.fromEntries(Object.entries(POLICY_FIELDS).map(([key, [value]]) => [key, value])) });
export const WALK_SPEED_FIELD = [1.2, 0.2, 3, 'سرعت پیاده‌روی (متر بر ثانیه)'];
export const validWalkSpeed = speed => Number.isFinite(speed)
  && speed >= WALK_SPEED_FIELD[1] && speed <= WALK_SPEED_FIELD[2];
const CACHE_KEY = 'navigation-policy-v2';
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// The form and the policy reader share the same ranges and dependency checks.
export function navigationPolicyIssue(value, { allowLegacyReroute = false } = {}) {
  if (typeof value?.gps_enabled !== 'boolean') return { field: 'gps_enabled', reason: 'boolean' };
  for (const [field, [, min, max]] of Object.entries(POLICY_FIELDS)) {
    // An older server must still be editable without sending it an unknown key.
    if (field === 'marker_snap_m' && !Object.hasOwn(value, field)) continue;
    if (!Number.isFinite(value[field]) || value[field] < min || value[field] > max) {
      return { field, reason: 'range' };
    }
  }
  if (!Number.isInteger(value.arrival_samples)) return { field: 'arrival_samples', reason: 'integer' };
  if (value.arrival_radius_m >= value.warning_uncertainty_m) return { field: 'arrival_radius_m', reason: 'dependency' };
  if (value.snap_distance_m > value.warning_uncertainty_m) return { field: 'snap_distance_m', reason: 'dependency' };
  if (value.gps_arrival_accuracy_m > value.gps_progress_accuracy_m) return { field: 'gps_arrival_accuracy_m', reason: 'dependency' };
  if (value.gps_progress_accuracy_m > value.gps_max_accuracy_m) return { field: 'gps_progress_accuracy_m', reason: 'dependency' };
  if (!allowLegacyReroute && value.reroute_gps_accuracy_m > value.gps_max_accuracy_m) {
    return { field: 'reroute_gps_accuracy_m', reason: 'dependency' };
  }
  return null;
}

export const validNavigationPolicy = (value, options) => navigationPolicyIssue(value, options) === null;

// Preserve valid fractional values received from older clients without rounding them on edit.
export function navigationInputStep(field, value) {
  if (field === 'arrival_samples' || OPTION_RULES[field]?.integer) return 1;
  const scale = field.endsWith('_ms') ? 1 : 100;
  const scaled = value * scale;
  return Number.isFinite(value) && Math.abs(scaled - Math.round(scaled)) > 1e-8 ? 'any' : 1 / scale;
}
let options = OPTION_DEFAULTS;
let capabilities = {};
export const getNavigationOptions = () => options;
export const getRuntimeCapabilities = () => capabilities;
let policy = DEFAULT_NAVIGATION_POLICY;
let policyVersion;
export const getPolicyVersion = () => policyVersion;
let walkSpeed = WALK_SPEED_FIELD[0];
export const getNavigationPolicy = () => policy;
export const getWalkSpeedMps = () => walkSpeed;

// Settings are loaded before mounting. Keep one snapshot throughout the trip.
export function setNavigationPolicy(value, speed = WALK_SPEED_FIELD[0], settings = {}) {
  const extended = hasOptions(settings);
  if (extended && optionIssue(settings.options)) return false;
  const compatible = {
    reroute_gps_accuracy_m: DEFAULT_NAVIGATION_POLICY.reroute_gps_accuracy_m,
    marker_snap_m: DEFAULT_NAVIGATION_POLICY.marker_snap_m,
    reroute_distance_m: DEFAULT_NAVIGATION_POLICY.reroute_distance_m,
    ...value
  };
  if (!validWalkSpeed(speed) || !validNavigationPolicy(compatible, { allowLegacyReroute: true })) return false;
  // Older servers accepted a limit above the acquisition gate. Retain the previous effective limit.
  compatible.reroute_gps_accuracy_m = Math.min(compatible.reroute_gps_accuracy_m, compatible.gps_max_accuracy_m);
  policyVersion = settings.version;
  policy = Object.freeze(Object.fromEntries(Object.keys(DEFAULT_NAVIGATION_POLICY).map(k => [k, compatible[k]])));
  options = extended ? Object.freeze(optionsPayload(settings).options) : OPTION_DEFAULTS;
  capabilities = settings.capabilities ?? {};
  walkSpeed = speed;
  return true;
}

export async function loadNavigationPolicy({ fetcher = globalThis.fetch, storage } = {}) {
  setNavigationPolicy(DEFAULT_NAVIGATION_POLICY);
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    const saved = JSON.parse(storage?.getItem(CACHE_KEY) || 'null');
    const age = Date.now() - saved?.savedAt;
    if (Number.isFinite(saved?.savedAt) && age >= 0 && age < CACHE_MAX_AGE_MS) {
      setNavigationPolicy(saved.policy, saved.walk_speed_mps, saved);
    }
  } catch { /* Missing, old or inaccessible storage leaves the offline defaults in force. */ }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetcher(`${appConfig.apiBaseUrl}/api/v1/navigation-settings`,
      { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return policy;
    const result = await response.json();
    if (setNavigationPolicy(result.policy, result.walk_speed_mps, result)) {
      const snapshot = { policy, walk_speed_mps: walkSpeed, version: result.version, savedAt: Date.now(),
        ...optionsPayload(result), capabilities };
      try { storage?.setItem(CACHE_KEY, JSON.stringify(snapshot)); } catch { /* Optional offline cache. */ }
    }
  } catch { /* Keep the last unexpired policy or conservative defaults. */ }
  finally { clearTimeout(timer); }
  return policy;
}
