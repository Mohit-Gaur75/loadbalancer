import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { MetricsCollector } from '../../src/metrics/metrics-collector.js';
import { MetricsServer } from '../../src/metrics/metrics-server.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { CircuitBreakerRegistry } from '../../src/resilience/circuit-breaker.js';
import { TokenBucketRateLimiter } from '../../src/resilience/rate-limiter.js';
import { RetryPolicy } from '../../src/resilience/retry-policy.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) {
      await cleanup();
    }
  }
});

async function startUpstreamServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const server: Server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  let stopped = false;
  const stop = (): Promise<void> => {
    if (stopped) {
      return Promise.resolve();
    }
    stopped = true;
    return new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err !== undefined) {
          reject(err);
          return;
        }
        resolve();
      });
      server.closeAllConnections();
    });
  };
  cleanups.push(stop);

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    stop,
  };
}

describe('MetricsServer integration', () => {
  it('serves Prometheus metrics, /health, 405 on non-GET, and 404 on unknown routes', async () => {
    const logger = createLogger({ level: 'silent' });
    const collector = new MetricsCollector({ collectDefaultMetrics: false });
    const metricsServer = new MetricsServer({
      config: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        path: '/metrics',
      },
      collector,
      logger,
    });

    await metricsServer.start();
    cleanups.push(() => metricsServer.stop());

    const baseUrl = `http://127.0.0.1:${String(metricsServer.getPort())}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: 'ok',
      service: 'nexuslb-metrics',
    });

    const postRes = await fetch(`${baseUrl}/metrics`, { method: 'POST' });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET');

    const notFoundRes = await fetch(`${baseUrl}/does-not-exist`);
    expect(notFoundRes.status).toBe(404);

    collector.recordProxyError('timeout');
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get('content-type')).toBe(collector.getContentType());
    const body = await metricsRes.text();
    expect(body).toContain('nexuslb_proxy_errors_total{type="timeout"} 1');
  });

  it('records end-to-end proxy requests, retries, rate limits, circuit transitions, and 503 no_backend', async () => {
    const logger = createLogger({ level: 'silent' });

    const failingBackend = await startUpstreamServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('unavailable');
    });
    const healthyBackend = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const registry = new BackendRegistry([
      { id: 'b1', url: failingBackend.url, weight: 1 },
      { id: 'b2', url: healthyBackend.url, weight: 1 },
    ]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const metricsCollector = new MetricsCollector({
      registry,
      collectDefaultMetrics: false,
    });

    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: {
        enabled: true,
        failureThreshold: 1,
        recoveryTimeoutMs: 60_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      logger,
      onTransition: (event) => {
        metricsCollector.recordCircuitBreakerTransition(event.backendId, event.from, event.to);
      },
    });
    metricsCollector.setCircuitBreakers(circuitBreakers);
    cleanups.push(() => {
      circuitBreakers.dispose();
      return Promise.resolve();
    });

    const rateLimiter = new TokenBucketRateLimiter({
      config: {
        enabled: true,
        requestsPerSecond: 0.001,
        burstCapacity: 2,
        globalRequestsPerSecond: 100,
        globalBurstCapacity: 100,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
      clock: { now: () => 1_700_000_000_000 },
    });
    cleanups.push(() => {
      rateLimiter.stop();
      return Promise.resolve();
    });

    const retryPolicy = new RetryPolicy({
      config: {
        enabled: true,
        maxRetries: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitter: false,
        retryableMethods: ['GET'],
        retryableStatusCodes: [502, 503, 504],
      },
    });

    const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
    const loadBalancer = new LoadBalancer({
      registry,
      config: {
        ...DEFAULT_CONFIG.loadBalancer,
        algorithm: 'round-robin',
      },
      trustedProxies,
      isBackendAvailable: (backend) => circuitBreakers.isAvailable(backend.id),
    });

    const proxyEngine = new ProxyEngine({
      logger,
      routing: DEFAULT_CONFIG.routing,
      trustedProxies,
      connectionPool: DEFAULT_CONFIG.connectionPool,
    });

    let serverRef: ProxyServer | null = null;
    const proxyServer = new ProxyServer({
      config: {
        ...DEFAULT_CONFIG.server,
        host: '127.0.0.1',
        port: 0,
      },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        circuitBreakers,
        rateLimiter,
        retryPolicy,
        trustedProxies,
        isDraining: () => serverRef?.isDraining() ?? false,
        maxBodyBytes: DEFAULT_CONFIG.server.maxBodyBytes,
        metricsCollector,
      }),
    });
    serverRef = proxyServer;

    const metricsServer = new MetricsServer({
      config: {
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        path: '/metrics',
      },
      collector: metricsCollector,
      logger,
    });

    await proxyServer.start();
    cleanups.push(() => proxyServer.stop());
    await metricsServer.start();
    cleanups.push(() => metricsServer.stop());

    const proxyAddr = proxyServer.getAddress();
    if (proxyAddr === null) {
      throw new Error('Proxy server missing address');
    }
    const proxyUrl = `http://127.0.0.1:${String(proxyAddr.port)}`;
    const metricsUrl = `http://127.0.0.1:${String(metricsServer.getPort())}/metrics`;

    // Request 1: hits b1 (503), retries onto b2 (200), and trips b1 OPEN
    const r1 = await fetch(`${proxyUrl}/orders`);
    expect(r1.status).toBe(200);

    // Disable b2 so next request has no healthy backends -> 503 no_backend
    registry.updateAdminState('b2', 'DISABLED');
    const r2 = await fetch(`${proxyUrl}/orders`);
    expect(r2.status).toBe(503);

    // Request 3: rate limit burst (2) exhausted -> 429
    const r3 = await fetch(`${proxyUrl}/orders`);
    expect(r3.status).toBe(429);

    const scrapeRes = await fetch(metricsUrl);
    expect(scrapeRes.status).toBe(200);
    expect(scrapeRes.headers.get('content-type')).toBe(metricsCollector.getContentType());
    const text = await scrapeRes.text();

    expect(text).toContain(
      'nexuslb_http_requests_total{method="GET",status_code="200",backend_id="b2"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_requests_total{method="GET",status_code="503",backend_id="none"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_requests_total{method="GET",status_code="429",backend_id="none"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_request_duration_seconds_bucket{le="10",method="GET",status_code="200",backend_id="b2"} 1',
    );
    expect(text).toContain(
      'nexuslb_http_request_duration_seconds_sum{method="GET",status_code="200",backend_id="b2"}',
    );
    expect(text).toContain(
      'nexuslb_http_request_duration_seconds_count{method="GET",status_code="200",backend_id="b2"} 1',
    );
    expect(text).toContain('nexuslb_retries_total{backend_id="b2",outcome="success"} 1');
    expect(text).toContain('nexuslb_rate_limit_rejections_total{scope="ip"} 1');
    expect(text).toContain('nexuslb_proxy_errors_total{type="no_backend"} 1');
    expect(text).toContain(
      'nexuslb_circuit_breaker_transitions_total{backend_id="b1",from="CLOSED",to="OPEN"} 1',
    );
    expect(text).toContain('nexuslb_circuit_breaker_state{backend_id="b1",state="OPEN"} 1');
    expect(text).toContain('nexuslb_circuit_breaker_state{backend_id="b1",state="CLOSED"} 0');
    expect(text).toContain('nexuslb_circuit_breaker_state{backend_id="b2",state="CLOSED"} 1');
    expect(text).toContain('nexuslb_backend_active_requests{backend_id="b2"} 0');
    expect(text).toContain('nexuslb_backend_health_status{backend_id="b2"} 1');
    expect(text).toContain('nexuslb_backend_pool_sockets{backend_id="b2",state="active"} 0');
    expect(text).toContain('nexuslb_backend_pool_sockets{backend_id="b2",state="free"}');

    // Removing b1 clears stale gauge series for b1 while keeping b2 intact.
    registry.remove('b1');
    const afterRemovalRes = await fetch(metricsUrl);
    expect(afterRemovalRes.status).toBe(200);
    const afterRemovalText = await afterRemovalRes.text();
    expect(afterRemovalText).not.toContain('nexuslb_backend_active_requests{backend_id="b1"}');
    expect(afterRemovalText).not.toContain('nexuslb_backend_health_status{backend_id="b1"}');
    expect(afterRemovalText).not.toContain('nexuslb_backend_pool_sockets{backend_id="b1"');
    expect(afterRemovalText).not.toContain('nexuslb_circuit_breaker_state{backend_id="b1"');
    expect(afterRemovalText).toContain('nexuslb_backend_health_status{backend_id="b2"} 1');
  });

  it('tracks live active_requests during in-flight requests and health_status=0 when UNHEALTHY', async () => {
    const logger = createLogger({ level: 'silent' });

    let releaseHeldRequest: (() => void) | null = null;
    let notifyArrival: (() => void) | null = null;
    const arrivedPromise = new Promise<void>((resolve) => {
      notifyArrival = resolve;
    });
    const heldUpstream = await startUpstreamServer((_req, res) => {
      releaseHeldRequest = () => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('done');
        }
      };
      notifyArrival?.();
    });

    const registry = new BackendRegistry([{ id: 'b-live', url: heldUpstream.url, weight: 1 }]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const metricsCollector = new MetricsCollector({
      registry,
      collectDefaultMetrics: false,
    });
    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: DEFAULT_CONFIG.circuitBreaker,
      logger,
    });
    metricsCollector.setCircuitBreakers(circuitBreakers);
    cleanups.push(() => {
      circuitBreakers.dispose();
      return Promise.resolve();
    });

    const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
    const loadBalancer = new LoadBalancer({
      registry,
      config: DEFAULT_CONFIG.loadBalancer,
      trustedProxies,
    });
    const proxyEngine = new ProxyEngine({
      logger,
      routing: DEFAULT_CONFIG.routing,
      trustedProxies,
      connectionPool: DEFAULT_CONFIG.connectionPool,
    });

    let serverRef: ProxyServer | null = null;
    const proxyServer = new ProxyServer({
      config: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port: 0 },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        circuitBreakers,
        trustedProxies,
        isDraining: () => serverRef?.isDraining() ?? false,
        metricsCollector,
      }),
    });
    serverRef = proxyServer;

    const metricsServer = new MetricsServer({
      config: { enabled: true, host: '127.0.0.1', port: 0, path: '/metrics' },
      collector: metricsCollector,
      logger,
    });

    await proxyServer.start();
    cleanups.push(() => proxyServer.stop());
    await metricsServer.start();
    cleanups.push(() => metricsServer.stop());

    const proxyPort = proxyServer.getAddress()?.port;
    if (proxyPort === undefined) {
      throw new Error('Proxy server missing port');
    }
    const proxyUrl = `http://127.0.0.1:${String(proxyPort)}`;
    const metricsUrl = `http://127.0.0.1:${String(metricsServer.getPort())}/metrics`;

    const inFlightFetch = fetch(`${proxyUrl}/held`);
    await arrivedPromise;

    const midFlightMetrics = await (await fetch(metricsUrl)).text();
    expect(midFlightMetrics).toContain('nexuslb_backend_active_requests{backend_id="b-live"} 1');
    expect(midFlightMetrics).toContain(
      'nexuslb_backend_pool_sockets{backend_id="b-live",state="active"} 1',
    );

    const release = releaseHeldRequest as (() => void) | null;
    if (release !== null) {
      release();
    }
    expect((await inFlightFetch).status).toBe(200);

    registry.updateHealth('b-live', 'UNHEALTHY');
    const afterMetrics = await (await fetch(metricsUrl)).text();
    expect(afterMetrics).toContain('nexuslb_backend_active_requests{backend_id="b-live"} 0');
    expect(afterMetrics).toContain('nexuslb_backend_health_status{backend_id="b-live"} 0');
  });
});
