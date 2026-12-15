/**
 * Injectable millisecond clock abstraction for deterministic resilience testing.
 */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};
