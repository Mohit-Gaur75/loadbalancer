import type { ServerResponse } from 'node:http';

import { ClientDisconnectedError } from '../proxy/request-forwarder.js';
import type { RetryConfig } from '../types/config.types.js';
import {
  BadGatewayError,
  BadRequestError,
  GatewayTimeoutError,
  PayloadTooLargeError,
} from '../utils/errors.js';

const RETRYABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_HTTP_REQUEST_TIMEOUT',
]);

export interface RetryPolicyOptions {
  readonly config: RetryConfig;
  readonly random?: () => number;
}

export interface RetryEligibilityInput {
  readonly method: string | undefined;
  readonly res: Pick<ServerResponse, 'headersSent' | 'writableEnded' | 'destroyed'>;
  readonly bodyBytesForwarded: number;
  readonly attempt: number;
  readonly error?: unknown;
  readonly statusCode?: number;
}

/**
 * Evaluates retry eligibility (idempotent methods, pre-headersSent & zero-body-stream guards,
 * upstream error/status classification) and computes cancellable exponential backoff with jitter.
 */
export class RetryPolicy {
  private readonly config: RetryConfig;
  private readonly random: () => number;
  private readonly retryableMethods: ReadonlySet<string>;
  private readonly retryableStatusCodes: ReadonlySet<number>;

  public constructor(options: RetryPolicyOptions) {
    this.config = options.config;
    this.random = options.random ?? Math.random;
    this.retryableMethods = new Set(
      options.config.retryableMethods.map((method) => method.toUpperCase()),
    );
    this.retryableStatusCodes = new Set(options.config.retryableStatusCodes);
  }

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public getMaxRetries(): number {
    return this.config.maxRetries;
  }

  public isMethodRetryable(method: string | undefined): boolean {
    if (method === undefined || method.length === 0) {
      return false;
    }
    return this.retryableMethods.has(method.toUpperCase());
  }

  public isStatusRetryable(statusCode: number): boolean {
    return this.retryableStatusCodes.has(statusCode);
  }

  public isErrorRetryable(error: unknown): boolean {
    if (
      error instanceof ClientDisconnectedError ||
      error instanceof PayloadTooLargeError ||
      error instanceof BadRequestError
    ) {
      return false;
    }

    if (error instanceof BadGatewayError || error instanceof GatewayTimeoutError) {
      return true;
    }

    const nodeError = error as NodeJS.ErrnoException | undefined;
    if (nodeError?.code !== undefined && RETRYABLE_ERROR_CODES.has(nodeError.code)) {
      return true;
    }

    if (error instanceof Error && error.message === 'socket hang up') {
      return true;
    }

    return false;
  }

  public canRetryAttempt(input: RetryEligibilityInput): boolean {
    if (!this.config.enabled) {
      return false;
    }
    if (input.attempt >= this.config.maxRetries) {
      return false;
    }
    if (!this.isMethodRetryable(input.method)) {
      return false;
    }
    if (input.res.headersSent || input.res.writableEnded || input.res.destroyed) {
      return false;
    }
    if (input.bodyBytesForwarded > 0) {
      return false;
    }
    if (input.error !== undefined) {
      return this.isErrorRetryable(input.error);
    }
    if (input.statusCode !== undefined) {
      return this.isStatusRetryable(input.statusCode);
    }
    return false;
  }

  public computeBackoffMs(attemptIndex: number): number {
    const safeAttempt = Math.max(0, attemptIndex);
    const cap = Math.min(this.config.maxDelayMs, this.config.baseDelayMs * 2 ** safeAttempt);
    if (!this.config.jitter) {
      return cap;
    }
    const raw = this.random();
    const clampedRandom = Number.isFinite(raw) ? Math.min(Math.max(0, raw), 0.999999999999) : 0;
    return Math.min(cap, Math.max(0, Math.floor(clampedRandom * (cap + 1))));
  }

  /**
   * Waits for `ms` milliseconds unless `signal` aborts first.
   * Returns true if the full delay elapsed, or false if aborted.
   */
  public sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.resolve(false);
    }
    if (ms <= 0) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve(false);
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve(true);
      }, ms);
      timer.unref();

      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
