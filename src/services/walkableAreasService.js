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
