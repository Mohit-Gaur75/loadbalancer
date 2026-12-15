import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import {
  CircuitBreakerRegistry,
  type CircuitTransitionEvent,
} from '../../src/resilience/circuit-breaker.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import type { CircuitBreakerConfig } from '../../src/types/config.types.js';
import type { Clock } from '../../src/utils/clock.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

interface FakeClock extends Clock {
  advance: (ms: number) => void;
}

function createFakeClock(initialMs = 1_000_000): FakeClock {
  let currentMs = initialMs;
  return {
    now: () => currentMs,
    advance: (ms: number) => {
      currentMs += ms;
    },
  };
}

function createSilentLogger() {
  return createLogger({ level: 'silent' });
}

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

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  pollIntervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for condition`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }
}

async function setupProxyWithCircuitBreakers(options: {
  backends: Array<{ id: string; url: string; weight?: number }>;
  circuitBreakerConfig: CircuitBreakerConfig;
  clock?: Clock;
  onTransition?: (event: CircuitTransitionEvent) => void;
}): Promise<{
  proxyUrl: string;
  registry: BackendRegistry;
  circuitBreakers: CircuitBreakerRegistry;
}> {
  const logger = createSilentLogger();
  const registry = new BackendRegistry(
    options.backends.map((b) => ({ id: b.id, url: b.url, weight: b.weight ?? 1 })),
  );
  const circuitBreakers = new CircuitBreakerRegistry({
    registry,
    config: options.circuitBreakerConfig,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    logger,
    ...(options.onTransition !== undefined ? { onTransition: options.onTransition } : {}),
  });
  cleanups.push(() => {
    circuitBreakers.dispose();
    return Promise.resolve();
  });

  const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
  const loadBalancer = new LoadBalancer({
    registry,
    config: {
      algorithm: 'round-robin',
      consistentHash: DEFAULT_CONFIG.loadBalancer.consistentHash,
    },
    trustedProxies,
    isBackendAvailable: (backend) => circuitBreakers.isAvailable(backend.id),
  });

  const proxyEngine = new ProxyEngine({
    logger,
    routing: DEFAULT_CONFIG.routing,
    trustedProxies,
    upstreamTimeoutMs: 2_000,
  });

  let serverRef: ProxyServer | null = null;
  const requestListener = createProxyRequestHandler({
    logger,
    proxyEngine,
    selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
    circuitBreakers,
    isDraining: () => serverRef?.isDraining() ?? false,
  });

  const server = new ProxyServer({
    config: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port: 0 },
    logger,
    requestListener,
  });
  serverRef = server;
  cleanups.push(() => server.stop());
  const addr = await server.start();

  return {
    proxyUrl: `http://127.0.0.1:${String(addr.port)}`,
    registry,
    circuitBreakers,
  };
}

describe('CircuitBreaker end-to-end resilience integration', () => {
  it('trips OPEN after failureThreshold on 503 or closed upstream and routes exclusively to healthy backend without health checks', async () => {
    let b1Hits = 0;
    let b2Hits = 0;

    const b1 = await startUpstreamServer((_req, res) => {
      b1Hits += 1;
      res.writeHead(503, { 'Content-Type': 'application/json', 'X-Backend-Id': 'backend-1' });
      res.end(JSON.stringify({ error: 'overloaded' }));
    });
    const b2 = await startUpstreamServer((_req, res) => {
      b2Hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Backend-Id': 'backend-2' });
      res.end(JSON.stringify({ ok: true, backend: 'backend-2' }));
    });

    const transitions: CircuitTransitionEvent[] = [];
    const { proxyUrl, registry, circuitBreakers } = await setupProxyWithCircuitBreakers({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
      circuitBreakerConfig: {
        enabled: true,
        failureThreshold: 3,
        recoveryTimeoutMs: 30_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      onTransition: (event) => transitions.push(event),
    });

    // Round-robin alternates b1 (503) and b2 (200) for 6 requests -> 3 failures on b1 trip OPEN.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${proxyUrl}/api/orders`);
      statuses.push(res.status);
      await res.text();
    }
    expect(statuses).toEqual([503, 200, 503, 200, 503, 200]);
    expect(b1Hits).toBe(3);
    expect(b2Hits).toBe(3);

    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');
    expect(circuitBreakers.get('backend-2')?.getState()).toBe('CLOSED');
    // No active HealthMonitor is running: registry healthStatus remains HEALTHY, yet circuit blocks routing.
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('HEALTHY');
    expect(transitions).toMatchObject([
      { backendId: 'backend-1', from: 'CLOSED', to: 'OPEN', failureCount: 3 },
    ]);

    // Subsequent traffic routes exclusively to backend-2 without touching backend-1.
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${proxyUrl}/api/orders`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-backend-id')).toBe('backend-2');
      await res.text();
    }
    expect(b1Hits).toBe(3);
    expect(b2Hits).toBe(8);

    // Also verify closed upstream connections (502) trip a circuit OPEN.
    const b3 = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { 'X-Backend-Id': 'backend-3' });
      res.end('ok');
    });
    const b4 = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { 'X-Backend-Id': 'backend-4' });
      res.end('ok');
    });

    const cluster2 = await setupProxyWithCircuitBreakers({
      backends: [
        { id: 'backend-3', url: b3.url },
        { id: 'backend-4', url: b4.url },
      ],
      circuitBreakerConfig: {
        enabled: true,
        failureThreshold: 2,
        recoveryTimeoutMs: 30_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
    });

    await b3.stop();

    const connStatuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${cluster2.proxyUrl}/ping`);
      connStatuses.push(res.status);
      await res.text();
    }
    expect(connStatuses).toEqual([502, 200, 502, 200]);
    expect(cluster2.circuitBreakers.get('backend-3')?.getState()).toBe('OPEN');

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${cluster2.proxyUrl}/ping`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-backend-id')).toBe('backend-4');
      await res.text();
    }
  });

  it('returns 503 NO_HEALTHY_BACKENDS sanitized JSON immediately without touching upstreams when all circuits are OPEN', async () => {
    let b1Hits = 0;
    let b2Hits = 0;

    const b1 = await startUpstreamServer((_req, res) => {
      b1Hits += 1;
      res.writeHead(502);
      res.end('bad gateway');
    });
    const b2 = await startUpstreamServer((_req, res) => {
      b2Hits += 1;
      res.writeHead(503);
      res.end('unavailable');
    });

    const clock = createFakeClock(50_000);
    const { proxyUrl, circuitBreakers } = await setupProxyWithCircuitBreakers({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
      circuitBreakerConfig: {
        enabled: true,
        failureThreshold: 2,
        recoveryTimeoutMs: 60_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      clock,
    });

    // 4 requests trip both backend-1 and backend-2 (threshold 2 each).
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${proxyUrl}/data`);
      await res.text();
    }

    expect(b1Hits).toBe(2);
    expect(b2Hits).toBe(2);
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');
    expect(circuitBreakers.get('backend-2')?.getState()).toBe('OPEN');

    // Subsequent requests are rejected immediately with sanitized 503 and 0 upstream attempts.
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${proxyUrl}/data`);
      expect(res.status).toBe(503);
      const requestId = res.headers.get('x-request-id');
      expect(requestId).toBeTruthy();

      const body = (await res.json()) as {
        error: { code: string; message: string; requestId: string };
      };
      expect(body).toEqual({
        error: {
          code: 'NO_HEALTHY_BACKENDS',
          message: 'No healthy backend servers available',
          requestId,
        },
      });
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('127.0.0.1');
      expect(serialized).not.toContain('Error:');
    }

    expect(b1Hits).toBe(2);
    expect(b2Hits).toBe(2);
  });

  it('transitions OPEN -> HALF_OPEN after recoveryTimeoutMs, enforces halfOpenMaxProbes concurrency cap, and closes on success or re-opens on failure', async () => {
    let mode: 'fail' | 'hold' | 'ok' = 'fail';
    let arrivals = 0;
    const heldResolvers: Array<() => void> = [];

    const b1 = await startUpstreamServer((_req, res) => {
      arrivals += 1;
      if (mode === 'fail') {
        res.writeHead(503, { 'X-Backend-Id': 'backend-1' });
        res.end('down');
        return;
      }
      if (mode === 'hold') {
        heldResolvers.push(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { 'X-Backend-Id': 'backend-1' });
            res.end('recovered');
          }
        });
        return;
      }
      res.writeHead(200, { 'X-Backend-Id': 'backend-1' });
      res.end('ok');
    });

    const clock = createFakeClock(100_000);
    const { proxyUrl, circuitBreakers } = await setupProxyWithCircuitBreakers({
      backends: [{ id: 'backend-1', url: b1.url }],
      circuitBreakerConfig: {
        enabled: true,
        failureThreshold: 2,
        recoveryTimeoutMs: 5_000,
        halfOpenMaxProbes: 2,
        failureStatusCodes: [502, 503, 504],
      },
      clock,
    });

    // Trip OPEN.
    await (await fetch(`${proxyUrl}/check`)).text();
    await (await fetch(`${proxyUrl}/check`)).text();
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');

    // Before recoveryTimeoutMs expires: still OPEN.
    clock.advance(4_999);
    const stillOpenRes = await fetch(`${proxyUrl}/check`);
    expect(stillOpenRes.status).toBe(503);
    await stillOpenRes.text();
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');

    // Advance past recoveryTimeoutMs: enters HALF_OPEN and enforces halfOpenMaxProbes = 2 under concurrency.
    clock.advance(1);
    mode = 'hold';
    arrivals = 0;

    const concurrentRequests = Array.from({ length: 4 }, () =>
      fetch(`${proxyUrl}/check`).then(async (r) => ({ status: r.status, body: await r.text() })),
    );

    await waitForCondition(() => heldResolvers.length === 2);
    // Allow excess requests time to settle as immediate 503 rejections while 2 probes are held.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });

    expect(arrivals).toBe(2);
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('HALF_OPEN');
    expect(circuitBreakers.get('backend-1')?.getSnapshot().halfOpenInFlight).toBe(2);

    // Release both held probes with 200 OK -> transitions HALF_OPEN -> CLOSED.
    for (const release of heldResolvers.splice(0)) {
      release();
    }

    const results = await Promise.all(concurrentRequests);
    const okCount = results.filter((r) => r.status === 200).length;
    const rejectedCount = results.filter((r) => r.status === 503).length;
    expect(okCount).toBe(2);
    expect(rejectedCount).toBe(2);

    expect(circuitBreakers.get('backend-1')?.getState()).toBe('CLOSED');
    expect(circuitBreakers.get('backend-1')?.getSnapshot()).toMatchObject({
      state: 'CLOSED',
      failureCount: 0,
      halfOpenInFlight: 0,
      halfOpenSuccesses: 0,
    });

    // Now test HALF_OPEN -> OPEN re-trip when a probe fails.
    mode = 'fail';
    await (await fetch(`${proxyUrl}/check`)).text();
    await (await fetch(`${proxyUrl}/check`)).text();
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');

    clock.advance(5_000);
    const failedProbeRes = await fetch(`${proxyUrl}/check`);
    expect(failedProbeRes.status).toBe(503);
    await failedProbeRes.text();
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');

    // Even if backend recovers right away, cooldown must elapse again before another HALF_OPEN probe.
    mode = 'ok';
    const blockedRes = await fetch(`${proxyUrl}/check`);
    expect(blockedRes.status).toBe(503);
    await blockedRes.text();
  });

  it('releases HALF_OPEN probe slot without tripping or wedging when a client aborts mid-probe', async () => {
    let probeArrived = false;
    let upstreamAborted = false;

    const b1 = await startUpstreamServer((req, res) => {
      if (req.url === '/fail') {
        res.writeHead(503, { 'X-Backend-Id': 'backend-1' });
        res.end('failing');
        return;
      }

      if (req.url === '/hold') {
        probeArrived = true;
        const timer = setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200);
            res.end('late');
          }
        }, 5_000);
        timer.unref();
        req.once('close', () => {
          clearTimeout(timer);
          if (!res.writableEnded) {
            upstreamAborted = true;
          }
        });
        return;
      }

      res.writeHead(200, { 'X-Backend-Id': 'backend-1' });
      res.end('healthy');
    });

    const clock = createFakeClock(200_000);
    const { proxyUrl, circuitBreakers } = await setupProxyWithCircuitBreakers({
      backends: [{ id: 'backend-1', url: b1.url }],
      circuitBreakerConfig: {
        enabled: true,
        failureThreshold: 2,
        recoveryTimeoutMs: 5_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      clock,
    });

    // Drive CLOSED -> OPEN via real HTTP 503s.
    expect((await fetch(`${proxyUrl}/fail`)).status).toBe(503);
    expect((await fetch(`${proxyUrl}/fail`)).status).toBe(503);
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('OPEN');

    // Advance cooldown to enter HALF_OPEN with halfOpenMaxProbes = 1.
    clock.advance(5_000);

    const abortController = new AbortController();
    const abortedProbePromise = fetch(`${proxyUrl}/hold`, {
      signal: abortController.signal,
    }).catch((err: unknown) => err);

    await waitForCondition(() => probeArrived);
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('HALF_OPEN');
    expect(circuitBreakers.get('backend-1')?.getSnapshot().halfOpenInFlight).toBe(1);

    // While the single HALF_OPEN probe slot is occupied, another request is rejected with 503.
    const overflowRes = await fetch(`${proxyUrl}/ok`);
    expect(overflowRes.status).toBe(503);
    await overflowRes.text();

    // Client aborts the in-flight HALF_OPEN probe.
    abortController.abort();
    const abortOutcome = await abortedProbePromise;
    expect(abortOutcome).toBeInstanceOf(Error);

    // Wait for ProxyEngine -> releaseAbort to clear the HALF_OPEN slot without tripping OPEN.
    await waitForCondition(
      () => circuitBreakers.get('backend-1')?.getSnapshot().halfOpenInFlight === 0,
    );
    await waitForCondition(() => upstreamAborted);
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('HALF_OPEN');

    // A replacement healthy probe can now acquire the slot, succeed, and close the circuit.
    const recoveryRes = await fetch(`${proxyUrl}/ok`);
    expect(recoveryRes.status).toBe(200);
    expect(await recoveryRes.text()).toBe('healthy');
    expect(circuitBreakers.get('backend-1')?.getState()).toBe('CLOSED');
  });
});
