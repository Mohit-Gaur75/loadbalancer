import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { createLogger } from '../../src/logging/logger.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import { createBasicRequestHandler } from '../../src/server/request-handler.js';
import type { ServerConfig } from '../../src/types/config.types.js';

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

async function startServer(
  overrides: Partial<ServerConfig> = {},
  drainingOverride?: () => boolean,
): Promise<{
  server: ProxyServer;
  port: number;
  baseUrl: string;
}> {
  const config: ServerConfig = {
    ...DEFAULT_CONFIG.server,
    host: '127.0.0.1',
    port: 0,
    ...overrides,
  };
  const logger = createLogger({ level: 'silent' });
  const server = new ProxyServer({
    config,
    logger,
    ...(drainingOverride !== undefined
      ? {
          requestListener: createBasicRequestHandler({
            logger,
            maxBodyBytes: config.maxBodyBytes,
            isDraining: drainingOverride,
          }),
        }
      : {}),
  });

  cleanupCallbacks.push(async () => {
    if (server.isListening()) {
      await server.gracefulStop(500);
    }
  });

  const address = await server.start();
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
  };
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

describe('ProxyServer graceful shutdown', () => {
  it('completes in-flight requests cleanly while draining', async () => {
    const { server, port } = await startServer({ shutdownTimeoutMs: 5000 });

    const requestArrived = new Promise<void>((resolve) => {
      server.getRawServer().once('request', () => {
        resolve();
      });
    });

    let req!: http.ClientRequest;
    const responsePromise = new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/drain-test',
          headers: { 'Content-Type': 'text/plain' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );

      req.on('error', reject);
      req.write('part-1-');
    });

    // Ensure the server has received the request before starting graceful drain.
    await Promise.race([requestArrived, responsePromise]);
    const stopPromise = server.gracefulStop(5000);
    req.end('part-2');

    const [result, stopResult] = await Promise.all([responsePromise, stopPromise]);
    expect(stopResult.timedOut).toBe(false);
    expect(stopResult.durationMs).toBeLessThan(1000);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({
      method: 'POST',
      pathname: '/drain-test',
      body: 'part-1-part-2',
    });
    expect(server.isListening()).toBe(false);
  });

  it('closes idle keep-alive connections immediately without waiting for keepAliveTimeoutMs', async () => {
    const { server, baseUrl } = await startServer({
      keepAliveTimeoutMs: 10_000,
      headersTimeoutMs: 12_000,
      shutdownTimeoutMs: 5000,
    });

    const agent = new http.Agent({ keepAlive: true });
    cleanupCallbacks.push(() => {
      agent.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${baseUrl}/health`, { agent }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
    });

    const stopResult = await server.gracefulStop(5000);
    expect(stopResult.timedOut).toBe(false);
    expect(stopResult.durationMs).toBeLessThan(1000);
  });

  it('returns 503 SERVER_SHUTTING_DOWN when requests arrive during drain state', async () => {
    let draining = false;
    const { baseUrl } = await startServer({}, () => draining);

    const healthy = await fetch(`${baseUrl}/health`);
    expect(healthy.status).toBe(200);

    draining = true;
    const rejected = await fetch(`${baseUrl}/health`);
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('connection')).toBe('close');
    expect(await rejected.json()).toMatchObject({
      error: {
        code: 'SERVER_SHUTTING_DOWN',
      },
    });
  });

  it('force-closes hung connections once shutdown timeout expires', async () => {
    const { server, port } = await startServer({ shutdownTimeoutMs: 120 });

    const requestArrived = new Promise<void>((resolve) => {
      server.getRawServer().once('request', () => {
        resolve();
      });
    });

    let socketClosedByServer = false;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/hung-stream',
    });
    req.on('error', () => {
      socketClosedByServer = true;
    });
    req.on('close', () => {
      socketClosedByServer = true;
    });

    req.write('never-ending-chunk');
    await requestArrived;

    const result = await server.gracefulStop(120);
    expect(result.timedOut).toBe(true);
    expect(server.isListening()).toBe(false);

    // Give TCP close event a brief tick to propagate on loopback.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(socketClosedByServer).toBe(true);
    req.destroy();
  });
});
