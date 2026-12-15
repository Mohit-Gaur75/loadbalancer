import type { RateLimitConfig } from '../types/config.types.js';
import { systemClock, type Clock } from '../utils/clock.js';
import type { RateLimitScope } from '../utils/errors.js';

interface BucketState {
  tokens: number;
  lastRefillMs: number;
  lastAccessMs: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly scope: RateLimitScope;
  readonly limit: number;
  readonly remaining: number;
  readonly resetEpochSeconds: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimiterStats {
  readonly enabled: boolean;
  readonly trackedClients: number;
  readonly maxTrackedClients: number;
  readonly globalTokensRemaining: number;
  readonly totalAllowed: number;
  readonly totalRejectedIp: number;
  readonly totalRejectedGlobal: number;
}

export interface TokenBucketRateLimiterOptions {
  readonly config: RateLimitConfig;
  readonly clock?: Clock;
  readonly sweepIntervalMs?: number;
}

function refillBucket(
  bucket: BucketState,
  nowMs: number,
  capacity: number,
  ratePerSecond: number,
): void {
  const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
  if (elapsedMs > 0) {
    const replenished = (elapsedMs / 1000) * ratePerSecond;
    bucket.tokens = Math.min(capacity, bucket.tokens + replenished);
    bucket.lastRefillMs = nowMs;
  }
}

function computeResetEpochSeconds(
  nowMs: number,
  tokensRemaining: number,
  capacity: number,
  ratePerSecond: number,
): number {
  const missingTokens = Math.max(0, capacity - tokensRemaining);
  const msUntilFull = (missingTokens / ratePerSecond) * 1000;
  return Math.ceil((nowMs + msUntilFull) / 1000);
}

function computeRetryAfterSeconds(tokensRemaining: number, ratePerSecond: number): number {
  const deficit = Math.max(0, 1 - tokensRemaining);
  const waitMs = (deficit / ratePerSecond) * 1000;
  return Math.max(1, Math.ceil(waitMs / 1000));
}

/**
 * Dual token-bucket rate limiter enforcing both global and per-client-IP limits atomically,
 * with bounded LRU + TTL client tracking.
 */
export class TokenBucketRateLimiter {
  private readonly config: RateLimitConfig;
  private readonly clock: Clock;
  private readonly globalBucket: BucketState;
  private readonly clients = new Map<string, BucketState>();
  private sweepTimer: NodeJS.Timeout | null = null;

  private totalAllowed = 0;
  private totalRejectedIp = 0;
  private totalRejectedGlobal = 0;

  public constructor(options: TokenBucketRateLimiterOptions) {
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
    const nowMs = this.clock.now();

    this.globalBucket = {
      tokens: this.config.globalBurstCapacity,
      lastRefillMs: nowMs,
      lastAccessMs: nowMs,
    };

    if (
      this.config.enabled &&
      options.sweepIntervalMs !== undefined &&
      options.sweepIntervalMs > 0
    ) {
      this.sweepTimer = setInterval(() => {
        this.pruneExpired();
      }, options.sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public consume(clientKey: string): RateLimitDecision {
    const nowMs = this.clock.now();

    if (!this.config.enabled) {
      return {
        allowed: true,
        scope: 'ip',
        limit: this.config.burstCapacity,
        remaining: this.config.burstCapacity,
        resetEpochSeconds: Math.ceil(nowMs / 1000),
        retryAfterSeconds: 0,
      };
    }

    refillBucket(
      this.globalBucket,
      nowMs,
      this.config.globalBurstCapacity,
      this.config.globalRequestsPerSecond,
    );

    let clientBucket = this.clients.get(clientKey);
    if (clientBucket !== undefined && nowMs - clientBucket.lastAccessMs > this.config.clientTtlMs) {
      this.clients.delete(clientKey);
      clientBucket = undefined;
    }

    if (clientBucket === undefined) {
      if (this.clients.size >= this.config.maxTrackedClients) {
        this.pruneExpired(nowMs);
        if (this.clients.size >= this.config.maxTrackedClients) {
          const oldestKey = this.clients.keys().next().value;
          if (oldestKey !== undefined) {
            this.clients.delete(oldestKey);
          }
        }
      }

      clientBucket = {
        tokens: this.config.burstCapacity,
        lastRefillMs: nowMs,
        lastAccessMs: nowMs,
      };
    } else {
      refillBucket(clientBucket, nowMs, this.config.burstCapacity, this.config.requestsPerSecond);
      this.clients.delete(clientKey);
    }

    clientBucket.lastAccessMs = nowMs;
    this.clients.set(clientKey, clientBucket);

    if (this.globalBucket.tokens < 1) {
      this.totalRejectedGlobal += 1;
      return {
        allowed: false,
        scope: 'global',
        limit: this.config.globalBurstCapacity,
        remaining: 0,
        resetEpochSeconds: computeResetEpochSeconds(
          nowMs,
          this.globalBucket.tokens,
          this.config.globalBurstCapacity,
          this.config.globalRequestsPerSecond,
        ),
        retryAfterSeconds: computeRetryAfterSeconds(
          this.globalBucket.tokens,
          this.config.globalRequestsPerSecond,
        ),
      };
    }

    if (clientBucket.tokens < 1) {
      this.totalRejectedIp += 1;
      return {
        allowed: false,
        scope: 'ip',
        limit: this.config.burstCapacity,
        remaining: 0,
        resetEpochSeconds: computeResetEpochSeconds(
          nowMs,
          clientBucket.tokens,
          this.config.burstCapacity,
          this.config.requestsPerSecond,
        ),
        retryAfterSeconds: computeRetryAfterSeconds(
          clientBucket.tokens,
          this.config.requestsPerSecond,
        ),
      };
    }

    this.globalBucket.tokens -= 1;
    clientBucket.tokens -= 1;
    this.totalAllowed += 1;

    const remaining = Math.min(
      this.config.burstCapacity,
      Math.max(0, Math.floor(clientBucket.tokens)),
    );

    return {
      allowed: true,
      scope: 'ip',
      limit: this.config.burstCapacity,
      remaining,
      resetEpochSeconds: computeResetEpochSeconds(
        nowMs,
        clientBucket.tokens,
        this.config.burstCapacity,
        this.config.requestsPerSecond,
      ),
      retryAfterSeconds: 0,
    };
  }

  public pruneExpired(nowMs: number = this.clock.now()): number {
    let pruned = 0;
    for (const [key, bucket] of this.clients.entries()) {
      if (nowMs - bucket.lastAccessMs > this.config.clientTtlMs) {
        this.clients.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  public getStats(): RateLimiterStats {
    if (this.config.enabled) {
      refillBucket(
        this.globalBucket,
        this.clock.now(),
        this.config.globalBurstCapacity,
        this.config.globalRequestsPerSecond,
      );
    }

    return {
      enabled: this.config.enabled,
      trackedClients: this.clients.size,
      maxTrackedClients: this.config.maxTrackedClients,
      globalTokensRemaining: Number(this.globalBucket.tokens.toFixed(3)),
      totalAllowed: this.totalAllowed,
      totalRejectedIp: this.totalRejectedIp,
      totalRejectedGlobal: this.totalRejectedGlobal,
    };
  }

  public stop(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}
