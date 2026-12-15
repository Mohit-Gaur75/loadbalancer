import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

import { buildDownstreamHeaders } from './header-manager.js';

export interface RelayResponseOptions {
  readonly proxyRes: IncomingMessage;
  readonly res: ServerResponse;
  readonly requestId: string;
  readonly closeConnection?: boolean;
  readonly shouldRetryStatus?: (statusCode: number) => boolean;
}

export interface RelayResponseResult {
  readonly statusCode: number;
  readonly outcome: 'completed' | 'client_aborted' | 'upstream_error' | 'retry_status';
  readonly error?: Error;
}

/**
 * Streams an upstream backend response back to the client using stream/promises pipeline()
 * for automatic backpressure propagation and deterministic error/close teardown.
 */
export async function relayUpstreamResponse(
  options: RelayResponseOptions,
): Promise<RelayResponseResult> {
  const { proxyRes, res, requestId, shouldRetryStatus } = options;
  const statusCode = proxyRes.statusCode ?? 502;

  if (shouldRetryStatus?.(statusCode) === true) {
    proxyRes.on('error', () => {
      // Ignore drain errors while discarding a retryable upstream response.
    });
    proxyRes.resume();
    return { statusCode, outcome: 'retry_status' };
  }

  const headers = buildDownstreamHeaders(proxyRes.headers, requestId);

  if (options.closeConnection === true) {
    headers['connection'] = 'close';
  }

  if (res.writableEnded || res.destroyed) {
    proxyRes.destroy();
    return { statusCode, outcome: 'client_aborted' };
  }

  res.writeHead(statusCode, headers);

  const state = {
    clientClosedEarly: false,
    upstreamAbortedEarly: false,
  };

  const onProxyResAborted = (): void => {
    state.upstreamAbortedEarly = true;
  };

  const onProxyResError = (): void => {
    state.upstreamAbortedEarly = true;
  };

  const onResClose = (): void => {
    if (!res.writableFinished && !state.upstreamAbortedEarly) {
      state.clientClosedEarly = true;
    }
  };

  proxyRes.once('aborted', onProxyResAborted);
  proxyRes.once('error', onProxyResError);
  res.once('close', onResClose);

  try {
    await pipeline(proxyRes, res);
    return { statusCode, outcome: 'completed' };
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));

    if (state.upstreamAbortedEarly) {
      return { statusCode, outcome: 'upstream_error', error: normalizedError };
    }

    if (state.clientClosedEarly) {
      return { statusCode, outcome: 'client_aborted', error: normalizedError };
    }

    return { statusCode, outcome: 'upstream_error', error: normalizedError };
  } finally {
    proxyRes.off('aborted', onProxyResAborted);
    proxyRes.off('error', onProxyResError);
    res.off('close', onResClose);
  }
}
