import { afterEach, describe, expect, it } from 'vitest';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../../backend-servers/create-sample-backend.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { extractCookieValue, LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import type { LoadBalancerConfig } from '../../src/types/config.types.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

async function setupCluster(lbConfig: LoadBalancerConfig): Promise<{
  proxyUrl: string;
  registry: BackendRegistry;
  loadBalancer: LoadBalancer;
  instances: SampleBackendInstance[];
}> {
  const logger = createLogger({ level: 'silent' });
  const registry = new BackendRegistry();
  const weights = [3, 2, 1];
  const instances: SampleBackendInstance[] = [];

  for (let i = 0; i < 3; i += 1) {
    const id = `backend-${String(i + 1)}`;
    const instance = createSampleBackend({ id, port: 0 });
    cleanups.push(() => instance.stop());
    const addr = await instance.start();
    instances.push(instance);
    registry.register({
      id,
      url: `http://127.0.0.1:${String(addr.port)}`,
      weight: weights[i] ?? 1,
    });
  }

  const trustedProxies = createTrustedProxySet(['127.0.0.1', '::1']);
  const loadBalancer = new LoadBalancer({ registry, config: lbConfig, trustedProxies });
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

  return {
    proxyUrl: `http://127.0.0.1:${String(addr.port)}`,
    registry,
    loadBalancer,
    instances,
  };
}

describe('LoadBalancer end-to-end integration', () => {
  it('extracts cookie values accurately', () => {
    expect(extractCookieValue('theme=dark; nexus_session=abc123; foo=bar', 'nexus_session')).toBe(
      'abc123',
    );
    expect(extractCookieValue('theme=dark', 'nexus_session')).toBeUndefined();
    expect(extractCookieValue(undefined, 'nexus_session')).toBeUndefined();
  });

  it('distributes live HTTP requests with smooth weighted round robin and round robin', async () => {
    const { proxyUrl, loadBalancer } = await setupCluster({
      algorithm: 'weighted-round-robin',
      consistentHash: DEFAULT_CONFIG.loadBalancer.consistentHash,
    });

    const wrrHits: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${proxyUrl}/echo`);
      expect(res.status).toBe(200);
      wrrHits.push(res.headers.get('x-backend-id') ?? '');
    }
    expect(wrrHits).toEqual([
      'backend-1',
      'backend-2',
      'backend-1',
      'backend-3',
      'backend-2',
      'backend-1',
    ]);

    loadBalancer.setAlgorithm('round-robin');
    const rrHits: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${proxyUrl}/echo`);
      rrHits.push(res.headers.get('x-backend-id') ?? '');
    }
    expect(rrHits).toEqual([
      'backend-1',
      'backend-2',
      'backend-3',
      'backend-1',
      'backend-2',
      'backend-3',
    ]);
  });

  it('routes requests with consistent hashing sticky sessions and skips unhealthy backends', async () => {
    const { proxyUrl, registry } = await setupCluster({
      algorithm: 'consistent-hashing',
      consistentHash: {
        keySource: 'cookie',
        headerName: 'x-tenant-id',
        cookieName: 'nexus_session',
        virtualNodes: 150,
      },
    });

    const firstRes = await fetch(`${proxyUrl}/profile`, {
      headers: { Cookie: 'other=1; nexus_session=session-xyz-99' },
    });
    const stickyBackendId = firstRes.headers.get('x-backend-id');
    expect(stickyBackendId).toBeTruthy();

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${proxyUrl}/profile`, {
        headers: { Cookie: 'other=1; nexus_session=session-xyz-99' },
      });
      expect(res.headers.get('x-backend-id')).toBe(stickyBackendId);
    }

    // Mark the sticky backend unhealthy; consistent hashing automatically fails over to another node.
    if (stickyBackendId !== null) {
      registry.updateHealth(stickyBackendId, 'UNHEALTHY');
    }
    const failoverRes = await fetch(`${proxyUrl}/profile`, {
      headers: { Cookie: 'nexus_session=session-xyz-99' },
    });
    expect(failoverRes.status).toBe(200);
    expect(failoverRes.headers.get('x-backend-id')).not.toBe(stickyBackendId);
  });
});
