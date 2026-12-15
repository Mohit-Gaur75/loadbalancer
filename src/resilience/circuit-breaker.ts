import type { BackendRegistry } from '../backend/backend-registry.js';
import type { AppLogger } from '../logging/logger.js';
import type { BackendSnapshot } from '../types/backend.types.js';
import type { CircuitBreakerConfig } from '../types/config.types.js';
import { systemClock, type Clock } from '../utils/clock.js';

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitTransitionEvent {
  readonly backendId: string;
  readonly from: CircuitBreakerState;
  readonly to: CircuitBreakerState;
  readonly timestampMs: number;
  readonly epoch: number;
  readonly failureCount: number;
}

export interface CircuitBreakerSnapshot {
  readonly backendId: string;
  readonly state: CircuitBreakerState;
  readonly failureCount: number;
  readonly openedAtMs: number | null;
  readonly remainingCooldownMs: number;
  readonly halfOpenInFlight: number;
  readonly halfOpenSuccesses: number;
  readonly lastTransitionAt: string | null;
}

export interface CircuitAcquireResult {
  readonly acquired: boolean;
  readonly epoch: number;
}

export interface CircuitBreakerOptions {
  readonly backendId: string;
  readonly config: CircuitBreakerConfig;
  readonly clock?: Clock;
  readonly logger?: AppLogger;
  readonly onTransition?: (event: CircuitTransitionEvent) => void;
}

/**
 * Per-backend circuit breaker state machine (CLOSED -> OPEN -> HALF_OPEN -> CLOSED)
 * with monotonic epoch isolation so stale in-flight completions never corrupt later cycles.
 */
export class CircuitBreaker {
  public readonly backendId: string;

  private readonly config: CircuitBreakerConfig;
  private readonly clock: Clock;
  private readonly logger: AppLogger | undefined;
  private readonly onTransition: ((event: CircuitTransitionEvent) => void) | undefined;

  private state: CircuitBreakerState = 'CLOSED';
  private epoch = 0;
  private failureCount = 0;
  private openedAtMs: number | null = null;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;
  private lastTransitionAtMs: number | null = null;

  public constructor(options: CircuitBreakerOptions) {
    this.backendId = options.backendId;
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
    this.onTransition = options.onTransition;
  }

  private transitionTo(nextState: CircuitBreakerState, nowMs: number): void {
    const previous = this.state;
    if (previous === nextState) {
      return;
    }

    this.state = nextState;
    this.epoch += 1;
    this.lastTransitionAtMs = nowMs;

    if (nextState === 'OPEN') {
      this.openedAtMs = nowMs;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    } else if (nextState === 'HALF_OPEN') {
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    } else {
      this.failureCount = 0;
      this.openedAtMs = null;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    }

    const logFields = {
      backendId: this.backendId,
      from: previous,
      to: nextState,
      epoch: this.epoch,
      failureCount: this.failureCount,
    };

    if (nextState === 'OPEN') {
      this.logger?.warn(logFields, 'Circuit breaker tripped OPEN');
    } else {
      this.logger?.info(logFields, 'Circuit breaker state transitioned');
    }

    this.onTransition?.({
      backendId: this.backendId,
      from: previous,
      to: nextState,
      timestampMs: nowMs,
      epoch: this.epoch,
      failureCount: this.failureCount,
    });
  }

  private maybePromoteFromOpen(nowMs: number): boolean {
    if (
      this.state === 'OPEN' &&
      this.openedAtMs !== null &&
      nowMs - this.openedAtMs >= this.config.recoveryTimeoutMs
    ) {
      this.transitionTo('HALF_OPEN', nowMs);
      return true;
    }
    return false;
  }

  /**
   * Checks whether this backend is eligible for selection without consuming a HALF_OPEN probe slot.
   */
  public isAvailable(): boolean {
    if (!this.config.enabled) {
      return true;
    }

    if (this.state === 'CLOSED') {
      return true;
    }

    if (this.state === 'OPEN') {
      if (!this.maybePromoteFromOpen(this.clock.now())) {
        return false;
      }
    }

    return this.halfOpenInFlight < this.config.halfOpenMaxProbes;
  }

  /**
   * Attempts to acquire an execution slot for a selected backend, enforcing halfOpenMaxProbes
   * concurrency limits when HALF_OPEN and returning the current monotonic epoch.
   */
  public tryAcquire(): CircuitAcquireResult {
    if (!this.config.enabled || this.state === 'CLOSED') {
      return { acquired: true, epoch: this.epoch };
    }

    if (this.state === 'OPEN') {
      if (!this.maybePromoteFromOpen(this.clock.now())) {
        return { acquired: false, epoch: this.epoch };
      }
    }

    if (this.halfOpenInFlight < this.config.halfOpenMaxProbes) {
      this.halfOpenInFlight += 1;
      return { acquired: true, epoch: this.epoch };
    }

    return { acquired: false, epoch: this.epoch };
  }

  /**
   * Releases a reserved HALF_OPEN probe slot when a request was aborted by the client
   * or rejected before reaching the backend, without counting as success or failure.
   */
  public releaseAbort(acquiredEpoch?: number): void {
    if (!this.config.enabled) {
      return;
    }
    if (this.state !== 'HALF_OPEN') {
      return;
    }
    if (acquiredEpoch !== undefined && acquiredEpoch !== this.epoch) {
      return;
    }
    if (this.halfOpenInFlight > 0) {
      this.halfOpenInFlight -= 1;
    }
  }

  public recordSuccess(acquiredEpoch?: number): void {
    if (!this.config.enabled) {
      return;
    }

    if (this.state === 'OPEN') {
      return;
    }

    if (this.state === 'CLOSED') {
      this.failureCount = 0;
      return;
    }

    if (acquiredEpoch !== undefined && acquiredEpoch !== this.epoch) {
      return;
    }

    if (this.halfOpenInFlight > 0) {
      this.halfOpenInFlight -= 1;
    }
    this.halfOpenSuccesses += 1;

    if (this.halfOpenSuccesses >= this.config.halfOpenMaxProbes) {
      this.transitionTo('CLOSED', this.clock.now());
    }
  }

  public recordFailure(acquiredEpoch?: number): void {
    if (!this.config.enabled) {
      return;
    }

    if (this.state === 'OPEN') {
      return;
    }

    if (this.state === 'CLOSED') {
      this.failureCount += 1;
      if (this.failureCount >= this.config.failureThreshold) {
        this.transitionTo('OPEN', this.clock.now());
      }
      return;
    }

    if (acquiredEpoch !== undefined && acquiredEpoch !== this.epoch) {
      return;
    }

    this.transitionTo('OPEN', this.clock.now());
  }

  public getState(): CircuitBreakerState {
    return this.state;
  }

  public getEpoch(): number {
    return this.epoch;
  }

  public getSnapshot(): CircuitBreakerSnapshot {
    const nowMs = this.clock.now();
    const remainingCooldownMs =
      this.state === 'OPEN' && this.openedAtMs !== null
        ? Math.max(0, this.config.recoveryTimeoutMs - (nowMs - this.openedAtMs))
        : 0;
    const lastTransitionAt =
      this.lastTransitionAtMs !== null ? new Date(this.lastTransitionAtMs).toISOString() : null;

    return {
      backendId: this.backendId,
      state: this.state,
      failureCount: this.failureCount,
      openedAtMs: this.openedAtMs,
      remainingCooldownMs,
      halfOpenInFlight: this.halfOpenInFlight,
      halfOpenSuccesses: this.halfOpenSuccesses,
      lastTransitionAt,
    };
  }
}

export interface CircuitBreakerRegistryOptions {
  readonly registry: BackendRegistry;
  readonly config: CircuitBreakerConfig;
  readonly clock?: Clock;
  readonly logger?: AppLogger;
  readonly onTransition?: (event: CircuitTransitionEvent) => void;
}

/**
 * Manages per-backend CircuitBreaker instances synchronized with BackendRegistry lifecycle events.
 */
export class CircuitBreakerRegistry {
  private readonly registry: BackendRegistry;
  private readonly config: CircuitBreakerConfig;
  private readonly clock: Clock;
  private readonly logger: AppLogger | undefined;
  private readonly onTransition: ((event: CircuitTransitionEvent) => void) | undefined;
  private readonly failureStatusCodeSet: ReadonlySet<number>;
  private readonly breakers = new Map<string, CircuitBreaker>();
  private disposed = false;

  public constructor(options: CircuitBreakerRegistryOptions) {
    this.registry = options.registry;
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
    this.onTransition = options.onTransition;
    this.failureStatusCodeSet = new Set(options.config.failureStatusCodes);

    for (const backend of this.registry.getAll()) {
      this.createBreaker(backend.id);
    }

    this.registry.on('backend:registered', this.onBackendRegistered);
    this.registry.on('backend:removed', this.onBackendRemoved);
  }

  private readonly onBackendRegistered = (snapshot: BackendSnapshot): void => {
    if (!this.breakers.has(snapshot.id)) {
      this.createBreaker(snapshot.id);
    }
  };

  private readonly onBackendRemoved = (snapshot: BackendSnapshot): void => {
    this.breakers.delete(snapshot.id);
  };

  private createBreaker(backendId: string): CircuitBreaker {
    const breaker = new CircuitBreaker({
      backendId,
      config: this.config,
      clock: this.clock,
      ...(this.logger !== undefined ? { logger: this.logger } : {}),
      ...(this.onTransition !== undefined ? { onTransition: this.onTransition } : {}),
    });
    this.breakers.set(backendId, breaker);
    return breaker;
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public isFailureStatusCode(statusCode: number): boolean {
    return this.failureStatusCodeSet.has(statusCode);
  }

  public get(backendId: string): CircuitBreaker | undefined {
    return this.breakers.get(backendId);
  }

  public isAvailable(backendId: string): boolean {
    if (!this.config.enabled) {
      return true;
    }
    const breaker = this.breakers.get(backendId);
    return breaker !== undefined ? breaker.isAvailable() : true;
  }

  public tryAcquire(backendId: string): CircuitAcquireResult {
    if (!this.config.enabled) {
      return { acquired: true, epoch: 0 };
    }
    const breaker = this.breakers.get(backendId);
    return breaker !== undefined ? breaker.tryAcquire() : { acquired: true, epoch: 0 };
  }

  public releaseAbort(backendId: string, epoch?: number): void {
    this.breakers.get(backendId)?.releaseAbort(epoch);
  }

  public recordSuccess(backendId: string, epoch?: number): void {
    this.breakers.get(backendId)?.recordSuccess(epoch);
  }

  public recordFailure(backendId: string, epoch?: number): void {
    this.breakers.get(backendId)?.recordFailure(epoch);
  }

  public getSnapshots(): readonly CircuitBreakerSnapshot[] {
    return Array.from(this.breakers.values(), (breaker) => breaker.getSnapshot());
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.registry.off('backend:registered', this.onBackendRegistered);
    this.registry.off('backend:removed', this.onBackendRemoved);
  }
}
