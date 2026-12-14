import type { ServerResponse } from 'node:http';

import { BadGatewayError, GatewayTimeoutError, NexusError } from '../utils/errors.js';

const TIMEOUT_ERROR_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_HTTP_REQUEST_TIMEOUT']);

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
