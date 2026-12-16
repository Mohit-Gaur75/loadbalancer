import crypto from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { BackendRegistry } from '../backend/backend-registry.js';
import type { LoadBalancer } from '../load-balancer/load-balancer.js';
import type { AppLogger } from '../logging/logger.js';
import type { CircuitBreakerRegistry } from '../resilience/circuit-breaker.js';
import type { TokenBucketRateLimiter } from '../resilience/rate-limiter.js';
import { parseContentLengthHeader } from '../server/request-handler.js';
import type { AdminConfig } from '../types/config.types.js';
import {
  BadRequestError,
  NexusError,
  PayloadTooLargeError,
  UnauthorizedError,
} from '../utils/errors.js';
import { resolveRequestId } from '../utils/request-id.js';
import { dispatchAdminRoute } from './admin-routes.js';

export const MAX_ADMIN_BODY_BYTES = 65_536;

export type BearerAuthVerificationResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'unconfigured' | 'unauthorized' };

/**
 * Verifies an HTTP Authorization Bearer token using constant-time SHA-256 digest comparison.
 * Fails closed (`unconfigured`) whenever the configured admin token is missing or empty.
 */
export function verifyAdminBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): BearerAuthVerificationResult {
  if (expectedToken === undefined || expectedToken.trim().length === 0) {
    return { ok: false, reason: 'unconfigured' };
  }

  if (typeof authHeader !== 'string') {
    return { ok: false, reason: 'unauthorized' };
  }

  const trimmed = authHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (match === null || match[1] === undefined || match[1].length === 0) {
    return { ok: false, reason: 'unauthorized' };
  }

  const providedDigest = crypto.createHash('sha256').update(match[1], 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedToken.trim(), 'utf8').digest();

  if (!crypto.timingSafeEqual(providedDigest, expectedDigest)) {
    return { ok: false, reason: 'unauthorized' };
  }

  return { ok: true };
}

/**
 * Reads and parses a bounded JSON request body (default 64 KiB max), rejecting oversized
 * payloads with 413 and malformed JSON with 400.
 */
export async function parseBoundedJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_ADMIN_BODY_BYTES,
): Promise<unknown> {
  const declaredLength = parseContentLengthHeader(req.headers['content-length']);
  if (declaredLength !== null && declaredLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }

  const rawText = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(error);
    };

    const onData = (chunk: Buffer): void => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
    };

    const onError = (error: Error): void => {
      fail(new BadRequestError('Malformed admin request body stream', error));
    };

    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(new BadRequestError('Client disconnected before completing admin request body'));
      }
    };

    if (req.complete && !req.readable) {
      resolve('');
      return;
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });

  if (rawText.trim().length === 0) {
    throw new BadRequestError('Request body cannot be empty');
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new BadRequestError('Invalid JSON request body', error);
  }
}

export interface AdminServerOptions {
  readonly config: AdminConfig;
  readonly registry: BackendRegistry;
  readonly loadBalancer: LoadBalancer;
  readonly circuitBreakers: CircuitBreakerRegistry;
  readonly rateLimiter: TokenBucketRateLimiter;
  readonly logger: AppLogger;
  readonly authToken?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly startedAtMs?: number;
  readonly isShuttingDown?: () => boolean;
  readonly isBackendHostAllowed?: (host: string) => boolean;
}

function sendAdminJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  requestId: string,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Request-Id': requestId,
    ...extraHeaders,
  };

  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(body));
}

/**
 * Dedicated internal HTTP control-plane server for live backend management,
 * graceful draining, and runtime inspection protected by timing-safe bearer auth.
 */
export class AdminServer {
  private readonly config: AdminConfig;
  private readonly registry: BackendRegistry;
  private readonly loadBalancer: LoadBalancer;
  private readonly circuitBreakers: CircuitBreakerRegistry;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly logger: AppLogger;
  private readonly explicitAuthToken: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly startedAtMs: number;
  private readonly isShuttingDown: () => boolean;
  private readonly isBackendHostAllowed: ((host: string) => boolean) | undefined;
  private readonly server: Server;

  private drainController = new AbortController();
  private listening = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  public constructor(options: AdminServerOptions) {
    this.config = options.config;
    this.registry = options.registry;
    this.loadBalancer = options.loadBalancer;
    this.circuitBreakers = options.circuitBreakers;
    this.rateLimiter = options.rateLimiter;
    this.logger = options.logger;
    this.explicitAuthToken = options.authToken;
    this.env = options.env ?? process.env;
    this.startedAtMs = options.startedAtMs ?? Date.now();
    this.isShuttingDown = options.isShuttingDown ?? (() => false);
    this.isBackendHostAllowed = options.isBackendHostAllowed;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on('request', (_req, res) => {
      res.once('close', () => {
        if (this.stopping) {
          setImmediate(() => {
            this.server.closeIdleConnections();
          });
        }
      });
    });
  }

  private resolveExpectedToken(): string | undefined {
    if (this.explicitAuthToken !== undefined) {
      return this.explicitAuthToken;
    }
    return this.env[this.config.authTokenEnv];
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = resolveRequestId(req.headers['x-request-id']);
    res.setHeader('X-Request-Id', requestId);

    try {
      const authResult = verifyAdminBearerToken(
        req.headers.authorization,
        this.resolveExpectedToken(),
      );
      if (!authResult.ok) {
        if (authResult.reason === 'unconfigured') {
          this.logger.warn(
            { requestId, envVar: this.config.authTokenEnv },
            'Admin API request rejected because admin token is not configured',
          );
          sendAdminJson(
            res,
            503,
            {
              error: {
                code: 'ADMIN_AUTH_UNCONFIGURED',
                message: 'Admin authentication is not configured',
                requestId,
              },
            },
            requestId,
          );
          return;
        }

        throw new UnauthorizedError();
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://nexuslb.local');
      } catch (error) {
        throw new BadRequestError('Malformed request URL', error);
      }

      await dispatchAdminRoute(
        {
          req,
          res,
          requestId,
          url: parsedUrl,
        },
        {
          registry: this.registry,
          loadBalancer: this.loadBalancer,
          circuitBreakers: this.circuitBreakers,
          rateLimiter: this.rateLimiter,
          logger: this.logger,
          drainTimeoutMs: this.config.drainTimeoutMs,
          startedAtMs: this.startedAtMs,
          isShuttingDown: this.isShuttingDown,
          ...(this.isBackendHostAllowed !== undefined
            ? { isBackendHostAllowed: this.isBackendHostAllowed }
            : {}),
          readJsonBody: (incoming) => parseBoundedJsonBody(incoming, MAX_ADMIN_BODY_BYTES),
          getDrainSignal: () => this.drainController.signal,
        },
        sendAdminJson,
      );
    } catch (error) {
      if (error instanceof NexusError) {
        const extraHeaders =
          error instanceof UnauthorizedError ? { 'WWW-Authenticate': 'Bearer' } : undefined;
        sendAdminJson(
          res,
          error.statusCode,
          {
            error: {
              code: error.code,
              message: error.message,
              requestId,
            },
          },
          requestId,
          extraHeaders,
        );
        return;
      }

      this.logger.error({ err: error, requestId }, 'Unhandled error in Admin API request');
      sendAdminJson(
        res,
        500,
        {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
            requestId,
          },
        },
        requestId,
      );
    }
  }

  public start(): Promise<AddressInfo> {
    if (this.listening) {
      const addr = this.getAddress();
      if (addr !== null) {
        return Promise.resolve(addr);
      }
    }

    this.stopping = false;
    this.stopPromise = null;
    if (this.drainController.signal.aborted) {
      this.drainController = new AbortController();
    }

    return new Promise<AddressInfo>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening);
        this.logger.error(
          { err: error, host: this.config.host, port: this.config.port },
          'Failed to bind Admin HTTP server',
        );
        reject(error);
      };

      const onListening = (): void => {
        this.server.off('error', onError);
        this.listening = true;
        const addr = this.getAddress();
        if (addr === null) {
          reject(new Error('Admin server listening but address unavailable'));
          return;
        }
        this.logger.info(
          { host: addr.address, port: addr.port },
          'NexusLB admin control-plane server listening',
        );
        resolve(addr);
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

    this.stopping = true;
    if (!this.drainController.signal.aborted) {
      this.drainController.abort(new Error('Admin server stopping'));
    }

    if (!this.listening) {
      return Promise.resolve();
    }

    this.stopPromise = new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        this.listening = false;
        this.stopping = false;
        if (error !== undefined) {
          reject(error);
          return;
        }
        this.logger.info('NexusLB admin control-plane server stopped');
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
