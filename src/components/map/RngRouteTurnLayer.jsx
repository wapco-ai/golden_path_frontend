import React, { useLayoutEffect, useState } from 'react';
import { Layer, Source, useMap } from 'react-map-gl';
import { haversineMeters } from '../../utils/routeSegments.js';

const TIP_DISTANCE_PX = 19;
const APPROACH_DISTANCE_PX = 12;
const OUTLINE_PX = 2;
const lineLayout = { 'line-cap': 'round', 'line-join': 'round' };
const empty = { type: 'FeatureCollection', features: [] };

function takeLine(points, limit) {
  const path = [];
  let distance = 0;
  for (const point of points) {
    const previous = path.at(-1);
    if (!previous) {
      path.push(point);
      continue;
    }
    const leg = Math.hypot(point[0] - previous[0], point[1] - previous[1]);
    if (leg < 0.01) continue;
    if (distance + leg >= limit) {
      const ratio = (limit - distance) / leg;
      path.push(previous.map((value, i) => value + ratio * (point[i] - value)));
      return { path, distance: limit };
    }
    path.push(point);
    distance += leg;
  }
  return { path, distance };
}

function projectLeg(map, start, from, to, limit) {
  const end = map.project(to);
  if (!map.getPitch()) return end;

  // A vertex behind the camera projects onto the opposite ray. Check the
  // direction within the first metre, keeping the actual endpoint for short legs.
  const meters = haversineMeters(from, to);
  if (meters <= 1) return end;
  const near = map.project([from[0] + (to[0] - from[0]) / meters, from[1] + (to[1] - from[1]) / meters]);
  const dx = near.x - start.x, dy = near.y - start.y;
  if (Number.isFinite(end.x) && Number.isFinite(end.y)
    && dx * (end.x - start.x) + dy * (end.y - start.y) >= 0) return end;

  const ratio = limit / Math.hypot(dx, dy);
  return { x: start.x + dx * ratio, y: start.y + dy * ratio };
}

function* projectExit(map, coordinates, center) {
  let point = center;
  yield [point.x, point.y];
  for (let i = 1; i < coordinates.length; i++) {
    point = projectLeg(map, point, coordinates[i - 1], coordinates[i], TIP_DISTANCE_PX);
    yield [point.x, point.y];
  }
}

function turnFeatures(map, turn, scale) {
  const center = map.project(turn.at);
  const canvas = map.getCanvas();
  if (center.x < -TIP_DISTANCE_PX || center.x > canvas.clientWidth + TIP_DISTANCE_PX
    || center.y < -TIP_DISTANCE_PX || center.y > canvas.clientHeight + TIP_DISTANCE_PX) return empty;

  const { path, distance } = takeLine(projectExit(map, turn.exit, center), TIP_DISTANCE_PX * scale);
  if (distance < 2) return empty;

  const baseDistance = distance - Math.min(10.5 * scale, distance * 0.75);
  const base = takeLine(path, baseDistance).path.at(-1);
  const tip = path.at(-1);
  const dx = tip[0] - base[0], dy = tip[1] - base[1];
  const headLength = Math.hypot(dx, dy);
  if (headLength < 1) return empty;

  // Anchor the head on the exit and taper it for closely spaced bends.
  const halfWidth = Math.max(3, 7 * scale * Math.sqrt(distance / TIP_DISTANCE_PX));
  const tangent = [dx / headLength, dy / headLength];
  const normal = [-tangent[1], tangent[0]];
  const wing = (side, padding) => base.map((value, i) =>
    value - padding * tangent[i] + side * (halfWidth + padding) * normal[i]);
  const head = [wing(-1, 0), tip, wing(1, 0)];
  // A filled outline keeps its screen width in the pitched map.
  const outline = [wing(-1, OUTLINE_PX), tip.map((value, i) => value + OUTLINE_PX * 1.5 * tangent[i]),
    wing(1, OUTLINE_PX)];

  const incoming = projectLeg(map, center, turn.at, turn.previous, APPROACH_DISTANCE_PX);
  const incomingLength = Math.hypot(center.x - incoming.x, center.y - incoming.y);
  const ratio = incomingLength > 0 ? Math.min(1, APPROACH_DISTANCE_PX * scale / incomingLength) : 0;
  const start = [center.x + (incoming.x - center.x) * ratio, center.y + (incoming.y - center.y) * ratio];
  const shaft = [start, ...takeLine(path, Math.min(distance, baseDistance + 2)).path];
  const toCoordinates = points => points.map(point => map.unproject(point).toArray());
  const polygon = points => {
    const ring = toCoordinates(points);
    ring.push(ring[0]);
    return { type: 'Polygon', coordinates: [ring] };
  };

  return {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { part: 'shaft', direction: turn.direction },
        geometry: { type: 'LineString', coordinates: toCoordinates(shaft) } },
      { type: 'Feature', properties: { part: 'outline' }, geometry: polygon(outline) },
      { type: 'Feature', properties: { part: 'head', direction: turn.direction }, geometry: polygon(head) }
    ]
  };
}

export default function RngRouteTurnLayer({ turns }) {
  const { current: map } = useMap();
  const [geometry, setGeometry] = useState(empty);

  useLayoutEffect(() => {
    if (!map || !turns?.length) return undefined;
    const draw = () => {
      const shown = [];
      const features = [];
      for (const turn of turns.slice(0, 3)) {
        const at = map.project(turn.at);
        if (shown.some(p => Math.hypot(p.at.x - at.x, p.at.y - at.y) < 30
          || turn.distance - p.distance < 3)) continue;
        const primary = turn === turns[0];
        const arrow = turnFeatures(map, turn, primary ? 1 : 0.74);
        if (!arrow.features.length) continue;
        shown.push({ at, distance: turn.distance });
        for (const feature of arrow.features) {
          feature.properties.primary = primary;
          features.push(feature);
        }
      }
      setGeometry({ type: 'FeatureCollection', features });
    };
    draw();
    map.on('move', draw);
    map.on('resize', draw);
    return () => {
      map.off('move', draw);
      map.off('resize', draw);
    };
  }, [map, turns]);

  if (!turns?.length) return null;
  return (
    <Source id="remaining-route-turns" type="geojson" data={geometry} tolerance={0}>
      <Layer id="remaining-route-turn-outline" type="line" layout={lineLayout}
        filter={['==', ['get', 'part'], 'shaft']} paint={{ 'line-color': '#172235', 'line-width': ['case', ['get', 'primary'], 8.6, 6] }} />
      <Layer id="remaining-route-turn-head-outline" type="fill"
        filter={['==', ['get', 'part'], 'outline']} paint={{ 'fill-color': '#172235' }} />
      <Layer id="remaining-route-turn-arrow" type="line" layout={lineLayout}
        filter={['==', ['get', 'part'], 'shaft']} paint={{ 'line-color': 'white', 'line-width': ['case', ['get', 'primary'], 4.8, 3] }} />
      <Layer id="remaining-route-turn-head" type="fill"
        filter={['==', ['get', 'part'], 'head']} paint={{ 'fill-color': ['case', ['get', 'primary'], 'white', '#d2eeff'] }} />
    </Source>
  );
}
