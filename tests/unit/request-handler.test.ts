import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';

import type { Backend } from '../../src/backend/backend.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { createLogger } from '../../src/logging/logger.js';
import { MetricsCollector } from '../../src/metrics/metrics-collector.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import type { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { CircuitBreakerRegistry } from '../../src/resilience/circuit-breaker.js';
import { TokenBucketRateLimiter } from '../../src/resilience/rate-limiter.js';
import { RetryPolicy } from '../../src/resilience/retry-policy.js';
import {
  createProxyRequestHandler,
  parseContentLengthHeader,
  parseRequestTarget,
  sanitizeHeadersForEcho,
} from '../../src/server/request-handler.js';
import { BadGatewayError, BadRequestError } from '../../src/utils/errors.js';

describe('parseRequestTarget', () => {
  it('parses paths and single/multi-value query parameters', () => {
    expect(parseRequestTarget('/users/42?role=admin&tag=a&tag=b')).toEqual({
      pathname: '/users/42',
      query: {
        role: 'admin',
        tag: ['a', 'b'],
      },
    });
  });

  it('supports asterisk target for OPTIONS * and keeps double-slash paths local', () => {
    expect(parseRequestTarget('*')).toEqual({ pathname: '*', query: {} });
    expect(parseRequestTarget('//evil.com/path?x=1')).toEqual({
      pathname: '//evil.com/path',
      query: { x: '1' },
    });
  });

  it('rejects empty, control-character, and absolute-form URIs', () => {
    expect(() => parseRequestTarget(undefined)).toThrow(BadRequestError);
    expect(() => parseRequestTarget('')).toThrow(BadRequestError);
    expect(() => parseRequestTarget('/bad\npath')).toThrow(BadRequestError);
    expect(() => parseRequestTarget('http://example.com/secret')).toThrow(BadRequestError);
  });
});

describe('parseContentLengthHeader', () => {
  it('parses valid integer Content-Length headers', () => {
    expect(parseContentLengthHeader(undefined)).toBeNull();
    expect(parseContentLengthHeader('0')).toBe(0);
    expect(parseContentLengthHeader(' 256 ')).toBe(256);
  });

  it('rejects duplicate or non-integer Content-Length headers', () => {
    expect(() => parseContentLengthHeader(['10', '20'])).toThrow(BadRequestError);
    expect(() => parseContentLengthHeader('-5')).toThrow(BadRequestError);
    expect(() => parseContentLengthHeader('12.5')).toThrow(BadRequestError);
    expect(() => parseContentLengthHeader('abc')).toThrow(BadRequestError);
  });
});

describe('sanitizeHeadersForEcho', () => {
  it('redacts sensitive headers while preserving normal headers', () => {
    const result = sanitizeHeadersForEcho({
      host: 'localhost:8080',
      authorization: 'Bearer secret',
      cookie: 'sid=123',
      'x-api-key': 'k-123',
      'x-custom': 'ok',
    });

    expect(result).toEqual({
      host: 'localhost:8080',
      authorization: '[REDACTED]',
      cookie: '[REDACTED]',
      'x-api-key': '[REDACTED]',
      'x-custom': 'ok',
    });
  });
});

describe('createProxyRequestHandler with circuitBreakers', () => {
  it('excludes backends whose HALF_OPEN probe slot is stolen before tryAcquire and records outcomes', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([
      { id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 },
      { id: 'b2', url: 'http://127.0.0.1:3002', weight: 1 },
    ]);

    let nowMs = 1_000;
    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: {
        enabled: true,
        failureThreshold: 1,
        recoveryTimeoutMs: 5_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      clock: { now: () => nowMs },
      logger,
    });

    // Trip b1 OPEN, advance past cooldown to HALF_OPEN, and occupy its single probe slot
    circuitBreakers.recordFailure('b1');
    nowMs += 5_000;
    const stolen = circuitBreakers.tryAcquire('b1');
    expect(stolen.acquired).toBe(true);

    const b1 = registry.getOrThrow('b1');
    const b2 = registry.getOrThrow('b2');

    // Simulate a race where selectBackend picks b1 first (before excludeIds) then b2 once b1 is excluded
    const selectBackend = vi.fn(
      (_req: IncomingMessage, excludeIds?: ReadonlySet<string>): Backend | undefined => {
        if (excludeIds?.has('b1')) {
          return b2;
        }
        return b1;
      },
    );

    const proxyMock = vi.fn().mockResolvedValue({
      backendId: 'b2',
      statusCode: 503,
      durationMs: 5,
      outcome: 'completed',
    });
    const proxyEngine = {
      proxy: proxyMock,
    } as unknown as ProxyEngine;

    const handler = createProxyRequestHandler({
      logger,
      proxyEngine,
      selectBackend,
      circuitBreakers,
    });

    const req = {
      method: 'GET',
      url: '/orders',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      headers: { host: 'localhost:8080' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;

    const res = {
      setHeader: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      writableEnded: false,
      destroyed: false,
    } as unknown as ServerResponse;

    handler(req, res);
    await vi.waitFor(() => {
      expect(proxyMock).toHaveBeenCalledTimes(1);
    });

    // Re-selected b2 after b1 had no available probe slot, and 503 tripped b2 OPEN
    expect(selectBackend).toHaveBeenCalledTimes(2);
    expect(circuitBreakers.isAvailable('b2')).toBe(false);

    circuitBreakers.dispose();
  });
});

describe('createProxyRequestHandler with rateLimiter', () => {
  it('exempts /__nexuslb/health, blocks spoofed X-Forwarded-For from untrusted peers, and returns 429 headers', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }]);
    const b1 = registry.getOrThrow('b1');
    const rateLimiter = new TokenBucketRateLimiter({
      config: {
        enabled: true,
        requestsPerSecond: 1,
        burstCapacity: 1,
        globalRequestsPerSecond: 100,
        globalBurstCapacity: 100,
        maxTrackedClients: 100,
        clientTtlMs: 60_000,
      },
      clock: { now: () => 1_700_000_000_000 },
    });

    const proxyMock = vi.fn().mockResolvedValue({
      backendId: 'b1',
      statusCode: 200,
      durationMs: 2,
      outcome: 'completed',
    });
    const proxyEngine = { proxy: proxyMock } as unknown as ProxyEngine;

    const handler = createProxyRequestHandler({
      logger,
      proxyEngine,
      selectBackend: () => b1,
      rateLimiter,
      trustedProxies: createTrustedProxySet(['127.0.0.1']),
    });

    const makeReq = (remoteAddress: string, url: string, xff?: string): IncomingMessage =>
      ({
        method: 'GET',
        url,
        httpVersionMajor: 1,
        httpVersionMinor: 1,
        headers: {
          host: 'localhost:8080',
          ...(xff !== undefined ? { 'x-forwarded-for': xff } : {}),
        },
        socket: { remoteAddress },
      }) as unknown as IncomingMessage;

    const makeRes = (): {
      res: ServerResponse;
      headers: Map<string, string>;
      statusCode: { value: number };
      body: { value: string };
    } => {
      const headers = new Map<string, string>();
      const statusCode = { value: 0 };
      const body = { value: '' };
      const res = {
        setHeader: vi.fn((k: string, v: string) => {
          headers.set(k.toLowerCase(), v);
        }),
        writeHead: vi.fn((code: number, extra?: Record<string, string>) => {
          statusCode.value = code;
          if (extra !== undefined) {
            for (const [k, v] of Object.entries(extra)) {
              headers.set(k.toLowerCase(), v);
            }
          }
        }),
        end: vi.fn((chunk?: string) => {
          if (typeof chunk === 'string') {
            body.value = chunk;
          }
        }),
        once: vi.fn(),
        off: vi.fn(),
        writableEnded: false,
        destroyed: false,
      } as unknown as ServerResponse;
      return { res, headers, statusCode, body };
    };

    // Untrusted peer 203.0.113.5 uses its single token (even with forged XFF)
    const r1 = makeRes();
    handler(makeReq('203.0.113.5', '/orders', '198.51.100.1'), r1.res);
    await vi.waitFor(() => {
      expect(proxyMock).toHaveBeenCalledTimes(1);
    });
    expect(r1.headers.get('x-ratelimit-limit')).toBe('1');
    expect(r1.headers.get('x-ratelimit-remaining')).toBe('0');

    // Second request from same untrusted peer with DIFFERENT forged XFF must still be 429
    const r2 = makeRes();
    handler(makeReq('203.0.113.5', '/orders', '198.51.100.99'), r2.res);
    await vi.waitFor(() => {
      expect(r2.statusCode.value).toBe(429);
    });
    expect(r2.headers.get('retry-after')).toBe('1');
    expect(r2.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(JSON.parse(r2.body.value)).toMatchObject({
      error: { code: 'RATE_LIMIT_EXCEEDED' },
    });
    expect(proxyMock).toHaveBeenCalledTimes(1);

    // Liveness endpoint is never throttled even if peer is already exhausted
    const rHealth = makeRes();
    handler(makeReq('203.0.113.5', '/__nexuslb/health'), rHealth.res);
    await vi.waitFor(() => {
      expect(rHealth.statusCode.value).toBe(200);
    });
  });
});

describe('createProxyRequestHandler with retryPolicy', () => {
  it('sends suppressed upstream error when no remaining distinct backends exist on retry', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }]);
    const b1 = registry.getOrThrow('b1');
    const retryPolicy = new RetryPolicy({
      config: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitter: false,
        retryableMethods: ['GET'],
        retryableStatusCodes: [502, 503, 504],
      },
    });

    const proxyMock = vi.fn().mockResolvedValue({
      backendId: 'b1',
      statusCode: 502,
      durationMs: 2,
      outcome: 'upstream_error',
      bodyBytesForwarded: 0,
      bodyStreamStarted: false,
      retryable: true,
      mappedError: new BadGatewayError('Upstream failed'),
    });
    const proxyEngine = { proxy: proxyMock } as unknown as ProxyEngine;

    const handler = createProxyRequestHandler({
      logger,
      proxyEngine,
      selectBackend: (_req, excludeIds) => (excludeIds?.has('b1') ? undefined : b1),
      retryPolicy,
    });

    let status = 0;
    let body = '';
    const req = {
      method: 'GET',
      url: '/orders',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      headers: { host: 'localhost:8080' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;

    const res = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      writeHead: vi.fn((code: number) => {
        status = code;
      }),
      end: vi.fn((chunk?: string) => {
        if (typeof chunk === 'string') {
          body = chunk;
        }
      }),
    } as unknown as ServerResponse;

    handler(req, res);
    await vi.waitFor(() => {
      expect(status).toBe(502);
    });

    expect(proxyMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'BAD_GATEWAY' } });
  });

  it('sends fallback error and records metrics if a retry_status is returned when bodyBytesForwarded > 0 blocks retry', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([
      { id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 },
      { id: 'b2', url: 'http://127.0.0.1:3002', weight: 1 },
    ]);
    const b1 = registry.getOrThrow('b1');
    const metricsCollector = new MetricsCollector({ registry, collectDefaultMetrics: false });
    const retryPolicy = new RetryPolicy({
      config: {
        enabled: true,
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        jitter: false,
        retryableMethods: ['POST'],
        retryableStatusCodes: [502, 503, 504],
      },
    });

    const proxyMock = vi.fn().mockResolvedValue({
      backendId: 'b1',
      statusCode: 503,
      durationMs: 2,
      outcome: 'retry_status',
      bodyBytesForwarded: 12,
      bodyStreamStarted: true,
      retryable: false,
    });
    const proxyEngine = { proxy: proxyMock } as unknown as ProxyEngine;

    const handler = createProxyRequestHandler({
      logger,
      proxyEngine,
      selectBackend: () => b1,
      retryPolicy,
      metricsCollector,
    });

    let status = 0;
    let body = '';
    const req = {
      method: 'POST',
      url: '/orders',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      headers: { host: 'localhost:8080' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage;

    const res = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      writeHead: vi.fn((code: number) => {
        status = code;
      }),
      end: vi.fn((chunk?: string) => {
        if (typeof chunk === 'string') {
          body = chunk;
        }
      }),
    } as unknown as ServerResponse;

    handler(req, res);
    await vi.waitFor(() => {
      expect(status).toBe(503);
    });

    expect(proxyMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'NO_HEALTHY_BACKENDS' } });

    const metricsText = await metricsCollector.renderMetrics();
    expect(metricsText).toContain(
      'nexuslb_http_requests_total{method="POST",status_code="503",backend_id="b1"} 1',
    );
    registry.destroyAllPools();
  });
});
