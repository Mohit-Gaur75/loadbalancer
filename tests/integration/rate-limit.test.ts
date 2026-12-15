import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { TokenBucketRateLimiter } from '../../src/resilience/rate-limiter.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import type { RateLimitConfig } from '../../src/types/config.types.js';
import type { Clock } from '../../src/utils/clock.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup !== undefined) {
      await cleanup();
    }
  }
});

interface FakeClock extends Clock {
  advance: (ms: number) => void;
}

function createFakeClock(initialMs = 1_700_000_000_000): FakeClock {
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

async function startUpstreamCounter(
  handler?: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; getHits: () => number }> {
  let hits = 0;
  const server: Server = http.createServer((req, res) => {
    hits += 1;
    if (handler !== undefined) {
      handler(req, res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Backend-Id': 'backend-1' });
    res.end(JSON.stringify({ ok: true, hits }));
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
    getHits: () => hits,
  };
}

async function setupRateLimitedProxy(options: {
  rateLimitConfig: RateLimitConfig;
  trustedProxies?: readonly string[];
  clock?: Clock;
  upstreamUrl: string;
}): Promise<{
  proxyUrl: string;
  rateLimiter: TokenBucketRateLimiter;
}> {
  const logger = createSilentLogger();
  const registry = new BackendRegistry([{ id: 'backend-1', url: options.upstreamUrl, weight: 1 }]);
  const trustedProxies = createTrustedProxySet(options.trustedProxies ?? ['127.0.0.1', '::1']);
  const rateLimiter = new TokenBucketRateLimiter({
    config: options.rateLimitConfig,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  cleanups.push(() => {
    rateLimiter.stop();
    return Promise.resolve();
  });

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
    selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
    rateLimiter,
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
    rateLimiter,
  };
}

describe('Rate limiting integration', () => {
  it('allows burst up to burstCapacity with X-RateLimit-* headers and rejects excess with 429 without forwarding to backend', async () => {
    const upstream = await startUpstreamCounter();
    const clock = createFakeClock(1_700_000_000_000);
    const { proxyUrl } = await setupRateLimitedProxy({
      upstreamUrl: upstream.url,
      clock,
      rateLimitConfig: {
        enabled: true,
        requestsPerSecond: 1,
        burstCapacity: 3,
        globalRequestsPerSecond: 100,
        globalBurstCapacity: 100,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
    });

    const remainings: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${proxyUrl}/api/items`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-ratelimit-limit')).toBe('3');
      remainings.push(res.headers.get('x-ratelimit-remaining') ?? '');
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      expect(Number.isInteger(reset)).toBe(true);
      expect(reset).toBeGreaterThanOrEqual(1_700_000_000);
      expect(res.headers.get('retry-after')).toBeNull();
      await res.text();
    }
    expect(remainings).toEqual(['2', '1', '0']);
    expect(upstream.getHits()).toBe(3);

    // Requests beyond burstCapacity return 429 with Retry-After and sanitized JSON, without hitting upstream.
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${proxyUrl}/api/items`);
      expect(res.status).toBe(429);
      expect(res.headers.get('x-ratelimit-limit')).toBe('3');
      expect(res.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(Number(res.headers.get('x-ratelimit-reset'))).toBeGreaterThanOrEqual(1_700_000_000);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      const requestId = res.headers.get('x-request-id');
      expect(requestId).toBeTruthy();

      const body = (await res.json()) as {
        error: { code: string; message: string; requestId: string };
      };
      expect(body).toEqual({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Rate limit exceeded',
          requestId,
        },
      });
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('127.0.0.1');
      expect(serialized).not.toContain('Error:');
    }

    expect(upstream.getHits()).toBe(3);
  });

  it('refills tokens over time so requests succeed again after cooldown', async () => {
    const upstream = await startUpstreamCounter();
    const clock = createFakeClock(1_700_000_000_000);
    const { proxyUrl } = await setupRateLimitedProxy({
      upstreamUrl: upstream.url,
      clock,
      rateLimitConfig: {
        enabled: true,
        requestsPerSecond: 2, // 1 token per 500ms
        burstCapacity: 2,
        globalRequestsPerSecond: 100,
        globalBurstCapacity: 100,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
    });

    expect((await fetch(`${proxyUrl}/ping`)).status).toBe(200);
    expect((await fetch(`${proxyUrl}/ping`)).status).toBe(200);
    expect((await fetch(`${proxyUrl}/ping`)).status).toBe(429);

    // 400ms at 2 req/s = 0.8 tokens (< 1) -> still 429.
    clock.advance(400);
    expect((await fetch(`${proxyUrl}/ping`)).status).toBe(429);

    // +100ms (500ms total) = 1.0 token -> allowed, then exhausted again.
    clock.advance(100);
    const afterHalfSec = await fetch(`${proxyUrl}/ping`);
    expect(afterHalfSec.status).toBe(200);
    expect(afterHalfSec.headers.get('x-ratelimit-remaining')).toBe('0');
    expect((await fetch(`${proxyUrl}/ping`)).status).toBe(429);

    // +1000ms = 2.0 tokens (full burstCapacity) -> 2 requests succeed.
    clock.advance(1_000);
    const r1 = await fetch(`${proxyUrl}/ping`);
    const r2 = await fetch(`${proxyUrl}/ping`);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-ratelimit-remaining')).toBe('1');
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(upstream.getHits()).toBe(5);
  });

  it('prevents untrusted peers from bypassing per-IP limits via forged X-Forwarded-For headers', async () => {
    const upstream = await startUpstreamCounter();
    const clock = createFakeClock(1_700_000_000_000);
    const { proxyUrl, rateLimiter } = await setupRateLimitedProxy({
      upstreamUrl: upstream.url,
      clock,
      trustedProxies: [], // 127.0.0.1 is NOT trusted
      rateLimitConfig: {
        enabled: true,
        requestsPerSecond: 1,
        burstCapacity: 2,
        globalRequestsPerSecond: 100,
        globalBurstCapacity: 100,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
    });

    const r1 = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });
    const r2 = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '203.0.113.20' },
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-ratelimit-remaining')).toBe('0');

    // Forging yet another X-Forwarded-For IP still hits the same socket-IP bucket and returns 429.
    const r3 = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '198.51.100.99' },
    });
    expect(r3.status).toBe(429);
    expect(rateLimiter.getStats().trackedClients).toBe(1);
    expect(upstream.getHits()).toBe(2);
  });

  it('enforces isolated per-client buckets via X-Forwarded-For when immediate peer is in trustedProxies', async () => {
    const upstream = await startUpstreamCounter();
    const clock = createFakeClock(1_700_000_000_000);
    const { proxyUrl, rateLimiter } = await setupRateLimitedProxy({
      upstreamUrl: upstream.url,
      clock,
      trustedProxies: ['127.0.0.1', '::1'],
      rateLimitConfig: {
        enabled: true,
        requestsPerSecond: 1,
        burstCapacity: 2,
        globalRequestsPerSecond: 100,
        globalBurstCapacity: 100,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
    });

    // Exhaust clientA (203.0.113.1)
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.1' } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.1' } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.1' } })).status,
    ).toBe(429);

    // clientB (203.0.113.2) has an independent full bucket of 2.
    const b1 = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '203.0.113.2, 127.0.0.1' },
    });
    const b2 = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '203.0.113.2, 127.0.0.1' },
    });
    expect(b1.status).toBe(200);
    expect(b1.headers.get('x-ratelimit-remaining')).toBe('1');
    expect(b2.status).toBe(200);
    expect(b2.headers.get('x-ratelimit-remaining')).toBe('0');

    expect(rateLimiter.getStats().trackedClients).toBe(2);
    expect(upstream.getHits()).toBe(4);
  });

  it('enforces globalBurstCapacity across distinct client IPs without draining rejected client buckets', async () => {
    const upstream = await startUpstreamCounter();
    const clock = createFakeClock(1_700_000_000_000);
    const { proxyUrl, rateLimiter } = await setupRateLimitedProxy({
      upstreamUrl: upstream.url,
      clock,
      trustedProxies: ['127.0.0.1', '::1'],
      rateLimitConfig: {
        enabled: true,
        requestsPerSecond: 1,
        burstCapacity: 3,
        globalRequestsPerSecond: 1,
        globalBurstCapacity: 4,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
    });

    // clientA uses 2 global tokens, clientB uses 2 global tokens -> global bucket (4) now exhausted.
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.10' } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.10' } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.20' } })).status,
    ).toBe(200);
    expect(
      (await fetch(`${proxyUrl}/test`, { headers: { 'X-Forwarded-For': '203.0.113.20' } })).status,
    ).toBe(200);

    // clientC (fresh IP) is rejected by global limit -> headers reflect global limit (4) and 0 remaining.
    const rejectedGlobal = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '203.0.113.30' },
    });
    expect(rejectedGlobal.status).toBe(429);
    expect(rejectedGlobal.headers.get('x-ratelimit-limit')).toBe('4');
    expect(rejectedGlobal.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(rejectedGlobal.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(rateLimiter.getStats().totalRejectedGlobal).toBe(1);
    expect(upstream.getHits()).toBe(4);

    // Advance 1s -> 1 global token refills; clientC still has all 3 per-IP tokens intact (remaining = 2).
    clock.advance(1_000);
    const clientCAfter = await fetch(`${proxyUrl}/test`, {
      headers: { 'X-Forwarded-For': '203.0.113.30' },
    });
    expect(clientCAfter.status).toBe(200);
    expect(clientCAfter.headers.get('x-ratelimit-limit')).toBe('3');
    expect(clientCAfter.headers.get('x-ratelimit-remaining')).toBe('2');
    expect(upstream.getHits()).toBe(5);
  });

  it('keeps /__nexuslb/health liveness endpoint returning 200 even when client and global limits are exhausted', async () => {
    const upstream = await startUpstreamCounter();
    const clock = createFakeClock(1_700_000_000_000);
    const { proxyUrl, rateLimiter } = await setupRateLimitedProxy({
      upstreamUrl: upstream.url,
      clock,
      rateLimitConfig: {
        enabled: true,
        requestsPerSecond: 1,
        burstCapacity: 1,
        globalRequestsPerSecond: 1,
        globalBurstCapacity: 1,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
    });

    // Exhaust both per-IP and global capacity with 1 proxied request.
    expect((await fetch(`${proxyUrl}/api/work`)).status).toBe(200);
    expect((await fetch(`${proxyUrl}/api/work`)).status).toBe(429);

    // Liveness endpoint bypasses rate limiter and keeps returning 200.
    for (let i = 0; i < 3; i += 1) {
      const healthRes = await fetch(`${proxyUrl}/__nexuslb/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({ status: 'ok', service: 'nexuslb' });
    }

    expect(rateLimiter.getStats()).toMatchObject({
      totalAllowed: 1,
      totalRejectedGlobal: 1,
    });
    expect(upstream.getHits()).toBe(1);
  });
});
