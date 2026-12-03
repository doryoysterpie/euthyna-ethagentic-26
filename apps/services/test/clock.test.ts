import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clockFromEnv, manualClock, TEST_CLOCK_VARIABLE } from '../src/clock.ts';

test('no test variable means the system clock with no offset', () => {
  const before = BigInt(Math.floor(Date.now() / 1000));
  const now = clockFromEnv({}).nowSeconds();
  assert.ok(now >= before && now <= before + 1n, `now=${now} before=${before}`);
});

test('the test variable shifts the clock by exactly that many seconds', () => {
  const base = clockFromEnv({}).nowSeconds();
  const shifted = clockFromEnv({ [TEST_CLOCK_VARIABLE]: '3600' }).nowSeconds();
  assert.ok(shifted - base >= 3599n && shifted - base <= 3601n, `difference ${shifted - base}`);
});

test('a malformed offset is refused rather than ignored', () => {
  assert.throws(() => clockFromEnv({ [TEST_CLOCK_VARIABLE]: '1h' }), /must be an integer/);
});

test('the manual clock moves only when advanced', () => {
  const clock = manualClock(100n);
  assert.equal(clock.nowSeconds(), 100n);
  clock.advance(5n);
  assert.equal(clock.nowSeconds(), 105n);
});
