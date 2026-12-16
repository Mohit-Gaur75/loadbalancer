import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';

import type { Backend } from '../backend/backend.js';
import { TimeoutManager } from '../resilience/timeout-manager.js';
import { PayloadTooLargeError } from '../utils/errors.js';
import { relayUpstreamResponse } from './response-handler.js';

export interface ForwardRequestOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly backend: Backend;
  readonly requestId: string;
  readonly upstreamPath: string;
  readonly headers: OutgoingHttpHeaders;
  readonly timeoutMs: number;
  readonly maxBodyBytes?: number;
  readonly agent?: http.Agent | https.Agent;
  readonly timeoutManager?: TimeoutManager;
  readonly closeConnection?: boolean;
  readonly shouldRetryStatus?: (statusCode: number) => boolean;
  readonly onBodyBytes?: (chunkBytes: number) => void;
}

export interface ForwardRequestResult {
  readonly statusCode: number;
  readonly outcome: 'completed' | 'client_aborted' | 'retry_status';
  readonly bodyBytesForwarded: number;
}

export class ClientDisconnectedError extends Error {
  public constructor() {
    super('Client disconnected during upstream request');
    this.name = 'ClientDisconnectedError';
  }
}

function isBodylessRequest(req: IncomingMessage): boolean {
  if (req.readableEnded) {
    return true;
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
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
    agent: options.agent ?? backend.getAgent(),
  };

  const activeTimeoutManager =
    options.timeoutManager ??
    new TimeoutManager({
      connectTimeoutMs: timeoutMs,
      responseTimeoutMs: timeoutMs,
      idleSocketTimeoutMs: timeoutMs,
    });

  return new Promise<ForwardRequestResult>((resolve, reject) => {
    let settled = false;
    let responseStarted = false;
    let bodyBytesForwarded = 0;

    const proxyReq = requestFn(requestOptions);
    let timeoutCleanup: (() => void) | null = null;
    let byteCounter: Transform | null = null;

    const ignoreLateError = (): void => {
      // Absorb teardown-induced errors (e.g. socket hang up after proxyReq.destroy()).
    };

    const onReqData = (chunk: Buffer): void => {
      bodyBytesForwarded += chunk.length;
      options.onBodyBytes?.(chunk.length);
    };

    const onByteCounterError = (error: Error): void => {
      fail(error);
    };

    const cleanup = (): void => {
      timeoutCleanup?.();
      proxyReq.setTimeout(0);
      proxyReq.off('response', onResponse);
      proxyReq.off('error', onProxyReqError);
      proxyReq.on('error', ignoreLateError);
      proxyReq.once('close', () => {
        proxyReq.off('error', ignoreLateError);
      });
      if (byteCounter !== null) {
        req.unpipe(byteCounter);
        byteCounter.unpipe(proxyReq);
        byteCounter.off('error', onByteCounterError);
        byteCounter.on('error', ignoreLateError);
        if (!byteCounter.destroyed) {
          byteCounter.destroy();
        }
        byteCounter.once('close', () => {
          byteCounter?.off('error', ignoreLateError);
        });
      }
      req.off('data', onReqData);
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
      res.off('close', onResClose);
      const relayOptions = {
        proxyRes,
        res,
        requestId,
        ...(options.closeConnection === true ? { closeConnection: true } : {}),
        ...(options.shouldRetryStatus !== undefined
          ? { shouldRetryStatus: options.shouldRetryStatus }
          : {}),
      };

      void relayUpstreamResponse(relayOptions).then((relayResult) => {
        if (relayResult.outcome === 'upstream_error') {
          fail(relayResult.error ?? new Error('Upstream response stream failed'));
          return;
        }
        succeed({
          statusCode: relayResult.statusCode,
          outcome: relayResult.outcome,
          bodyBytesForwarded,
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
        succeed({ statusCode: res.statusCode, outcome: 'client_aborted', bodyBytesForwarded });
      }
    };

    const timeoutController = activeTimeoutManager.attach({
      proxyReq,
      onTimeout: (timeoutError) => {
        if (!settled) {
          proxyReq.destroy(timeoutError);
          fail(timeoutError);
        }
      },
    });
    timeoutCleanup = timeoutController.cleanup;

    proxyReq.once('response', onResponse);
    proxyReq.on('error', onProxyReqError);
    req.on('error', onReqError);
    req.once('close', onReqClose);
    res.once('close', onResClose);

    if (isBodylessRequest(req)) {
      proxyReq.end();
    } else if (options.maxBodyBytes !== undefined) {
      const limitBytes = options.maxBodyBytes;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bodyBytesForwarded += chunk.length;
          options.onBodyBytes?.(chunk.length);
          if (bodyBytesForwarded > limitBytes) {
            req.pause();
            const payloadError = new PayloadTooLargeError(limitBytes);
            fail(payloadError);
            callback(payloadError);
            return;
          }
          callback(null, chunk);
        },
      });
      byteCounter = counter;
      counter.on('error', onByteCounterError);
      req.pipe(counter).pipe(proxyReq);
    } else {
      // Stream request body chunks directly with Node's built-in backpressure handling.
      req.on('data', onReqData);
      req.pipe(proxyReq);
    }
  });
}
