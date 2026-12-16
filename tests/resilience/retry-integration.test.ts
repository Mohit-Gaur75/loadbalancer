import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { RetryPolicy } from '../../src/resilience/retry-policy.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import type { RetryConfig } from '../../src/types/config.types.js';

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

async function setupRetryProxy(options: {
  backends: Array<{ id: string; url: string }>;
  retryConfig?: Partial<RetryConfig>;
}): Promise<{
  proxyUrl: string;
  registry: BackendRegistry;
}> {
  const logger = createSilentLogger();
  const registry = new BackendRegistry(
    options.backends.map((b) => ({ id: b.id, url: b.url, weight: 1 })),
  );
  const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
  const loadBalancer = new LoadBalancer({
    registry,
    config: {
      algorithm: 'round-robin',
      consistentHash: DEFAULT_CONFIG.loadBalancer.consistentHash,
    },
    trustedProxies,
  });

  const retryPolicy = new RetryPolicy({
    config: {
      enabled: true,
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 50,
      jitter: false,
      retryableMethods: ['GET', 'HEAD', 'OPTIONS'],
      retryableStatusCodes: [502, 503, 504],
      ...options.retryConfig,
    },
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
    retryPolicy,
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

describe('RetryPolicy end-to-end resilience integration', () => {
  it('fails over GET against offline backend-1 (ECONNREFUSED) to healthy backend-2', async () => {
    const b1 = await startUpstreamServer((_req, res) => {
      res.end('ok');
    });
    await b1.stop();

    let b2Hits = 0;
    const b2 = await startUpstreamServer((req, res) => {
      b2Hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Backend-Id': 'backend-2' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
    });

    const { proxyUrl, registry } = await setupRetryProxy({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
    });

    const res = await fetch(`${proxyUrl}/orders?id=42`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-backend-id')).toBe('backend-2');
    expect(await res.json()).toEqual({ ok: true, method: 'GET', url: '/orders?id=42' });

    expect(b2Hits).toBe(1);
    expect(registry.getOrThrow('backend-1').getSnapshot().failureCount).toBe(1);
    expect(registry.getOrThrow('backend-2').getSnapshot().successCount).toBe(1);
  });

  it('fails over OPTIONS against offline backend-1 to healthy backend-2 without hanging on req.readableEnded', async () => {
    const b1 = await startUpstreamServer((_req, res) => {
      res.end('ok');
    });
    await b1.stop();

    let seenMethod: string | undefined;
    const b2 = await startUpstreamServer((req, res) => {
      seenMethod = req.method;
      res.writeHead(200, {
        'X-Backend-Id': 'backend-2',
        Allow: 'GET, POST, OPTIONS',
      });
      res.end('options-ok');
    });

    const { proxyUrl } = await setupRetryProxy({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
    });

    const startMs = Date.now();
    const res = await fetch(`${proxyUrl}/cors-check`, { method: 'OPTIONS' });
    const elapsedMs = Date.now() - startMs;

    expect(res.status).toBe(200);
    expect(res.headers.get('x-backend-id')).toBe('backend-2');
    expect(res.headers.get('allow')).toBe('GET, POST, OPTIONS');
    expect(await res.text()).toBe('options-ok');
    expect(seenMethod).toBe('OPTIONS');
    expect(elapsedMs).toBeLessThan(1_500);
  });

  it('fails over GET on 503 from backend-1 to backend-2 without leaking 503 headers', async () => {
    let b1Hits = 0;
    let b2Hits = 0;

    const b1 = await startUpstreamServer((_req, res) => {
      b1Hits += 1;
      res.writeHead(503, {
        'Content-Type': 'text/plain',
        'X-Backend-Id': 'backend-1',
        'X-Upstream-Error-Header': 'must-not-leak',
      });
      res.end('backend-1 overloaded');
    });

    const b2 = await startUpstreamServer((_req, res) => {
      b2Hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Backend-Id': 'backend-2' });
      res.end(JSON.stringify({ servedBy: 'backend-2' }));
    });

    const { proxyUrl } = await setupRetryProxy({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
    });

    const res = await fetch(`${proxyUrl}/health-data`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-backend-id')).toBe('backend-2');
    expect(res.headers.get('x-upstream-error-header')).toBeNull();
    expect(await res.json()).toEqual({ servedBy: 'backend-2' });
    expect(b1Hits).toBe(1);
    expect(b2Hits).toBe(1);
  });

  it('does NOT retry non-idempotent POST requests with bodies by default', async () => {
    let b1Hits = 0;
    let b2Hits = 0;

    const b1 = await startUpstreamServer((req, res) => {
      b1Hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(503, { 'X-Backend-Id': 'backend-1' });
        res.end('unavailable');
      });
    });

    const b2 = await startUpstreamServer((req, res) => {
      b2Hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'X-Backend-Id': 'backend-2' });
        res.end('should-not-reach');
      });
    });

    const { proxyUrl } = await setupRetryProxy({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
    });

    // Attempt 0 hits backend-1 (returns 503): must NOT retry onto backend-2.
    const postRes503 = await fetch(`${proxyUrl}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 100 }),
    });
    expect(postRes503.status).toBe(503);
    expect(await postRes503.text()).toBe('unavailable');
    expect(b1Hits).toBe(1);
    expect(b2Hits).toBe(0);

    // Also verify POST against offline backend returns 502 without retrying onto healthy backend.
    const offline = await startUpstreamServer((_req, res) => {
      res.end('ok');
    });
    await offline.stop();

    let healthyHits = 0;
    const healthy = await startUpstreamServer((_req, res) => {
      healthyHits += 1;
      res.writeHead(200);
      res.end('ok');
    });

    const cluster2 = await setupRetryProxy({
      backends: [
        { id: 'offline-b1', url: offline.url },
        { id: 'healthy-b2', url: healthy.url },
      ],
    });

    const postRes502 = await fetch(`${cluster2.proxyUrl}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 200 }),
    });
    expect(postRes502.status).toBe(502);
    const body502 = (await postRes502.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(body502.error.code).toBe('BAD_GATEWAY');
    expect(healthyHits).toBe(0);
  });

  it('returns sanitized 502/503 without hanging when all retries or distinct backends are exhausted', async () => {
    // Case A: 2 backends both returning 503 with maxRetries: 2 (distinct pool exhausts before retry #2).
    let b1Hits = 0;
    let b2Hits = 0;
    const b1 = await startUpstreamServer((_req, res) => {
      b1Hits += 1;
      res.writeHead(503);
      res.end('down-1');
    });
    const b2 = await startUpstreamServer((_req, res) => {
      b2Hits += 1;
      res.writeHead(503);
      res.end('down-2');
    });

    const cluster503 = await setupRetryProxy({
      backends: [
        { id: 'b1', url: b1.url },
        { id: 'b2', url: b2.url },
      ],
      retryConfig: { maxRetries: 2 },
    });

    const res503 = await fetch(`${cluster503.proxyUrl}/all-down`);
    expect(res503.status).toBe(503);
    const requestId503 = res503.headers.get('x-request-id');
    expect(requestId503).toBeTruthy();
    const json503 = (await res503.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(json503.error.requestId).toBe(requestId503);
    expect(JSON.stringify(json503)).not.toContain('127.0.0.1');
    expect(b1Hits).toBe(1);
    expect(b2Hits).toBe(1);

    // Case B: single offline backend with maxRetries: 2 returns sanitized 502 immediately when no distinct backend remains.
    const offline = await startUpstreamServer((_req, res) => {
      res.end('ok');
    });
    await offline.stop();

    const cluster502 = await setupRetryProxy({
      backends: [{ id: 'only-offline', url: offline.url }],
      retryConfig: { maxRetries: 2 },
    });

    const res502 = await fetch(`${cluster502.proxyUrl}/unreachable`);
    expect(res502.status).toBe(502);
    const requestId502 = res502.headers.get('x-request-id');
    const json502 = (await res502.json()) as {
      error: { code: string; message: string; requestId: string };
    };
    expect(json502).toEqual({
      error: {
        code: 'BAD_GATEWAY',
        message: 'Upstream server failed to respond',
        requestId: requestId502,
      },
    });
    expect(JSON.stringify(json502)).not.toContain('127.0.0.1');
  });

  it('cancels remaining retry attempts immediately when client disconnects during backoff sleep', async () => {
    let b1Hits = 0;
    let b2Hits = 0;

    const b1 = await startUpstreamServer((_req, res) => {
      b1Hits += 1;
      res.writeHead(503);
      res.end('fail-attempt-0');
    });
    const b2 = await startUpstreamServer((_req, res) => {
      b2Hits += 1;
      res.writeHead(200);
      res.end('should-never-be-hit');
    });

    const { proxyUrl } = await setupRetryProxy({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
      retryConfig: {
        maxRetries: 2,
        baseDelayMs: 400,
        maxDelayMs: 400,
        jitter: false,
      },
    });

    const controller = new AbortController();
    const startMs = Date.now();
    const reqPromise = fetch(`${proxyUrl}/slow-backoff`, { signal: controller.signal }).catch(
      (err: unknown) => err,
    );

    // Wait for attempt 0 to hit backend-1, which enters the 400ms backoff sleep before attempt 1.
    await waitForCondition(() => b1Hits === 1);
    controller.abort();

    const result = await reqPromise;
    const elapsedMs = Date.now() - startMs;
    expect(result).toBeInstanceOf(Error);
    expect(elapsedMs).toBeLessThan(350);

    // Wait past the original 400ms backoff window to confirm attempt 1 was cancelled and never fired.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 450);
    });
    expect(b1Hits).toBe(1);
    expect(b2Hits).toBe(0);
  });

  it('relays upstream retryable status cleanly instead of hanging when request body bytes were already forwarded', async () => {
    let b1Hits = 0;
    let b2Hits = 0;

    const b1 = await startUpstreamServer((req, res) => {
      b1Hits += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('upstream-503-after-body');
      });
    });
    const b2 = await startUpstreamServer((_req, res) => {
      b2Hits += 1;
      res.writeHead(200);
      res.end('should-never-be-hit');
    });

    const { proxyUrl } = await setupRetryProxy({
      backends: [
        { id: 'backend-1', url: b1.url },
        { id: 'backend-2', url: b2.url },
      ],
      retryConfig: {
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitter: false,
        retryableMethods: ['GET', 'POST'],
        retryableStatusCodes: [502, 503, 504],
      },
    });

    const res = await fetch(`${proxyUrl}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 42 }),
    });

    expect(res.status).toBe(503);
    expect(await res.text()).toBe('upstream-503-after-body');
    expect(b1Hits).toBe(1);
    expect(b2Hits).toBe(0);
  });
});
