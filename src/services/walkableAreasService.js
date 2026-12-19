import appConfig from '../config/appConfig.js';
import { normalizeWalkableAreas } from '../utils/walkableDr.js';
export async function fetchWalkableAreas(floor, gender, signal) {
  const snapshot = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const query = new URLSearchParams({ floor: String(floor), gender, mode: 'walk', snapshot });
  const response = await fetch(`${appConfig.apiBaseUrl}/api/v1/routing/walkable-areas?${query}`, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Walkable geometry unavailable');
  const body = await response.json();
  if (Number(body.floor) !== floor || body.gender !== gender || body.snapshot !== snapshot) throw new Error('Walkable geometry context changed');
  const areas = normalizeWalkableAreas(body);
  if (!areas) throw new Error('Invalid walkable geometry');
  return areas;
}

// A failed access check immediately invalidates door permissions. Retry with
// a fresh snapshot and a bounded delay, never overlapping two requests.
export function watchWalkableAreas(floor, gender, onChange) {
  let stopped = false, retryMs = 1000, timer, controller;
  const refresh = async () => {
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    let delay = 15000;
    let areas = null;
    try {
      areas = await fetchWalkableAreas(floor, gender, controller.signal);
      if (controller.signal.aborted) areas = null;
    } catch {
      // Only a new validated response may restore access.
    } finally {
      clearTimeout(timeout);
    }
    if (stopped) return;
    if (areas === null) {
      delay = retryMs;
      retryMs = Math.min(15000, retryMs * 2);
    } else retryMs = 1000;
    onChange(areas);
    if (!stopped) timer = setTimeout(refresh, delay);
  };
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    controller.abort();
  };
}
