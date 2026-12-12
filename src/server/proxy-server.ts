import http, { type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import type { AppLogger } from '../logging/logger.js';
import type { ServerConfig } from '../types/config.types.js';
import { createBasicRequestHandler } from './request-handler.js';

export interface ProxyServerOptions {
  readonly config: ServerConfig;
  readonly logger: AppLogger;
  readonly requestListener?: RequestListener;
}

export interface GracefulStopResult {
  readonly timedOut: boolean;
  readonly durationMs: number;
}

/**
 * Wraps Node's http.Server with configurable timeouts, malformed HTTP clientError handling,
 * and graceful connection draining during shutdown.
 */
export class ProxyServer {
  private readonly config: ServerConfig;
  private readonly logger: AppLogger;
  private readonly server: Server;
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

    this.server = http.createServer(listener);
    this.server.requestTimeout = this.config.requestTimeoutMs;
    this.server.headersTimeout = this.config.headersTimeoutMs;
    this.server.keepAliveTimeout = this.config.keepAliveTimeoutMs;

    this.server.on('clientError', this.handleClientError);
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

  public getRawServer(): Server {
    return this.server;
  }
}
