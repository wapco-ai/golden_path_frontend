import test from 'node:test';
import assert from 'node:assert/strict';
import { RouteRequestOwner } from '../src/utils/routeRequestOwner.js';

const setup = () => {
  const state = { route: {}, steps: [], origin: {}, destination: {}, floor: 0, mode: 'walk',
    gender: 'both', pause: null, leg: 1 };
  return { state, owner: new RouteRequestOwner(() => ({ ...state })) };
};

test('one live owner across automatic, manual, QR, resume and start requests', () => {
  const { owner } = setup();
  const ticket = owner.begin('walking');
  for (const kind of ['walking', 'correction', 'qr', 'resume', 'start', 'preview']) {
    assert.equal(owner.begin(kind), null);
  }
  assert.equal(owner.commit(ticket), true);
  assert.equal(owner.commit(ticket), false);
  assert.ok(owner.begin('qr'));
});

test('a late response/finally from a canceled request cannot commit or release its replacement', async () => {
  const { owner } = setup();
  let resolve;
  const response = new Promise(r => { resolve = r; });
  const old = owner.begin('walking');
  let installed = false;
  const completing = response.then(() => { installed = owner.commit(old); }).finally(() => owner.release(old));
  owner.cancel('walking');
  assert.equal(old.controller.signal.aborted, true);
  const qr = owner.begin('qr');
  resolve();
  await completing;
  assert.equal(installed, false);
  assert.equal(owner.current, qr);
  assert.equal(owner.commit(qr), true);
});

for (const [field, changed] of Object.entries({
  route: {}, steps: [], origin: {}, destination: {}, floor: -1, mode: 'van',
  gender: 'female', pause: {}, leg: 2
})) {
  test('stale response cannot commit after ' + field + ' changes', () => {
    const { state, owner } = setup();
    const previous = state[field];
    const ticket = owner.begin('walking');
    state[field] = changed;
    assert.equal(owner.valid(ticket), false);
    assert.equal(owner.commit(ticket), false);
    owner.invalidate();
    assert.equal(ticket.controller.signal.aborted, true);
    // Even changing back must not resurrect the invalidated request.
    state[field] = previous;
    assert.equal(owner.commit(ticket), false);
    assert.ok(owner.begin('walking'));
  });
}

test('canceling QR lookup releases its ownership before transport responds', () => {
  const { owner } = setup();
  const scan = new AbortController();
  const qr = owner.begin('qr', { signal: scan.signal });
  scan.abort();
  assert.equal(qr.controller.signal.aborted, true);
  assert.equal(owner.current, null);
  const next = owner.begin('walking');
  assert.equal(owner.release(qr), false);
  assert.equal(owner.current, next);
  assert.equal(owner.begin('qr', { signal: scan.signal }), null);
});

test('resume route installation hands off to a distinct ticket on the new route', () => {
  const { state, owner } = setup();
  const pause = { step: 0 };
  state.pause = pause;
  const request = owner.begin('resume');
  assert.equal(owner.commit(request), true);
  state.route = {};
  state.pause = { step: 0 };
  const display = owner.begin('resume-apply', { controller: request.controller });
  assert.equal(owner.release(request), false);
  assert.equal(owner.current, display);
  owner.cancel();
  assert.equal(owner.commit(display), false);
});

test('a valid response keeps its original owner until an explicit commit', () => {
  const { state, owner } = setup();
  const ticket = owner.begin('walking');
  // Position changes while the server is working, but the route/leg do not.
  state.position = { lat: 1, lng: 2 };
  assert.equal(owner.valid(ticket), true);
  assert.equal(owner.commit(ticket), true);
});
