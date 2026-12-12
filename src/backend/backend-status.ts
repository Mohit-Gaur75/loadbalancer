export type BackendHealthStatus = 'HEALTHY' | 'UNHEALTHY';

export type BackendAdminState = 'ACTIVE' | 'DRAINING' | 'DISABLED';

export interface ResponseTimeStats {
  readonly count: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly avgMs: number | null;
  readonly ewmaMs: number | null;
  readonly lastMs: number | null;
}

/**
 * Returns true if a backend is allowed to receive new routed traffic based on health and admin state.
 */
export function isBackendRoutable(
  healthStatus: BackendHealthStatus,
  adminState: BackendAdminState,
): boolean {
  return healthStatus === 'HEALTHY' && adminState === 'ACTIVE';
}

/**
 * O(1)-memory response latency tracker maintaining min, max, cumulative mean,
 * and an exponentially weighted moving average (EWMA) favoring recent observations.
 */
export class ResponseTimeTracker {
  private readonly alpha: number;
  private count = 0;
  private totalMs = 0;
  private minMs: number | null = null;
  private maxMs: number | null = null;
  private ewmaMs: number | null = null;
  private lastMs: number | null = null;

  public constructor(alpha = 0.2) {
    if (alpha <= 0 || alpha > 1) {
      throw new RangeError('EWMA alpha must be within (0, 1]');
    }
    this.alpha = alpha;
  }

  public record(durationMs: number): void {
    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.count += 1;
    this.totalMs += safeDuration;
    this.lastMs = safeDuration;
    this.minMs = this.minMs === null ? safeDuration : Math.min(this.minMs, safeDuration);
    this.maxMs = this.maxMs === null ? safeDuration : Math.max(this.maxMs, safeDuration);
    this.ewmaMs =
      this.ewmaMs === null
        ? safeDuration
        : this.alpha * safeDuration + (1 - this.alpha) * this.ewmaMs;
  }

  public getStats(): ResponseTimeStats {
    return {
      count: this.count,
      minMs: this.minMs === null ? null : roundMs(this.minMs),
      maxMs: this.maxMs === null ? null : roundMs(this.maxMs),
      avgMs: this.count === 0 ? null : roundMs(this.totalMs / this.count),
      ewmaMs: this.ewmaMs === null ? null : roundMs(this.ewmaMs),
      lastMs: this.lastMs === null ? null : roundMs(this.lastMs),
    };
  }
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}
