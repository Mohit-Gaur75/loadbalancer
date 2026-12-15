import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';

import { buildHealthCheckUrl, probeBackendHealth } from '../../src/health/health-checker.js';

const cleanups: Array<() => Promise<void>> = [];

async function startTestServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; port: number }> {
  const server: Server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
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

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    port: address.port,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

describe('buildHealthCheckUrl', () => {
  it('joins baseUrl and health path cleanly without double slashes', () => {
    expect(buildHealthCheckUrl('http://127.0.0.1:3001', '/health')).toBe(
      'http://127.0.0.1:3001/health',
    );
    expect(buildHealthCheckUrl('http://127.0.0.1:3001/', '/health')).toBe(
      'http://127.0.0.1:3001/health',
    );
    expect(buildHealthCheckUrl('http://127.0.0.1:3001/api/', '//healthz')).toBe(
      'http://127.0.0.1:3001/api/healthz',
    );
    expect(buildHealthCheckUrl('http://127.0.0.1:3001', 'ready')).toBe(
      'http://127.0.0.1:3001/ready',
    );
  });
});

describe('probeBackendHealth', () => {
  it('returns ok=true for 2xx responses and consumes the response body', async () => {
    const { baseUrl } = await startTestServer((req, res) => {
      expect(req.method).toBe('GET');
      expect(req.url).toBe('/health');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    });

    const agent = new Agent({ connectTimeout: 1000 });
    cleanups.push(() => agent.close());

    const result = await probeBackendHealth({
      baseUrl,
      path: '/health',
      timeoutMs: 1000,
      dispatcher: agent,
    });

    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeUndefined();
  });

  it('returns ok=false with statusCode for non-2xx responses', async () => {
    const { baseUrl } = await startTestServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'unhealthy' }));
    });

    const agent = new Agent({ connectTimeout: 1000 });
    cleanups.push(() => agent.close());

    const result = await probeBackendHealth({
      baseUrl,
      path: '/health',
      timeoutMs: 1000,
      dispatcher: agent,
    });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(503);
    expect(result.error).toContain('503');
  });

  it('returns ok=false when the upstream times out', async () => {
    const { baseUrl } = await startTestServer((req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('too late');
        }
      }, 400);
      timer.unref();
      req.once('close', () => {
        clearTimeout(timer);
      });
    });

    const agent = new Agent({ connectTimeout: 1000 });
    cleanups.push(() => agent.close());

    const result = await probeBackendHealth({
      baseUrl,
      path: '/health',
      timeoutMs: 60,
      dispatcher: agent,
    });

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBeUndefined();
    expect(result.error).toBeDefined();
  });

  it('returns ok=false on connection refusal and respects external AbortSignal', async () => {
    // Grab an unused ephemeral port by closing immediately
    const { baseUrl } = await startTestServer((_req, res) => {
      res.end('ok');
    });
    const stopServer = cleanups.pop();
    if (stopServer !== undefined) {
      await stopServer();
    }

    const agent = new Agent({ connectTimeout: 500 });
    cleanups.push(() => agent.close());

    const refused = await probeBackendHealth({
      baseUrl,
      path: '/health',
      timeoutMs: 500,
      dispatcher: agent,
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toBeDefined();

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    const aborted = await probeBackendHealth({
      baseUrl,
      path: '/health',
      timeoutMs: 500,
      dispatcher: agent,
      signal: controller.signal,
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toContain('cancelled');
  });
});
