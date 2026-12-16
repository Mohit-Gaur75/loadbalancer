import fs from 'node:fs';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { LoadBalancer } from '../../src/load-balancer/load-balancer.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine } from '../../src/proxy/proxy-engine.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../../src/server/request-handler.js';
import { ConfigError } from '../../src/utils/errors.js';
import { writeTempTlsCertFiles } from '../helpers/tls-cert.js';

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

function sendHttpsGet(options: {
  port: number;
  path: string;
  ca: string;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'GET',
        ca: options.ca,
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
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
}

describe('TLS termination integration', () => {
  it('throws ConfigError when tls.enabled is true and certificate or key file is missing', () => {
    const logger = createLogger({ level: 'silent' });
    expect(
      () =>
        new ProxyServer({
          config: {
            ...DEFAULT_CONFIG.server,
            tls: {
              enabled: true,
              certPath: './does-not-exist.crt',
              keyPath: './does-not-exist.key',
              minVersion: 'TLSv1.2',
            },
          },
          logger,
        }),
    ).toThrow(ConfigError);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexuslb-missing-key-'));
    const dummyCertPath = path.join(tempDir, 'cert.pem');
    fs.writeFileSync(dummyCertPath, 'dummy-cert', 'utf8');
    cleanups.push(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return Promise.resolve();
    });
    expect(
      () =>
        new ProxyServer({
          config: {
            ...DEFAULT_CONFIG.server,
            tls: {
              enabled: true,
              certPath: dummyCertPath,
              keyPath: path.join(tempDir, 'missing-private.key'),
              minVersion: 'TLSv1.2',
            },
          },
          logger,
        }),
    ).toThrow(ConfigError);
  });

  it('terminates HTTPS end-to-end, sets X-Forwarded-Proto: https, survives tlsClientError, and shuts down cleanly', async () => {
    const certFiles = writeTempTlsCertFiles('localhost');
    cleanups.push(() => {
      certFiles.cleanup();
      return Promise.resolve();
    });

    const logger = createLogger({ level: 'silent' });
    const upstream = await startUpstreamServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          forwardedProto: req.headers['x-forwarded-proto'],
          forwardedFor: req.headers['x-forwarded-for'],
        }),
      );
    });

    const registry = new BackendRegistry([{ id: 'b1', url: upstream.url, weight: 1 }]);
    cleanups.push(() => {
      registry.destroyAllPools();
      return Promise.resolve();
    });

    const trustedProxies = createTrustedProxySet(['::1']);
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

    let serverRef: ProxyServer | null = null;
    const proxyServer = new ProxyServer({
      config: {
        ...DEFAULT_CONFIG.server,
        host: '127.0.0.1',
        port: 0,
        tls: {
          enabled: true,
          certPath: certFiles.certPath,
          keyPath: certFiles.keyPath,
          minVersion: 'TLSv1.2',
        },
      },
      logger,
      requestListener: createProxyRequestHandler({
        logger,
        proxyEngine,
        selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
        trustedProxies,
        isDraining: () => serverRef?.isDraining() ?? false,
        maxBodyBytes: DEFAULT_CONFIG.server.maxBodyBytes,
      }),
    });
    serverRef = proxyServer;
    expect(proxyServer.isTlsEnabled()).toBe(true);

    const address = await proxyServer.start();
    cleanups.push(() => proxyServer.stop());

    // 1. Valid HTTPS request verified against generated self-signed cert
    const okRes = await sendHttpsGet({
      port: address.port,
      path: '/tls-check',
      ca: certFiles.certPem,
    });
    expect(okRes.statusCode).toBe(200);
    expect(JSON.parse(okRes.body)).toEqual({
      forwardedProto: 'https',
      forwardedFor: '127.0.0.1',
    });

    // 2. Plaintext HTTP bytes sent to TLS socket trigger tlsClientError cleanly without crashing
    await new Promise<void>((resolve) => {
      const rawSocket = net.connect({ host: '127.0.0.1', port: address.port }, () => {
        rawSocket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
      });
      rawSocket.on('close', () => {
        resolve();
      });
      rawSocket.on('error', () => {
        resolve();
      });
    });

    // 3. Server remains healthy after tlsClientError
    const afterRes = await sendHttpsGet({
      port: address.port,
      path: '/still-up',
      ca: certFiles.certPem,
    });
    expect(afterRes.statusCode).toBe(200);

    const stopResult = await proxyServer.gracefulStop(1_000);
    expect(stopResult.timedOut).toBe(false);
  }, 15_000);
});
