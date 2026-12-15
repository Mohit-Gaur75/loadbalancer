import { afterEach, describe, expect, it, vi } from 'vitest';

import { TokenBucketRateLimiter } from '../../src/resilience/rate-limiter.js';
import type { RateLimitConfig } from '../../src/types/config.types.js';
import type { Clock } from '../../src/utils/clock.js';
import { RateLimitError } from '../../src/utils/errors.js';

function createFakeClock(initialMs = 1_700_000_000_000): Clock & { advance: (ms: number) => void } {
  let nowMs = initialMs;
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

const BASE_CONFIG: RateLimitConfig = {
  enabled: true,
  requestsPerSecond: 2,
  burstCapacity: 3,
  globalRequestsPerSecond: 10,
  globalBurstCapacity: 20,
  maxTrackedClients: 100,
  clientTtlMs: 60_000,
};

afterEach(() => {
  vi.useRealTimers();
});

describe('RateLimitError', () => {
  it('sets HTTP 429, RATE_LIMIT_EXCEEDED code, and rate-limit metadata', () => {
    const err = new RateLimitError({
      scope: 'ip',
      limit: 200,
      remaining: 0,
      resetEpochSeconds: 1700000010,
      retryAfterSeconds: 1,
    });

    expect(err.statusCode).toBe(429);
    expect(err.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(err.scope).toBe('ip');
    expect(err.limit).toBe(200);
    expect(err.remaining).toBe(0);
    expect(err.resetEpochSeconds).toBe(1700000010);
    expect(err.retryAfterSeconds).toBe(1);
  });
});

describe('TokenBucketRateLimiter', () => {
  it('allows bursts up to burstCapacity and refills fractionally over time', () => {
    const clock = createFakeClock(1_000_000);
    const limiter = new TokenBucketRateLimiter({ config: BASE_CONFIG, clock });

    const d1 = limiter.consume('10.0.0.1');
    const d2 = limiter.consume('10.0.0.1');
    const d3 = limiter.consume('10.0.0.1');

    expect(d1).toMatchObject({ allowed: true, limit: 3, remaining: 2, retryAfterSeconds: 0 });
    expect(d2).toMatchObject({ allowed: true, limit: 3, remaining: 1, retryAfterSeconds: 0 });
    expect(d3).toMatchObject({ allowed: true, limit: 3, remaining: 0, retryAfterSeconds: 0 });
    expect(d3.resetEpochSeconds).toBe(Math.ceil((1_000_000 + 1500) / 1000));

    // Exhausted -> rejected
    const d4 = limiter.consume('10.0.0.1');
    expect(d4).toMatchObject({
      allowed: false,
      scope: 'ip',
      limit: 3,
      remaining: 0,
      retryAfterSeconds: 1,
    });

    // Advance 250ms at 2 req/s -> 0.5 token (still < 1)
    clock.advance(250);
    expect(limiter.consume('10.0.0.1').allowed).toBe(false);

    // Advance another 250ms -> 1.0 token -> allowed
    clock.advance(250);
    const d5 = limiter.consume('10.0.0.1');
    expect(d5.allowed).toBe(true);
    expect(d5.remaining).toBe(0);
  });

  it('computes multi-second Retry-After accurately for slow refill rates', () => {
    const clock = createFakeClock(1_000_000);
    const limiter = new TokenBucketRateLimiter({
      config: {
        ...BASE_CONFIG,
        requestsPerSecond: 0.5, // 1 token every 2 seconds
        burstCapacity: 1,
      },
      clock,
    });

    expect(limiter.consume('10.0.0.1').allowed).toBe(true);
    const rejected = limiter.consume('10.0.0.1');
    expect(rejected.allowed).toBe(false);
    expect(rejected.retryAfterSeconds).toBe(2);
    expect(rejected.resetEpochSeconds).toBe(1002);
  });

  it('consumes global and per-IP buckets atomically without leaking tokens on rejection', () => {
    const clock = createFakeClock(1_000_000);
    const limiter = new TokenBucketRateLimiter({
      config: {
        ...BASE_CONFIG,
        requestsPerSecond: 1,
        burstCapacity: 2,
        globalRequestsPerSecond: 1,
        globalBurstCapacity: 3,
      },
      clock,
    });

    // IP-A uses 2 requests -> IP-A bucket exhausted (0 left), global has 1 left
    expect(limiter.consume('ip-a').allowed).toBe(true);
    expect(limiter.consume('ip-a').allowed).toBe(true);

    // IP-A rejected by IP limit -> must NOT consume the remaining 1 global token
    const rejectedIp = limiter.consume('ip-a');
    expect(rejectedIp.allowed).toBe(false);
    expect(rejectedIp.scope).toBe('ip');
    expect(limiter.getStats().globalTokensRemaining).toBe(1);

    // IP-B uses the 1 remaining global token -> succeeds (IP-B has 1 left, global has 0 left)
    expect(limiter.consume('ip-b').allowed).toBe(true);

    // IP-C rejected by global limit -> must NOT consume IP-C's fresh bucket
    const rejectedGlobal = limiter.consume('ip-c');
    expect(rejectedGlobal.allowed).toBe(false);
    expect(rejectedGlobal.scope).toBe('global');
    expect(rejectedGlobal.limit).toBe(3);

    // Advance 1s -> global gets 1 token; IP-C should still have full burstCapacity (2 -> 1 remaining)
    clock.advance(1_000);
    const ipCAfter = limiter.consume('ip-c');
    expect(ipCAfter.allowed).toBe(true);
    expect(ipCAfter.remaining).toBe(1);

    expect(limiter.getStats()).toMatchObject({
      enabled: true,
      totalAllowed: 4,
      totalRejectedIp: 1,
      totalRejectedGlobal: 1,
    });
  });

  it('resets client buckets after clientTtlMs and prunes expired entries', () => {
    const clock = createFakeClock(1_000_000);
    const limiter = new TokenBucketRateLimiter({
      config: { ...BASE_CONFIG, burstCapacity: 2, clientTtlMs: 5_000 },
      clock,
    });

    expect(limiter.consume('10.0.0.1').remaining).toBe(1);
    expect(limiter.consume('10.0.0.1').remaining).toBe(0);
    expect(limiter.consume('10.0.0.1').allowed).toBe(false);

    clock.advance(5_001);
    // Expired on lookup -> reset to full burstCapacity (2 -> 1 remaining)
    const afterTtl = limiter.consume('10.0.0.1');
    expect(afterTtl.allowed).toBe(true);
    expect(afterTtl.remaining).toBe(1);

    expect(limiter.consume('10.0.0.2').allowed).toBe(true);
    expect(limiter.getStats().trackedClients).toBe(2);

    clock.advance(5_001);
    expect(limiter.pruneExpired()).toBe(2);
    expect(limiter.getStats().trackedClients).toBe(0);
  });

  it('evicts least-recently-used client when maxTrackedClients is reached', () => {
    const clock = createFakeClock(1_000_000);
    const limiter = new TokenBucketRateLimiter({
      config: { ...BASE_CONFIG, burstCapacity: 2, maxTrackedClients: 2 },
      clock,
    });

    expect(limiter.consume('ip-1').remaining).toBe(1);
    expect(limiter.consume('ip-2').remaining).toBe(1);
    // Touch ip-1 so ip-2 becomes least recently used
    expect(limiter.consume('ip-1').remaining).toBe(0);

    // Adding ip-3 evicts ip-2, keeping ip-1 (which has 0 remaining)
    expect(limiter.consume('ip-3').remaining).toBe(1);
    expect(limiter.getStats().trackedClients).toBe(2);
    expect(limiter.consume('ip-1').allowed).toBe(false);

    // ip-2 was evicted so re-entering gives a fresh bucket (remaining = 1)
    expect(limiter.consume('ip-2').remaining).toBe(1);
  });

  it('clears periodic sweeper timer on stop() and passes through when disabled', () => {
    vi.useFakeTimers();
    const clock = createFakeClock(1_000_000);
    const limiter = new TokenBucketRateLimiter({
      config: { ...BASE_CONFIG, clientTtlMs: 100 },
      clock,
      sweepIntervalMs: 50,
    });

    limiter.consume('ip-1');
    expect(limiter.getStats().trackedClients).toBe(1);

    clock.advance(150);
    vi.advanceTimersByTime(50);
    expect(limiter.getStats().trackedClients).toBe(0);

    limiter.stop();
    limiter.consume('ip-2');
    clock.advance(150);
    vi.advanceTimersByTime(200);
    // Timer stopped, so ip-2 remains until manual pruneExpired()
    expect(limiter.getStats().trackedClients).toBe(1);

    const disabled = new TokenBucketRateLimiter({
      config: { ...BASE_CONFIG, enabled: false },
      clock,
    });
    expect(disabled.isEnabled()).toBe(false);
    expect(disabled.consume('ip-1')).toMatchObject({ allowed: true, limit: 3, remaining: 3 });
    expect(disabled.getStats().trackedClients).toBe(0);
  });
});
