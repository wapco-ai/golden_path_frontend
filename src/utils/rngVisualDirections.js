import { isMultifloor } from './multifloorRoute.js';
import { bearingAtRouteM } from './rngNavigation.js';
import { haversineMeters } from './routeSegments.js';

const SHARP_TURN_DEGREES = 30;
const MIN_BEND_DEGREES = 20;
// Only accumulate gentle changes that belong to one local, continuous bend.
const MAX_CURVE_VERTEX_GAP_M = 12;
const TURN_POSITION_EPSILON_M = 0.1;
const MAX_APPROACH_METERS = 8;
const MAX_EXIT_METERS = 3;

const explicitDirections = {
  stepTurnBack: 'down',
  stepTurnLeft: 'left',
  stepTurnRight: 'right',
  stepGoStraight: 'up',
  stepArriveDestination: 'arrived',
};
const turnDirections = new Set(['left', 'right', 'bend-left', 'bend-right', 'down']);
const entranceSteps = new Set(['stepMoveToDoor', 'stepPassDoor', 'stepPassConnection', 'stepEnterNextSahn', 'stepPassSahn']);

export function routeLineTurns(line) {
  const turns = [];
  let curve = [];
  function finishCurve() {
    const angle = curve.reduce((sum, vertex) => sum + vertex.angle, 0);
    if (Math.abs(angle) >= MIN_BEND_DEGREES) {
      // Anchor on an actual route vertex, halfway through the accumulated change of heading.
      let change = 0;
      const middle = curve.find(vertex => {
        change += Math.abs(vertex.angle);
        return change >= Math.abs(angle) / 2;
      });
      turns.push({ ...middle, angle, direction: turnDirection(angle) });
    }
    curve = [];
  }
  let previous;
  let incoming = null;
  let distance = 0;
  for (let i = 0; i + 1 < line.length; i++) {
    const at = line[i];
    const next = line[i + 1];
    const outgoing = bearingAtRouteM([at, next], 0);
    if (outgoing === null) continue;
    if (incoming !== null) {
      const angle = ((outgoing - incoming + 540) % 360) - 180;
      const vertex = { previous, at, index: i, angle, distance };
      const last = curve.at(-1);
      if (last && (distance - last.distance > MAX_CURVE_VERTEX_GAP_M
        || (Math.abs(angle) >= 0.01 && Math.sign(angle) !== Math.sign(last.angle)))) finishCurve();
      if (Math.abs(angle) >= SHARP_TURN_DEGREES) {
        finishCurve();
        turns.push({ ...vertex, direction: turnDirection(angle) });
      } else if (Math.abs(angle) >= 0.01) {
        curve.push(vertex);
      }
    }
    distance += haversineMeters(at, next);
    previous = at;
    incoming = outgoing;
  }
  finishCurve();
  // Let the displayed arrow follow short route segments up to the next bend.
  for (const [index, turn] of turns.entries()) {
    const next = turns[index + 1];
    turn.exit = line.slice(turn.index, next ? next.index + 1 : line.length);
  }
  return { turns, distance };
}

function turnDirection(angle) {
  const magnitude = Math.abs(angle);
  if (magnitude > 150) return 'down';
  const side = angle > 0 ? 'right' : 'left';
  return magnitude < 60 ? `bend-${side}` : side;
}

function defaultDirection(step) {
  const explicit = explicitDirections[step.type];
  if (explicit) return explicit;
  if (step.type === 'stepChangeFloor') {
    return Number(step.toFloor) < Number(step.fromFloor ?? step.floor) ? 'floor-down' : 'floor';
  }
  const maneuver = step.routeStep?.maneuver ?? step.maneuver;
  if (turnDirections.has(maneuver)) return maneuver;
  if (entranceSteps.has(step.type)) return 'entrance';
  if (!Number.isFinite(step.routeM) && !Number.isFinite(step.toM) && turnDirections.has(step.direction)) {
    return step.direction;
  }
  return step.type === 'stepStart' ? 'up' : 'route';
}

const isTransfer = step => ['stepChangeFloor', 'stepUseStairs'].includes(step.type);

export function buildRngTurnGuide(geo, steps) {
  const guide = steps.map(step => ({ direction: defaultDirection(step), sequence: [] }));
  if (!geo) return guide;
  const multi = isMultifloor(geo);
  const lines = multi
    ? (geo.properties.segments || []).filter(segment => segment.kind === 'walk')
    : [{ geometry: geo.geometry }];

  for (const { id, floor, geometry } of lines) {
    if (geometry?.type !== 'LineString') continue;
    const shape = routeLineTurns(geometry.coordinates);
    const { turns, distance } = shape;
    const anchors = [];
    steps.forEach((step, index) => {
      if (multi && (String(step.segmentId) !== String(id)
        || (step.floor != null && Number(step.floor) !== Number(floor)))) return;

      if (!isTransfer(step)) {
        guide[index].shape = shape;
        if (Number.isFinite(step.fromM) && Number.isFinite(step.toM)) {
          guide[index].sequence = turns.filter(turn =>
            turn.distance > step.fromM * distance + TURN_POSITION_EPSILON_M
            && turn.distance <= step.toM * distance + TURN_POSITION_EPSILON_M);
        }
      }

      // Single-floor instructions describe the end of the displayed segment.
      // Multi-floor instructions are attached to a position on their own walk segment.
      const fraction = step.previewAt === 'end' ? step.routeStep?.routeM ?? step.toM : step.routeM;
      if (Number.isFinite(fraction) && fraction >= 0 && fraction <= 1) {
        const inferred = ['entrance', 'route', 'up'].includes(guide[index].direction) && !explicitDirections[step.type];
        anchors.push({ index, at: fraction * distance, inferred, nearest: Infinity });
      }
    });

    for (const turn of turns) {
      // Assign a bend to one instruction, even when two door anchors are close.
      // Terminal and explicit steps also claim bends to avoid borrowing them for a neighbour.
      let nearest;
      let gap = Infinity;
      for (const anchor of anchors) {
        const offset = anchor.at - turn.distance;
        if (offset > MAX_APPROACH_METERS || offset < -MAX_EXIT_METERS || Math.abs(offset) >= gap) continue;
        nearest = anchor;
        gap = Math.abs(offset);
      }
      if (!nearest?.inferred || gap >= nearest.nearest) continue;
      nearest.nearest = gap;
      guide[nearest.index].direction = turn.direction;
    }
  }
  // A stair instruction can also occur inside a single-floor LineString.
  if (multi) return guide;
  let stop = Infinity;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isTransfer(steps[i])) stop = steps[i].fromM ?? steps[i].routeM ?? Infinity;
    else guide[i].stop = stop;
  }
  return guide;
}

// Both the map and panel consume this ordered suffix of the original walk geometry.
export function remainingGuideTurns(entry, progress, preview = false) {
  const shape = entry?.shape;
  if (!shape || !Number.isFinite(progress)) return [];
  const position = progress * shape.distance;
  // At a live apex its incoming tangent is still known. A step preview starts
  // just after the preceding step's boundary and should not replay that turn.
  const start = position + (preview ? TURN_POSITION_EPSILON_M : -TURN_POSITION_EPSILON_M);
  const end = (entry.stop ?? 1) * shape.distance;
  return shape.turns.filter(turn => turn.distance > start && turn.distance <= end);
}
