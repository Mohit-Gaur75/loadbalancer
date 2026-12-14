import crypto from 'node:crypto';
import http, { type Server } from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../../backend-servers/create-sample-backend.js';
import { Backend } from '../../src/backend/backend.js';
import { createLogger } from '../../src/logging/logger.js';
import { createTrustedProxySet } from '../../src/proxy/header-manager.js';
import { ProxyEngine, type ProxyDispatchResult } from '../../src/proxy/proxy-engine.js';

const cleanups: Array<() => Promise<void>> = [];

function listenServer(server: Server): Promise<{ port: number; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('Missing bound address'));
        return;
      }
      resolve({
        port: addr.port,
        baseUrl: `http://127.0.0.1:${String(addr.port)}`,
      });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

async function startProxyWithBackend(
  backend: Backend,
  options: {
    stripPrefix?: string;
    upstreamTimeoutMs?: number;
  } = {},
): Promise<{
  proxyPort: number;
  proxyUrl: string;
  getLastResult: () => ProxyDispatchResult | null;
  waitForLastProxy: () => Promise<ProxyDispatchResult | null>;
}> {
  const logger = createLogger({ level: 'silent' });
  const engine = new ProxyEngine({
    logger,
    routing: {
      preserveHost: false,
      pathRewrite: { stripPrefix: options.stripPrefix ?? '' },
    },
    trustedProxies: createTrustedProxySet(['10.0.0.1']),
    ...(options.upstreamTimeoutMs !== undefined
      ? { upstreamTimeoutMs: options.upstreamTimeoutMs }
      : {}),
  });

  let lastResult: ProxyDispatchResult | null = null;
  let lastProxyPromise: Promise<ProxyDispatchResult> | null = null;
  const proxyServer = http.createServer((req, res) => {
    const requestId =
      typeof req.headers['x-request-id'] === 'string'
        ? req.headers['x-request-id']
        : crypto.randomUUID();
    const promise = engine.proxy({ req, res, backend, requestId }).then((result) => {
      lastResult = result;
      return result;
    });
    lastProxyPromise = promise;
    void promise;
  });

  cleanups.push(() => closeServer(proxyServer));
  const { port, baseUrl } = await listenServer(proxyServer);
  return {
    proxyPort: port,
    proxyUrl: baseUrl,
    getLastResult: () => lastResult,
    waitForLastProxy: async () => {
      if (lastProxyPromise === null) {
        return null;
      }
      return lastProxyPromise;
    },
  };
}

async function startSampleUpstream(): Promise<{
  instance: SampleBackendInstance;
  backend: Backend;
  port: number;
}> {
  const instance = createSampleBackend({ id: 'backend-1', port: 0 });
  cleanups.push(() => instance.stop());
  const addr = await instance.start();
  const backend = new Backend({
    id: 'backend-1',
    url: `http://127.0.0.1:${String(addr.port)}`,
    weight: 1,
  });
  return { instance, backend, port: addr.port };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

describe('ProxyEngine streaming integration', () => {
  it('forwards method, rewritten path, query string, headers, and strips hop-by-hop headers', async () => {
    const { backend } = await startSampleUpstream();
    const { proxyPort, waitForLastProxy } = await startProxyWithBackend(backend, {
      stripPrefix: '/api',
    });

    const bodyText = JSON.stringify({ sku: 'A-100' });
    const response = await new Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'POST',
          path: '/api/orders?env=prod&item=book',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(bodyText)),
            'X-Request-Id': 'req-proxy-1',
            'X-Custom-Header': 'kept-value',
            Connection: 'X-Hop-Secret',
            'X-Hop-Secret': 'strip-me',
            'X-Forwarded-For': '1.2.3.4', // untrusted peer should overwrite
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', reject);
      req.end(bodyText);
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-request-id']).toBe('req-proxy-1');
    expect(response.headers['x-backend-id']).toBe('backend-1');

    const payload = JSON.parse(response.body) as {
      serverId: string;
      method: string;
      url: string;
      headers: Record<string, string | undefined>;
      body: string;
    };

    expect(payload.serverId).toBe('backend-1');
    expect(payload.method).toBe('POST');
    expect(payload.url).toBe('/orders?env=prod&item=book');
    expect(payload.headers['x-custom-header']).toBe('kept-value');
    expect(payload.headers['x-hop-secret']).toBeUndefined();
    expect(payload.headers['x-request-id']).toBe('req-proxy-1');
    expect(payload.headers['x-forwarded-for']).toBe('127.0.0.1');
    expect(payload.headers['x-forwarded-proto']).toBe('http');
    expect(payload.body).toBe('{"sku":"A-100"}');

    const proxyResult = await waitForLastProxy();
    expect(proxyResult?.outcome).toBe('completed');
    const snapshot = backend.getSnapshot();
    expect(snapshot.activeRequests).toBe(0);
    expect(snapshot.successCount).toBe(1);
    expect(snapshot.failureCount).toBe(0);
  });

  it('streams multi-megabyte request and response bodies end-to-end without corruption', async () => {
    const { backend } = await startSampleUpstream();
    const { proxyPort, waitForLastProxy } = await startProxyWithBackend(backend);

    const chunkSize = 64 * 1024;
    const chunkCount = 80; // 5 MiB total
    const sourceHash = crypto.createHash('sha256');
    const sourceChunks: Buffer[] = [];
    for (let i = 0; i < chunkCount; i += 1) {
      const chunk = Buffer.alloc(chunkSize, i % 256);
      sourceHash.update(chunk);
      sourceChunks.push(chunk);
    }
    const expectedDigest = sourceHash.digest('hex');

    const receivedDigest = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: proxyPort,
          method: 'POST',
          path: '/echo-stream',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(chunkSize * chunkCount),
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          const hash = crypto.createHash('sha256');
          res.on('data', (chunk: Buffer) => hash.update(chunk));
          res.on('end', () => {
            resolve(hash.digest('hex'));
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      Readable.from(sourceChunks).pipe(req);
    });

    expect(receivedDigest).toBe(expectedDigest);
    const proxyResult = await waitForLastProxy();
    expect(proxyResult?.outcome).toBe('completed');
    expect(backend.getActiveRequests()).toBe(0);
    expect(backend.getSnapshot().successCount).toBe(1);
  });

  it('records 5xx upstream responses as backend failures while preserving status codes', async () => {
    const { backend } = await startSampleUpstream();
    const { proxyUrl, waitForLastProxy } = await startProxyWithBackend(backend);

    const response = await fetch(`${proxyUrl}/error?status=503`);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ serverId: 'backend-1', status: 503 });

    const proxyResult = await waitForLastProxy();
    expect(proxyResult?.outcome).toBe('completed');
    const snapshot = backend.getSnapshot();
    expect(snapshot.activeRequests).toBe(0);
    expect(snapshot.failureCount).toBe(1);
    expect(snapshot.successCount).toBe(0);
  });

  it('returns sanitized 502 BAD_GATEWAY when upstream backend is unreachable', async () => {
    // Bind and immediately close a port to get a guaranteed-refused local port.
    const tempServer = http.createServer();
    const { port } = await listenServer(tempServer);
    await closeServer(tempServer);

    const offlineBackend = new Backend({
      id: 'offline-1',
      url: `http://127.0.0.1:${String(port)}`,
      weight: 1,
    });
    const { proxyUrl } = await startProxyWithBackend(offlineBackend);

    const response = await fetch(`${proxyUrl}/hello`);
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('BAD_GATEWAY');
    expect(body.error.message).not.toContain(String(port));

    expect(offlineBackend.getActiveRequests()).toBe(0);
    expect(offlineBackend.getSnapshot().failureCount).toBe(1);
  });

  it('returns 504 GATEWAY_TIMEOUT when backend exceeds upstreamTimeoutMs', async () => {
    const { backend } = await startSampleUpstream();
    const { proxyUrl } = await startProxyWithBackend(backend, { upstreamTimeoutMs: 100 });

    const response = await fetch(`${proxyUrl}/slow?ms=500`);
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({
      error: { code: 'GATEWAY_TIMEOUT' },
    });

    expect(backend.getActiveRequests()).toBe(0);
    expect(backend.getSnapshot().failureCount).toBe(1);
  });

  it('handles mid-stream backend crash without crashing proxy or leaking activeRequests', async () => {
    const crashingUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '1000' });
      res.write('partial-data');
      setTimeout(() => {
        res.socket?.destroy();
      }, 20);
    });
    cleanups.push(() => closeServer(crashingUpstream));
    const { port } = await listenServer(crashingUpstream);

    const backend = new Backend({
      id: 'crash-1',
      url: `http://127.0.0.1:${String(port)}`,
      weight: 1,
    });
    const { proxyUrl, getLastResult } = await startProxyWithBackend(backend);

    await expect(fetch(`${proxyUrl}/crash`).then((res) => res.text())).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(getLastResult()?.outcome).toBe('upstream_error');
    expect(backend.getActiveRequests()).toBe(0);
    expect(backend.getSnapshot().failureCount).toBe(1);
  });

  it('handles client disconnect mid-request cleanly without marking backend as failed', async () => {
    let resolveUpstreamStarted!: () => void;
    const upstreamStarted = new Promise<void>((resolve) => {
      resolveUpstreamStarted = resolve;
    });

    const slowUpstream = http.createServer((_req, res) => {
      resolveUpstreamStarted();
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('late');
        }
      }, 500);
      res.once('close', () => {
        clearTimeout(timer);
      });
    });
    cleanups.push(() => closeServer(slowUpstream));
    const { port } = await listenServer(slowUpstream);

    const backend = new Backend({
      id: 'slow-client-abort',
      url: `http://127.0.0.1:${String(port)}`,
      weight: 1,
    });
    const { proxyPort, waitForLastProxy, getLastResult } = await startProxyWithBackend(backend);

    const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
      socket.write('GET /wait HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    });

    await upstreamStarted;
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await waitForLastProxy();

    expect(getLastResult()?.outcome).toBe('client_aborted');
    expect(backend.getActiveRequests()).toBe(0);
    expect(backend.getSnapshot().failureCount).toBe(0);
  });
});
