import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { AppLogger } from '../logging/logger.js';
import type { MetricsConfig } from '../types/config.types.js';
import type { MetricsCollector } from './metrics-collector.js';

export interface MetricsServerOptions {
  readonly config: MetricsConfig;
  readonly collector: MetricsCollector;
  readonly logger?: AppLogger;
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Dedicated internal HTTP server exposing Prometheus metrics on `config.metrics.path`
 * and an unauthenticated liveness check on `/health`.
 */
export class MetricsServer {
  private readonly config: MetricsConfig;
  private readonly collector: MetricsCollector;
  private readonly logger: AppLogger | undefined;
  private readonly server: Server;
  private listening = false;
  private stopPromise: Promise<void> | null = null;

  public constructor(options: MetricsServerOptions) {
    this.config = options.config;
    this.collector = options.collector;
    this.logger = options.logger;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET') {
      writeJson(
        res,
        405,
        {
          error: {
            code: 'METHOD_NOT_ALLOWED',
            message: 'Only GET is supported on the metrics endpoint',
          },
        },
        { Allow: 'GET' },
      );
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://nexuslb.local').pathname;
    } catch {
      writeJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: 'Endpoint not found',
        },
      });
      return;
    }

    if (pathname === '/health') {
      writeJson(res, 200, {
        status: 'ok',
        service: 'nexuslb-metrics',
      });
      return;
    }

    if (pathname === this.config.path) {
      try {
        const body = await this.collector.renderMetrics();
        if (res.writableEnded || res.destroyed) {
          return;
        }
        res.writeHead(200, {
          'Content-Type': this.collector.getContentType(),
          'Cache-Control': 'no-store',
        });
        res.end(body);
      } catch (error) {
        this.logger?.error({ err: error }, 'Failed to render Prometheus metrics');
        writeJson(res, 500, {
          error: {
            code: 'METRICS_ERROR',
            message: 'Failed to render metrics',
          },
        });
      }
      return;
    }

    writeJson(res, 404, {
      error: {
        code: 'NOT_FOUND',
        message: 'Endpoint not found',
      },
    });
  }

  public start(): Promise<AddressInfo> {
    if (this.listening) {
      const address = this.getAddress();
      if (address !== null) {
        return Promise.resolve(address);
      }
    }

    this.stopPromise = null;

    return new Promise<AddressInfo>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening);
        this.logger?.error(
          { err: error, host: this.config.host, port: this.config.port },
          'Failed to bind metrics HTTP server',
        );
        reject(error);
      };

      const onListening = (): void => {
        this.server.off('error', onError);
        this.listening = true;
        const address = this.getAddress();
        if (address === null) {
          reject(new Error('Metrics server listening but address unavailable'));
          return;
        }
        this.logger?.info(
          { host: address.address, port: address.port, path: this.config.path },
          'NexusLB metrics server listening',
        );
        resolve(address);
      };

      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.config.port, this.config.host);
    });
  }

  public stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    if (!this.listening) {
      return Promise.resolve();
    }

    this.stopPromise = new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        this.listening = false;
        if (error !== undefined) {
          reject(error);
          return;
        }
        this.logger?.info('NexusLB metrics server stopped');
        resolve();
      });
      this.server.closeIdleConnections();
    });

    return this.stopPromise;
  }

  public getAddress(): AddressInfo | null {
    const addr = this.server.address();
    if (addr === null || typeof addr === 'string') {
      return null;
    }
    return addr;
  }

  public getPort(): number {
    const addr = this.getAddress();
    return addr !== null ? addr.port : this.config.port;
  }

  public isListening(): boolean {
    return this.listening;
  }
}
