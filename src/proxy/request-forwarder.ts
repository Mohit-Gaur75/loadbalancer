import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';

import type { Backend } from '../backend/backend.js';
import { GatewayTimeoutError } from '../utils/errors.js';
import { relayUpstreamResponse } from './response-handler.js';

export interface ForwardRequestOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly backend: Backend;
  readonly requestId: string;
  readonly upstreamPath: string;
  readonly headers: OutgoingHttpHeaders;
  readonly timeoutMs: number;
  readonly agent?: http.Agent | https.Agent;
  readonly closeConnection?: boolean;
}

export interface ForwardRequestResult {
  readonly statusCode: number;
  readonly outcome: 'completed' | 'client_aborted';
}

export class ClientDisconnectedError extends Error {
  public constructor() {
    super('Client disconnected during upstream request');
    this.name = 'ClientDisconnectedError';
  }
}

function isBodylessRequest(req: IncomingMessage): boolean {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }
  const contentLength = req.headers['content-length'];
  const hasContentLength =
    contentLength !== undefined && contentLength.trim() !== '' && contentLength.trim() !== '0';
  const hasTransferEncoding = req.headers['transfer-encoding'] !== undefined;
  return !hasContentLength && !hasTransferEncoding;
}

/**
 * Forwards an incoming HTTP request to the selected backend using streaming I/O
 * with backpressure, timeout enforcement, and client-disconnect cancellation.
 */
export function forwardRequest(options: ForwardRequestOptions): Promise<ForwardRequestResult> {
  const { req, res, backend, requestId, upstreamPath, headers, timeoutMs } = options;

  const requestFn = backend.protocol === 'https:' ? https.request : http.request;
  const requestOptions: http.RequestOptions = {
    protocol: backend.protocol,
    hostname: backend.host,
    port: backend.port,
    method: req.method ?? 'GET',
    path: upstreamPath,
    headers,
  };

  if (options.agent !== undefined) {
    requestOptions.agent = options.agent;
  }

  return new Promise<ForwardRequestResult>((resolve, reject) => {
    let settled = false;
    let responseStarted = false;

    const proxyReq = requestFn(requestOptions);

    const ignoreLateError = (): void => {
      // Absorb teardown-induced errors (e.g. socket hang up after proxyReq.destroy()).
    };

    const cleanup = (): void => {
      proxyReq.setTimeout(0);
      proxyReq.off('response', onResponse);
      proxyReq.off('error', onProxyReqError);
      proxyReq.on('error', ignoreLateError);
      proxyReq.once('close', () => {
        proxyReq.off('error', ignoreLateError);
      });
      req.off('error', onReqError);
      req.off('close', onReqClose);
      res.off('close', onResClose);
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (!proxyReq.destroyed) {
        proxyReq.destroy();
      }
      reject(error);
    };

    const succeed = (result: ForwardRequestResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const onResponse = (proxyRes: IncomingMessage): void => {
      responseStarted = true;
      const relayOptions =
        options.closeConnection === true
          ? { proxyRes, res, requestId, closeConnection: true }
          : { proxyRes, res, requestId };

      void relayUpstreamResponse(relayOptions).then((relayResult) => {
        if (relayResult.outcome === 'upstream_error') {
          fail(relayResult.error ?? new Error('Upstream response stream failed'));
          return;
        }
        succeed({
          statusCode: relayResult.statusCode,
          outcome: relayResult.outcome,
        });
      });
    };

    const onProxyReqError = (error: Error): void => {
      if (responseStarted && res.headersSent) {
        fail(error);
        return;
      }
      fail(error);
    };

    const onReqError = (error: Error): void => {
      fail(error);
    };

    const onReqClose = (): void => {
      // req emits 'close' once its body finishes reading; only treat as abort if incomplete.
      if (!req.complete && !responseStarted) {
        fail(new ClientDisconnectedError());
      }
    };

    const onResClose = (): void => {
      // Once response headers arrive, relayUpstreamResponse owns stream teardown and abort classification.
      if (!responseStarted && !res.writableFinished && !settled) {
        if (!proxyReq.destroyed) {
          proxyReq.destroy();
        }
        succeed({ statusCode: res.statusCode, outcome: 'client_aborted' });
      }
    };

    proxyReq.setTimeout(timeoutMs, () => {
      proxyReq.destroy(new GatewayTimeoutError('Upstream server timed out'));
    });

    proxyReq.once('response', onResponse);
    proxyReq.on('error', onProxyReqError);
    req.on('error', onReqError);
    req.once('close', onReqClose);
    res.once('close', onResClose);

    if (isBodylessRequest(req)) {
      proxyReq.end();
    } else {
      // Stream request body chunks directly with Node's built-in backpressure handling.
      req.pipe(proxyReq);
    }
  });
}
