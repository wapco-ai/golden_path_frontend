import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRngTurnGuide, routeLineTurns, remainingGuideTurns } from '../src/utils/rngVisualDirections.js';

const rngStepDirections = (geo, steps) => buildRngTurnGuide(geo, steps).map(step => step.direction);
const line = [[59.615, 36.287], [59.615, 36.2872], [59.6152, 36.2872]];
const geometry = coordinates => ({ type: 'LineString', coordinates });
const { turns, distance } = routeLineTurns(line);
const doorAt = (offset, segmentId, floor) => ({
  type: 'stepPassDoor', direction: 'straight',
  routeM: (turns[0].distance + offset) / distance, segmentId, floor,
});

test('one bend belongs to the nearest door, and distant doors use the entrance icon', () => {
  const geo = { geometry: geometry(line) };
  assert.deepEqual(rngStepDirections(geo, [doorAt(2), doorAt(5), doorAt(10)]),
    ['right', 'entrance', 'entrance']);
  assert.deepEqual(rngStepDirections(geo, [doorAt(5), doorAt(-5)]), ['right', 'entrance']);
});

test('multi-floor guide uses only the relevant walk segment, with no turn across a floor transfer', () => {
  const geo = { properties: { multifloor: true, segments: [
    { id: 0, floor: 0, kind: 'walk', geometry: geometry(line) },
    { id: 1, kind: 'escalator', fromFloor: 0, toFloor: 1 },
    { id: 2, floor: 1, kind: 'walk', geometry: geometry([line[0], line[2]]) },
  ] } };
  const transfer = { type: 'stepChangeFloor', segmentId: 1, fromFloor: 0, toFloor: 1 };
  assert.deepEqual(rngStepDirections(geo, [doorAt(5, 0, 0), transfer, doorAt(5, 2, 1)]),
    ['right', 'floor', 'entrance']);
});

test('explicit instructions keep their direction and repeated coordinates do not create extra bends', () => {
  const geo = { geometry: geometry([line[0], line[1], line[1], line[2]]) };
  assert.equal(routeLineTurns(geo.geometry.coordinates).turns.length, 1);
  assert.deepEqual(rngStepDirections(geo, [
    { ...doorAt(0), type: 'stepTurnLeft' }, doorAt(3), { type: 'stepGoStraight' },
  ]), ['left', 'entrance', 'up']);
});

test('one ordered set covers multiple bends, step boundaries and the exact live apex', () => {
  const geo = { geometry: geometry([...line, [line[2][0], 36.2874]]) };
  const full = { type: 'stepPassDoor', fromM: 0, toM: 1 };
  const [entry] = buildRngTurnGuide(geo, [full]);
  const [first, second] = entry.sequence;
  assert.deepEqual(entry.sequence.map(t => t.direction), ['right', 'left']);
  const below = first.distance / entry.shape.distance;
  assert.equal(remainingGuideTurns(entry, below)[0], first);
  assert.equal(remainingGuideTurns(entry, below + 0.01)[0], second);
  assert.equal(remainingGuideTurns(entry, 1).length, 0);
  const [short, next] = buildRngTurnGuide(geo, [{ ...full, toM: below / 2 }, { ...full, fromM: below / 2 }]);
  assert.equal(short.shape, next.shape);
  assert.equal(remainingGuideTurns(short, 0)[0], next.sequence[0]);
  const [before, stairs] = buildRngTurnGuide(geo, [full, { type: 'stepUseStairs', fromM: below / 2 }]);
  assert.deepEqual(remainingGuideTurns(before, 0), []);
  assert.deepEqual(remainingGuideTurns(stairs, 0), []);
});
