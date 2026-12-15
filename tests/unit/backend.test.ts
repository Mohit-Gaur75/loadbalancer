import http from 'node:http';
import https from 'node:https';
import { describe, expect, it, vi } from 'vitest';

import { Backend, parseBackendEndpoint } from '../../src/backend/backend.js';
import { isBackendRoutable, ResponseTimeTracker } from '../../src/backend/backend-status.js';
import { ConfigError } from '../../src/utils/errors.js';

describe('parseBackendEndpoint', () => {
  it('parses http and https URLs with explicit or default ports and base paths', () => {
    expect(parseBackendEndpoint('http://localhost:3001/')).toEqual({
      protocol: 'http:',
      host: 'localhost',
      port: 3001,
      basePath: '',
      baseUrl: 'http://localhost:3001',
    });

    expect(parseBackendEndpoint('https://api.internal/v1/')).toEqual({
      protocol: 'https:',
      host: 'api.internal',
      port: 443,
      basePath: '/v1',
      baseUrl: 'https://api.internal/v1',
    });
  });

  it('rejects unsupported protocols, credentials, query strings, and invalid URLs', () => {
    expect(() => parseBackendEndpoint('not-a-url')).toThrow(ConfigError);
    expect(() => parseBackendEndpoint('ftp://localhost:21')).toThrow(ConfigError);
    expect(() => parseBackendEndpoint('http://user:pass@localhost:3001')).toThrow(ConfigError);
    expect(() => parseBackendEndpoint('http://localhost:3001?foo=bar')).toThrow(ConfigError);
    expect(() => parseBackendEndpoint('http://localhost:3001#frag')).toThrow(ConfigError);
  });
});

describe('ResponseTimeTracker', () => {
  it('tracks min, max, cumulative avg, EWMA, and last duration', () => {
    const tracker = new ResponseTimeTracker(0.5);
    expect(tracker.getStats()).toEqual({
      count: 0,
      minMs: null,
      maxMs: null,
      avgMs: null,
      ewmaMs: null,
      lastMs: null,
    });

    tracker.record(10);
    tracker.record(30);
    tracker.record(20);

    expect(tracker.getStats()).toEqual({
      count: 3,
      minMs: 10,
      maxMs: 30,
      avgMs: 20,
      ewmaMs: 20,
      lastMs: 20,
    });
  });
});

describe('Backend', () => {
  it('initializes with parsed endpoint details, active state, and zero counters', () => {
    const backend = new Backend({
      id: 'backend-1',
      url: 'http://127.0.0.1:3001/',
      weight: 3,
    });

    expect(backend.isEligible()).toBe(true);
    expect(backend.getSnapshot()).toEqual({
      id: 'backend-1',
      url: 'http://127.0.0.1:3001',
      protocol: 'http:',
      host: '127.0.0.1',
      port: 3001,
      basePath: '',
      weight: 3,
      healthStatus: 'HEALTHY',
      adminState: 'ACTIVE',
      activeRequests: 0,
      totalRequests: 0,
      successCount: 0,
      failureCount: 0,
      responseTimeStats: {
        count: 0,
        minMs: null,
        maxMs: null,
        avgMs: null,
        ewmaMs: null,
        lastMs: null,
      },
      lastHealthCheckAt: null,
    });
  });

  it('tracks active requests without dropping below zero and records outcomes', () => {
    const backend = new Backend({ id: 'backend-2', url: 'http://localhost:3002', weight: 2 });

    backend.incrementActiveRequests();
    backend.incrementActiveRequests();
    expect(backend.getActiveRequests()).toBe(2);

    backend.decrementActiveRequests();
    backend.decrementActiveRequests();
    backend.decrementActiveRequests(); // should clamp at 0
    expect(backend.getActiveRequests()).toBe(0);

    backend.recordSuccess(12.5);
    backend.recordFailure(45.5);
    backend.recordFailure(); // e.g. immediate connect refusal without HTTP response time

    const snapshot = backend.getSnapshot();
    expect(snapshot.totalRequests).toBe(3);
    expect(snapshot.successCount).toBe(1);
    expect(snapshot.failureCount).toBe(2);
    expect(snapshot.responseTimeStats.count).toBe(2);
    expect(snapshot.responseTimeStats.avgMs).toBe(29);
  });

  it('controls eligibility via health status, admin state, and health check timestamps', () => {
    const backend = new Backend({ id: 'backend-3', url: 'http://localhost:3003', weight: 1 });
    const checkedAt = new Date('2026-12-12T10:00:00.000Z');

    backend.markHealthCheck('UNHEALTHY', checkedAt);
    expect(backend.isEligible()).toBe(false);
    expect(backend.getSnapshot().lastHealthCheckAt).toBe('2026-12-12T10:00:00.000Z');

    backend.markHealthCheck('HEALTHY', checkedAt);
    expect(backend.isEligible()).toBe(true);

    backend.setAdminState('DRAINING');
    expect(backend.isEligible()).toBe(false);
    expect(isBackendRoutable('HEALTHY', 'DISABLED')).toBe(false);

    backend.setWeight(5);
    expect(backend.getWeight()).toBe(5);
    expect(() => {
      backend.setWeight(0);
    }).toThrow(ConfigError);
  });

  it('creates isolated http/https Agents, reports pool stats, and destroys pool cleanly', () => {
    const httpBackend = new Backend(
      { id: 'b-http', url: 'http://127.0.0.1:3001', weight: 1 },
      {
        keepAlive: true,
        maxSocketsPerBackend: 25,
        maxFreeSocketsPerBackend: 5,
        idleSocketTimeoutMs: 10_000,
        connectTimeoutMs: 1_000,
        responseTimeoutMs: 5_000,
      },
    );
    const httpAgent = httpBackend.getAgent();
    expect(httpAgent).toBeInstanceOf(http.Agent);
    expect(httpAgent.maxSockets).toBe(25);
    expect(httpAgent.maxFreeSockets).toBe(5);
    expect(httpBackend.getPoolStats()).toEqual({
      activeSockets: 0,
      freeSockets: 0,
      pendingRequests: 0,
    });

    const destroySpy = vi.spyOn(httpAgent, 'destroy');
    httpBackend.destroyPool();
    expect(destroySpy).toHaveBeenCalledTimes(1);

    const httpsBackend = new Backend({ id: 'b-https', url: 'https://localhost:3443', weight: 1 });
    expect(httpsBackend.getAgent()).toBeInstanceOf(https.Agent);
    httpsBackend.destroyPool();
  });
});
