import fs from 'node:fs';
import http, { type RequestListener, type Server as HttpServer } from 'node:http';
import https, { type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import type { AppLogger } from '../logging/logger.js';
import type { ServerConfig } from '../types/config.types.js';
import { ConfigError } from '../utils/errors.js';
import { createBasicRequestHandler } from './request-handler.js';

export type NodeHttpServer = HttpServer | HttpsServer;

export interface ProxyServerOptions {
  readonly config: ServerConfig;
  readonly logger: AppLogger;
  readonly requestListener?: RequestListener;
  readonly cwd?: string;
}

export interface GracefulStopResult {
  readonly timedOut: boolean;
  readonly durationMs: number;
}

function createUnderlyingServer(
  config: ServerConfig,
  listener: RequestListener,
  cwd: string,
): { server: NodeHttpServer; tlsEnabled: boolean } {
  if (!config.tls.enabled) {
    return { server: http.createServer(listener), tlsEnabled: false };
  }

  const resolvedCertPath = path.resolve(cwd, config.tls.certPath);
  const resolvedKeyPath = path.resolve(cwd, config.tls.keyPath);

  let cert: Buffer;
  let key: Buffer;
  try {
    cert = fs.readFileSync(resolvedCertPath);
  } catch (error) {
    throw new ConfigError(
      `Failed to read TLS certificate file at "${resolvedCertPath}"`,
      [],
      error,
    );
  }

  try {
    key = fs.readFileSync(resolvedKeyPath);
  } catch (error) {
    throw new ConfigError(`Failed to read TLS private key file at "${resolvedKeyPath}"`, [], error);
  }

  return {
    server: https.createServer(
      {
        cert,
        key,
        minVersion: config.tls.minVersion,
      },
      listener,
    ),
    tlsEnabled: true,
  };
}

/**
 * Wraps Node's http.Server / https.Server with configurable timeouts, malformed HTTP/TLS
 * error handling, and graceful connection draining during shutdown.
 */
export class ProxyServer {
  private readonly config: ServerConfig;
  private readonly logger: AppLogger;
  private readonly server: NodeHttpServer;
  private readonly tlsEnabled: boolean;
  private listening = false;
  private draining = false;
  private stopPromise: Promise<GracefulStopResult> | null = null;

  public constructor(options: ProxyServerOptions) {
    this.config = options.config;
    this.logger = options.logger;

    const listener =
      options.requestListener ??
      createBasicRequestHandler({
        logger: this.logger,
        maxBodyBytes: this.config.maxBodyBytes,
        isDraining: () => this.draining,
      });

    const created = createUnderlyingServer(this.config, listener, options.cwd ?? process.cwd());
    this.server = created.server;
    this.tlsEnabled = created.tlsEnabled;
    this.server.requestTimeout = this.config.requestTimeoutMs;
    this.server.headersTimeout = this.config.headersTimeoutMs;
    this.server.keepAliveTimeout = this.config.keepAliveTimeoutMs;

    this.server.on('clientError', this.handleClientError);
    if (this.tlsEnabled) {
      this.server.on('tlsClientError', this.handleTlsClientError);
    }
    this.server.on('request', (_req, res) => {
      res.once('close', () => {
        if (this.draining) {
          // Close newly-idle keep-alive sockets immediately after an in-flight response completes.
          setImmediate(() => {
            this.server.closeIdleConnections();
          });
        }
      });
    });
  }

  private readonly handleTlsClientError = (err: NodeJS.ErrnoException, socket: Duplex): void => {
    this.logger.warn(
      { errCode: err.code, message: err.message },
      'TLS handshake or client socket error',
    );
    if (!socket.destroyed) {
      socket.destroy();
    }
  };

  private readonly handleClientError = (err: NodeJS.ErrnoException, socket: Duplex): void => {
    if (err.code === 'ECONNRESET' || !socket.writable) {
      return;
    }

    this.logger.warn({ errCode: err.code, message: err.message }, 'Malformed client HTTP request');

    const isTimeout = err.code === 'ERR_HTTP_REQUEST_TIMEOUT';
    const statusLine = isTimeout ? 'HTTP/1.1 408 Request Timeout' : 'HTTP/1.1 400 Bad Request';
    const payload = JSON.stringify({
      error: {
        code: isTimeout ? 'REQUEST_TIMEOUT' : 'INVALID_REQUEST',
        message: isTimeout ? 'Request headers timeout' : 'Malformed HTTP request',
      },
    });

    socket.end(
      `${statusLine}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(payload))}\r\nConnection: close\r\n\r\n${payload}`,
    );
  };

  /**
   * Starts listening on the configured host and port.
   */
  public start(): Promise<AddressInfo> {
    if (this.listening) {
      const address = this.getAddress();
      if (address !== null) {
        return Promise.resolve(address);
      }
    }

    this.draining = false;
    this.stopPromise = null;

    return new Promise<AddressInfo>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening);
        this.logger.error(
          { err: error, host: this.config.host, port: this.config.port },
          'Failed to bind HTTP server',
        );
        reject(error);
      };

      const onListening = (): void => {
        this.server.off('error', onError);
        this.listening = true;
        const address = this.getAddress();
        if (address === null) {
          reject(new Error('Server listening but address unavailable'));
          return;
        }
        this.logger.info(
          { host: address.address, port: address.port },
          'NexusLB HTTP server listening',
        );
        resolve(address);
      };

      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.config.port, this.config.host);
    });
  }

  /**
   * Gracefully stops accepting new connections, closes idle keep-alive sockets immediately,
   * waits up to timeoutMs for in-flight requests to drain, and force-closes remaining sockets if needed.
   */
  public gracefulStop(timeoutMs = this.config.shutdownTimeoutMs): Promise<GracefulStopResult> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    if (!this.listening) {
      return Promise.resolve({ timedOut: false, durationMs: 0 });
    }

    this.draining = true;
    const startNs = process.hrtime.bigint();

    this.stopPromise = new Promise<GracefulStopResult>((resolve, reject) => {
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        this.logger.warn(
          { timeoutMs },
          'Shutdown drain timeout reached; forcing open connections closed',
        );
        this.server.closeAllConnections();
      }, timeoutMs);
      timer.unref();

      this.server.close((error) => {
        clearTimeout(timer);
        if (settled) {
          return;
        }
        settled = true;
        this.listening = false;
        const durationMs = Number(
          (Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3),
        );

        if (error !== undefined) {
          reject(error);
          return;
        }

        this.logger.info({ timedOut, durationMs }, 'NexusLB HTTP server stopped');
        resolve({ timedOut, durationMs });
      });

      // Immediately close keep-alive sockets with no active HTTP request so close() finishes promptly.
      this.server.closeIdleConnections();
    });

    return this.stopPromise;
  }

  /**
   * Stops accepting new connections and closes the underlying HTTP server.
   */
  public async stop(): Promise<void> {
    await this.gracefulStop();
  }

  public getAddress(): AddressInfo | null {
    const addr = this.server.address();
    if (addr === null || typeof addr === 'string') {
      return null;
    }
    return addr;
  }

  public isListening(): boolean {
    return this.listening;
  }

  public isDraining(): boolean {
    return this.draining;
  }

  public isTlsEnabled(): boolean {
    return this.tlsEnabled;
  }

  public getRawServer(): NodeHttpServer {
    return this.server;
  }
}
