import type { ServerResponse } from 'node:http';

import {
  BadGatewayError,
  CircuitOpenError,
  GatewayTimeoutError,
  NexusError,
  ServiceUnavailableError,
} from '../utils/errors.js';

export type ProxyErrorType = 'connect' | 'timeout' | 'reset' | 'bad_response' | 'no_backend';

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ERR_HTTP_REQUEST_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

const RESET_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

/**
 * Classifies an upstream or routing error into one of the Prometheus `nexuslb_proxy_errors_total`
 * failure categories, inspecting wrapped `cause` chains when present.
 */
export function classifyUpstreamErrorType(error: unknown): ProxyErrorType {
  if (error instanceof ServiceUnavailableError || error instanceof CircuitOpenError) {
    return 'no_backend';
  }
  if (error instanceof GatewayTimeoutError) {
    return 'timeout';
  }

  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof ServiceUnavailableError || current instanceof CircuitOpenError) {
      return 'no_backend';
    }
    if (current instanceof GatewayTimeoutError) {
      return 'timeout';
    }

    const nodeError = current as NodeJS.ErrnoException;
    const code = typeof nodeError.code === 'string' ? nodeError.code : undefined;

    if (code !== undefined) {
      if (TIMEOUT_ERROR_CODES.has(code)) {
        return 'timeout';
      }
      if (CONNECT_ERROR_CODES.has(code)) {
        return 'connect';
      }
      if (RESET_ERROR_CODES.has(code)) {
        return 'reset';
      }
      if (code.startsWith('HPE_')) {
        return 'bad_response';
      }
    }

    if (current instanceof Error && current.message.toLowerCase().includes('socket hang up')) {
      return 'reset';
    }

    current = current instanceof Error ? current.cause : undefined;
  }

  return 'bad_response';
}

/**
 * Maps low-level Node.js upstream socket/HTTP errors into sanitized domain errors
 * suitable for returning to clients without exposing internal network details.
 */
export function mapUpstreamError(error: unknown): NexusError {
  if (error instanceof NexusError) {
    return error;
  }

  const nodeError = error as NodeJS.ErrnoException | undefined;
  const code = nodeError?.code;
  if (code !== undefined && TIMEOUT_ERROR_CODES.has(code)) {
    return new GatewayTimeoutError('Upstream server timed out', error);
  }

  return new BadGatewayError('Upstream server failed to respond', error);
}

/**
 * Sends a sanitized JSON error response if response headers have not yet been sent.
 * Returns true if the error response was written, false if the response had already started.
 */
export function sendProxyError(
  res: ServerResponse,
  error: NexusError,
  requestId: string,
  closeConnection = false,
): boolean {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return false;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Request-Id': requestId,
  };
  if (closeConnection) {
    headers['Connection'] = 'close';
  }

  const payload = JSON.stringify({
    error: {
      code: error.code,
      message: error.message,
      requestId,
    },
  });

  res.writeHead(error.statusCode, headers);
  res.end(payload);
  return true;
}
