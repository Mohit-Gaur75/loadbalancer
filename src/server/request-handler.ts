import type {
  IncomingHttpHeaders,
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from 'node:http';

import type { Backend } from '../backend/backend.js';
import type { AppLogger } from '../logging/logger.js';
import type { MetricsCollector } from '../metrics/metrics-collector.js';
import { classifyUpstreamErrorType, sendProxyError } from '../proxy/error-handler.js';
import { resolveClientIp } from '../proxy/header-manager.js';
import type { ProxyDispatchResult, ProxyEngine } from '../proxy/proxy-engine.js';
import type { CircuitBreakerRegistry } from '../resilience/circuit-breaker.js';
import type { TokenBucketRateLimiter } from '../resilience/rate-limiter.js';
import type { RetryPolicy } from '../resilience/retry-policy.js';
import type { ParsedRequestDetails, QueryParams } from '../types/request.types.js';
import {
  BadGatewayError,
  BadRequestError,
  GatewayTimeoutError,
  NexusError,
  PayloadTooLargeError,
  RateLimitError,
  ServiceUnavailableError,
} from '../utils/errors.js';
import { resolveRequestId } from '../utils/request-id.js';

const SENSITIVE_ECHO_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const CONTENT_LENGTH_PATTERN = /^\d+$/;
const EMPTY_TRUSTED_PROXIES: ReadonlySet<string> = new Set();

export interface RequestHandlerOptions {
  readonly logger: AppLogger;
  readonly maxBodyBytes: number;
  readonly startedAtMs?: number;
  readonly isDraining?: () => boolean;
}

export interface ParsedTarget {
  readonly pathname: string;
  readonly query: QueryParams;
}

class ClientAbortedError extends Error {
  public constructor() {
    super('Client disconnected before completing request');
    this.name = 'ClientAbortedError';
  }
}

/**
 * Validates and parses an origin-form HTTP request target while blocking open-proxy absolute URIs.
 */
export function parseRequestTarget(rawUrl: string | undefined): ParsedTarget {
  if (rawUrl === undefined || rawUrl.length === 0 || CONTROL_CHAR_PATTERN.test(rawUrl)) {
    throw new BadRequestError('Missing or malformed request URL');
  }

  if (rawUrl === '*') {
    return { pathname: '*', query: {} };
  }

  if (!rawUrl.startsWith('/')) {
    throw new BadRequestError('Absolute-form proxy URIs are not permitted');
  }

  let parsed: URL;
  try {
    // Prefix with a fixed synthetic origin so leading "//" stays a pathname and never switches host.
    parsed = new URL(`http://nexuslb.local${rawUrl}`);
  } catch (error) {
    throw new BadRequestError('Unable to parse request URL', error);
  }

  const query: Record<string, string | string[]> = {};
  for (const [key, value] of parsed.searchParams.entries()) {
    const existing = query[key];
    if (existing === undefined) {
      query[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      query[key] = [existing, value];
    }
  }

  return {
    pathname: parsed.pathname,
    query,
  };
}

/**
 * Validates a Content-Length header if present, rejecting duplicates or non-integer values.
 */
export function parseContentLengthHeader(header: string | string[] | undefined): number | null {
  if (header === undefined) {
    return null;
  }
  if (Array.isArray(header)) {
    throw new BadRequestError('Duplicate Content-Length headers are not permitted');
  }
  const trimmed = header.trim();
  if (!CONTENT_LENGTH_PATTERN.test(trimmed)) {
    throw new BadRequestError('Invalid Content-Length header');
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BadRequestError('Invalid Content-Length value');
  }
  return value;
}

/**
 * Redacts sensitive header values before echoing parsed request details.
 */
export function sanitizeHeadersForEcho(
  headers: IncomingHttpHeaders,
): Record<string, string | readonly string[] | undefined> {
  const sanitized: Record<string, string | readonly string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_ECHO_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Reads an incoming request body stream up to maxBodyBytes without crashing on premature close.
 */
export function readBoundedBody(req: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const declaredLength = parseContentLengthHeader(req.headers['content-length']);
  if (declaredLength !== null && declaredLength > maxBodyBytes) {
    return Promise.reject(new PayloadTooLargeError(maxBodyBytes));
  }

  if (req.complete && !req.readable) {
    return Promise.resolve(Buffer.alloc(0));
  }

  return new Promise<Buffer>((resolve, reject) => {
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
      if (totalBytes > maxBodyBytes) {
        // Keep the socket alive briefly so the HTTP 413 response can flush cleanly.
        req.pause();
        fail(new PayloadTooLargeError(maxBodyBytes));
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
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (error: Error): void => {
      fail(new BadRequestError('Malformed request body stream', error));
    };

    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(new ClientAbortedError());
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  closeConnection = false,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (closeConnection) {
    headers['Connection'] = 'close';
  }

  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(body), () => {
    if (closeConnection && res.socket !== null && !res.socket.destroyed) {
      res.socket.end();
    }
  });
}

/**
 * Creates the Milestone 1 HTTP request listener that parses requests, validates bounds,
 * logs structured telemetry, and responds safely to malformed inputs.
 */
export function createBasicRequestHandler(options: RequestHandlerOptions): RequestListener {
  const { logger, maxBodyBytes } = options;
  const startedAtMs = options.startedAtMs ?? Date.now();

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const startNs = process.hrtime.bigint();
    const requestId = resolveRequestId(req.headers['x-request-id']);
    const reqLogger = logger.child({
      requestId,
      method: req.method ?? 'UNKNOWN',
      url: req.url ?? '',
      remoteAddress: req.socket.remoteAddress ?? 'unknown',
    });

    res.setHeader('X-Request-Id', requestId);

    let logged = false;
    const logCompletion = (outcome: string): void => {
      if (logged) {
        return;
      }
      logged = true;
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      reqLogger.info(
        {
          statusCode: res.statusCode,
          durationMs: Number(durationMs.toFixed(3)),
          outcome,
        },
        'HTTP request completed',
      );
    };

    res.once('finish', () => {
      logCompletion('completed');
    });
    res.once('close', () => {
      if (!res.writableFinished) {
        logCompletion('aborted');
      }
    });

    try {
      if (options.isDraining?.() === true) {
        reqLogger.warn('Rejecting request because server is draining');
        sendJson(
          res,
          503,
          {
            error: {
              code: 'SERVER_SHUTTING_DOWN',
              message: 'Server is shutting down',
              requestId,
            },
          },
          true,
        );
        return;
      }

      if (req.method === undefined || req.method.length === 0) {
        throw new BadRequestError('Missing HTTP method');
      }

      if (
        req.httpVersionMajor === 1 &&
        req.httpVersionMinor >= 1 &&
        (typeof req.headers.host !== 'string' || req.headers.host.trim().length === 0)
      ) {
        throw new BadRequestError('Missing or invalid Host header');
      }

      const target = parseRequestTarget(req.url);

      if (req.method === 'GET' && target.pathname === '/health') {
        sendJson(
          res,
          200,
          {
            status: 'ok',
            service: 'nexuslb',
            uptimeSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(2)),
            requestId,
          },
          options.isDraining?.() === true,
        );
        return;
      }

      const bodyBuffer = await readBoundedBody(req, maxBodyBytes);
      const details: ParsedRequestDetails = {
        requestId,
        method: req.method,
        url: req.url ?? target.pathname,
        pathname: target.pathname,
        query: target.query,
        headers: sanitizeHeadersForEcho(req.headers),
        bodyBytes: bodyBuffer.length,
        body: bodyBuffer.toString('utf8'),
      };

      sendJson(res, 200, details, options.isDraining?.() === true);
    } catch (error) {
      if (error instanceof ClientAbortedError) {
        reqLogger.debug('Client aborted request before completion');
        return;
      }

      if (error instanceof NexusError) {
        reqLogger.warn(
          { errorCode: error.code, statusCode: error.statusCode, errMessage: error.message },
          'Rejected invalid or oversized request',
        );
        sendJson(
          res,
          error.statusCode,
          {
            error: {
              code: error.code,
              message: error.message,
              requestId,
            },
          },
          error instanceof PayloadTooLargeError,
        );
        return;
      }

      reqLogger.error({ err: error }, 'Unhandled request error');
      sendJson(
        res,
        500,
        {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
            requestId,
          },
        },
        true,
      );
    }
  };

  return (req, res) => {
    void handleRequest(req, res);
  };
}

export interface ProxyRequestHandlerOptions {
  readonly logger: AppLogger;
  readonly proxyEngine: ProxyEngine;
  readonly selectBackend: (
    req: IncomingMessage,
    excludeIds?: ReadonlySet<string>,
  ) => Backend | undefined;
  readonly circuitBreakers?: CircuitBreakerRegistry;
  readonly rateLimiter?: TokenBucketRateLimiter;
  readonly retryPolicy?: RetryPolicy;
  readonly trustedProxies?: ReadonlySet<string>;
  readonly isDraining?: () => boolean;
  readonly maxBodyBytes?: number;
  readonly livenessPath?: string;
  readonly startedAtMs?: number;
  readonly metricsCollector?: MetricsCollector;
}

function acquireNextBackend(
  req: IncomingMessage,
  selectBackend: (req: IncomingMessage, excludeIds?: ReadonlySet<string>) => Backend | undefined,
  circuitBreakers: CircuitBreakerRegistry | undefined,
  excludeIds: Set<string>,
): { backend: Backend; epoch: number } | null {
  for (;;) {
    const candidate = selectBackend(req, excludeIds.size > 0 ? excludeIds : undefined);
    if (candidate === undefined) {
      return null;
    }

    if (circuitBreakers === undefined) {
      return { backend: candidate, epoch: 0 };
    }

    const acquire = circuitBreakers.tryAcquire(candidate.id);
    if (acquire.acquired) {
      return { backend: candidate, epoch: acquire.epoch };
    }

    if (excludeIds.has(candidate.id)) {
      return null;
    }
    excludeIds.add(candidate.id);
  }
}

function buildErrorForRetryStatus(statusCode: number): NexusError {
  if (statusCode === 503) {
    return new ServiceUnavailableError('Upstream backend unavailable');
  }
  if (statusCode === 504) {
    return new GatewayTimeoutError('Upstream server timed out');
  }
  return new BadGatewayError('Upstream server failed to respond');
}

/**
 * Creates the reverse-proxy HTTP request listener that validates incoming requests,
 * selects an eligible backend, enforces draining/open-proxy guards, and streams
 * traffic through ProxyEngine without buffering payloads.
 */
export function createProxyRequestHandler(options: ProxyRequestHandlerOptions): RequestListener {
  const { logger, proxyEngine, selectBackend, metricsCollector } = options;
  const startedAtMs = options.startedAtMs ?? Date.now();
  const livenessPath = options.livenessPath ?? '/__nexuslb/health';

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const startNs = process.hrtime.bigint();
    const method = (req.method ?? 'UNKNOWN').toUpperCase();
    let requestMetricRecorded = false;

    const recordHttpMetric = (statusCode: number, backendId: string): void => {
      if (requestMetricRecorded || metricsCollector === undefined) {
        return;
      }
      requestMetricRecorded = true;
      const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1_000_000_000;
      metricsCollector.recordHttpRequest({
        method,
        statusCode,
        backendId,
        durationSeconds,
      });
    };

    const requestId = resolveRequestId(req.headers['x-request-id']);
    const reqLogger = logger.child({
      requestId,
      method: req.method ?? 'UNKNOWN',
      url: req.url ?? '',
      remoteAddress: req.socket.remoteAddress ?? 'unknown',
    });

    res.setHeader('X-Request-Id', requestId);

    try {
      if (options.isDraining?.() === true) {
        reqLogger.warn('Rejecting request because server is draining');
        sendJson(
          res,
          503,
          {
            error: {
              code: 'SERVER_SHUTTING_DOWN',
              message: 'Server is shutting down',
              requestId,
            },
          },
          true,
        );
        recordHttpMetric(503, 'none');
        return;
      }

      if (req.method === undefined || req.method.length === 0) {
        throw new BadRequestError('Missing HTTP method');
      }

      if (
        req.httpVersionMajor === 1 &&
        req.httpVersionMinor >= 1 &&
        (typeof req.headers.host !== 'string' || req.headers.host.trim().length === 0)
      ) {
        throw new BadRequestError('Missing or invalid Host header');
      }

      const target = parseRequestTarget(req.url);
      const declaredLength = parseContentLengthHeader(req.headers['content-length']);
      if (
        options.maxBodyBytes !== undefined &&
        declaredLength !== null &&
        declaredLength > options.maxBodyBytes
      ) {
        throw new PayloadTooLargeError(options.maxBodyBytes);
      }

      if (req.method === 'GET' && target.pathname === livenessPath) {
        sendJson(
          res,
          200,
          {
            status: 'ok',
            service: 'nexuslb',
            uptimeSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(2)),
            requestId,
          },
          options.isDraining?.() === true,
        );
        recordHttpMetric(200, 'none');
        return;
      }

      if (options.rateLimiter !== undefined && options.rateLimiter.isEnabled()) {
        const clientIp = resolveClientIp(
          req.socket.remoteAddress,
          req.headers['x-forwarded-for'],
          options.trustedProxies ?? EMPTY_TRUSTED_PROXIES,
        );
        const decision = options.rateLimiter.consume(clientIp);
        res.setHeader('X-RateLimit-Limit', String(decision.limit));
        res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
        res.setHeader('X-RateLimit-Reset', String(decision.resetEpochSeconds));

        if (!decision.allowed) {
          res.setHeader('Retry-After', String(decision.retryAfterSeconds));
          metricsCollector?.recordRateLimitRejection(decision.scope);
          throw new RateLimitError({
            scope: decision.scope,
            limit: decision.limit,
            remaining: decision.remaining,
            resetEpochSeconds: decision.resetEpochSeconds,
            retryAfterSeconds: decision.retryAfterSeconds,
          });
        }
      }

      const circuitBreakers = options.circuitBreakers;
      const retryPolicy = options.retryPolicy;
      const canRetryMethod =
        retryPolicy !== undefined &&
        retryPolicy.isEnabled() &&
        retryPolicy.isMethodRetryable(req.method);
      const maxRetries = canRetryMethod ? retryPolicy.getMaxRetries() : 0;

      const excludeIds = new Set<string>();
      let lastSuppressedError: NexusError | null = null;
      let lastRetryStatusCode: number | null = null;
      let lastAttemptBackendId = 'none';

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (res.closed || res.destroyed || res.writableEnded) {
          recordHttpMetric(res.headersSent ? res.statusCode : 499, lastAttemptBackendId);
          return;
        }

        const acquired = acquireNextBackend(req, selectBackend, circuitBreakers, excludeIds);
        if (acquired === null) {
          if (attempt === 0) {
            metricsCollector?.recordProxyError('no_backend');
            throw new ServiceUnavailableError('No healthy backend servers available');
          }
          const fallbackError =
            lastSuppressedError ??
            (lastRetryStatusCode !== null
              ? buildErrorForRetryStatus(lastRetryStatusCode)
              : new ServiceUnavailableError('No healthy backend servers available'));
          sendProxyError(res, fallbackError, requestId, options.isDraining?.() === true);
          recordHttpMetric(fallbackError.statusCode, lastAttemptBackendId);
          return;
        }

        const { backend, epoch: acquiredEpoch } = acquired;
        lastAttemptBackendId = backend.id;
        const hasRemainingAttempts = canRetryMethod && attempt < maxRetries;

        let dispatchResult: ProxyDispatchResult;
        try {
          dispatchResult = await proxyEngine.proxy({
            req,
            res,
            backend,
            requestId,
            closeConnection: options.isDraining?.() === true,
            ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
            ...(hasRemainingAttempts
              ? {
                  suppressErrorResponse: true,
                  shouldRetryStatus: (statusCode: number) =>
                    retryPolicy.isStatusRetryable(statusCode),
                }
              : {}),
          });
        } catch (proxyError) {
          circuitBreakers?.releaseAbort(backend.id, acquiredEpoch);
          throw proxyError;
        }

        if (circuitBreakers !== undefined) {
          if (
            dispatchResult.outcome === 'client_aborted' ||
            dispatchResult.outcome === 'client_rejected'
          ) {
            circuitBreakers.releaseAbort(backend.id, acquiredEpoch);
          } else if (
            dispatchResult.outcome === 'upstream_error' ||
            dispatchResult.outcome === 'retry_status' ||
            circuitBreakers.isFailureStatusCode(dispatchResult.statusCode)
          ) {
            circuitBreakers.recordFailure(backend.id, acquiredEpoch);
          } else {
            circuitBreakers.recordSuccess(backend.id, acquiredEpoch);
          }
        }

        if (dispatchResult.outcome === 'upstream_error') {
          const errorType =
            dispatchResult.errorType ?? classifyUpstreamErrorType(dispatchResult.mappedError);
          metricsCollector?.recordProxyError(errorType);
        }

        if (attempt >= 1) {
          if (dispatchResult.outcome === 'completed') {
            metricsCollector?.recordRetry(
              backend.id,
              dispatchResult.statusCode >= 500 ? 'failure' : 'success',
            );
          } else if (
            dispatchResult.outcome === 'upstream_error' ||
            dispatchResult.outcome === 'retry_status'
          ) {
            metricsCollector?.recordRetry(backend.id, 'failure');
          }
        }

        if (
          dispatchResult.outcome === 'completed' ||
          dispatchResult.outcome === 'client_rejected'
        ) {
          recordHttpMetric(dispatchResult.statusCode, backend.id);
          return;
        }

        if (dispatchResult.outcome === 'client_aborted') {
          recordHttpMetric(res.headersSent ? dispatchResult.statusCode : 499, backend.id);
          return;
        }

        const canRetryNow =
          hasRemainingAttempts &&
          retryPolicy.canRetryAttempt({
            method: req.method,
            res,
            bodyBytesForwarded: dispatchResult.bodyBytesForwarded,
            attempt,
            ...(dispatchResult.outcome === 'upstream_error'
              ? { error: dispatchResult.mappedError }
              : { statusCode: dispatchResult.statusCode }),
          });

        if (!canRetryNow) {
          if (hasRemainingAttempts) {
            if (
              dispatchResult.outcome === 'upstream_error' &&
              dispatchResult.mappedError !== undefined
            ) {
              sendProxyError(
                res,
                dispatchResult.mappedError,
                requestId,
                options.isDraining?.() === true,
              );
            } else if (dispatchResult.outcome === 'retry_status') {
              const fallbackError = buildErrorForRetryStatus(dispatchResult.statusCode);
              sendProxyError(res, fallbackError, requestId, options.isDraining?.() === true);
              recordHttpMetric(fallbackError.statusCode, backend.id);
              return;
            }
          }
          recordHttpMetric(dispatchResult.statusCode, backend.id);
          return;
        }

        excludeIds.add(backend.id);
        if (dispatchResult.outcome === 'upstream_error') {
          lastSuppressedError =
            dispatchResult.mappedError ?? new BadGatewayError('Upstream server failed to respond');
          lastRetryStatusCode = null;
        } else {
          lastSuppressedError = null;
          lastRetryStatusCode = dispatchResult.statusCode;
        }

        const delayMs = retryPolicy.computeBackoffMs(attempt);
        if (delayMs > 0) {
          const sleepAbortController = new AbortController();
          const onSleepAbort = (): void => {
            if (!res.writableFinished) {
              sleepAbortController.abort(new Error('Client disconnected'));
            }
          };
          res.once('close', onSleepAbort);
          let slept: boolean;
          try {
            slept = await retryPolicy.sleep(delayMs, sleepAbortController.signal);
          } finally {
            res.off('close', onSleepAbort);
          }
          if (!slept) {
            recordHttpMetric(499, lastAttemptBackendId);
            return;
          }
        }
      }
    } catch (error) {
      if (error instanceof NexusError) {
        reqLogger.warn(
          { errorCode: error.code, statusCode: error.statusCode, errMessage: error.message },
          'Proxy request rejected',
        );
        sendJson(
          res,
          error.statusCode,
          {
            error: {
              code: error.code,
              message: error.message,
              requestId,
            },
          },
          error instanceof BadRequestError ||
            error instanceof PayloadTooLargeError ||
            error instanceof ServiceUnavailableError,
        );
        recordHttpMetric(error.statusCode, 'none');
        return;
      }

      reqLogger.error({ err: error }, 'Unhandled proxy request error');
      sendJson(
        res,
        500,
        {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
            requestId,
          },
        },
        true,
      );
      recordHttpMetric(500, 'none');
    }
  };

  return (req, res) => {
    void handleRequest(req, res);
  };
}
