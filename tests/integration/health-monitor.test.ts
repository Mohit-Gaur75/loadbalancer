import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../../backend-servers/create-sample-backend.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { HealthMonitor } from '../../src/health/health-monitor.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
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

function createSilentLogger() {
  return createLogger({ level: 'silent' });
}

async function launchSampleBackend(id: string): Promise<{
  instance: SampleBackendInstance;
  url: string;
}> {
  const instance = createSampleBackend({ id, port: 0 });
  cleanups.push(() => instance.stop());
  const address = await instance.start();
  return {
    instance,
    url: `http://127.0.0.1:${String(address.port)}`,
  };
}

async function startCustomHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; server: Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
        server.closeAllConnections();
      }),
  );

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    server,
  };
}

async function startProxyCluster(registry: BackendRegistry): Promise<string> {
  const logger = createSilentLogger();
  const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
  const loadBalancer = new LoadBalancer({
    registry,
    config: {
      algorithm: 'round-robin',
      consistentHash: DEFAULT_CONFIG.loadBalancer.consistentHash,
    },
    trustedProxies,
  });
  const proxyEngine = new ProxyEngine({
    logger,
    routing: DEFAULT_CONFIG.routing,
    trustedProxies,
  });

  let serverRef: ProxyServer | null = null;
  const requestListener = createProxyRequestHandler({
    logger,
    proxyEngine,
    selectBackend: (req) => loadBalancer.selectBackend(req),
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
  return `http://127.0.0.1:${String(addr.port)}`;
}

async function sendRoutedRequests(proxyUrl: string, count: number): Promise<string[]> {
  const routedIds: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const res = await fetch(`${proxyUrl}/echo`);
    expect(res.status).toBe(200);
    await res.text();
    routedIds.push(res.headers.get('x-backend-id') ?? '');
  }
  return routedIds;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  pollIntervalMs = 15,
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

describe('HealthMonitor integration', () => {
  it('applies unhealthyThreshold hysteresis via /_control/health and removes unhealthy backend from LoadBalancer routing', async () => {
    const b1 = await launchSampleBackend('backend-1');
    const b2 = await launchSampleBackend('backend-2');

    const registry = new BackendRegistry([
      { id: 'backend-1', url: b1.url, weight: 1 },
      { id: 'backend-2', url: b2.url, weight: 1 },
    ]);
    const healthEvents: Array<{ id: string; previous: string; current: string }> = [];
    registry.on('backend:healthChanged', (event) => {
      healthEvents.push({
        id: event.backend.id,
        previous: event.previous,
        current: event.current,
      });
    });

    const proxyUrl = await startProxyCluster(registry);
    const monitor = new HealthMonitor({
      registry,
      config: {
        enabled: true,
        path: '/health',
        intervalMs: 10_000,
        timeoutMs: 1_000,
        unhealthyThreshold: 3,
        healthyThreshold: 2,
      },
      logger: createSilentLogger(),
    });
    cleanups.push(() => monitor.stop());

    // Initially both backends receive traffic.
    expect(await sendRoutedRequests(proxyUrl, 4)).toEqual([
      'backend-1',
      'backend-2',
      'backend-1',
      'backend-2',
    ]);

    // Toggle backend-1 unhealthy via its HTTP control endpoint.
    const toggleRes = await fetch(`${b1.url}/_control/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ healthy: false }),
    });
    expect(toggleRes.status).toBe(200);

    // Probe 1 and Probe 2: still below unhealthyThreshold (3), so backend-1 stays HEALTHY and routed.
    await monitor.runOnce();
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('HEALTHY');
    expect(registry.getOrThrow('backend-1').getSnapshot().lastHealthCheckAt).not.toBeNull();
    expect(await sendRoutedRequests(proxyUrl, 2)).toContain('backend-1');

    await monitor.runOnce();
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('HEALTHY');
    expect(healthEvents).toHaveLength(0);
    expect(await sendRoutedRequests(proxyUrl, 2)).toContain('backend-1');

    // Probe 3: reaches unhealthyThreshold -> transitions to UNHEALTHY and leaves LoadBalancer pool.
    await monitor.runOnce();
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('UNHEALTHY');
    expect(registry.getOrThrow('backend-2').getHealthStatus()).toBe('HEALTHY');
    expect(healthEvents).toEqual([{ id: 'backend-1', previous: 'HEALTHY', current: 'UNHEALTHY' }]);

    expect(await sendRoutedRequests(proxyUrl, 4)).toEqual([
      'backend-2',
      'backend-2',
      'backend-2',
      'backend-2',
    ]);
  });

  it('restores UNHEALTHY backend to HEALTHY only after healthyThreshold probes and resumes routing', async () => {
    const b1 = await launchSampleBackend('backend-1');
    const b2 = await launchSampleBackend('backend-2');

    const registry = new BackendRegistry([
      { id: 'backend-1', url: b1.url, weight: 1 },
      { id: 'backend-2', url: b2.url, weight: 1 },
    ]);
    const proxyUrl = await startProxyCluster(registry);
    const monitor = new HealthMonitor({
      registry,
      config: {
        enabled: true,
        path: '/health',
        intervalMs: 10_000,
        timeoutMs: 1_000,
        unhealthyThreshold: 3,
        healthyThreshold: 2,
      },
      logger: createSilentLogger(),
    });
    cleanups.push(() => monitor.stop());

    // Drive backend-1 to UNHEALTHY.
    await fetch(`${b1.url}/_control/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ healthy: false }),
    });
    await monitor.runOnce();
    await monitor.runOnce();
    await monitor.runOnce();
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('UNHEALTHY');
    expect(await sendRoutedRequests(proxyUrl, 3)).toEqual(['backend-2', 'backend-2', 'backend-2']);

    // Restore backend-1 via /_control/health.
    const restoreRes = await fetch(`${b1.url}/_control/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ healthy: true }),
    });
    expect(restoreRes.status).toBe(200);

    // Probe 1: 1 < healthyThreshold (2), so backend-1 remains UNHEALTHY and unrouted.
    await monitor.runOnce();
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('UNHEALTHY');
    expect(await sendRoutedRequests(proxyUrl, 3)).toEqual(['backend-2', 'backend-2', 'backend-2']);

    // Probe 2: reaches healthyThreshold (2) -> transitions back to HEALTHY and resumes routing.
    await monitor.runOnce();
    expect(registry.getOrThrow('backend-1').getHealthStatus()).toBe('HEALTHY');

    const resumedHits = await sendRoutedRequests(proxyUrl, 4);
    expect(resumedHits).toContain('backend-1');
    expect(resumedHits).toContain('backend-2');
  });

  it('counts probes exceeding timeoutMs as failures and prevents overlapping duplicate probes via single-flight guard', async () => {
    // Part A: slow probe > timeoutMs counts as failure and trips UNHEALTHY after threshold.
    const slowBackend = await launchSampleBackend('slow-backend');
    const timeoutRegistry = new BackendRegistry([
      { id: 'slow-backend', url: slowBackend.url, weight: 1 },
    ]);
    const timeoutMonitor = new HealthMonitor({
      registry: timeoutRegistry,
      config: {
        enabled: true,
        path: '/slow?ms=250',
        intervalMs: 10_000,
        timeoutMs: 60,
        unhealthyThreshold: 2,
        healthyThreshold: 1,
      },
      logger: createSilentLogger(),
    });
    cleanups.push(() => timeoutMonitor.stop());

    await timeoutMonitor.runOnce();
    expect(timeoutRegistry.getOrThrow('slow-backend').getHealthStatus()).toBe('HEALTHY');
    expect(timeoutMonitor.getTracker('slow-backend')?.getConsecutiveFailures()).toBe(1);

    await timeoutMonitor.runOnce();
    expect(timeoutRegistry.getOrThrow('slow-backend').getHealthStatus()).toBe('UNHEALTHY');
    expect(timeoutMonitor.getTracker('slow-backend')?.getConsecutiveFailures()).toBe(2);

    // Part B: while a probe is in-flight across multiple intervalMs ticks, single-flight prevents overlapping probes.
    let probeCount = 0;
    let concurrentProbes = 0;
    let maxConcurrentProbes = 0;
    let releaseFirstProbe: (() => void) | null = null;
    let firstProbeStarted = false;

    const { url: countingUrl } = await startCustomHttpServer((req, res) => {
      probeCount += 1;
      concurrentProbes += 1;
      maxConcurrentProbes = Math.max(maxConcurrentProbes, concurrentProbes);

      const finish = (): void => {
        concurrentProbes -= 1;
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      };

      if (!firstProbeStarted) {
        firstProbeStarted = true;
        releaseFirstProbe = finish;
        req.once('close', () => {
          if (!res.writableEnded) {
            concurrentProbes = Math.max(0, concurrentProbes - 1);
          }
        });
        return;
      }

      finish();
    });

    const sfRegistry = new BackendRegistry([{ id: 'sf-backend', url: countingUrl, weight: 1 }]);
    const sfMonitor = new HealthMonitor({
      registry: sfRegistry,
      config: {
        enabled: true,
        path: '/health',
        intervalMs: 25,
        timeoutMs: 2_000,
        unhealthyThreshold: 2,
        healthyThreshold: 1,
      },
      logger: createSilentLogger(),
    });
    cleanups.push(() => sfMonitor.stop());

    sfMonitor.start();

    await waitForCondition(() => firstProbeStarted);

    // Let several intervalMs ticks fire while the first probe is still held open.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 140);
    });

    expect(probeCount).toBe(1);
    expect(maxConcurrentProbes).toBe(1);
    expect(sfMonitor.getInFlightCount()).toBe(1);

    const release = releaseFirstProbe as (() => void) | null;
    if (release !== null) {
      release();
    }

    // Once released, subsequent interval ticks proceed normally, still with max concurrency 1.
    await waitForCondition(() => probeCount >= 2);
    expect(maxConcurrentProbes).toBe(1);

    await sfMonitor.stop();
  });

  it('aborts cleanly without NotFoundError or unhandled rejections when a backend is removed mid-probe', async () => {
    let probeArrived = false;
    let requestAborted = false;

    const { url } = await startCustomHttpServer((req, res) => {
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
          requestAborted = true;
        }
      });
    });

    const registry = new BackendRegistry([{ id: 'ephemeral-backend', url, weight: 1 }]);
    const monitor = new HealthMonitor({
      registry,
      config: {
        enabled: true,
        path: '/health',
        intervalMs: 10_000,
        timeoutMs: 5_000,
        unhealthyThreshold: 3,
        healthyThreshold: 2,
      },
      logger: createSilentLogger(),
    });
    cleanups.push(() => monitor.stop());

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const sweepPromise = monitor.runOnce();
      await waitForCondition(() => probeArrived);
      expect(monitor.getInFlightCount()).toBe(1);

      const removed = registry.remove('ephemeral-backend');
      expect(removed.id).toBe('ephemeral-backend');

      await expect(sweepPromise).resolves.toBeUndefined();
      await waitForCondition(() => requestAborted);

      expect(monitor.getInFlightCount()).toBe(0);
      expect(monitor.getTracker('ephemeral-backend')).toBeUndefined();
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('HealthMonitor.stop() aborts in-flight probes and shuts down cleanly without hanging', async () => {
    let probeArrived = false;
    let requestAborted = false;

    const { url } = await startCustomHttpServer((req, res) => {
      probeArrived = true;
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200);
          res.end('never');
        }
      }, 10_000);
      timer.unref();

      req.once('close', () => {
        clearTimeout(timer);
        if (!res.writableEnded) {
          requestAborted = true;
        }
      });
    });

    const registry = new BackendRegistry([{ id: 'hanging-backend', url, weight: 1 }]);
    const monitor = new HealthMonitor({
      registry,
      config: {
        enabled: true,
        path: '/health',
        intervalMs: 25,
        timeoutMs: 10_000,
        unhealthyThreshold: 3,
        healthyThreshold: 2,
      },
      logger: createSilentLogger(),
    });
    cleanups.push(() => monitor.stop());

    monitor.start();
    expect(monitor.isRunning()).toBe(true);

    await waitForCondition(() => probeArrived);
    expect(monitor.getInFlightCount()).toBe(1);

    const stopStartMs = Date.now();
    await expect(Promise.all([monitor.stop(), monitor.stop()])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    const stopElapsedMs = Date.now() - stopStartMs;

    expect(stopElapsedMs).toBeLessThan(2_000);
    expect(monitor.isRunning()).toBe(false);
    expect(monitor.getInFlightCount()).toBe(0);
    await waitForCondition(() => requestAborted);
  });
});
