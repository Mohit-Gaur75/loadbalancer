import { describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { createLogger } from '../../src/logging/logger.js';
import {
  CircuitBreaker,
  CircuitBreakerRegistry,
  type CircuitTransitionEvent,
} from '../../src/resilience/circuit-breaker.js';
import type { CircuitBreakerConfig } from '../../src/types/config.types.js';
import type { Clock } from '../../src/utils/clock.js';
import { CircuitOpenError } from '../../src/utils/errors.js';

function createFakeClock(initialMs = 1_000_000): Clock & { advance: (ms: number) => void } {
  let currentMs = initialMs;
  return {
    now: () => currentMs,
    advance: (ms: number) => {
      currentMs += ms;
    },
  };
}

const DEFAULT_CB_CONFIG: CircuitBreakerConfig = {
  enabled: true,
  failureThreshold: 3,
  recoveryTimeoutMs: 10_000,
  halfOpenMaxProbes: 2,
  failureStatusCodes: [502, 503, 504],
};

describe('CircuitOpenError', () => {
  it('sets statusCode 503, code CIRCUIT_OPEN, and backendId', () => {
    const err = new CircuitOpenError('backend-1');
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe('CIRCUIT_OPEN');
    expect(err.backendId).toBe('backend-1');
  });
});

describe('CircuitBreaker', () => {
  it('transitions CLOSED -> OPEN at exact failureThreshold and resets failure streak on success', () => {
    const clock = createFakeClock(10_000);
    const transitions: CircuitTransitionEvent[] = [];
    const breaker = new CircuitBreaker({
      backendId: 'b1',
      config: DEFAULT_CB_CONFIG,
      clock,
      logger: createLogger({ level: 'silent' }),
      onTransition: (event) => transitions.push(event),
    });

    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.isAvailable()).toBe(true);

    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getSnapshot().failureCount).toBe(2);

    // Success while CLOSED resets failure streak
    breaker.recordSuccess();
    expect(breaker.getSnapshot().failureCount).toBe(0);

    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.getState()).toBe('CLOSED');

    breaker.recordFailure();
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.isAvailable()).toBe(false);
    expect(breaker.tryAcquire().acquired).toBe(false);
    expect(transitions).toEqual([
      {
        backendId: 'b1',
        from: 'CLOSED',
        to: 'OPEN',
        timestampMs: 10_000,
        epoch: 1,
        failureCount: 3,
      },
    ]);
  });

  it('rejects during cooldown and transitions OPEN -> HALF_OPEN after recoveryTimeoutMs', () => {
    const clock = createFakeClock(50_000);
    const breaker = new CircuitBreaker({
      backendId: 'b1',
      config: DEFAULT_CB_CONFIG,
      clock,
    });

    for (let i = 0; i < 3; i += 1) {
      breaker.recordFailure();
    }
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.getSnapshot().remainingCooldownMs).toBe(10_000);

    clock.advance(9_999);
    expect(breaker.isAvailable()).toBe(false);
    expect(breaker.tryAcquire().acquired).toBe(false);
    expect(breaker.getSnapshot().remainingCooldownMs).toBe(1);

    clock.advance(1);
    expect(breaker.isAvailable()).toBe(true);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getSnapshot().remainingCooldownMs).toBe(0);
  });

  it('enforces halfOpenMaxProbes concurrency cap and closes after required probe successes', () => {
    const clock = createFakeClock(100_000);
    const breaker = new CircuitBreaker({
      backendId: 'b1',
      config: DEFAULT_CB_CONFIG,
      clock,
    });

    for (let i = 0; i < 3; i += 1) {
      breaker.recordFailure();
    }
    clock.advance(10_000);

    const p1 = breaker.tryAcquire();
    expect(p1).toEqual({ acquired: true, epoch: 2 });
    expect(breaker.isAvailable()).toBe(true);

    const p2 = breaker.tryAcquire();
    expect(p2).toEqual({ acquired: true, epoch: 2 });
    // Concurrency cap reached (2/2 in flight)
    expect(breaker.isAvailable()).toBe(false);
    expect(breaker.tryAcquire()).toEqual({ acquired: false, epoch: 2 });

    // First probe succeeds -> still HALF_OPEN (1/2 successes)
    breaker.recordSuccess(p1.epoch);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getSnapshot().halfOpenInFlight).toBe(1);
    expect(breaker.getSnapshot().halfOpenSuccesses).toBe(1);

    // Second probe succeeds -> CLOSED
    breaker.recordSuccess(p2.epoch);
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getSnapshot()).toMatchObject({
      state: 'CLOSED',
      failureCount: 0,
      openedAtMs: null,
      halfOpenInFlight: 0,
      halfOpenSuccesses: 0,
    });
  });

  it('re-opens on HALF_OPEN probe failure and supports releaseAbort without counting against probe', () => {
    const clock = createFakeClock(200_000);
    const breaker = new CircuitBreaker({
      backendId: 'b1',
      config: DEFAULT_CB_CONFIG,
      clock,
    });

    for (let i = 0; i < 3; i += 1) {
      breaker.recordFailure();
    }
    clock.advance(10_000);

    const p1 = breaker.tryAcquire();
    const p2 = breaker.tryAcquire();
    expect(breaker.isAvailable()).toBe(false);

    // Client aborts p1 -> releases slot without success/failure
    breaker.releaseAbort(p1.epoch);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getSnapshot().halfOpenInFlight).toBe(1);
    expect(breaker.getSnapshot().halfOpenSuccesses).toBe(0);
    expect(breaker.isAvailable()).toBe(true);

    // Replacement probe p3 acquires slot, then p2 fails -> OPEN again
    const p3 = breaker.tryAcquire();
    expect(p3.acquired).toBe(true);

    clock.advance(500);
    breaker.recordFailure(p2.epoch);
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.getSnapshot().openedAtMs).toBe(210_500);

    // Stale p3 completion from earlier HALF_OPEN epoch must be a strict no-op in OPEN and next HALF_OPEN
    clock.advance(2_000);
    breaker.recordFailure(p3.epoch);
    expect(breaker.getSnapshot().openedAtMs).toBe(210_500);

    clock.advance(8_000);
    const p4 = breaker.tryAcquire();
    expect(p4.acquired).toBe(true);
    expect(p4.epoch).toBeGreaterThan(p3.epoch);

    // Stale p3 success/abort/failure from prior epoch cannot corrupt current HALF_OPEN cycle
    breaker.recordSuccess(p3.epoch);
    breaker.releaseAbort(p3.epoch);
    breaker.recordFailure(p3.epoch);
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getSnapshot().halfOpenInFlight).toBe(1);
    expect(breaker.getSnapshot().halfOpenSuccesses).toBe(0);
  });

  it('acts as a pass-through when disabled', () => {
    const breaker = new CircuitBreaker({
      backendId: 'b1',
      config: { ...DEFAULT_CB_CONFIG, enabled: false },
    });

    for (let i = 0; i < 10; i += 1) {
      breaker.recordFailure();
    }
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.isAvailable()).toBe(true);
    expect(breaker.tryAcquire().acquired).toBe(true);
  });
});

describe('CircuitBreakerRegistry', () => {
  it('syncs with BackendRegistry lifecycle and delegates circuit checks', () => {
    const clock = createFakeClock(1_000);
    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }]);
    const cbRegistry = new CircuitBreakerRegistry({
      registry,
      config: { ...DEFAULT_CB_CONFIG, failureThreshold: 2 },
      clock,
      logger: createLogger({ level: 'silent' }),
    });

    expect(cbRegistry.isEnabled()).toBe(true);
    expect(cbRegistry.isFailureStatusCode(503)).toBe(true);
    expect(cbRegistry.isFailureStatusCode(404)).toBe(false);
    expect(cbRegistry.get('b1')).toBeDefined();

    registry.register({ id: 'b2', url: 'http://127.0.0.1:3002', weight: 1 });
    expect(cbRegistry.get('b2')).toBeDefined();
    expect(cbRegistry.getSnapshots()).toHaveLength(2);

    const acq1 = cbRegistry.tryAcquire('b1');
    cbRegistry.recordFailure('b1', acq1.epoch);
    const acq2 = cbRegistry.tryAcquire('b1');
    cbRegistry.recordFailure('b1', acq2.epoch);
    expect(cbRegistry.isAvailable('b1')).toBe(false);

    registry.remove('b1');
    expect(cbRegistry.get('b1')).toBeUndefined();
    expect(cbRegistry.getSnapshots()).toHaveLength(1);

    cbRegistry.dispose();
  });
});
