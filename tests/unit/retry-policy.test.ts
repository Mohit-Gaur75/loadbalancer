import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClientDisconnectedError } from '../../src/proxy/request-forwarder.js';
import { RetryPolicy } from '../../src/resilience/retry-policy.js';
import type { RetryConfig } from '../../src/types/config.types.js';
import {
  BadGatewayError,
  BadRequestError,
  GatewayTimeoutError,
  PayloadTooLargeError,
} from '../../src/utils/errors.js';

const BASE_CONFIG: RetryConfig = {
  enabled: true,
  maxRetries: 2,
  baseDelayMs: 50,
  maxDelayMs: 500,
  jitter: true,
  retryableMethods: ['GET', 'HEAD', 'OPTIONS'],
  retryableStatusCodes: [502, 503, 504],
};

function createMockRes(
  overrides: Partial<Pick<ServerResponse, 'headersSent' | 'writableEnded' | 'destroyed'>> = {},
): Pick<ServerResponse, 'headersSent' | 'writableEnded' | 'destroyed'> {
  return {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('RetryPolicy', () => {
  it('filters idempotent methods and blocks non-idempotent methods by default', () => {
    const policy = new RetryPolicy({ config: BASE_CONFIG });

    expect(policy.isMethodRetryable('GET')).toBe(true);
    expect(policy.isMethodRetryable('get')).toBe(true);
    expect(policy.isMethodRetryable('HEAD')).toBe(true);
    expect(policy.isMethodRetryable('OPTIONS')).toBe(true);
    expect(policy.isMethodRetryable('POST')).toBe(false);
    expect(policy.isMethodRetryable('PATCH')).toBe(false);
    expect(policy.isMethodRetryable(undefined)).toBe(false);
  });

  it('classifies retryable upstream errors vs non-retryable client errors', () => {
    const policy = new RetryPolicy({ config: BASE_CONFIG });

    for (const code of [
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ESOCKETTIMEDOUT',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EPIPE',
      'UND_ERR_CONNECT_TIMEOUT',
    ]) {
      const err = Object.assign(new Error(code), { code });
      expect(policy.isErrorRetryable(err)).toBe(true);
    }

    expect(policy.isErrorRetryable(new BadGatewayError())).toBe(true);
    expect(policy.isErrorRetryable(new GatewayTimeoutError())).toBe(true);
    expect(policy.isErrorRetryable(new Error('socket hang up'))).toBe(true);

    expect(policy.isErrorRetryable(new ClientDisconnectedError())).toBe(false);
    expect(policy.isErrorRetryable(new PayloadTooLargeError(1024))).toBe(false);
    expect(policy.isErrorRetryable(new BadRequestError())).toBe(false);
  });

  it('enforces headersSent, bodyBytesForwarded, maxRetries, and status guards', () => {
    const policy = new RetryPolicy({ config: BASE_CONFIG });

    expect(
      policy.canRetryAttempt({
        method: 'GET',
        res: createMockRes(),
        bodyBytesForwarded: 0,
        attempt: 0,
        statusCode: 503,
      }),
    ).toBe(true);

    expect(
      policy.canRetryAttempt({
        method: 'GET',
        res: createMockRes(),
        bodyBytesForwarded: 0,
        attempt: 0,
        statusCode: 404,
      }),
    ).toBe(false);

    expect(
      policy.canRetryAttempt({
        method: 'GET',
        res: createMockRes({ headersSent: true }),
        bodyBytesForwarded: 0,
        attempt: 0,
        error: new BadGatewayError(),
      }),
    ).toBe(false);

    expect(
      policy.canRetryAttempt({
        method: 'GET',
        res: createMockRes(),
        bodyBytesForwarded: 12,
        attempt: 0,
        error: new BadGatewayError(),
      }),
    ).toBe(false);

    expect(
      policy.canRetryAttempt({
        method: 'GET',
        res: createMockRes(),
        bodyBytesForwarded: 0,
        attempt: 2,
        error: new BadGatewayError(),
      }),
    ).toBe(false);

    const disabled = new RetryPolicy({ config: { ...BASE_CONFIG, enabled: false } });
    expect(
      disabled.canRetryAttempt({
        method: 'GET',
        res: createMockRes(),
        bodyBytesForwarded: 0,
        attempt: 0,
        statusCode: 503,
      }),
    ).toBe(false);
  });

  it('computes capped exponential backoff with deterministic jitter bounds', () => {
    const noJitter = new RetryPolicy({
      config: { ...BASE_CONFIG, jitter: false, baseDelayMs: 50, maxDelayMs: 150 },
    });
    expect(noJitter.computeBackoffMs(0)).toBe(50);
    expect(noJitter.computeBackoffMs(1)).toBe(100);
    expect(noJitter.computeBackoffMs(2)).toBe(150);
    expect(noJitter.computeBackoffMs(5)).toBe(150);

    const minJitter = new RetryPolicy({
      config: { ...BASE_CONFIG, jitter: true, baseDelayMs: 50, maxDelayMs: 500 },
      random: () => 0,
    });
    expect(minJitter.computeBackoffMs(0)).toBe(0);
    expect(minJitter.computeBackoffMs(1)).toBe(0);

    const maxJitter = new RetryPolicy({
      config: { ...BASE_CONFIG, jitter: true, baseDelayMs: 50, maxDelayMs: 500 },
      random: () => 0.9999,
    });
    expect(maxJitter.computeBackoffMs(0)).toBe(50);
    expect(maxJitter.computeBackoffMs(1)).toBe(100);
    expect(maxJitter.computeBackoffMs(4)).toBe(500);
  });

  it('cancels backoff sleep immediately when AbortSignal aborts', async () => {
    vi.useFakeTimers();
    const policy = new RetryPolicy({ config: BASE_CONFIG });
    const controller = new AbortController();

    const sleepPromise = policy.sleep(500, controller.signal);
    controller.abort(new Error('client closed'));
    await expect(sleepPromise).resolves.toBe(false);

    const completedSleep = policy.sleep(100);
    vi.advanceTimersByTime(100);
    await expect(completedSleep).resolves.toBe(true);
  });
});
