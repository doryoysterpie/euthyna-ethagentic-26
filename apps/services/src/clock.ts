// Every service reads time through this one interface, in Unix seconds as bigint (uint64 on chain).
// A test offset can be set only through TEST_CLOCK_OFFSET_SECONDS. The demo compose file never sets it.

export interface Clock {
  nowSeconds(): bigint;
}

export const TEST_CLOCK_VARIABLE = 'TEST_CLOCK_OFFSET_SECONDS';

/**
 * The interval a time read must lie in: every time the services read is signed as a uint64 and
 * stored in a SQLite INTEGER (signed 64-bit), so it must fit both, 0 to 2^63 - 1.
 */
export const MIN_SECONDS = 0n;
export const MAX_SECONDS = (1n << 63n) - 1n;

/** True when `t` lies in MIN_SECONDS..MAX_SECONDS, the bound on every time the services sign or store. */
export function withinSeconds(t: bigint): boolean {
  return t >= MIN_SECONDS && t <= MAX_SECONDS;
}

/** The clock read a time outside MIN_SECONDS..MAX_SECONDS; the caller must refuse with no effect. */
export class ClockOutOfRange extends Error {}

/** Reads `clock` and throws ClockOutOfRange unless the time lies in MIN_SECONDS..MAX_SECONDS. */
export function readClock(clock: Clock): bigint {
  const now = clock.nowSeconds();
  if (!withinSeconds(now)) throw new ClockOutOfRange(`the clock read ${now}, outside ${MIN_SECONDS}..${MAX_SECONDS}`);
  return now;
}

export function systemClock(offsetSeconds = 0n): Clock {
  return { nowSeconds: () => BigInt(Math.floor(Date.now() / 1000)) + offsetSeconds };
}

/** Builds the service clock from the environment. An unset variable means no offset. */
export function clockFromEnv(env: NodeJS.ProcessEnv = process.env): Clock {
  const raw = env[TEST_CLOCK_VARIABLE];
  if (raw === undefined) return systemClock();
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${TEST_CLOCK_VARIABLE} must be an integer number of seconds; got ${JSON.stringify(raw)}`);
  }
  return systemClock(BigInt(raw));
}

/** A clock fixed at `start`, moved only by `advance`. For tests. */
export function manualClock(start: bigint): Clock & { advance(seconds: bigint): void } {
  let now = start;
  return {
    nowSeconds: () => now,
    advance: (seconds) => {
      now += seconds;
    },
  };
}
