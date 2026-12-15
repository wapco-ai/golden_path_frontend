import { useEffect, useState } from 'react';
import { bbox, booleanPointInPolygon } from '@turf/turf';
import { normalizeFloor } from '../utils/floors.js';
import { decodeTileFeatures, latToTileY, lngToTileX } from '../utils/loadGeoJsonData.js';
import { engineeringTileUrl } from './usePublicFloorMap.jsx';

const ZOOM = 18;
const BOUNDARY_MARGIN_M = 0.75;

function coveredAt(areas, lng, lat, previous) {
  // Gaps between mapped rooms are not necessarily open courtyards.
  const lookup = point => areas.find(area => booleanPointInPolygon(point, area))?.properties.is_covered;
  const covered = lookup([lng, lat]);
  if (covered == null) return previous;
  if (previous == null || covered === previous) return covered;

  // Keep the current map while the marker straddles a doorway.
  const dy = BOUNDARY_MARGIN_M / 111195;
  const dx = dy / Math.cos(lat * Math.PI / 180);
  const neighbors = [[lng - dx, lat], [lng + dx, lat], [lng, lat - dy], [lng, lat + dy]];
  return neighbors.every(point => lookup(point) === covered) ? covered : previous;
}

export default function useNavigationCoverage(enabled, floor, language, lng, lat) {
  const level = normalizeFloor(floor);
  const active = enabled && level !== null && level !== -1;
  const valid = active && Number.isFinite(lng) && Number.isFinite(lat);
  const x = valid ? lngToTileX(lng, ZOOM) : null;
  const y = valid ? latToTileY(lat, ZOOM) : null;
  const url = valid ? engineeringTileUrl(language, level, ZOOM, x, y) : null;
  const [tile, setTile] = useState(null);
  const [last, setLast] = useState(null);

  // Only fetch when crossing a tile or floor, never on every location update.
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let retry;
    async function load() {
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(String(response.status));
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;
        const areas = decodeTileFeatures(buffer, 'engineering_areas', { x, y, z: ZOOM })
          .filter(f => typeof f.properties.is_covered === 'boolean' && ['Polygon', 'MultiPolygon'].includes(f.geometry.type));
        for (const area of areas) area.bbox = bbox(area);
        setTile({ url, areas });
      } catch {
        // A failed lookup isn't evidence of an exit.
        if (!controller.signal.aborted) retry = setTimeout(load, 10000);
      }
    }
    load();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [url, x, y]);

  useEffect(() => {
    setLast(previous => {
      if (!active) return null;
      const current = previous?.level === level ? previous : null;
      if (!url || tile?.url !== url) return current;
      const covered = coveredAt(tile.areas, lng, lat, current?.covered);
      return covered === current?.covered ? current : { level, covered };
    });
  }, [active, level, url, tile, lng, lat]);

  return active && last?.level === level && last.covered;
}
