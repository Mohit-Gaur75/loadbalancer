import promClient from 'prom-client';
import { describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { createLogger } from '../../src/logging/logger.js';
import { MetricsCollector } from '../../src/metrics/metrics-collector.js';
import { classifyUpstreamErrorType, mapUpstreamError } from '../../src/proxy/error-handler.js';
import { CircuitBreakerRegistry } from '../../src/resilience/circuit-breaker.js';
import {
  BadGatewayError,
  CircuitOpenError,
  GatewayTimeoutError,
  ServiceUnavailableError,
} from '../../src/utils/errors.js';

describe('MetricsCollector', () => {
  it('uses an isolated registry without mutating the global prom-client registry', async () => {
    const globalBefore = await promClient.register.metrics();
    const collector = new MetricsCollector({ collectDefaultMetrics: false });

    collector.recordHttpRequest({
      method: 'get',
      statusCode: 200,
      backendId: 'b1',
      durationSeconds: 0.015,
    });

    const text = await collector.renderMetrics();
    const globalAfter = await promClient.register.metrics();

    expect(text).toContain(
      'nexuslb_http_requests_total{method="GET",status_code="200",backend_id="b1"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_request_duration_seconds_bucket{le="0.025",method="GET",status_code="200",backend_id="b1"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_request_duration_seconds_bucket{le="10",method="GET",status_code="200",backend_id="b1"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_request_duration_seconds_count{method="GET",status_code="200",backend_id="b1"} 1',
    );
    expect(globalAfter).toBe(globalBefore);
    expect(globalAfter).not.toContain('nexuslb_http_requests_total');
  });

  it('includes default Node.js metrics when collectDefaultMetrics is true', async () => {
    const collector = new MetricsCollector({ collectDefaultMetrics: true });
    const text = await collector.renderMetrics();

    expect(text).toContain('process_cpu_');
    expect(text).toContain('nodejs_version_info');
  });

  it('records all counter metrics with expected labels', async () => {
    const collector = new MetricsCollector({ collectDefaultMetrics: false });

    collector.recordHttpRequest({
      method: 'POST',
      statusCode: 429,
      backendId: 'none',
      durationSeconds: 0.002,
    });
    collector.recordCircuitBreakerTransition('b1', 'CLOSED', 'OPEN');
    collector.recordRateLimitRejection('ip');
    collector.recordRateLimitRejection('global');
    collector.recordRetry('b2', 'success');
    collector.recordRetry('b3', 'failure');
    collector.recordProxyError('connect');
    collector.recordProxyError('timeout');
    collector.recordProxyError('reset');
    collector.recordProxyError('bad_response');
    collector.recordProxyError('no_backend');

    const text = await collector.renderMetrics();

    expect(text).toContain(
      'nexuslb_http_requests_total{method="POST",status_code="429",backend_id="none"} 1',
    );
    expect(text).toContain(
      'nexuslb_circuit_breaker_transitions_total{backend_id="b1",from="CLOSED",to="OPEN"} 1',
    );
    expect(text).toContain('nexuslb_rate_limit_rejections_total{scope="ip"} 1');
    expect(text).toContain('nexuslb_rate_limit_rejections_total{scope="global"} 1');
    expect(text).toContain('nexuslb_retries_total{backend_id="b2",outcome="success"} 1');
    expect(text).toContain('nexuslb_retries_total{backend_id="b3",outcome="failure"} 1');
    expect(text).toContain('nexuslb_proxy_errors_total{type="connect"} 1');
    expect(text).toContain('nexuslb_proxy_errors_total{type="timeout"} 1');
    expect(text).toContain('nexuslb_proxy_errors_total{type="reset"} 1');
    expect(text).toContain('nexuslb_proxy_errors_total{type="bad_response"} 1');
    expect(text).toContain('nexuslb_proxy_errors_total{type="no_backend"} 1');
  });

  it('syncs snapshot gauges and removes stale series when a backend is removed', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([
      { id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 },
      { id: 'b2', url: 'http://127.0.0.1:3002', weight: 1 },
    ]);
    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: {
        enabled: true,
        failureThreshold: 1,
        recoveryTimeoutMs: 10_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      logger,
    });
    const collector = new MetricsCollector({
      registry,
      circuitBreakers,
      collectDefaultMetrics: false,
    });

    const b1 = registry.getOrThrow('b1');
    b1.incrementActiveRequests();
    b1.incrementActiveRequests();
    registry.updateHealth('b2', 'UNHEALTHY');
    circuitBreakers.recordFailure('b2');

    const beforeRemoval = await collector.renderMetrics();
    expect(beforeRemoval).toContain('nexuslb_backend_active_requests{backend_id="b1"} 2');
    expect(beforeRemoval).toContain('nexuslb_backend_active_requests{backend_id="b2"} 0');
    expect(beforeRemoval).toContain('nexuslb_backend_health_status{backend_id="b1"} 1');
    expect(beforeRemoval).toContain('nexuslb_backend_health_status{backend_id="b2"} 0');
    expect(beforeRemoval).toContain(
      'nexuslb_circuit_breaker_state{backend_id="b1",state="CLOSED"} 1',
    );
    expect(beforeRemoval).toContain(
      'nexuslb_circuit_breaker_state{backend_id="b1",state="OPEN"} 0',
    );
    expect(beforeRemoval).toContain(
      'nexuslb_circuit_breaker_state{backend_id="b2",state="OPEN"} 1',
    );
    expect(beforeRemoval).toContain(
      'nexuslb_circuit_breaker_state{backend_id="b2",state="CLOSED"} 0',
    );
    expect(beforeRemoval).toContain(
      'nexuslb_backend_pool_sockets{backend_id="b1",state="active"} 0',
    );
    expect(beforeRemoval).toContain('nexuslb_backend_pool_sockets{backend_id="b1",state="free"} 0');

    // Remove b2 and re-render metrics: no stale b2 series should remain on snapshot gauges
    registry.remove('b2');
    const afterRemoval = await collector.renderMetrics();

    expect(afterRemoval).toContain('nexuslb_backend_active_requests{backend_id="b1"} 2');
    expect(afterRemoval).not.toContain('backend_id="b2"');

    circuitBreakers.dispose();
    registry.destroyAllPools();
  });
});

describe('classifyUpstreamErrorType', () => {
  it('accurately classifies timeout, connect, reset, bad_response, and no_backend errors', () => {
    expect(classifyUpstreamErrorType(new ServiceUnavailableError())).toBe('no_backend');
    expect(classifyUpstreamErrorType(new CircuitOpenError('b1'))).toBe('no_backend');
    expect(classifyUpstreamErrorType(new GatewayTimeoutError())).toBe('timeout');

    for (const code of [
      'ETIMEDOUT',
      'ESOCKETTIMEDOUT',
      'ERR_HTTP_REQUEST_TIMEOUT',
      'UND_ERR_CONNECT_TIMEOUT',
    ]) {
      const raw = Object.assign(new Error(`err ${code}`), { code });
      expect(classifyUpstreamErrorType(raw)).toBe('timeout');
      expect(classifyUpstreamErrorType(mapUpstreamError(raw))).toBe('timeout');
    }

    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']) {
      const raw = Object.assign(new Error(`err ${code}`), { code });
      expect(classifyUpstreamErrorType(raw)).toBe('connect');
      expect(classifyUpstreamErrorType(mapUpstreamError(raw))).toBe('connect');
    }

    for (const code of ['ECONNRESET', 'EPIPE', 'ECONNABORTED']) {
      const raw = Object.assign(new Error(`err ${code}`), { code });
      expect(classifyUpstreamErrorType(raw)).toBe('reset');
      expect(classifyUpstreamErrorType(mapUpstreamError(raw))).toBe('reset');
    }

    expect(classifyUpstreamErrorType(mapUpstreamError(new Error('socket hang up')))).toBe('reset');

    const hpeErr = Object.assign(new Error('Parse Error'), { code: 'HPE_INVALID_CONSTANT' });
    expect(classifyUpstreamErrorType(mapUpstreamError(hpeErr))).toBe('bad_response');
    expect(classifyUpstreamErrorType(new BadGatewayError())).toBe('bad_response');
  });
});
