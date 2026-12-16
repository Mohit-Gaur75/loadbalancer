import promClient from 'prom-client';

import type { BackendRegistry } from '../backend/backend-registry.js';
import type { ProxyErrorType } from '../proxy/error-handler.js';
import type { CircuitBreakerRegistry, CircuitBreakerState } from '../resilience/circuit-breaker.js';
import type { RateLimitScope } from '../utils/errors.js';

export const HTTP_DURATION_BUCKETS_SECONDS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

const CIRCUIT_BREAKER_STATES: readonly CircuitBreakerState[] = ['CLOSED', 'OPEN', 'HALF_OPEN'];

export type RetryOutcome = 'success' | 'failure';

export interface HttpRequestMetricObservation {
  readonly method: string;
  readonly statusCode: number;
  readonly backendId: string;
  readonly durationSeconds: number;
}

export interface MetricsCollectorOptions {
  readonly registry?: BackendRegistry;
  readonly circuitBreakers?: CircuitBreakerRegistry;
  readonly collectDefaultMetrics?: boolean;
}

/**
 * Owns an isolated Prometheus Registry and implements all NexusLB metrics,
 * refreshing gauge snapshots on scrape and clearing stale removed-backend labels.
 */
export class MetricsCollector {
  private readonly registry: promClient.Registry;
  private readonly backendRegistry: BackendRegistry | undefined;
  private circuitBreakers: CircuitBreakerRegistry | undefined;

  private readonly httpRequestsTotal: promClient.Counter<'method' | 'status_code' | 'backend_id'>;
  private readonly httpRequestDurationSeconds: promClient.Histogram<
    'method' | 'status_code' | 'backend_id'
  >;
  private readonly backendActiveRequests: promClient.Gauge<'backend_id'>;
  private readonly backendHealthStatus: promClient.Gauge<'backend_id'>;
  private readonly circuitBreakerState: promClient.Gauge<'backend_id' | 'state'>;
  private readonly circuitBreakerTransitionsTotal: promClient.Counter<'backend_id' | 'from' | 'to'>;
  private readonly rateLimitRejectionsTotal: promClient.Counter<'scope'>;
  private readonly retriesTotal: promClient.Counter<'backend_id' | 'outcome'>;
  private readonly proxyErrorsTotal: promClient.Counter<'type'>;
  private readonly backendPoolSockets: promClient.Gauge<'backend_id' | 'state'>;

  public constructor(options: MetricsCollectorOptions = {}) {
    this.registry = new promClient.Registry();
    this.backendRegistry = options.registry;
    this.circuitBreakers = options.circuitBreakers;

    if (options.collectDefaultMetrics ?? true) {
      promClient.collectDefaultMetrics({ register: this.registry });
    }

    this.httpRequestsTotal = new promClient.Counter({
      name: 'nexuslb_http_requests_total',
      help: 'Total completed proxy HTTP requests',
      labelNames: ['method', 'status_code', 'backend_id'] as const,
      registers: [this.registry],
    });

    this.httpRequestDurationSeconds = new promClient.Histogram({
      name: 'nexuslb_http_request_duration_seconds',
      help: 'End-to-end HTTP request duration in seconds',
      labelNames: ['method', 'status_code', 'backend_id'] as const,
      buckets: [...HTTP_DURATION_BUCKETS_SECONDS],
      registers: [this.registry],
    });

    this.backendActiveRequests = new promClient.Gauge({
      name: 'nexuslb_backend_active_requests',
      help: 'Current in-flight HTTP requests per backend',
      labelNames: ['backend_id'] as const,
      registers: [this.registry],
    });

    this.backendHealthStatus = new promClient.Gauge({
      name: 'nexuslb_backend_health_status',
      help: 'Backend health status (1 = HEALTHY, 0 = UNHEALTHY)',
      labelNames: ['backend_id'] as const,
      registers: [this.registry],
    });

    this.circuitBreakerState = new promClient.Gauge({
      name: 'nexuslb_circuit_breaker_state',
      help: 'Circuit breaker state per backend (1 for active state, 0 otherwise)',
      labelNames: ['backend_id', 'state'] as const,
      registers: [this.registry],
    });

    this.circuitBreakerTransitionsTotal = new promClient.Counter({
      name: 'nexuslb_circuit_breaker_transitions_total',
      help: 'Total circuit breaker state transitions',
      labelNames: ['backend_id', 'from', 'to'] as const,
      registers: [this.registry],
    });

    this.rateLimitRejectionsTotal = new promClient.Counter({
      name: 'nexuslb_rate_limit_rejections_total',
      help: 'Total requests rejected by rate limiter (HTTP 429)',
      labelNames: ['scope'] as const,
      registers: [this.registry],
    });

    this.retriesTotal = new promClient.Counter({
      name: 'nexuslb_retries_total',
      help: 'Total retry attempts executed',
      labelNames: ['backend_id', 'outcome'] as const,
      registers: [this.registry],
    });

    this.proxyErrorsTotal = new promClient.Counter({
      name: 'nexuslb_proxy_errors_total',
      help: 'Total proxy-level errors by failure class',
      labelNames: ['type'] as const,
      registers: [this.registry],
    });

    this.backendPoolSockets = new promClient.Gauge({
      name: 'nexuslb_backend_pool_sockets',
      help: 'Underlying Node http.Agent socket pool counts per backend',
      labelNames: ['backend_id', 'state'] as const,
      registers: [this.registry],
    });
  }

  public setCircuitBreakers(circuitBreakers: CircuitBreakerRegistry): void {
    this.circuitBreakers = circuitBreakers;
  }

  public recordHttpRequest(observation: HttpRequestMetricObservation): void {
    const labels = {
      method: observation.method.toUpperCase(),
      status_code: String(observation.statusCode),
      backend_id: observation.backendId,
    };
    this.httpRequestsTotal.inc(labels);
    this.httpRequestDurationSeconds.observe(labels, Math.max(0, observation.durationSeconds));
  }

  public recordCircuitBreakerTransition(
    backendId: string,
    from: CircuitBreakerState,
    to: CircuitBreakerState,
  ): void {
    this.circuitBreakerTransitionsTotal.inc({
      backend_id: backendId,
      from,
      to,
    });
  }

  public recordRateLimitRejection(scope: RateLimitScope): void {
    this.rateLimitRejectionsTotal.inc({ scope });
  }

  public recordRetry(backendId: string, outcome: RetryOutcome): void {
    this.retriesTotal.inc({ backend_id: backendId, outcome });
  }

  public recordProxyError(type: ProxyErrorType): void {
    this.proxyErrorsTotal.inc({ type });
  }

  /**
   * Synchronizes all snapshot gauges from live BackendRegistry and CircuitBreakerRegistry state,
   * resetting prior label series first so dynamically removed backends leave no stale metrics.
   */
  public syncState(): void {
    this.backendActiveRequests.reset();
    this.backendHealthStatus.reset();
    this.backendPoolSockets.reset();
    this.circuitBreakerState.reset();

    if (this.backendRegistry !== undefined) {
      for (const backend of this.backendRegistry.getAll()) {
        this.backendActiveRequests.set({ backend_id: backend.id }, backend.getActiveRequests());
        this.backendHealthStatus.set(
          { backend_id: backend.id },
          backend.getHealthStatus() === 'HEALTHY' ? 1 : 0,
        );

        const poolStats = backend.getPoolStats();
        this.backendPoolSockets.set(
          { backend_id: backend.id, state: 'active' },
          poolStats.activeSockets,
        );
        this.backendPoolSockets.set(
          { backend_id: backend.id, state: 'free' },
          poolStats.freeSockets,
        );
      }
    }

    if (this.circuitBreakers !== undefined) {
      for (const snapshot of this.circuitBreakers.getSnapshots()) {
        for (const state of CIRCUIT_BREAKER_STATES) {
          this.circuitBreakerState.set(
            { backend_id: snapshot.backendId, state },
            snapshot.state === state ? 1 : 0,
          );
        }
      }
    }
  }

  public async renderMetrics(): Promise<string> {
    this.syncState();
    return this.registry.metrics();
  }

  public getContentType(): string {
    return this.registry.contentType;
  }

  public getRegistry(): promClient.Registry {
    return this.registry;
  }
}
