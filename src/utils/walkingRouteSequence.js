import { POLICY_FIELDS, getNavigationOptions } from '../services/navigationPolicy.js';
import { isFresh } from './locationQuality.js';
import { bearingAtRouteM, isNavigationGeo, projectPointOnRoute } from './rngNavigation.js';
import { haversineMeters, sliceLineByDistance } from './routeSegments.js';
import { ambiguousRejoin } from './walkableDr.js';
import { headingDifference, localRecoveryRadius, MIN_FORWARD_M, STRIDE_MARGIN_M } from './walkingMotion.js';

const xy = point => [point.lng, point.lat];
const signedTurn = (to, from) => ((to - from + 540) % 360) - 180;

// Record the sensor track even when the geometry solver holds its own pose.
export function recordRouteStride(previous, point, distance, timestamp, now, policy) {
  if (!isNavigationGeo(point) || !point.trusted || point.bridged || point.timestamp !== timestamp
    || !Number.isFinite(point.heading) || !Number.isFinite(distance)
    || !isFresh(timestamp, now, policy.heading_max_age_ms)) return null;
  const run = { point, distance, steps: [] };
  if (!previous || previous.point.timestamp >= timestamp
    || !isFresh(previous.point.timestamp, now, policy.heading_max_age_ms)) return run;
  const delta = distance - previous.distance;
  const length = haversineMeters(xy(previous.point), xy(point));
  const direction = bearingAtRouteM([xy(previous.point), xy(point)], 0);
  const tolerance = Math.min(30,policy.heading_tolerance_deg,getNavigationOptions().heading_stability_deg);
  if (delta <= 0 || delta > POLICY_FIELDS.step_length_m[2] + STRIDE_MARGIN_M
    || length <= MIN_FORWARD_M || Math.abs(length-delta) > STRIDE_MARGIN_M
    || !Number.isFinite(direction) || headingDifference(direction,point.heading) > tolerance) return run;
  run.steps = [...previous.steps,{ from:previous.point, point, direction, length:Math.min(length,delta) }]
    .filter(step=>isFresh(step.from.timestamp,now,policy.heading_max_age_ms));
  run.landmark = previous.landmark;
  run.agreementAt = previous.agreementAt;
  run.passage = previous.passage;
  return run;
}

// Match a measured change of direction, not the nearest absolute raw point.
// The reach of this hypothesis comes from the observed strides around it.
function landmarkStation(steps, coordinates, from, required, tolerance) {
  if (steps.length < required * 2) return null;
  const incoming = steps.slice(-required * 2,-required);
  const outgoing = steps.slice(-required);
  const entry = incoming.at(-1).direction, exit = outgoing[0].direction;
  const change = signedTurn(exit,entry);
  if (Math.abs(change) < 30
    || incoming.some(step=>headingDifference(step.direction,entry)>tolerance)
    || outgoing.some(step=>headingDifference(step.direction,exit)>tolerance)) return null;
  const length = run => run.reduce((sum,step)=>sum+step.length,0);
  const span = length(steps), after = length(outgoing);
  let along = 0;
  const candidates = [];
  for (let i=1;i+1<coordinates.length;i++) {
    const a = coordinates[i-1], b = coordinates[i], c = coordinates[i+1];
    along += haversineMeters(a,b);
    if (along < from-after || along > from+span) continue;
    const inbound = bearingAtRouteM([a,b],0), outbound = bearingAtRouteM([b,c],0);
    const turn = signedTurn(outbound,inbound);
    if (!Number.isFinite(turn) || turn*change <= 0 || Math.abs(change-turn)>tolerance
      || headingDifference(entry,inbound)>tolerance || headingDifference(exit,outbound)>tolerance) continue;
    const advance = outgoing.reduce((sum,step)=>sum+step.length
      * Math.cos(signedTurn(step.direction,outbound)*Math.PI/180),0);
    let end = along;
    for (let j=i;j+1<coordinates.length;j++) {
      const segment = [coordinates[j],coordinates[j+1]];
      const meters = haversineMeters(...segment);
      if (meters <= 1e-6) continue;
      if (headingDifference(bearingAtRouteM(segment,0),outbound)>tolerance) break;
      end += meters;
    }
    if (along+advance <= end) candidates.push({along:along+advance,end});
  }
  return candidates.length === 1 ? candidates[0] : null;
}

export function routeSequenceStation(run, coordinates, from, policy) {
  const { heading_recovery_samples: required, heading_stability_deg } = getNavigationOptions();
  if (!run || run.steps.length < required || !Number.isFinite(from)) return null;
  const tolerance = Math.min(30,policy.heading_tolerance_deg,heading_stability_deg);
  const latest = run.steps.at(-1);
  const measured = projectPointOnRoute(xy(latest.point),coordinates);
  if (!measured || ambiguousRejoin(measured,policy.route_window_m)) return null;
  const landmark = landmarkStation(run.steps,coordinates,from,required,tolerance);
  if (landmark && landmark.along >= from) return {along:landmark.along,landmark};
  const aligned = run.landmark && from < run.landmark.end;
  if (!aligned && measured.lateralDistanceM > localRecoveryRadius(policy)) return null;
  const prior = projectPointOnRoute(xy(latest.from),coordinates);
  if (!prior || measured.alongDistanceM < prior.alongDistanceM || ambiguousRejoin(prior,policy.route_window_m)) return null;
  const distance = aligned ? Math.min(latest.length,run.landmark.end-from)
    : Math.min(latest.length,measured.alongDistanceM-from);
  if (distance <= MIN_FORWARD_M) return null;
  const [a] = sliceLineByDistance(coordinates,from,from);
  const [b] = sliceLineByDistance(coordinates,from+distance,from+distance);
  const chord = bearingAtRouteM([a,b],0);
  const angle = headingDifference(chord,latest.direction);
  if (!Number.isFinite(angle) || angle > tolerance
    || run.steps.slice(-required).some(step=>headingDifference(step.direction,chord)>tolerance)) return null;
  return {along:from+distance*Math.cos(angle*Math.PI/180), landmark:false};
}
