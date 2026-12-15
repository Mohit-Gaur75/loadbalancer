import { ConfigError } from '../utils/errors.js';
import type { BackendHealthStatus } from './backend-status.js';

export interface BackendHealthTrackerOptions {
  readonly unhealthyThreshold: number;
  readonly healthyThreshold: number;
  readonly initialStatus?: BackendHealthStatus;
}

export interface HealthEvaluationResult {
  readonly previous: BackendHealthStatus;
  readonly current: BackendHealthStatus;
  readonly transitioned: boolean;
  readonly consecutiveSuccesses: number;
  readonly consecutiveFailures: number;
  readonly checkedAt: Date;
  readonly latencyMs: number | null;
  readonly error: string | null;
}

export interface BackendHealthTrackerState {
  readonly status: BackendHealthStatus;
  readonly consecutiveSuccesses: number;
  readonly consecutiveFailures: number;
  readonly lastCheckAt: Date | null;
  readonly lastLatencyMs: number | null;
  readonly lastError: string | null;
}

function normalizeLatencyMs(latencyMs: number | undefined): number | null {
  if (latencyMs === undefined || !Number.isFinite(latencyMs) || latencyMs < 0) {
    return null;
  }
  return Number(latencyMs.toFixed(3));
}

/**
 * Pure hysteresis health state tracker for a single upstream backend.
 * Transitions HEALTHY -> UNHEALTHY after `unhealthyThreshold` consecutive failures,
 * and UNHEALTHY -> HEALTHY after `healthyThreshold` consecutive successes.
 */
export class BackendHealthTracker {
  private readonly unhealthyThreshold: number;
  private readonly healthyThreshold: number;
  private status: BackendHealthStatus;
  private consecutiveSuccesses = 0;
  private consecutiveFailures = 0;
  private lastCheckAt: Date | null = null;
  private lastLatencyMs: number | null = null;
  private lastError: string | null = null;

  public constructor(options: BackendHealthTrackerOptions) {
    if (!Number.isInteger(options.unhealthyThreshold) || options.unhealthyThreshold < 1) {
      throw new ConfigError('unhealthyThreshold must be an integer >= 1');
    }
    if (!Number.isInteger(options.healthyThreshold) || options.healthyThreshold < 1) {
      throw new ConfigError('healthyThreshold must be an integer >= 1');
    }

    this.unhealthyThreshold = options.unhealthyThreshold;
    this.healthyThreshold = options.healthyThreshold;
    this.status = options.initialStatus ?? 'HEALTHY';
  }

  public recordSuccess(checkedAt: Date = new Date(), latencyMs?: number): HealthEvaluationResult {
    const previous = this.status;
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses += 1;
    this.lastCheckAt = checkedAt;
    this.lastLatencyMs = normalizeLatencyMs(latencyMs);
    this.lastError = null;

    if (this.status === 'UNHEALTHY' && this.consecutiveSuccesses >= this.healthyThreshold) {
      this.status = 'HEALTHY';
    }

    return {
      previous,
      current: this.status,
      transitioned: previous !== this.status,
      consecutiveSuccesses: this.consecutiveSuccesses,
      consecutiveFailures: this.consecutiveFailures,
      checkedAt,
      latencyMs: this.lastLatencyMs,
      error: null,
    };
  }

  public recordFailure(
    errorMessage = 'Health check failed',
    checkedAt: Date = new Date(),
    latencyMs?: number,
  ): HealthEvaluationResult {
    const previous = this.status;
    this.consecutiveSuccesses = 0;
    this.consecutiveFailures += 1;
    this.lastCheckAt = checkedAt;
    this.lastLatencyMs = normalizeLatencyMs(latencyMs);
    this.lastError = errorMessage;

    if (this.status === 'HEALTHY' && this.consecutiveFailures >= this.unhealthyThreshold) {
      this.status = 'UNHEALTHY';
    }

    return {
      previous,
      current: this.status,
      transitioned: previous !== this.status,
      consecutiveSuccesses: this.consecutiveSuccesses,
      consecutiveFailures: this.consecutiveFailures,
      checkedAt,
      latencyMs: this.lastLatencyMs,
      error: errorMessage,
    };
  }

  public getStatus(): BackendHealthStatus {
    return this.status;
  }

  public getConsecutiveSuccesses(): number {
    return this.consecutiveSuccesses;
  }

  public getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  public getLastCheckAt(): Date | null {
    return this.lastCheckAt;
  }

  public getLastLatencyMs(): number | null {
    return this.lastLatencyMs;
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public getState(): BackendHealthTrackerState {
    return {
      status: this.status,
      consecutiveSuccesses: this.consecutiveSuccesses,
      consecutiveFailures: this.consecutiveFailures,
      lastCheckAt: this.lastCheckAt,
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError,
    };
  }
}
