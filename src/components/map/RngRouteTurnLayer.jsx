import React, { useLayoutEffect, useState } from 'react';
import { Layer, Source, useMap } from 'react-map-gl';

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

function* projectExit(map, coordinates) {
  for (const coordinate of coordinates) {
    const { x, y } = map.project(coordinate);
    yield [x, y];
  }
}

function turnFeatures(map, turn) {
  const center = map.project(turn.at);
  const canvas = map.getCanvas();
  if (center.x < -TIP_DISTANCE_PX || center.x > canvas.clientWidth + TIP_DISTANCE_PX
    || center.y < -TIP_DISTANCE_PX || center.y > canvas.clientHeight + TIP_DISTANCE_PX) return empty;

  const { path, distance } = takeLine(projectExit(map, turn.exit), TIP_DISTANCE_PX);
  if (distance < 2) return empty;

  const baseDistance = distance - Math.min(10.5, distance * 0.75);
  const base = takeLine(path, baseDistance).path.at(-1);
  const tip = path.at(-1);
  const dx = tip[0] - base[0], dy = tip[1] - base[1];
  const headLength = Math.hypot(dx, dy);
  if (headLength < 1) return empty;

  // Anchor the head on the exit and taper it for closely spaced bends.
  const halfWidth = Math.max(4, 7 * Math.sqrt(distance / TIP_DISTANCE_PX));
  const tangent = [dx / headLength, dy / headLength];
  const normal = [-tangent[1], tangent[0]];
  const wing = (side, padding) => base.map((value, i) =>
    value - padding * tangent[i] + side * (halfWidth + padding) * normal[i]);
  const head = [wing(-1, 0), tip, wing(1, 0)];
  // A filled outline keeps its screen width in the pitched map.
  const outline = [wing(-1, OUTLINE_PX), tip.map((value, i) => value + OUTLINE_PX * 1.5 * tangent[i]),
    wing(1, OUTLINE_PX)];

  const incoming = map.project(turn.previous);
  const incomingLength = Math.hypot(center.x - incoming.x, center.y - incoming.y);
  const ratio = incomingLength > 0 ? Math.min(1, APPROACH_DISTANCE_PX / incomingLength) : 0;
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

export default function RngRouteTurnLayer({ turn }) {
  const { current: map } = useMap();
  const [geometry, setGeometry] = useState(empty);

  useLayoutEffect(() => {
    if (!map || !turn) return undefined;
    const draw = () => setGeometry(turnFeatures(map, turn));
    draw();
    map.on('move', draw);
    map.on('resize', draw);
    return () => {
      map.off('move', draw);
      map.off('resize', draw);
    };
  }, [map, turn]);

  if (!turn) return null;
  return (
    <Source id="remaining-route-turns" type="geojson" data={geometry} tolerance={0}>
      <Layer id="remaining-route-turn-outline" type="line" layout={lineLayout}
        filter={['==', ['get', 'part'], 'shaft']} paint={{ 'line-color': '#172235', 'line-width': 8.6 }} />
      <Layer id="remaining-route-turn-head-outline" type="fill"
        filter={['==', ['get', 'part'], 'outline']} paint={{ 'fill-color': '#172235' }} />
      <Layer id="remaining-route-turn-arrow" type="line" layout={lineLayout}
        filter={['==', ['get', 'part'], 'shaft']} paint={{ 'line-color': 'white', 'line-width': 4.8 }} />
      <Layer id="remaining-route-turn-head" type="fill"
        filter={['==', ['get', 'part'], 'head']} paint={{ 'fill-color': 'white' }} />
    </Source>
  );
}