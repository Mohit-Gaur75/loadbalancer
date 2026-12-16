import type http from 'node:http';
import type https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Backend } from '../backend/backend.js';
import { DEFAULT_CONFIG } from '../config/default-config.js';
import type { AppLogger } from '../logging/logger.js';
import { TimeoutManager } from '../resilience/timeout-manager.js';
import type { ConnectionPoolConfig, RoutingConfig } from '../types/config.types.js';
import { type NexusError, PayloadTooLargeError } from '../utils/errors.js';
import {
  classifyUpstreamErrorType,
  mapUpstreamError,
  sendProxyError,
  type ProxyErrorType,
} from './error-handler.js';
import { buildUpstreamHeaders, rewriteRequestPath } from './header-manager.js';
import { ClientDisconnectedError, forwardRequest } from './request-forwarder.js';

export interface ProxyEngineOptions {
  readonly logger: AppLogger;
  readonly routing: RoutingConfig;
  readonly trustedProxies: ReadonlySet<string>;
  readonly upstreamTimeoutMs?: number;
  readonly connectionPool?: ConnectionPoolConfig;
}

export interface ProxyDispatchOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly backend: Backend;
  readonly requestId: string;
  readonly maxBodyBytes?: number;
  readonly agent?: http.Agent | https.Agent;
  readonly closeConnection?: boolean;
  readonly timeoutMs?: number;
  readonly suppressErrorResponse?: boolean;
  readonly shouldRetryStatus?: (statusCode: number) => boolean;
}

export type ProxyDispatchOutcome =
  'completed' | 'client_aborted' | 'upstream_error' | 'client_rejected' | 'retry_status';

export interface ProxyDispatchResult {
  readonly backendId: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly outcome: ProxyDispatchOutcome;
  readonly bodyBytesForwarded: number;
  readonly bodyStreamStarted: boolean;
  readonly retryable: boolean;
  readonly mappedError?: NexusError;
  readonly errorType?: ProxyErrorType;
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;

/**
 * Coordinates header rewriting, active request tracking, streaming forwarding,
 * outcome recording, and sanitized error responses for a single proxied request.
 */
export class ProxyEngine {
  private readonly logger: AppLogger;
  private readonly routing: RoutingConfig;
  private readonly trustedProxies: ReadonlySet<string>;
  private readonly connectionPool: ConnectionPoolConfig;
  private readonly defaultUpstreamTimeoutMs: number;

  public constructor(options: ProxyEngineOptions) {
    this.logger = options.logger;
    this.routing = options.routing;
    this.trustedProxies = options.trustedProxies;
    this.connectionPool = options.connectionPool ?? DEFAULT_CONFIG.connectionPool;
    this.defaultUpstreamTimeoutMs =
      options.upstreamTimeoutMs ??
      options.connectionPool?.responseTimeoutMs ??
      DEFAULT_UPSTREAM_TIMEOUT_MS;
  }

  public async proxy(options: ProxyDispatchOptions): Promise<ProxyDispatchResult> {
    const { req, res, backend, requestId } = options;
    const startNs = process.hrtime.bigint();
    const rawUrl = req.url ?? '/';
    const isEncrypted =
      'encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted);

    const upstreamHeaders = buildUpstreamHeaders({
      incomingHeaders: req.headers,
      backend: {
        host: backend.host,
        port: backend.port,
        protocol: backend.protocol,
      },
      requestId,
      peerAddress: req.socket.remoteAddress,
      isEncrypted,
      preserveHost: this.routing.preserveHost,
      trustedProxies: this.trustedProxies,
    });

    const upstreamPath = rewriteRequestPath(rawUrl, {
      stripPrefix: this.routing.pathRewrite.stripPrefix,
      backendBasePath: backend.basePath,
    });

    const timeoutMs = options.timeoutMs ?? this.defaultUpstreamTimeoutMs;
    const timeoutManager = new TimeoutManager({
      connectTimeoutMs: this.connectionPool.connectTimeoutMs,
      responseTimeoutMs: timeoutMs,
      idleSocketTimeoutMs: this.connectionPool.idleSocketTimeoutMs,
    });
    const shouldRetryStatus = options.shouldRetryStatus;
    let bodyBytesForwarded = 0;
    backend.incrementActiveRequests();

    try {
      const forwardOptions = {
        req,
        res,
        backend,
        requestId,
        upstreamPath,
        headers: upstreamHeaders,
        timeoutMs,
        agent: options.agent ?? backend.getAgent(),
        timeoutManager,
        onBodyBytes: (chunkBytes: number) => {
          bodyBytesForwarded += chunkBytes;
        },
        ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
        ...(options.closeConnection === true ? { closeConnection: true } : {}),
        ...(shouldRetryStatus !== undefined
          ? {
              shouldRetryStatus: (statusCode: number) =>
                bodyBytesForwarded === 0 && shouldRetryStatus(statusCode),
            }
          : {}),
      };

      const result = await forwardRequest(forwardOptions);
      const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));
      const bodyStreamStarted = result.bodyBytesForwarded > 0;

      if (result.outcome === 'client_aborted') {
        this.logger.debug(
          { requestId, backendId: backend.id, durationMs },
          'Client aborted proxied request',
        );
        return {
          backendId: backend.id,
          statusCode: result.statusCode,
          durationMs,
          outcome: 'client_aborted',
          bodyBytesForwarded: result.bodyBytesForwarded,
          bodyStreamStarted,
          retryable: false,
        };
      }

      if (result.outcome === 'retry_status') {
        backend.recordFailure(durationMs);
        this.logger.warn(
          {
            requestId,
            backendId: backend.id,
            method: req.method ?? 'GET',
            upstreamPath,
            statusCode: result.statusCode,
            durationMs,
          },
          'Upstream returned retryable status code; suppressing response for retry',
        );
        return {
          backendId: backend.id,
          statusCode: result.statusCode,
          durationMs,
          outcome: 'retry_status',
          bodyBytesForwarded: result.bodyBytesForwarded,
          bodyStreamStarted,
          retryable: !bodyStreamStarted,
        };
      }

      if (result.statusCode >= 500) {
        backend.recordFailure(durationMs);
      } else {
        backend.recordSuccess(durationMs);
      }

      this.logger.info(
        {
          requestId,
          backendId: backend.id,
          method: req.method ?? 'GET',
          upstreamPath,
          statusCode: result.statusCode,
          durationMs,
        },
        'Proxied HTTP request completed',
      );

      return {
        backendId: backend.id,
        statusCode: result.statusCode,
        durationMs,
        outcome: 'completed',
        bodyBytesForwarded: result.bodyBytesForwarded,
        bodyStreamStarted,
        retryable: false,
      };
    } catch (error) {
      const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));
      const bodyStreamStarted = bodyBytesForwarded > 0;

      if (error instanceof ClientDisconnectedError) {
        this.logger.debug(
          { requestId, backendId: backend.id, durationMs },
          'Client disconnected before backend response completed',
        );
        return {
          backendId: backend.id,
          statusCode: res.statusCode,
          durationMs,
          outcome: 'client_aborted',
          bodyBytesForwarded,
          bodyStreamStarted,
          retryable: false,
        };
      }

      if (error instanceof PayloadTooLargeError) {
        const errorSent = sendProxyError(res, error, requestId, true);
        if (!errorSent && !res.writableEnded && !res.destroyed) {
          res.destroy();
        }
        this.logger.warn(
          {
            requestId,
            backendId: backend.id,
            errorCode: error.code,
            statusCode: error.statusCode,
            headersAlreadySent: !errorSent,
            durationMs,
          },
          'Request payload exceeded streaming limit during proxy forwarding',
        );
        return {
          backendId: backend.id,
          statusCode: errorSent ? error.statusCode : res.statusCode,
          durationMs,
          outcome: 'client_rejected',
          bodyBytesForwarded,
          bodyStreamStarted,
          retryable: false,
          mappedError: error,
        };
      }

      backend.recordFailure(durationMs);
      const mapped = mapUpstreamError(error);
      const errorType = classifyUpstreamErrorType(error);
      const canSuppress =
        options.suppressErrorResponse === true &&
        !res.headersSent &&
        !res.writableEnded &&
        !res.destroyed;

      if (canSuppress) {
        this.logger.warn(
          {
            requestId,
            backendId: backend.id,
            errorCode: mapped.code,
            errorType,
            statusCode: mapped.statusCode,
            durationMs,
            errMessage: error instanceof Error ? error.message : String(error),
          },
          'Proxied attempt failed; error response suppressed for retry evaluation',
        );
        return {
          backendId: backend.id,
          statusCode: mapped.statusCode,
          durationMs,
          outcome: 'upstream_error',
          bodyBytesForwarded,
          bodyStreamStarted,
          retryable: !bodyStreamStarted,
          mappedError: mapped,
          errorType,
        };
      }

      const errorSent = sendProxyError(res, mapped, requestId, options.closeConnection === true);

      this.logger.warn(
        {
          requestId,
          backendId: backend.id,
          errorCode: mapped.code,
          errorType,
          statusCode: mapped.statusCode,
          headersAlreadySent: !errorSent,
          durationMs,
          errMessage: error instanceof Error ? error.message : String(error),
        },
        'Proxied request failed',
      );

      return {
        backendId: backend.id,
        statusCode: errorSent ? mapped.statusCode : res.statusCode,
        durationMs,
        outcome: 'upstream_error',
        bodyBytesForwarded,
        bodyStreamStarted,
        retryable: false,
        mappedError: mapped,
        errorType,
      };
    } finally {
      backend.decrementActiveRequests();
    }
  }
}
