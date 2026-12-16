import fs from 'node:fs';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AdminServer } from '../../src/admin/admin-server.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { loadConfig } from '../../src/config/config-loader.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { CircuitBreakerRegistry } from '../../src/resilience/circuit-breaker.js';
import { TokenBucketRateLimiter } from '../../src/resilience/rate-limiter.js';
import { RetryPolicy } from '../../src/resilience/retry-policy.js';
import {
  createBackendHostAllowlist,
  isBackendHostAllowed,
} from '../../src/security/host-allowlist.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import { ConfigError } from '../../src/utils/errors.js';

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

function sendChunkedPost(
  port: number,
  reqPath: string,
  chunks: readonly string[],
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'Transfer-Encoding': 'chunked',
          'Content-Type': 'text/plain',
        },
      },
      (res) => {
        const resChunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          resChunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(resChunks).toString('utf8'),
          });
        });
      },
    );

    req.on('error', reject);
    for (const chunk of chunks) {
      req.write(chunk);
    }
    req.end();
  });
}

describe('Security hardening integration', () => {
  it('enforces streaming chunked 413 on proxy path without tripping backend or circuit breaker', async () => {
    const logger = createLogger({ level: 'silent' });
    let receivedChunks = 0;

    const upstream = await startUpstreamServer((req, res) => {
      req.on('data', () => {
        receivedChunks += 1;
      });
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
    });

    const registry = new BackendRegistry([{ id: 'b1', url: upstream.url, weight: 1 }]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    let clockNow = 1_000;
    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: {
        enabled: true,
        failureThreshold: 1,
        recoveryTimeoutMs: 5_000,
        halfOpenMaxProbes: 1,
        failureStatusCodes: [502, 503, 504],
      },
      clock: { now: () => clockNow },
      logger,
    });
    cleanups.push(() => {
      circuitBreakers.dispose();
      return Promise.resolve();
    });

    // Move b1 to HALF_OPEN to verify 413 releases the HALF_OPEN probe slot instead of tripping OPEN
    circuitBreakers.recordFailure('b1');
    clockNow += 5_000;
    expect(circuitBreakers.isAvailable('b1')).toBe(true);
    expect(circuitBreakers.get('b1')?.getState()).toBe('HALF_OPEN');

    const retryPolicy = new RetryPolicy({
      config: {
        ...DEFAULT_CONFIG.retry,
        retryableMethods: ['GET', 'POST'],
      },
    });
    const trustedProxies = createTrustedProxySet(['::1']);
    const loadBalancer = new LoadBalancer({
      registry,
      config: DEFAULT_CONFIG.loadBalancer,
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
        maxBodyBytes: 64,
      },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        circuitBreakers,
        retryPolicy,
        trustedProxies,
        isDraining: () => serverRef?.isDraining() ?? false,
        maxBodyBytes: 64,
      }),
    });
    serverRef = proxyServer;
    await proxyServer.start();
    cleanups.push(() => proxyServer.stop());

    const port = proxyServer.getAddress()?.port ?? 0;
    const res = await sendChunkedPost(port, '/upload', ['a'.repeat(40), 'b'.repeat(40)]);

    expect(res.statusCode).toBe(413);
    expect(res.headers.connection).toBe('close');
    expect(JSON.parse(res.body)).toMatchObject({
      error: {
        code: 'PAYLOAD_TOO_LARGE',
      },
    });
    expect(res.body).not.toContain(upstream.url);
    expect(res.body).not.toContain('stack');

    // Circuit breaker must NOT trip OPEN and must have released its HALF_OPEN probe slot
    const cbSnapshot = circuitBreakers.get('b1')?.getSnapshot();
    expect(cbSnapshot?.state).toBe('HALF_OPEN');
    expect(cbSnapshot?.halfOpenInFlight).toBe(0);
    expect(registry.getOrThrow('b1').getSnapshot().failureCount).toBe(0);
    expect(receivedChunks).toBeLessThanOrEqual(1);

    // Subsequent valid request acquires the released HALF_OPEN slot, succeeds, and closes circuit
    const okRes = await fetch(`http://127.0.0.1:${String(port)}/ok`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('ok');
    expect(circuitBreakers.get('b1')?.getState()).toBe('CLOSED');
  });

  it('overwrites spoofed X-Forwarded-For from untrusted peers at both backend and rate limiter', async () => {
    const logger = createLogger({ level: 'silent' });
    const seenXff: string[] = [];

    const upstream = await startUpstreamServer((req, res) => {
      const xff = req.headers['x-forwarded-for'];
      seenXff.push(typeof xff === 'string' ? xff : '');
      res.writeHead(200);
      res.end('ok');
    });

    const registry = new BackendRegistry([{ id: 'b1', url: upstream.url, weight: 1 }]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    // 127.0.0.1 is NOT trusted here
    const trustedProxies = createTrustedProxySet(['10.0.0.1']);
    const rateLimiter = new TokenBucketRateLimiter({
      config: {
        ...DEFAULT_CONFIG.rateLimit,
        requestsPerSecond: 0.001,
        burstCapacity: 1,
      },
      clock: { now: () => 1_700_000_000_000 },
    });
    cleanups.push(() => {
      rateLimiter.stop();
      return Promise.resolve();
    });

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

    const proxyServer = new ProxyServer({
      config: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port: 0 },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        rateLimiter,
        trustedProxies,
      }),
    });
    await proxyServer.start();
    cleanups.push(() => proxyServer.stop());

    const proxyUrl = `http://127.0.0.1:${String(proxyServer.getAddress()?.port ?? 0)}`;

    const r1 = await fetch(`${proxyUrl}/echo`, {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });
    expect(r1.status).toBe(200);
    expect(seenXff).toEqual(['127.0.0.1']);

    // Second request with a different forged XFF still hits the same 127.0.0.1 bucket -> 429
    const r2 = await fetch(`${proxyUrl}/echo`, {
      headers: { 'X-Forwarded-For': '198.51.100.20' },
    });
    expect(r2.status).toBe(429);
  });

  it('rejects disallowed SSRF backend hosts in loadConfig and POST /admin/backends', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexuslb-ssrf-'));
    cleanups.push(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    });

    const badYamlPath = path.join(dir, 'ssrf.yaml');
    fs.writeFileSync(
      badYamlPath,
      `
backends:
  - id: meta
    url: http://169.254.169.254/latest/meta-data
`,
      'utf8',
    );
    expect(() => loadConfig({ filePath: badYamlPath, env: {} })).toThrow(ConfigError);

    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry();
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });
    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: DEFAULT_CONFIG.circuitBreaker,
      logger,
    });
    cleanups.push(() => {
      circuitBreakers.dispose();
      return Promise.resolve();
    });
    const rateLimiter = new TokenBucketRateLimiter({ config: DEFAULT_CONFIG.rateLimit });
    cleanups.push(() => {
      rateLimiter.stop();
      return Promise.resolve();
    });
    const trustedProxies = createTrustedProxySet(['127.0.0.1']);
    const loadBalancer = new LoadBalancer({
      registry,
      config: DEFAULT_CONFIG.loadBalancer,
      trustedProxies,
    });
    const allowlist = createBackendHostAllowlist(DEFAULT_CONFIG.security.allowedBackendHosts);

    const adminServer = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0 },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      authToken: 'sec-token',
      isBackendHostAllowed: (host) => isBackendHostAllowed(host, allowlist),
    });
    await adminServer.start();
    cleanups.push(() => adminServer.stop());

    const res = await fetch(`http://127.0.0.1:${String(adminServer.getPort())}/admin/backends`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sec-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 'evil', url: 'http://evil.example:80' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('never leaks stack traces, internal backend addresses, or filesystem paths across 400/401/403/413/429/502/503/504 responses and redacts logger secrets', async () => {
    const logChunks: string[] = [];
    const destination = {
      write(chunk: string): void {
        logChunks.push(chunk);
      },
    };
    const logger = createLogger({ level: 'info' }, destination);
    logger.info(
      {
        authorization: 'Bearer secret-auth',
        token: 'secret-token',
        adminToken: 'secret-admin-token',
        password: 'secret-password',
        secret: 'top-secret',
        headers: {
          'proxy-authorization': 'Basic secret-proxy',
          'x-api-key': 'secret-api-key',
        },
      },
      'Security audit log test',
    );
    const combinedLogs = logChunks.join('');
    expect(combinedLogs).not.toContain('secret-auth');
    expect(combinedLogs).not.toContain('secret-token');
    expect(combinedLogs).not.toContain('secret-admin-token');
    expect(combinedLogs).not.toContain('secret-password');
    expect(combinedLogs).not.toContain('top-secret');
    expect(combinedLogs).not.toContain('secret-proxy');
    expect(combinedLogs).not.toContain('secret-api-key');

    const assertSanitizedError = (
      bodyText: string,
      expectedStatus: number,
      backendPort?: number,
    ) => {
      const parsed = JSON.parse(bodyText) as {
        error?: { code?: unknown; message?: unknown; requestId?: unknown };
      };
      expect(typeof parsed.error?.code).toBe('string');
      expect(typeof parsed.error?.message).toBe('string');
      expect(typeof parsed.error?.requestId).toBe('string');
      expect(Object.keys(parsed)).toEqual(['error']);
      expect(bodyText).not.toContain('Error:');
      expect(bodyText).not.toContain('src/');
      expect(bodyText).not.toContain('src\\');
      expect(bodyText).not.toContain('C:\\');
      if (backendPort !== undefined) {
        expect(bodyText).not.toContain(`127.0.0.1:${String(backendPort)}`);
        expect(bodyText).not.toContain(String(backendPort));
      }
      expect(expectedStatus).toBeGreaterThanOrEqual(400);
    };

    // Offline upstream (ECONNREFUSED -> 502) and slow upstream (responseTimeoutMs -> 504)
    const offline = await startUpstreamServer((_req, res) => {
      res.end('ok');
    });
    const offlinePort = Number(new URL(offline.url).port);
    await offline.stop();

    const slow = await startUpstreamServer((req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('late');
        }
      }, 300);
      timer.unref();
      req.once('close', () => {
        clearTimeout(timer);
      });
    });
    const slowPort = Number(new URL(slow.url).port);

    const registry = new BackendRegistry([{ id: 'b-offline', url: offline.url, weight: 1 }], {
      poolConfig: {
        ...DEFAULT_CONFIG.connectionPool,
        responseTimeoutMs: 60,
      },
    });
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const trustedProxies = createTrustedProxySet(['127.0.0.1']);
    const rateLimiter = new TokenBucketRateLimiter({
      config: {
        ...DEFAULT_CONFIG.rateLimit,
        requestsPerSecond: 0.001,
        burstCapacity: 3,
      },
      clock: { now: () => 1_700_000_000_000 },
    });
    cleanups.push(() => {
      rateLimiter.stop();
      return Promise.resolve();
    });

    const loadBalancer = new LoadBalancer({
      registry,
      config: DEFAULT_CONFIG.loadBalancer,
      trustedProxies,
    });
    const proxyEngine = new ProxyEngine({
      logger,
      routing: DEFAULT_CONFIG.routing,
      trustedProxies,
      connectionPool: {
        ...DEFAULT_CONFIG.connectionPool,
        responseTimeoutMs: 60,
      },
    });

    const proxyServer = new ProxyServer({
      config: {
        ...DEFAULT_CONFIG.server,
        host: '127.0.0.1',
        port: 0,
        maxBodyBytes: 32,
      },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        rateLimiter,
        trustedProxies,
        maxBodyBytes: 32,
      }),
    });
    await proxyServer.start();
    cleanups.push(() => proxyServer.stop());
    const proxyPort = proxyServer.getAddress()?.port ?? 0;
    const proxyUrl = `http://127.0.0.1:${String(proxyPort)}`;

    // 400 (absolute-form open proxy URI rejected)
    const raw400 = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          path: 'http://example.com/steal',
          method: 'GET',
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(raw400.statusCode).toBe(400);
    assertSanitizedError(raw400.body, 400, offlinePort);

    // 413 (declared oversized body)
    const res413 = await fetch(`${proxyUrl}/big`, {
      method: 'POST',
      body: 'x'.repeat(100),
    });
    expect(res413.status).toBe(413);
    assertSanitizedError(await res413.text(), 413, offlinePort);

    // 502 (offline backend)
    const res502 = await fetch(`${proxyUrl}/offline`);
    expect(res502.status).toBe(502);
    assertSanitizedError(await res502.text(), 502, offlinePort);

    // 504 (slow backend timeout)
    registry.remove('b-offline');
    registry.register({ id: 'b-slow', url: slow.url, weight: 1 });
    const res504 = await fetch(`${proxyUrl}/slow`);
    expect(res504.status).toBe(504);
    assertSanitizedError(await res504.text(), 504, slowPort);

    // 503 (no healthy backends)
    registry.updateAdminState('b-slow', 'DISABLED');
    const res503 = await fetch(`${proxyUrl}/none`);
    expect(res503.status).toBe(503);
    assertSanitizedError(await res503.text(), 503, slowPort);

    // 429 (rate limit burst 3 exhausted)
    const res429 = await fetch(`${proxyUrl}/limited`);
    expect(res429.status).toBe(429);
    assertSanitizedError(await res429.text(), 429, slowPort);

    // 401 & 403 on AdminServer
    const circuitBreakers = new CircuitBreakerRegistry({
      registry,
      config: DEFAULT_CONFIG.circuitBreaker,
      logger,
    });
    cleanups.push(() => {
      circuitBreakers.dispose();
      return Promise.resolve();
    });
    const allowlist = createBackendHostAllowlist(DEFAULT_CONFIG.security.allowedBackendHosts);
    const adminServer = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0 },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      authToken: 'audit-secret',
      isBackendHostAllowed: (host) => isBackendHostAllowed(host, allowlist),
    });
    await adminServer.start();
    cleanups.push(() => adminServer.stop());
    const adminUrl = `http://127.0.0.1:${String(adminServer.getPort())}`;

    const res401 = await fetch(`${adminUrl}/admin/health`);
    expect(res401.status).toBe(401);
    assertSanitizedError(await res401.text(), 401);

    const res403 = await fetch(`${adminUrl}/admin/backends`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer audit-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 'ssrf', url: 'http://169.254.169.254/latest' }),
    });
    expect(res403.status).toBe(403);
    assertSanitizedError(await res403.text(), 403);
  });
});
