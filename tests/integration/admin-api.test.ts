import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminServer } from '../../src/admin/admin-server.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { CircuitBreakerRegistry } from '../../src/resilience/circuit-breaker.js';
import { TokenBucketRateLimiter } from '../../src/resilience/rate-limiter.js';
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

describe('AdminServer integration', () => {
  it('enforces fail-closed auth and 401/403/404/405/409/413 semantics', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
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

    const loadBalancer = new LoadBalancer({
      registry,
      config: DEFAULT_CONFIG.loadBalancer,
      trustedProxies,
    });

    // 1. Fail-closed when token is missing
    const unconfiguredAdmin = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0, authTokenEnv: 'MISSING_ADMIN_TOKEN_TEST' },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      env: {},
    });
    await unconfiguredAdmin.start();
    cleanups.push(() => unconfiguredAdmin.stop());

    const unconfiguredRes = await fetch(
      `http://127.0.0.1:${String(unconfiguredAdmin.getPort())}/admin/health`,
      { headers: { Authorization: 'Bearer anything' } },
    );
    expect(unconfiguredRes.status).toBe(503);
    expect(await unconfiguredRes.json()).toMatchObject({
      error: { code: 'ADMIN_AUTH_UNCONFIGURED' },
    });

    // 1b. Fail-closed when token is empty/whitespace
    const whitespaceAdmin = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0 },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      authToken: '   ',
    });
    await whitespaceAdmin.start();
    cleanups.push(() => whitespaceAdmin.stop());

    const whitespaceRes = await fetch(
      `http://127.0.0.1:${String(whitespaceAdmin.getPort())}/admin/health`,
      { headers: { Authorization: 'Bearer anything' } },
    );
    expect(whitespaceRes.status).toBe(503);
    expect(await whitespaceRes.json()).toMatchObject({
      error: { code: 'ADMIN_AUTH_UNCONFIGURED' },
    });

    // 2. Configured AdminServer with host allowlist check
    const token = 'test-admin-secret';
    const admin = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0 },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      authToken: token,
      isBackendHostAllowed: (host) => host === '127.0.0.1' || host === 'localhost',
    });
    await admin.start();
    cleanups.push(() => admin.stop());

    const baseUrl = `http://127.0.0.1:${String(admin.getPort())}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const noAuthRes = await fetch(`${baseUrl}/admin/health`);
    expect(noAuthRes.status).toBe(401);
    expect(noAuthRes.headers.get('www-authenticate')).toBe('Bearer');

    const wrongSchemeRes = await fetch(`${baseUrl}/admin/health`, {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(wrongSchemeRes.status).toBe(401);

    const badTokenRes = await fetch(`${baseUrl}/admin/health`, {
      headers: { Authorization: 'Bearer wrong' },
    });
    expect(badTokenRes.status).toBe(401);

    const methodNotAllowedRes = await fetch(`${baseUrl}/admin/health`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    expect(methodNotAllowedRes.status).toBe(405);
    expect(methodNotAllowedRes.headers.get('allow')).toBe('GET');

    expect(
      (await fetch(`${baseUrl}/admin/backends`, { method: 'DELETE', headers: authHeaders })).status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/admin/backends/b1`, { method: 'GET', headers: authHeaders })).status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/admin/stats`, { method: 'POST', headers: authHeaders, body: '{}' }))
        .status,
    ).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/admin/algorithms`, {
          method: 'PATCH',
          headers: authHeaders,
          body: '{}',
        })
      ).status,
    ).toBe(405);
    expect(
      (await fetch(`${baseUrl}/admin/config`, { method: 'GET', headers: authHeaders })).status,
    ).toBe(405);
    expect(
      (
        await fetch(`${baseUrl}/admin/circuit-breakers`, {
          method: 'POST',
          headers: authHeaders,
          body: '{}',
        })
      ).status,
    ).toBe(405);

    const notFoundRes = await fetch(`${baseUrl}/admin/unknown`, {
      headers: authHeaders,
    });
    expect(notFoundRes.status).toBe(404);

    const patchNotFoundRes = await fetch(`${baseUrl}/admin/backends/does-not-exist`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ weight: 2 }),
    });
    expect(patchNotFoundRes.status).toBe(404);

    const deleteNotFoundRes = await fetch(`${baseUrl}/admin/backends/does-not-exist`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(deleteNotFoundRes.status).toBe(404);

    const malformedJsonRes = await fetch(`${baseUrl}/admin/backends`, {
      method: 'POST',
      headers: authHeaders,
      body: '{not-valid-json',
    });
    expect(malformedJsonRes.status).toBe(400);
    expect(await malformedJsonRes.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });

    const strictUnknownPostRes = await fetch(`${baseUrl}/admin/backends`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'b2',
        url: 'http://127.0.0.1:3099',
        weight: 1,
        unexpectedKey: true,
      }),
    });
    expect(strictUnknownPostRes.status).toBe(400);

    const strictEmptyPatchRes = await fetch(`${baseUrl}/admin/backends/b1`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(strictEmptyPatchRes.status).toBe(400);

    const strictUnknownConfigRes = await fetch(`${baseUrl}/admin/config`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ algorithm: 'round-robin', extraField: 'nope' }),
    });
    expect(strictUnknownConfigRes.status).toBe(400);

    const forbiddenHostRes = await fetch(`${baseUrl}/admin/backends`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'ssrf', url: 'http://169.254.169.254/latest', weight: 1 }),
    });
    expect(forbiddenHostRes.status).toBe(403);

    const duplicateIdRes = await fetch(`${baseUrl}/admin/backends`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'b1', url: 'http://127.0.0.1:3099', weight: 1 }),
    });
    expect(duplicateIdRes.status).toBe(409);

    const oversizedRes = await fetch(`${baseUrl}/admin/backends`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'big', url: `http://127.0.0.1:3099/${'a'.repeat(70_000)}` }),
    });
    expect(oversizedRes.status).toBe(413);
    expect(await oversizedRes.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('supports full CRUD, runtime algorithm switching, stats, and zero-drop graceful drain under in-flight load', async () => {
    const logger = createLogger({ level: 'silent' });
    const slowControl: {
      releases: Array<() => void>;
      onArrival: (() => void) | null;
    } = {
      releases: [],
      onArrival: null,
    };

    const b1 = await startUpstreamServer((req, res) => {
      if (req.url === '/slow') {
        slowControl.releases.push(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ servedBy: 'b1-slow' }));
        });
        slowControl.onArrival?.();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ servedBy: 'b1' }));
    });

    const b2 = await startUpstreamServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ servedBy: 'b2' }));
    });

    const registry = new BackendRegistry([{ id: 'b1', url: b1.url, weight: 2 }]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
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

    const loadBalancer = new LoadBalancer({
      registry,
      config: { ...DEFAULT_CONFIG.loadBalancer, algorithm: 'round-robin' },
      trustedProxies,
      isBackendAvailable: (backend) => circuitBreakers.isAvailable(backend.id),
    });

    const proxyEngine = new ProxyEngine({
      logger,
      routing: DEFAULT_CONFIG.routing,
      trustedProxies,
      connectionPool: DEFAULT_CONFIG.connectionPool,
    });

    let proxyServerRef: ProxyServer | null = null;
    const proxyServer = new ProxyServer({
      config: { ...DEFAULT_CONFIG.server, port: 0 },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        circuitBreakers,
        rateLimiter,
        trustedProxies,
        isDraining: () => proxyServerRef?.isDraining() ?? false,
      }),
    });
    proxyServerRef = proxyServer;
    await proxyServer.start();
    cleanups.push(() => proxyServer.stop());

    const token = 'integration-secret';
    const adminServer = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0, drainTimeoutMs: 5_000 },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      authToken: token,
      isShuttingDown: () => false,
    });
    await adminServer.start();
    cleanups.push(() => adminServer.stop());

    const proxyUrl = `http://127.0.0.1:${String(proxyServer.getAddress()?.port ?? 0)}`;
    const adminUrl = `http://127.0.0.1:${String(adminServer.getPort())}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Inspect initial backends list via GET /admin/backends
    const initialListRes = await fetch(`${adminUrl}/admin/backends`, { headers: authHeaders });
    expect(initialListRes.status).toBe(200);
    expect(await initialListRes.json()).toMatchObject({
      algorithm: 'round-robin',
      backends: [
        {
          id: 'b1',
          url: b1.url,
          weight: 2,
          healthStatus: 'HEALTHY',
          adminState: 'ACTIVE',
          circuitState: 'CLOSED',
          poolStats: { activeSockets: 0, freeSockets: 0, pendingRequests: 0 },
        },
      ],
    });

    // Start 3 concurrent in-flight slow requests on b1
    const allThreeSlowArrived = new Promise<void>((resolve) => {
      slowControl.onArrival = () => {
        if (slowControl.releases.length >= 3) {
          resolve();
        }
      };
    });
    const inFlightPromises = [
      fetch(`${proxyUrl}/slow`),
      fetch(`${proxyUrl}/slow`),
      fetch(`${proxyUrl}/slow`),
    ];
    await allThreeSlowArrived;

    // Add b2 dynamically while slow requests are in-flight
    const addRes = await fetch(`${adminUrl}/admin/backends`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'b2', url: b2.url, weight: 3 }),
    });
    expect(addRes.status).toBe(201);

    // Start draining & deleting b1; duplicate DELETE must return 409 while draining
    const deletePromise = fetch(`${adminUrl}/admin/backends/b1`, {
      method: 'DELETE',
      headers: authHeaders,
    });

    // Wait until b1 is marked DRAINING, then duplicate DELETE must return 409 while draining
    await vi.waitFor(() => {
      expect(registry.getOrThrow('b1').getAdminState()).toBe('DRAINING');
    });
    const dupDeleteRes = await fetch(`${adminUrl}/admin/backends/b1`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(dupDeleteRes.status).toBe(409);

    // Concurrent traffic routes exclusively to b2 while b1 is draining
    const duringDrainResults = await Promise.all([
      fetch(`${proxyUrl}/fast`),
      fetch(`${proxyUrl}/fast`),
      fetch(`${proxyUrl}/fast`),
    ]);
    for (const res of duringDrainResults) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ servedBy: 'b2' });
    }

    // Complete all 3 in-flight slow requests on b1 -> zero dropped requests, drain finishes cleanly
    for (const release of slowControl.releases.splice(0)) {
      release();
    }
    const slowResponses = await Promise.all(inFlightPromises);
    for (const slowRes of slowResponses) {
      expect(slowRes.status).toBe(200);
      expect(await slowRes.json()).toEqual({ servedBy: 'b1-slow' });
    }

    const deleteRes = await deletePromise;
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toMatchObject({
      deleted: true,
      drained: true,
      remainingActiveRequests: 0,
      backend: { id: 'b1' },
    });

    // PATCH backend weight & adminState (toggle DISABLED -> ACTIVE)
    const disableBackendRes = await fetch(`${adminUrl}/admin/backends/b2`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ adminState: 'DISABLED' }),
    });
    expect(disableBackendRes.status).toBe(200);
    expect(await disableBackendRes.json()).toMatchObject({
      backend: { id: 'b2', adminState: 'DISABLED' },
    });

    const patchBackendRes = await fetch(`${adminUrl}/admin/backends/b2`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ weight: 5, adminState: 'ACTIVE' }),
    });
    expect(patchBackendRes.status).toBe(200);
    expect(await patchBackendRes.json()).toMatchObject({
      backend: { id: 'b2', weight: 5, adminState: 'ACTIVE' },
    });

    // Switch load balancing algorithm via PATCH /admin/config (top-level and nested form)
    const patchConfigRes = await fetch(`${adminUrl}/admin/config`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ algorithm: 'least-connections' }),
    });
    expect(patchConfigRes.status).toBe(200);
    expect(await patchConfigRes.json()).toEqual({
      updated: true,
      loadBalancer: { algorithm: 'least-connections' },
    });

    const patchNestedConfigRes = await fetch(`${adminUrl}/admin/config`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ loadBalancer: { algorithm: 'weighted-round-robin' } }),
    });
    expect(patchNestedConfigRes.status).toBe(200);
    expect(await patchNestedConfigRes.json()).toEqual({
      updated: true,
      loadBalancer: { algorithm: 'weighted-round-robin' },
    });

    const algRes = await fetch(`${adminUrl}/admin/algorithms`, { headers: authHeaders });
    expect(algRes.status).toBe(200);
    expect(await algRes.json()).toEqual({
      active: 'weighted-round-robin',
      supported: ['round-robin', 'weighted-round-robin', 'least-connections', 'consistent-hashing'],
    });

    const listAfterRes = await fetch(`${adminUrl}/admin/backends`, { headers: authHeaders });
    expect(listAfterRes.status).toBe(200);
    expect(await listAfterRes.json()).toMatchObject({
      algorithm: 'weighted-round-robin',
      backends: [{ id: 'b2', weight: 5, adminState: 'ACTIVE', circuitState: 'CLOSED' }],
    });

    const statsRes = await fetch(`${adminUrl}/admin/stats`, { headers: authHeaders });
    expect(statsRes.status).toBe(200);
    expect(await statsRes.json()).toMatchObject({
      registry: { total: 1 },
      rateLimiter: { enabled: true },
      process: {
        pid: process.pid,
        nodeVersion: process.version,
      },
    });

    const cbRes = await fetch(`${adminUrl}/admin/circuit-breakers`, { headers: authHeaders });
    expect(cbRes.status).toBe(200);
    expect(await cbRes.json()).toMatchObject({
      enabled: true,
      circuitBreakers: [{ backendId: 'b2', state: 'CLOSED' }],
    });

    const healthRes = await fetch(`${adminUrl}/admin/health`, { headers: authHeaders });
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      status: 'ok',
      shuttingDown: false,
      backends: { total: 1, eligible: 1 },
    });
  });

  it('aborts active DELETE drain polls immediately when AdminServer.stop() is called', async () => {
    const logger = createLogger({ level: 'silent' });
    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }]);
    const b1 = registry.getOrThrow('b1');
    b1.incrementActiveRequests();
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const trustedProxies = createTrustedProxySet(['127.0.0.1']);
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

    const loadBalancer = new LoadBalancer({
      registry,
      config: DEFAULT_CONFIG.loadBalancer,
      trustedProxies,
    });

    const adminServer = new AdminServer({
      config: { ...DEFAULT_CONFIG.admin, port: 0, drainTimeoutMs: 30_000 },
      registry,
      loadBalancer,
      circuitBreakers,
      rateLimiter,
      logger,
      authToken: 'stop-secret',
    });
    await adminServer.start();

    const deletePromise = fetch(
      `http://127.0.0.1:${String(adminServer.getPort())}/admin/backends/b1`,
      {
        method: 'DELETE',
        headers: { Authorization: 'Bearer stop-secret' },
      },
    );

    await vi.waitFor(() => {
      expect(b1.getAdminState()).toBe('DRAINING');
    });
    const startStopMs = Date.now();
    await adminServer.stop();
    const stopElapsedMs = Date.now() - startStopMs;

    expect(stopElapsedMs).toBeLessThan(1_000);
    const res = await deletePromise;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      deleted: true,
      drained: false,
      remainingActiveRequests: 1,
    });
  });
});
