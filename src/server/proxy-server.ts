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

/**
 * Wraps Node's http.Server with configurable timeouts, malformed HTTP clientError handling,
 * and lifecycle start/stop methods.
 */
export class ProxyServer {
  private readonly config: ServerConfig;
  private readonly logger: AppLogger;
  private readonly server: Server;
  private listening = false;

  public constructor(options: ProxyServerOptions) {
    this.config = options.config;
    this.logger = options.logger;

    const listener =
      options.requestListener ??
      createBasicRequestHandler({
        logger: this.logger,
        maxBodyBytes: this.config.maxBodyBytes,
      });

    this.server = http.createServer(listener);
    this.server.requestTimeout = this.config.requestTimeoutMs;
    this.server.headersTimeout = this.config.headersTimeoutMs;
    this.server.keepAliveTimeout = this.config.keepAliveTimeoutMs;

    this.server.on('clientError', this.handleClientError);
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
   * Stops accepting new connections and closes the underlying HTTP server.
   */
  public stop(): Promise<void> {
    if (!this.listening) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        this.listening = false;
        if (error !== undefined) {
          reject(error);
          return;
        }
        this.logger.info('NexusLB HTTP server stopped');
        resolve();
      });
    });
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

  public getRawServer(): Server {
    return this.server;
  }
}
