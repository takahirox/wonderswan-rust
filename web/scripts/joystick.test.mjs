import assert from 'node:assert/strict';
import test from 'node:test';
import { directionMask } from '../src/joystick.ts';

test('all eight directions, rapid reversals and return to neutral', () => {
  let mask = 0;
  for (const [dx,dy,expected] of [
    [0,0,0], [0,-24,1], [0,24,4], [24,0,2], [-24,0,8],
    [-24,-24,9], [24,24,6], [24,-24,3], [-24,24,12], [0,0,0],
  ]) {
    mask = directionMask(dx, dy, mask);
    assert.equal(mask, expected);
  }
});

test('12px engagement and 8px release use the radial distance', () => {
  assert.equal(directionMask(11.99, 0, 0), 0);
  assert.equal(directionMask(12, 0, 0), 2);
  assert.equal(directionMask(8, 0, 2), 2);
  assert.equal(directionMask(7.99, 0, 2), 0);
  assert.equal(directionMask(9, 9, 0), 6);
  assert.equal(directionMask(7, 7, 6), 6);
  assert.equal(directionMask(7, 7, 0), 0);
});

test('5° hysteresis on both sides of a boundary, including wraparound', () => {
  function at(degrees, previous) {
    const radians = degrees * Math.PI / 180;
    return directionMask(30 * Math.sin(radians), -30 * Math.cos(radians), previous);
  }
  assert.equal(at(22.4, 0), 1);
  assert.equal(at(22.6, 0), 3);
  assert.equal(at(27.49, 1), 1);
  assert.equal(at(27.51, 1), 3);
  assert.equal(at(17.51, 3), 3);
  assert.equal(at(17.49, 3), 1);
  assert.equal(at(-18, 9), 9);
  assert.equal(at(-17, 9), 1);
  for (let angle = 0; angle < 360; angle++) {
    for (const previous of [0,1,2,4,8,3,6,12,9]) {
      const mask = at(angle, previous);
      assert.ok(mask && (mask & 5) !== 5 && (mask & 10) !== 10);
    }
  }
});
