import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../../backend-servers/create-sample-backend.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import type { ConnectionPoolConfig } from '../../src/types/config.types.js';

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
  const addr = await instance.start();
  return {
    instance,
    url: `http://127.0.0.1:${String(addr.port)}`,
  };
}

async function startTrackedUpstreamServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{
  url: string;
  getConnectionCount: () => number;
  getOpenSocketCount: () => number;
}> {
  let connectionCount = 0;
  let openSocketCount = 0;
  const server: Server = http.createServer(handler);

  server.on('connection', (socket: Socket) => {
    connectionCount += 1;
    openSocketCount += 1;
    socket.once('close', () => {
      openSocketCount = Math.max(0, openSocketCount - 1);
    });
  });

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
    getConnectionCount: () => connectionCount,
    getOpenSocketCount: () => openSocketCount,
  };
}

async function setupPooledProxy(options: {
  backends: Array<{ id: string; url: string }>;
  poolConfig: ConnectionPoolConfig;
}): Promise<{
  proxyUrl: string;
  registry: BackendRegistry;
}> {
  const logger = createSilentLogger();
  const registry = new BackendRegistry(
    options.backends.map((b) => ({ id: b.id, url: b.url, weight: 1 })),
    { poolConfig: options.poolConfig },
  );
  cleanups.push(() => {
    registry.destroyAllPools();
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
  });

  const proxyEngine = new ProxyEngine({
    logger,
    routing: DEFAULT_CONFIG.routing,
    trustedProxies,
    connectionPool: options.poolConfig,
  });

  let serverRef: ProxyServer | null = null;
  const requestListener = createProxyRequestHandler({
    logger,
    proxyEngine,
    selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
    trustedProxies,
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

describe('Connection pool & TimeoutManager integration', () => {
  it('reuses keep-alive upstream sockets across N sequential requests', async () => {
    const upstream = await startTrackedUpstreamServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Backend-Id': 'backend-1' });
      res.end(JSON.stringify({ ok: true }));
    });

    const { proxyUrl, registry } = await setupPooledProxy({
      backends: [{ id: 'backend-1', url: upstream.url }],
      poolConfig: {
        keepAlive: true,
        maxSocketsPerBackend: 10,
        maxFreeSocketsPerBackend: 5,
        idleSocketTimeoutMs: 5_000,
        connectTimeoutMs: 1_000,
        responseTimeoutMs: 2_000,
      },
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${proxyUrl}/sequential`);
      expect(res.status).toBe(200);
      await res.text();
    }

    const backend = registry.getOrThrow('backend-1');
    await waitForCondition(() => backend.getPoolStats().freeSockets === 1);

    expect(upstream.getConnectionCount()).toBe(1);
    expect(upstream.getOpenSocketCount()).toBe(1);
    expect(backend.getPoolStats()).toEqual({
      activeSockets: 0,
      freeSockets: 1,
      pendingRequests: 0,
    });
  });

  it('triggers 504 GATEWAY_TIMEOUT when slow upstream exceeds responseTimeoutMs without leaking sockets', async () => {
    const slowBackend = await launchSampleBackend('slow-backend');
    const { proxyUrl, registry } = await setupPooledProxy({
      backends: [{ id: 'slow-backend', url: slowBackend.url }],
      poolConfig: {
        keepAlive: true,
        maxSocketsPerBackend: 5,
        maxFreeSocketsPerBackend: 2,
        idleSocketTimeoutMs: 5_000,
        connectTimeoutMs: 1_000,
        responseTimeoutMs: 80,
      },
    });

    const res = await fetch(`${proxyUrl}/slow?ms=400`);
    expect(res.status).toBe(504);

    const requestId = res.headers.get('x-request-id');
    expect(requestId).toBeTruthy();
    const payload = (await res.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(payload).toEqual({
      error: {
        code: 'GATEWAY_TIMEOUT',
        message: 'Upstream response timed out',
        requestId,
      },
    });

    const backend = registry.getOrThrow('slow-backend');
    await waitForCondition(() => backend.getPoolStats().activeSockets === 0);
    expect(backend.getActiveRequests()).toBe(0);
  });

  it('aborts a stalled mid-stream response cleanly once idleSocketTimeoutMs expires', async () => {
    let upstreamSocketClosed = false;
    const upstream = await startTrackedUpstreamServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Backend-Id': 'stream-backend' });
      res.write('first-chunk\n');
      req.once('close', () => {
        upstreamSocketClosed = true;
      });
      // Intentionally stall without calling res.end().
    });

    const { proxyUrl, registry } = await setupPooledProxy({
      backends: [{ id: 'stream-backend', url: upstream.url }],
      poolConfig: {
        keepAlive: true,
        maxSocketsPerBackend: 5,
        maxFreeSocketsPerBackend: 2,
        connectTimeoutMs: 1_000,
        responseTimeoutMs: 5_000,
        idleSocketTimeoutMs: 100,
      },
    });

    const startMs = Date.now();
    const outcome = await new Promise<{
      statusCode: number | undefined;
      received: string;
      hadError: boolean;
    }>((resolve) => {
      let received = '';
      let statusCode: number | undefined;

      const req = http.get(`${proxyUrl}/stalled-stream`, (res) => {
        statusCode = res.statusCode;
        res.on('data', (chunk: Buffer) => {
          received += chunk.toString('utf8');
        });
        res.on('end', () => {
          resolve({ statusCode, received, hadError: false });
        });
        res.on('error', () => {
          resolve({ statusCode, received, hadError: true });
        });
        res.on('close', () => {
          resolve({ statusCode, received, hadError: !res.complete });
        });
      });

      req.on('error', () => {
        resolve({ statusCode, received, hadError: true });
      });
    });

    const elapsedMs = Date.now() - startMs;
    expect(outcome.statusCode).toBe(200);
    expect(outcome.received).toBe('first-chunk\n');
    expect(elapsedMs).toBeLessThan(1_500);

    const backend = registry.getOrThrow('stream-backend');
    await waitForCondition(
      () => upstreamSocketClosed && backend.getPoolStats().activeSockets === 0,
    );
    expect(backend.getActiveRequests()).toBe(0);
  });

  it('bounds concurrent upstream sockets to maxSocketsPerBackend and queues excess requests', async () => {
    let inFlight = 0;
    let maxObservedInFlight = 0;
    const releaseQueue: Array<() => void> = [];

    const upstream = await startTrackedUpstreamServer((_req, res) => {
      inFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);

      releaseQueue.push(() => {
        inFlight -= 1;
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Backend-Id': 'bounded-backend' });
          res.end('done');
        }
      });
    });

    const { proxyUrl, registry } = await setupPooledProxy({
      backends: [{ id: 'bounded-backend', url: upstream.url }],
      poolConfig: {
        keepAlive: true,
        maxSocketsPerBackend: 2,
        maxFreeSocketsPerBackend: 2,
        connectTimeoutMs: 2_000,
        responseTimeoutMs: 5_000,
        idleSocketTimeoutMs: 5_000,
      },
    });

    const backend = registry.getOrThrow('bounded-backend');
    const requests = Array.from({ length: 5 }, () =>
      fetch(`${proxyUrl}/work`).then(async (r) => ({ status: r.status, text: await r.text() })),
    );

    await waitForCondition(() => inFlight === 2 && backend.getPoolStats().pendingRequests >= 1);

    const statsDuringBurst = backend.getPoolStats();
    expect(statsDuringBurst.activeSockets).toBeLessThanOrEqual(2);
    expect(statsDuringBurst.pendingRequests).toBeGreaterThanOrEqual(1);
    expect(maxObservedInFlight).toBe(2);

    // Drain batches as queued requests enter the upstream server.
    let completed = 0;
    while (completed < 5) {
      await waitForCondition(() => releaseQueue.length > 0);
      const release = releaseQueue.shift();
      if (release !== undefined) {
        release();
        completed += 1;
      }
    }

    const results = await Promise.all(requests);
    expect(results.every((r) => r.status === 200 && r.text === 'done')).toBe(true);
    expect(maxObservedInFlight).toBe(2);

    await waitForCondition(() => backend.getPoolStats().activeSockets === 0);
  });

  it('closes all idle sockets cleanly via registry.remove(id) and registry.destroyAllPools()', async () => {
    const up1 = await startTrackedUpstreamServer((_req, res) => {
      res.writeHead(200, { 'X-Backend-Id': 'b1' });
      res.end('ok-1');
    });
    const up2 = await startTrackedUpstreamServer((_req, res) => {
      res.writeHead(200, { 'X-Backend-Id': 'b2' });
      res.end('ok-2');
    });

    const { proxyUrl, registry } = await setupPooledProxy({
      backends: [
        { id: 'b1', url: up1.url },
        { id: 'b2', url: up2.url },
      ],
      poolConfig: {
        keepAlive: true,
        maxSocketsPerBackend: 5,
        maxFreeSocketsPerBackend: 5,
        connectTimeoutMs: 1_000,
        responseTimeoutMs: 2_000,
        idleSocketTimeoutMs: 10_000,
      },
    });

    // Round-robin sends 1 request to b1 and 1 request to b2, leaving 1 free keep-alive socket each.
    expect((await fetch(`${proxyUrl}/a`)).status).toBe(200);
    expect((await fetch(`${proxyUrl}/b`)).status).toBe(200);

    const b1 = registry.getOrThrow('b1');
    const b2 = registry.getOrThrow('b2');
    await waitForCondition(
      () => b1.getPoolStats().freeSockets === 1 && b2.getPoolStats().freeSockets === 1,
    );
    expect(up1.getOpenSocketCount()).toBe(1);
    expect(up2.getOpenSocketCount()).toBe(1);

    // Removing b1 destroys its pool and closes its upstream socket immediately.
    registry.remove('b1');
    await waitForCondition(() => up1.getOpenSocketCount() === 0);
    expect(b1.getPoolStats()).toEqual({ activeSockets: 0, freeSockets: 0, pendingRequests: 0 });
    expect(up2.getOpenSocketCount()).toBe(1);

    // destroyAllPools() closes remaining backend pools cleanly.
    registry.destroyAllPools();
    await waitForCondition(() => up2.getOpenSocketCount() === 0);
    expect(b2.getPoolStats()).toEqual({ activeSockets: 0, freeSockets: 0, pendingRequests: 0 });
  });
});
