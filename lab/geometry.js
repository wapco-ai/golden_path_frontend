import { normalizeRouteSnapshot } from '../src/services/routingService.js';
import { haversineMeters, sliceLineByDistance } from '../src/utils/routeSegments.js';
import { projectPointOnRoute } from '../src/utils/rngNavigation.js';

export const start = [59.615, 36.287];
const metersLng = lat => 111195 * Math.cos(lat * Math.PI / 180);
export const shift = ([lng, lat], east, north) => [lng + east / metersLng(lat), lat + north / 111195];
export const at = (line, meters) => sliceLineByDistance(line, meters, meters)[0];
export function advance(line, point, stride, sign) {
  const projection = projectPointOnRoute(point, line);
  if (!projection) return point;
  const foot = [projection.geo.lng, projection.geo.lat];
  const gap = haversineMeters(point, foot);
  const origin = line[0];
  const next = line.find(p => haversineMeters(origin,p)>.001);
  const initialLength = next && haversineMeters(origin,next);
  if (initialLength && projection.alongDistanceM<=.001) {
    const initialVector = next.map((value,i)=>(value-origin[i])/initialLength);
    const startOffset = point.map((value,i)=>value-origin[i]);
    const scale=metersLng(origin[1]);
    const east=initialVector[0]*scale, north=initialVector[1]*111195;
    const signedDistance=(startOffset[0]*scale*east + startOffset[1]*111195*north)/(east*east+north*north);
    const extension=meters=>origin.map((value,i)=>value+meters*initialVector[i]);
    if (signedDistance<0 && haversineMeters(point,extension(signedDistance))<.01) {
      const target=signedDistance+sign*stride;
      return target<0 ? extension(target) : at(line,target);
    }
  }
  if (gap > stride) return point.map((v, i) => v + (foot[i] - v) * stride / gap);
  const target=projection.alongDistanceM + sign * (stride - gap);
  if (target<0 && initialLength) return origin.map((value,i)=>value+(next[i]-value)*target/initialLength);
  return at(line,target);
}
export function synthetic(length, bend) {
  const n = length / 3;
  const points = bend ? [start, shift(start, 0, n), shift(start, n, n), shift(start, n, n * 2)]
    : [start, shift(start, 0, length)];
  const geo = { type: 'Feature', geometry: { type: 'LineString', coordinates: points },
    properties: { floor: 0, distanceMeters: length, durationSeconds: length / 1.2 } };
  const names = ['شروع حرکت', 'به راست بپیچید', 'به چپ بپیچید', 'رسیدن به مقصد'];
  const types = ['stepStart', 'stepTurnRight', 'stepTurnLeft', 'stepArriveDestination'];
  const steps = points.map(([lon, lat], i) => {
    const index = i === points.length - 1 ? 3 : i;
    return { type: types[index], instruction: names[index], floor: 0, coord: { lon, lat }, routeM: i / (points.length - 1) };
  });
  return { geo, steps };
}
export async function serverRoute(from, to) {
  const endpoint = ([lon, lat]) => ({ type: 'coordinate', lat, lon, floor: 0 });
  const result = await fetch('/api/v1/routing/route', {
    method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ origin: endpoint(from), destination: endpoint(to), mode: 'walk',
      gender: 'both', lang: 'fa', maxAlternatives: 0, authStrict: true }), signal: AbortSignal.timeout(30000)
  });
  if (!result.ok) throw Error('خطای مسیر سرور ' + result.status);
  const route = normalizeRouteSnapshot(await result.json());
  if (route.geo?.geometry?.type !== 'LineString' || !route.steps.length) {
    throw Error('مسیر همکف پیدا نشد. مختصات را بررسی کنید.');
  }
  return route;
}

export function diagram(svg, onPoint) {
  let view, dragging = false;
  function pick(e) {
    const { x, y } = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    onPoint(shift(view.origin, (x - 160) / view.scale, (122 - y) / view.scale));
  }
  svg.onpointerdown = e => {
    if (!view) return;
    dragging = true;
    svg.setPointerCapture(e.pointerId);
    pick(e);
  };
  svg.onpointermove = e => { if (dragging) pick(e); };
  svg.onlostpointercapture = () => { dragging = false; };
  return (line, person, gps, accuracy, fit) => {
    if (!dragging) {
      const points = fit ? [...line, person, ...(gps ? [gps] : [])] : line;
      const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
      const origin = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
      const width = (Math.max(...xs) - Math.min(...xs)) * metersLng(origin[1]);
      const height = (Math.max(...ys) - Math.min(...ys)) * 111195;
      view = { origin, scale: Math.min(265 / Math.max(12, width), 190 / Math.max(12, height)) };
    }
    const { origin, scale } = view;
    const px = ([lng, lat]) => [160 + (lng - origin[0]) * metersLng(origin[1]) * scale, 122 - (lat - origin[1]) * 111195 * scale];
    const circle = (p, r, color, opacity = 1) => {
      const [x,y] = px(p);
      return '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + color + '" opacity="' + opacity + '" stroke="white" stroke-width="1.5"/>';
    };
    svg.innerHTML = '<polyline points="' + line.map(px).join(' ') + '" fill="none" stroke="#7436cc" stroke-linejoin="round" stroke-width="4"/>'
      + circle(line.at(-1), 6, '#7436cc')
      + (gps ? circle(gps, accuracy * scale, '#dd6617', .13) + circle(gps, 10, '#dd6617') : '')
      + circle(person, 6, '#008272') + '<path d="M15 224v6h60v-6" fill="none" stroke="#536879"/>'
      + '<text x="45" y="221" text-anchor="middle" font-size="11" fill="#536879" direction="ltr">' + (60 / scale).toFixed(1) + ' m</text>';
  };
}
