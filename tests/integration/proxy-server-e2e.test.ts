import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../../backend-servers/create-sample-backend.js';
import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

async function setupE2E(withBackend = true): Promise<{
  proxyUrl: string;
  proxyPort: number;
  registry: BackendRegistry;
  server: ProxyServer;
  backendInstance?: SampleBackendInstance;
}> {
  const logger = createLogger({ level: 'silent' });
  const registry = new BackendRegistry();
  let backendInstance: SampleBackendInstance | undefined;

  if (withBackend) {
    backendInstance = createSampleBackend({ id: 'backend-1', port: 0 });
    cleanups.push(() => backendInstance?.stop() ?? Promise.resolve());
    const addr = await backendInstance.start();
    registry.register({
      id: 'backend-1',
      url: `http://127.0.0.1:${String(addr.port)}`,
      weight: 1,
    });
  }

  const proxyEngine = new ProxyEngine({
    logger,
    routing: { preserveHost: false, pathRewrite: { stripPrefix: '/api' } },
    trustedProxies: createTrustedProxySet(['127.0.0.1', '::1']),
  });

  let serverRef: ProxyServer | null = null;
  const requestListener = createProxyRequestHandler({
    logger,
    proxyEngine,
    selectBackend: () => registry.getEligible()[0],
    isDraining: () => serverRef?.isDraining() ?? false,
    maxBodyBytes: 128,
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
    proxyPort: addr.port,
    registry,
    server,
    ...(backendInstance !== undefined ? { backendInstance } : {}),
  };
}

describe('ProxyServer end-to-end reverse proxy', () => {
  it('proxies traffic through ProxyServer -> RequestHandler -> ProxyEngine -> Backend', async () => {
    const { proxyUrl, registry } = await setupE2E(true);

    const response = await fetch(`${proxyUrl}/api/items?sort=asc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'widget' }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-backend-id')).toBe('backend-1');
    expect(await response.json()).toMatchObject({
      serverId: 'backend-1',
      method: 'POST',
      url: '/items?sort=asc',
      body: '{"name":"widget"}',
    });

    // NexusLB's own liveness endpoint responds directly without touching backends.
    const liveness = await fetch(`${proxyUrl}/__nexuslb/health`);
    expect(liveness.status).toBe(200);
    expect(await liveness.json()).toMatchObject({ status: 'ok', service: 'nexuslb' });

    expect(registry.getOrThrow('backend-1').getSnapshot().successCount).toBe(1);
  });

  it('returns 503 NO_HEALTHY_BACKENDS when no eligible backends exist', async () => {
    const { proxyUrl } = await setupE2E(false);

    const response = await fetch(`${proxyUrl}/orders`);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: 'NO_HEALTHY_BACKENDS' },
    });
  });

  it('blocks open-proxy absolute URIs and oversized declared bodies before forwarding', async () => {
    const { proxyPort, proxyUrl, registry } = await setupE2E(true);

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
        socket.write('GET http://evil.example/ HTTP/1.1\r\nHost: evil.example\r\n\r\n');
      });
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => {
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      socket.on('error', reject);
    });
    expect(rawResponse).toContain('HTTP/1.1 400 Bad Request');

    const tooLarge = await fetch(`${proxyUrl}/upload`, {
      method: 'POST',
      body: 'x'.repeat(256),
    });
    expect(tooLarge.status).toBe(413);
    expect(registry.getOrThrow('backend-1').getSnapshot().totalRequests).toBe(0);
  });
});
