import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface SampleBackendOptions {
  readonly id: string;
  readonly host?: string;
  readonly port: number;
  readonly initialHealthy?: boolean;
}

export interface SampleBackendInstance {
  readonly id: string;
  start: () => Promise<AddressInfo>;
  stop: () => Promise<void>;
  setHealthy: (healthy: boolean) => void;
  isHealthy: () => boolean;
  getAddress: () => AddressInfo | null;
}

const MAX_ECHO_BODY_BYTES = 1_048_576;

function sendJson(res: ServerResponse, statusCode: number, body: unknown, serverId: string): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Backend-Id': serverId,
  });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, maxBytes = MAX_ECHO_BODY_BYTES): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Sample backend body limit exceeded'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/**
 * Creates a lightweight HTTP upstream server for testing, demos, and fault injection.
 */
export function createSampleBackend(options: SampleBackendOptions): SampleBackendInstance {
  const host = options.host ?? '127.0.0.1';
  let healthy = options.initialHealthy ?? true;
  let boundPort = options.port;
  let listening = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const parsed = new URL(`http://sample.local${rawUrl.startsWith('/') ? rawUrl : '/'}`);

    if (method === 'GET' && parsed.pathname === '/health') {
      sendJson(
        res,
        healthy ? 200 : 503,
        {
          status: healthy ? 'ok' : 'unhealthy',
          serverId: options.id,
          port: boundPort,
          healthy,
        },
        options.id,
      );
      return;
    }

    if (method === 'POST' && parsed.pathname === '/_control/health') {
      const raw = await readBody(req, 4096);
      try {
        const payload = JSON.parse(raw) as { healthy?: unknown };
        if (typeof payload.healthy !== 'boolean') {
          sendJson(res, 400, { error: 'Expected boolean "healthy" property' }, options.id);
          return;
        }
        healthy = payload.healthy;
        sendJson(res, 200, { serverId: options.id, healthy }, options.id);
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' }, options.id);
      }
      return;
    }

    if (method === 'GET' && parsed.pathname === '/slow') {
      const rawMs = Number(parsed.searchParams.get('ms') ?? '100');
      const delayMs = Number.isFinite(rawMs) ? Math.min(Math.max(0, rawMs), 30_000) : 100;

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          req.off('close', onAbort);
          resolve();
        }, delayMs);
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        req.once('close', onAbort);
      });

      sendJson(res, 200, { serverId: options.id, port: boundPort, delayedMs: delayMs }, options.id);
      return;
    }

    if (method === 'GET' && parsed.pathname === '/error') {
      const requested = Number(parsed.searchParams.get('status') ?? '500');
      const status =
        Number.isInteger(requested) && requested >= 400 && requested <= 599 ? requested : 500;
      sendJson(res, status, { error: true, serverId: options.id, status }, options.id);
      return;
    }

    if (method === 'POST' && parsed.pathname === '/echo-stream') {
      const headers: Record<string, string> = { 'X-Backend-Id': options.id };
      const contentType = req.headers['content-type'];
      if (typeof contentType === 'string' && contentType.length > 0) {
        headers['Content-Type'] = contentType;
      }
      res.writeHead(200, headers);
      req.pipe(res);
      return;
    }

    const body = await readBody(req);
    sendJson(
      res,
      200,
      {
        serverId: options.id,
        port: boundPort,
        pid: process.pid,
        method,
        url: rawUrl,
        pathname: parsed.pathname,
        headers: req.headers,
        body,
        timestamp: new Date().toISOString(),
      },
      options.id,
    );
  };

  const server: Server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      sendJson(res, 500, { error: 'Sample backend error', serverId: options.id }, options.id);
    });
  });

  const getAddress = (): AddressInfo | null => {
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      return null;
    }
    return addr;
  };

  return {
    id: options.id,
    start: () =>
      new Promise<AddressInfo>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, host, () => {
          server.off('error', reject);
          listening = true;
          const address = getAddress();
          if (address === null) {
            reject(new Error(`Sample backend "${options.id}" missing bound address`));
            return;
          }
          boundPort = address.port;
          resolve(address);
        });
      }),
    stop: () => {
      if (!listening) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          listening = false;
          if (error !== undefined) {
            reject(error);
            return;
          }
          resolve();
        });
        server.closeIdleConnections();
      });
    },
    setHealthy: (value: boolean) => {
      healthy = value;
    },
    isHealthy: () => healthy,
    getAddress,
  };
}

/**
 * Starts a standalone sample backend process and installs SIGINT/SIGTERM graceful shutdown.
 */
export async function runStandaloneBackend(
  entryMetaUrl: string,
  options: SampleBackendOptions,
): Promise<void> {
  const entryPath = process.argv[1];
  if (!entryPath || entryMetaUrl !== pathToFileURL(path.resolve(entryPath)).href) {
    return;
  }

  const backend = createSampleBackend(options);
  const address = await backend.start();
  process.stdout.write(
    `[${backend.id}] listening on http://${address.address}:${String(address.port)}\n`,
  );

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void backend.stop().then(() => {
      process.stdout.write(`[${backend.id}] stopped\n`);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
