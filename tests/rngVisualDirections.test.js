import test from 'node:test';
import assert from 'node:assert/strict';
import { internalTurnCue, reserveTurnCue, buildRngTurnGuide, routeLineTurns, remainingGuideTurns } from '../src/utils/rngVisualDirections.js';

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


function fromBearings(bearings, leg = 10) {
  const values = [[59.615, 36.287]];
  for (const degrees of bearings) {
    const [x,y] = values.at(-1);
    const a = degrees * Math.PI / 180;
    values.push([x + leg * Math.sin(a) / (111195 * Math.cos(y * Math.PI / 180)), y + leg * Math.cos(a) / 111195]);
  }
  return values;
}

test('mild S bends survive, tiny deviations and short jitter do not', () => {
  const bends = (angles, length) => routeLineTurns(fromBearings(angles, length)).turns.map(t => t.direction);
  assert.deepEqual(bends([0,18,0]), ['bend-right','bend-left']);
  assert.deepEqual(bends([0,8,0]), []);
  assert.deepEqual(bends([0,18,0], 0.6), []);
  assert.deepEqual(bends([0,12,24]), ['bend-right']);
  assert.deepEqual(bends([0,70,200,30]), ['right','right','down']);
});

test('each step owns its interior bends and no prompt repeats at a boundary', () => {
  const geo = { geometry: geometry(fromBearings([0,18,0,90,0])) };
  const [a,b] = buildRngTurnGuide(geo,[{fromM:0,toM:0.6},{fromM:0.6,toM:1}]);
  assert.deepEqual(remainingGuideTurns(a,0).map(t=>t.direction),['bend-right','bend-left','right']);
  assert.deepEqual(remainingGuideTurns(b,0.6).map(t=>t.direction),['left']);
  assert.equal(internalTurnCue(a,remainingGuideTurns(a,0.5),0.5),null);
  assert.equal(remainingGuideTurns(a,0.25)[0].direction,'bend-left');
});

test('voice stages at 15 and 4 metres with no repeats on jitter or after passing', () => {
  const [g] = buildRngTurnGuide({geometry:geometry(fromBearings([0,90],20))},[{fromM:0,toM:1}]);
  const history = new Map();
  const cue = m => internalTurnCue(g,g.sequence,(g.sequence[0].distance-m)/g.shape.distance);
  assert.equal(cue(16),null);
  assert.equal(cue(15).stage,1);
  assert.ok(reserveTurnCue(history,cue(14),10000));
  assert.equal(reserveTurnCue(history,cue(9),13000),false);
  assert.equal(cue(4).stage,2);
  assert.ok(reserveTurnCue(history,cue(3),18000));
  assert.equal(reserveTurnCue(history,cue(6),22000),false);
  assert.equal(cue(-1),null);
});

test('nearby turns share one speech cue without suppressing their separate arrows', () => {
  const [g] = buildRngTurnGuide({geometry:geometry(fromBearings([0,90,0],5))},[{fromM:0,toM:1}]);
  const cue = internalTurnCue(g,g.sequence,0);
  assert.equal(cue.group.length,2);
  const h=new Map();
  assert.ok(reserveTurnCue(h,cue,10000));
  assert.equal(reserveTurnCue(h,{group:[g.sequence[1]],stage:1},15000),false);
});

test('mild bends do not alter non-walking guidance or endpoint instructions', () => {
  const geo = {geometry:geometry(fromBearings([0,18,0]))};
  const step = {type:'stepGoStraight',fromM:0,toM:1};
  assert.deepEqual(buildRngTurnGuide(geo,[step],false)[0].sequence,[]);
  const [a,b] = buildRngTurnGuide(geo,[{...step,toM:1/3},{...step,fromM:1/3}]);
  assert.equal(a.sequence.length,0);
  assert.equal(b.sequence.length,1);
  assert.equal(b.direction,'up');
});
