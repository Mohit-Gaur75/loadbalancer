import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { createLogger } from '../../src/logging/logger.js';
import { ProxyServer } from '../../src/server/proxy-server.js';
import type { ServerConfig } from '../../src/types/config.types.js';

const serversToCleanup: ProxyServer[] = [];

async function startTestServer(overrides: Partial<ServerConfig> = {}): Promise<{
  server: ProxyServer;
  baseUrl: string;
  port: number;
}> {
  const config: ServerConfig = {
    ...DEFAULT_CONFIG.server,
    host: '127.0.0.1',
    port: 0,
    maxBodyBytes: 128,
    ...overrides,
  };
  const logger = createLogger({ level: 'silent' });
  const server = new ProxyServer({ config, logger });
  serversToCleanup.push(server);
  const address = await server.start();
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
  };
}

function sendRawTcp(port: number, payload: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(payload);
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    socket.on('error', (error) => {
      reject(error);
    });
  });
}

afterEach(async () => {
  while (serversToCleanup.length > 0) {
    const server = serversToCleanup.pop();
    if (server !== undefined && server.isListening()) {
      await server.stop();
    }
  }
});

describe('ProxyServer HTTP integration', () => {
  it('responds to GET /health with status ok and X-Request-Id header', async () => {
    const { baseUrl } = await startTestServer();

    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBeTruthy();

    const body = (await response.json()) as {
      status: string;
      service: string;
      requestId: string;
    };
    expect(body.status).toBe('ok');
    expect(body.service).toBe('nexuslb');
    expect(body.requestId).toBe(response.headers.get('x-request-id'));
  });

  it('parses method, pathname, query, sanitized headers, and request body', async () => {
    const { baseUrl } = await startTestServer();

    const rawBody = JSON.stringify({ item: 'book', qty: 2 });
    const response = await fetch(`${baseUrl}/api/orders?env=prod&tag=a&tag=b`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': 'checkout-web',
        'X-Request-Id': 'req-custom-123',
        Authorization: 'Bearer top-secret-token',
      },
      body: rawBody,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBe('req-custom-123');

    const payload = (await response.json()) as {
      requestId: string;
      method: string;
      pathname: string;
      query: Record<string, string | string[]>;
      headers: Record<string, string>;
      bodyBytes: number;
      body: string;
    };

    expect(payload.requestId).toBe('req-custom-123');
    expect(payload.method).toBe('POST');
    expect(payload.pathname).toBe('/api/orders');
    expect(payload.query).toEqual({ env: 'prod', tag: ['a', 'b'] });
    expect(payload.headers['x-client-id']).toBe('checkout-web');
    expect(payload.headers['authorization']).toBe('[REDACTED]');
    expect(payload.body).toBe(rawBody);
    expect(payload.bodyBytes).toBe(Buffer.byteLength(rawBody));
  });

  it('rejects oversized fixed Content-Length payloads with HTTP 413', async () => {
    const { baseUrl } = await startTestServer({ maxBodyBytes: 64 });

    const response = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      body: 'x'.repeat(100),
    });

    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('rejects oversized chunked payloads mid-stream with HTTP 413', async () => {
    const { port } = await startTestServer({ maxBodyBytes: 50 });

    const result = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/chunked',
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

      req.on('error', (error) => {
        // Ignore socket write error if server closed after sending 413.
        if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') {
          reject(error);
        }
      });

      req.write('a'.repeat(30));
      req.write('b'.repeat(40));
      req.end();
    });

    expect(result.statusCode).toBe(413);
    expect(JSON.parse(result.body)).toMatchObject({
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
  });

  it('rejects open-proxy absolute URIs and malformed raw HTTP syntax safely', async () => {
    const { port, baseUrl } = await startTestServer();

    const absoluteUriRaw = await sendRawTcp(
      port,
      'GET http://example.com/secret HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n',
    );
    expect(absoluteUriRaw).toContain('HTTP/1.1 400 Bad Request');
    expect(absoluteUriRaw).toContain('INVALID_REQUEST');

    const malformedRaw = await sendRawTcp(
      port,
      'NOT_AN_HTTP_METHOD /bad HTTP/9.9\r\nBroken\r\n\r\n',
    );
    expect(malformedRaw).toContain('HTTP/1.1 400 Bad Request');
    expect(malformedRaw).toContain('INVALID_REQUEST');

    // Confirm server remains healthy after malformed connections.
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
  });

  it('survives premature client disconnects without crashing', async () => {
    const { port, baseUrl } = await startTestServer();

    await new Promise<void>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.write('POST /partial HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\nabc');
        socket.destroy();
        resolve();
      });
    });

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
  });

  it('rejects start() cleanly when port is already in use', async () => {
    const { port } = await startTestServer();
    const conflictingServer = new ProxyServer({
      config: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port },
      logger: createLogger({ level: 'silent' }),
    });
    serversToCleanup.push(conflictingServer);

    await expect(conflictingServer.start()).rejects.toThrow();
    expect(conflictingServer.isListening()).toBe(false);
  });
});
