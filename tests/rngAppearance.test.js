import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Source-level appearance guards, not a substitute for device/screenshot tests.
// Only update the visual baseline after explicit user approval of a UI change.
const source = readFileSync(new URL('../src/pages/Routing.jsx', import.meta.url), 'utf8');
const guideStart = source.indexOf('{/* Current Guide Display */}');
const guideEnd = source.indexOf('{isInfoModalOpen && (', guideStart);
const guide = source.slice(guideStart, guideEnd);
const blobHash = (data) => createHash('sha1')
  .update(`blob ${data.length}\0`).update(data).digest('hex');

test('navigation audio errors are logged without a user notification', () => {
  const executable = source.replace(/^\s*\/\/.*$/gm, '');
  assert.match(executable, /console\.error\('Failed to play navigation audio'/);
  assert.doesNotMatch(executable, /toast\.error\([^\n]*ttsPlaybackError/);
});

test('RNG uses the approved fixed guidance layout', () => {
  const css = Buffer.from(readFileSync(new URL('../src/styles/Routing.css', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n'), 'utf8');
  assert.equal(blobHash(css), '00c790cb16f58cb8d502df9477bbc13f3484fa4b');
  assert.doesNotMatch(css.toString(), /data-no-photo/);
  assert.match(css.toString(), /prefers-reduced-motion: no-preference/);
});

test('the original guide has no additional demo toolbar, exit button or counter', () => {
  assert.ok(guideStart >= 0 && guideEnd > guideStart);
  assert.doesNotMatch(guide, /rng-demo-status|rngText\.(?:demo|exit)|formatDigits\(currentStep/);
  assert.doesNotMatch(source, /const exitDemo\s*=/);
  assert.match(guide, /className="instruction-text"/);
  assert.match(guide, /className="step-time"/);
});

test('the original span icon retains demo interaction without button styling', () => {
  assert.match(guide, /<span\s+className="direction-icon-rng"/);
  assert.match(guide, /onClick=\{handleDirectionIconClick\}/);
  assert.match(guide, /onPointerDown=\{\(event\) => event\.stopPropagation\(\)\}/);
  assert.match(guide, /role="button"/);
  assert.match(guide, /aria-disabled=/);
  assert.match(guide, /event\.key === 'Enter' \|\| event\.key === ' '/);
  assert.doesNotMatch(guide, /<button|title=|style=/);
});

test('guidance image states use the existing placeholder and image styles', () => {
  const image = readFileSync(new URL('../src/components/map/RngGuidanceImage.jsx', import.meta.url), 'utf8');
  assert.match(source, /<RngGuidanceImage\b/);
  for (const className of ['image-placeholder', 'image-placeholder-text', 'live-landmark-image']) {
    assert.ok(image.includes(`className="${className}"`), `Expected the existing ${className} style`);
  }
});
