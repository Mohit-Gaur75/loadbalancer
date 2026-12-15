import { describe, expect, it } from 'vitest';

import { BackendHealthTracker } from '../../src/backend/backend-health.js';
import { ConfigError } from '../../src/utils/errors.js';

describe('BackendHealthTracker', () => {
  it('validates hysteresis thresholds and initializes default state', () => {
    expect(() => new BackendHealthTracker({ unhealthyThreshold: 0, healthyThreshold: 2 })).toThrow(
      ConfigError,
    );
    expect(() => new BackendHealthTracker({ unhealthyThreshold: 3, healthyThreshold: 0 })).toThrow(
      ConfigError,
    );
    expect(
      () => new BackendHealthTracker({ unhealthyThreshold: 1.5, healthyThreshold: 2 }),
    ).toThrow(ConfigError);

    const tracker = new BackendHealthTracker({ unhealthyThreshold: 3, healthyThreshold: 2 });
    expect(tracker.getStatus()).toBe('HEALTHY');
    expect(tracker.getState()).toEqual({
      status: 'HEALTHY',
      consecutiveSuccesses: 0,
      consecutiveFailures: 0,
      lastCheckAt: null,
      lastLatencyMs: null,
      lastError: null,
    });
  });

  it('requires unhealthyThreshold consecutive failures before transitioning HEALTHY -> UNHEALTHY', () => {
    const tracker = new BackendHealthTracker({ unhealthyThreshold: 3, healthyThreshold: 2 });
    const t1 = new Date('2026-12-15T10:00:01.000Z');
    const t2 = new Date('2026-12-15T10:00:02.000Z');
    const t3 = new Date('2026-12-15T10:00:03.000Z');
    const t4 = new Date('2026-12-15T10:00:04.000Z');

    const r1 = tracker.recordFailure('timeout 1', t1, 15.1234);
    expect(r1).toEqual({
      previous: 'HEALTHY',
      current: 'HEALTHY',
      transitioned: false,
      consecutiveSuccesses: 0,
      consecutiveFailures: 1,
      checkedAt: t1,
      latencyMs: 15.123,
      error: 'timeout 1',
    });

    const r2 = tracker.recordFailure('timeout 2', t2, 20);
    expect(r2.current).toBe('HEALTHY');
    expect(r2.transitioned).toBe(false);
    expect(r2.consecutiveFailures).toBe(2);

    const r3 = tracker.recordFailure('timeout 3', t3, 25);
    expect(r3.previous).toBe('HEALTHY');
    expect(r3.current).toBe('UNHEALTHY');
    expect(r3.transitioned).toBe(true);
    expect(r3.consecutiveFailures).toBe(3);

    const r4 = tracker.recordFailure('timeout 4', t4, 30);
    expect(r4.previous).toBe('UNHEALTHY');
    expect(r4.current).toBe('UNHEALTHY');
    expect(r4.transitioned).toBe(false);
    expect(r4.consecutiveFailures).toBe(4);
  });

  it('requires healthyThreshold consecutive successes before transitioning UNHEALTHY -> HEALTHY', () => {
    const tracker = new BackendHealthTracker({
      unhealthyThreshold: 3,
      healthyThreshold: 2,
      initialStatus: 'UNHEALTHY',
    });

    const s1 = tracker.recordSuccess(new Date('2026-12-15T10:00:01.000Z'), 4.5);
    expect(s1.previous).toBe('UNHEALTHY');
    expect(s1.current).toBe('UNHEALTHY');
    expect(s1.transitioned).toBe(false);
    expect(s1.consecutiveSuccesses).toBe(1);
    expect(s1.error).toBeNull();

    const s2 = tracker.recordSuccess(new Date('2026-12-15T10:00:02.000Z'), 3.2);
    expect(s2.previous).toBe('UNHEALTHY');
    expect(s2.current).toBe('HEALTHY');
    expect(s2.transitioned).toBe(true);
    expect(s2.consecutiveSuccesses).toBe(2);
    expect(tracker.getLastError()).toBeNull();
  });

  it('resets opposite streak on interleaved success or failure', () => {
    const tracker = new BackendHealthTracker({ unhealthyThreshold: 3, healthyThreshold: 2 });

    tracker.recordFailure('err 1');
    tracker.recordFailure('err 2');
    expect(tracker.getConsecutiveFailures()).toBe(2);

    // Interleaved success resets failure streak before threshold is reached.
    const resetRes = tracker.recordSuccess(new Date(), 5);
    expect(resetRes.current).toBe('HEALTHY');
    expect(tracker.getConsecutiveFailures()).toBe(0);
    expect(tracker.getConsecutiveSuccesses()).toBe(1);
    expect(tracker.getLastError()).toBeNull();

    // Now requires 3 fresh consecutive failures to trip UNHEALTHY.
    expect(tracker.recordFailure('f1').current).toBe('HEALTHY');
    expect(tracker.recordFailure('f2').current).toBe('HEALTHY');
    expect(tracker.recordFailure('f3').current).toBe('UNHEALTHY');

    // Interleaved failure while UNHEALTHY resets success streak.
    expect(tracker.recordSuccess(new Date(), 4).current).toBe('UNHEALTHY');
    expect(tracker.getConsecutiveSuccesses()).toBe(1);

    expect(tracker.recordFailure('f4').current).toBe('UNHEALTHY');
    expect(tracker.getConsecutiveSuccesses()).toBe(0);
    expect(tracker.getLastError()).toBe('f4');

    expect(tracker.recordSuccess(new Date(), 4).current).toBe('UNHEALTHY');
    expect(tracker.recordSuccess(new Date(), 4).current).toBe('HEALTHY');
  });
});
