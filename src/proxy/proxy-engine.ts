import type http from 'node:http';
import type https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Backend } from '../backend/backend.js';
import type { AppLogger } from '../logging/logger.js';
import type { RoutingConfig } from '../types/config.types.js';
import { mapUpstreamError, sendProxyError } from './error-handler.js';
import { buildUpstreamHeaders, rewriteRequestPath } from './header-manager.js';
import { ClientDisconnectedError, forwardRequest } from './request-forwarder.js';

export interface ProxyEngineOptions {
  readonly logger: AppLogger;
  readonly routing: RoutingConfig;
  readonly trustedProxies: ReadonlySet<string>;
  readonly upstreamTimeoutMs?: number;
}

export interface ProxyDispatchOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly backend: Backend;
  readonly requestId: string;
  readonly agent?: http.Agent | https.Agent;
  readonly closeConnection?: boolean;
  readonly timeoutMs?: number;
}

export type ProxyDispatchOutcome = 'completed' | 'client_aborted' | 'upstream_error';

export interface ProxyDispatchResult {
  readonly backendId: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly outcome: ProxyDispatchOutcome;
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
  private readonly defaultUpstreamTimeoutMs: number;

  public constructor(options: ProxyEngineOptions) {
    this.logger = options.logger;
    this.routing = options.routing;
    this.trustedProxies = options.trustedProxies;
    this.defaultUpstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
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
        ...(options.agent !== undefined ? { agent: options.agent } : {}),
        ...(options.closeConnection === true ? { closeConnection: true } : {}),
      };

      const result = await forwardRequest(forwardOptions);
      const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));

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
      };
    } catch (error) {
      const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));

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
        };
      }

      backend.recordFailure(durationMs);
      const mapped = mapUpstreamError(error);
      const errorSent = sendProxyError(res, mapped, requestId, options.closeConnection === true);

      this.logger.warn(
        {
          requestId,
          backendId: backend.id,
          errorCode: mapped.code,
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
      };
    } finally {
      backend.decrementActiveRequests();
    }
  }
}
