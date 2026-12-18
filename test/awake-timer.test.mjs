import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startAwakeTimer } from '../src/runtime/awake-timer.mjs';

function fakeClock() {
  let now = 0;
  let tick = null;
  return {
    now: () => now,
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => { tick = null; },
    advance(ms, stepMs = 1_000) {
      for (let left = ms; left > 0 && tick; left -= stepMs) {
        now += Math.min(stepMs, left);
        tick();
      }
    },
    sleep(ms) {
      now += ms;
      tick?.();
    },
  };
}

test('awake timer fires after the awake time passes', () => {
  const clock = fakeClock();
  let fired = 0;
  startAwakeTimer(10_000, () => { fired += 1; }, { clock });
  clock.advance(9_000);
  assert.equal(fired, 0);
  clock.advance(1_000);
  assert.equal(fired, 1);
  clock.advance(5_000);
  assert.equal(fired, 1);
});

test('time the Mac spent asleep does not count toward the timeout', () => {
  const clock = fakeClock();
  let fired = 0;
  startAwakeTimer(900_000, () => { fired += 1; }, { clock });
  clock.advance(5_000);
  clock.sleep(15 * 60_000);
  assert.equal(fired, 0);
  clock.advance(890_000);
  assert.equal(fired, 0);
  clock.advance(10_000);
  assert.equal(fired, 1);
});

test('cancel stops the awake timer', () => {
  const clock = fakeClock();
  let fired = 0;
  const cancel = startAwakeTimer(2_000, () => { fired += 1; }, { clock });
  cancel();
  clock.advance(5_000);
  assert.equal(fired, 0);
});
