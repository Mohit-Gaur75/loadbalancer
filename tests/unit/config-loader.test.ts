import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/config-loader.js';
import { DEFAULT_CONFIG } from '../../src/config/default-config.js';
import { ConfigError } from '../../src/utils/errors.js';

const tempDirs: string[] = [];

function createTempConfigFile(filename: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexuslb-config-'));
  tempDirs.push(dir);
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('loadConfig', () => {
  it('loads valid YAML, fills defaults, and freezes the config object', () => {
    const filePath = createTempConfigFile(
      'valid.yaml',
      `
server:
  port: 9000
logging:
  level: debug
`,
    );

    const config = loadConfig({ filePath, env: {} });

    expect(config.server.port).toBe(9000);
    expect(config.server.host).toBe(DEFAULT_CONFIG.server.host);
    expect(config.logging.level).toBe('debug');
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.server)).toBe(true);
  });

  it('applies environment overrides on top of YAML values', () => {
    const filePath = createTempConfigFile(
      'override.yaml',
      `
server:
  host: 127.0.0.1
  port: 8080
logging:
  level: info
`,
    );

    const config = loadConfig({
      filePath,
      env: {
        NEXUSLB_HOST: '0.0.0.0',
        NEXUSLB_PORT: '8888',
        NEXUSLB_LOG_LEVEL: 'warn',
      },
    });

    expect(config.server.host).toBe('0.0.0.0');
    expect(config.server.port).toBe(8888);
    expect(config.logging.level).toBe('warn');
  });

  it('falls back to defaults for empty YAML files and missing optional default file', () => {
    const emptyFile = createTempConfigFile('empty.yaml', '');
    expect(loadConfig({ filePath: emptyFile, env: {} })).toEqual(DEFAULT_CONFIG);

    const missingCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nexuslb-empty-cwd-'));
    tempDirs.push(missingCwd);
    expect(loadConfig({ cwd: missingCwd, env: {}, allowMissingFile: true })).toEqual(
      DEFAULT_CONFIG,
    );
  });

  it('throws ConfigError when an explicit config file is missing or malformed', () => {
    expect(() =>
      loadConfig({ filePath: path.join(os.tmpdir(), 'does-not-exist-nexuslb.yaml'), env: {} }),
    ).toThrow(ConfigError);

    const invalidSyntax = createTempConfigFile('bad.yaml', 'server:\n  port: [unclosed');
    expect(() => loadConfig({ filePath: invalidSyntax, env: {} })).toThrow(ConfigError);

    const listRoot = createTempConfigFile('array.yaml', '- item1\n- item2');
    expect(() => loadConfig({ filePath: listRoot, env: {} })).toThrow(ConfigError);
  });

  it('rejects invalid schema values, unknown fields, and keepAlive/headersTimeout misconfigurations', () => {
    const badPort = createTempConfigFile('bad-port.yaml', 'server:\n  port: 70000\n');
    expect(() => loadConfig({ filePath: badPort, env: {} })).toThrow(ConfigError);

    const unknownField = createTempConfigFile('unknown.yaml', 'server:\n  extraFlag: true\n');
    expect(() => loadConfig({ filePath: unknownField, env: {} })).toThrow(ConfigError);

    const badTimeouts = createTempConfigFile(
      'bad-timeouts.yaml',
      'server:\n  headersTimeoutMs: 4000\n  keepAliveTimeoutMs: 5000\n',
    );
    expect(() => loadConfig({ filePath: badTimeouts, env: {} })).toThrow(ConfigError);

    const validFile = createTempConfigFile('ok.yaml', 'server:\n  port: 8080\n');
    expect(() => loadConfig({ filePath: validFile, env: { NEXUSLB_PORT: 'not-a-port' } })).toThrow(
      ConfigError,
    );
  });

  it('validates configured backends, applies default weights, and rejects duplicates or invalid URLs', () => {
    const validBackends = createTempConfigFile(
      'backends.yaml',
      `
backends:
  - id: backend-1
    url: http://localhost:3001
    weight: 3
  - id: backend-2
    url: http://localhost:3002
`,
    );

    const config = loadConfig({ filePath: validBackends, env: {} });
    expect(config.backends).toEqual([
      { id: 'backend-1', url: 'http://localhost:3001', weight: 3 },
      { id: 'backend-2', url: 'http://localhost:3002', weight: 1 },
    ]);
    expect(Object.isFrozen(config.backends)).toBe(true);

    const duplicateIds = createTempConfigFile(
      'dup-backends.yaml',
      `
backends:
  - id: b1
    url: http://localhost:3001
  - id: b1
    url: http://localhost:3002
`,
    );
    expect(() => loadConfig({ filePath: duplicateIds, env: {} })).toThrow(ConfigError);

    const badUrl = createTempConfigFile(
      'bad-backend-url.yaml',
      `
backends:
  - id: b1
    url: ftp://localhost:3001
`,
    );
    expect(() => loadConfig({ filePath: badUrl, env: {} })).toThrow(ConfigError);
  });

  it('validates routing pathRewrite and security trustedProxies', () => {
    const valid = createTempConfigFile(
      'routing.yaml',
      `
routing:
  preserveHost: true
  pathRewrite:
    stripPrefix: /api
security:
  trustedProxies:
    - 10.0.0.1
`,
    );
    const config = loadConfig({ filePath: valid, env: {} });
    expect(config.routing).toEqual({
      preserveHost: true,
      pathRewrite: { stripPrefix: '/api' },
    });
    expect(config.security.trustedProxies).toEqual(['10.0.0.1']);

    const badPrefix = createTempConfigFile(
      'bad-prefix.yaml',
      `
routing:
  pathRewrite:
    stripPrefix: api-without-slash
`,
    );
    expect(() => loadConfig({ filePath: badPrefix, env: {} })).toThrow(ConfigError);
  });

  it('validates healthCheck configuration and rejects invalid paths or thresholds', () => {
    const validHealth = createTempConfigFile(
      'health.yaml',
      `
healthCheck:
  enabled: false
  path: /readyz
  intervalMs: 2500
  timeoutMs: 1000
  unhealthyThreshold: 4
  healthyThreshold: 3
`,
    );
    const config = loadConfig({ filePath: validHealth, env: {} });
    expect(config.healthCheck).toEqual({
      enabled: false,
      path: '/readyz',
      intervalMs: 2500,
      timeoutMs: 1000,
      unhealthyThreshold: 4,
      healthyThreshold: 3,
    });

    const badPath = createTempConfigFile(
      'bad-health-path.yaml',
      `
healthCheck:
  path: health-no-slash
`,
    );
    expect(() => loadConfig({ filePath: badPath, env: {} })).toThrow(ConfigError);

    const badThreshold = createTempConfigFile(
      'bad-health-threshold.yaml',
      `
healthCheck:
  unhealthyThreshold: 0
`,
    );
    expect(() => loadConfig({ filePath: badThreshold, env: {} })).toThrow(ConfigError);
  });

  it('validates circuitBreaker configuration and rejects invalid thresholds or status codes', () => {
    const validCb = createTempConfigFile(
      'cb.yaml',
      `
circuitBreaker:
  enabled: false
  failureThreshold: 7
  recoveryTimeoutMs: 25000
  halfOpenMaxProbes: 3
  failureStatusCodes: [500, 502, 503]
`,
    );
    const config = loadConfig({ filePath: validCb, env: {} });
    expect(config.circuitBreaker).toEqual({
      enabled: false,
      failureThreshold: 7,
      recoveryTimeoutMs: 25_000,
      halfOpenMaxProbes: 3,
      failureStatusCodes: [500, 502, 503],
    });

    const badStatus = createTempConfigFile(
      'bad-cb-status.yaml',
      `
circuitBreaker:
  failureStatusCodes: [404]
`,
    );
    expect(() => loadConfig({ filePath: badStatus, env: {} })).toThrow(ConfigError);

    const badProbes = createTempConfigFile(
      'bad-cb-probes.yaml',
      `
circuitBreaker:
  halfOpenMaxProbes: 0
`,
    );
    expect(() => loadConfig({ filePath: badProbes, env: {} })).toThrow(ConfigError);
  });

  it('validates rateLimit configuration and rejects invalid rates or limits', () => {
    const validRateLimit = createTempConfigFile(
      'ratelimit.yaml',
      `
rateLimit:
  enabled: false
  requestsPerSecond: 25.5
  burstCapacity: 50
  globalRequestsPerSecond: 500
  globalBurstCapacity: 1000
  maxTrackedClients: 2000
  clientTtlMs: 120000
`,
    );
    const config = loadConfig({ filePath: validRateLimit, env: {} });
    expect(config.rateLimit).toEqual({
      enabled: false,
      requestsPerSecond: 25.5,
      burstCapacity: 50,
      globalRequestsPerSecond: 500,
      globalBurstCapacity: 1000,
      maxTrackedClients: 2000,
      clientTtlMs: 120_000,
    });

    const badRps = createTempConfigFile(
      'bad-rps.yaml',
      `
rateLimit:
  requestsPerSecond: 0
`,
    );
    expect(() => loadConfig({ filePath: badRps, env: {} })).toThrow(ConfigError);

    const badClients = createTempConfigFile(
      'bad-clients.yaml',
      `
rateLimit:
  maxTrackedClients: 0
`,
    );
    expect(() => loadConfig({ filePath: badClients, env: {} })).toThrow(ConfigError);
  });

  it('validates retry configuration, normalizes methods, and rejects invalid delay bounds', () => {
    const validRetry = createTempConfigFile(
      'retry.yaml',
      `
retry:
  enabled: true
  maxRetries: 3
  baseDelayMs: 25
  maxDelayMs: 250
  jitter: false
  retryableMethods: [get, head]
  retryableStatusCodes: [502, 503]
`,
    );
    const config = loadConfig({ filePath: validRetry, env: {} });
    expect(config.retry).toEqual({
      enabled: true,
      maxRetries: 3,
      baseDelayMs: 25,
      maxDelayMs: 250,
      jitter: false,
      retryableMethods: ['GET', 'HEAD'],
      retryableStatusCodes: [502, 503],
    });

    const badDelayRange = createTempConfigFile(
      'bad-retry-delay.yaml',
      `
retry:
  baseDelayMs: 500
  maxDelayMs: 100
`,
    );
    expect(() => loadConfig({ filePath: badDelayRange, env: {} })).toThrow(ConfigError);
  });

  it('validates connectionPool configuration and enforces maxFreeSocketsPerBackend <= maxSocketsPerBackend', () => {
    const validPool = createTempConfigFile(
      'pool.yaml',
      `
connectionPool:
  keepAlive: false
  maxSocketsPerBackend: 50
  maxFreeSocketsPerBackend: 10
  idleSocketTimeoutMs: 20000
  connectTimeoutMs: 1500
  responseTimeoutMs: 8000
`,
    );
    const config = loadConfig({ filePath: validPool, env: {} });
    expect(config.connectionPool).toEqual({
      keepAlive: false,
      maxSocketsPerBackend: 50,
      maxFreeSocketsPerBackend: 10,
      idleSocketTimeoutMs: 20_000,
      connectTimeoutMs: 1_500,
      responseTimeoutMs: 8_000,
    });

    const badFreeSockets = createTempConfigFile(
      'bad-pool.yaml',
      `
connectionPool:
  maxSocketsPerBackend: 10
  maxFreeSocketsPerBackend: 20
`,
    );
    expect(() => loadConfig({ filePath: badFreeSockets, env: {} })).toThrow(ConfigError);
  });

  it('validates metrics configuration and applies NEXUSLB_METRICS_HOST/PORT env overrides', () => {
    const validMetrics = createTempConfigFile(
      'metrics.yaml',
      `
metrics:
  enabled: false
  host: 0.0.0.0
  port: 9100
  path: /prom-metrics
`,
    );
    const config = loadConfig({
      filePath: validMetrics,
      env: {
        NEXUSLB_METRICS_HOST: '127.0.0.1',
        NEXUSLB_METRICS_PORT: '9095',
      },
    });
    expect(config.metrics).toEqual({
      enabled: false,
      host: '127.0.0.1',
      port: 9095,
      path: '/prom-metrics',
    });

    const badMetricsPath = createTempConfigFile(
      'bad-metrics-path.yaml',
      `
metrics:
  path: metrics-without-slash
`,
    );
    expect(() => loadConfig({ filePath: badMetricsPath, env: {} })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ filePath: validMetrics, env: { NEXUSLB_METRICS_PORT: 'bad-port' } }),
    ).toThrow(ConfigError);
  });

  it('validates admin configuration and applies NEXUSLB_ADMIN_HOST/PORT env overrides without embedding token', () => {
    const validAdmin = createTempConfigFile(
      'admin.yaml',
      `
admin:
  enabled: false
  host: 0.0.0.0
  port: 9095
  authTokenEnv: CUSTOM_ADMIN_TOKEN
  drainTimeoutMs: 15000
`,
    );
    const config = loadConfig({
      filePath: validAdmin,
      env: {
        NEXUSLB_ADMIN_HOST: '127.0.0.1',
        NEXUSLB_ADMIN_PORT: '9099',
        CUSTOM_ADMIN_TOKEN: 'secret-value-never-in-config',
      },
    });
    expect(config.admin).toEqual({
      enabled: false,
      host: '127.0.0.1',
      port: 9099,
      authTokenEnv: 'CUSTOM_ADMIN_TOKEN',
      drainTimeoutMs: 15_000,
    });
    expect(JSON.stringify(config)).not.toContain('secret-value-never-in-config');

    const badDrainTimeout = createTempConfigFile(
      'bad-admin.yaml',
      `
admin:
  drainTimeoutMs: 0
`,
    );
    expect(() => loadConfig({ filePath: badDrainTimeout, env: {} })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ filePath: validAdmin, env: { NEXUSLB_ADMIN_PORT: 'invalid' } }),
    ).toThrow(ConfigError);
  });

  it('validates server.tls and security.allowedBackendHosts and rejects wildcard "*" or disallowed hosts', () => {
    const validSecurity = createTempConfigFile(
      'security-tls.yaml',
      `
server:
  tls:
    enabled: true
    certPath: ./certs/custom.crt
    keyPath: ./certs/custom.key
    minVersion: TLSv1.3
security:
  allowedBackendHosts:
    - localhost
    - 127.0.0.1
backends:
  - id: local-1
    url: http://localhost:3001
`,
    );
    const config = loadConfig({ filePath: validSecurity, env: {} });
    expect(config.server.tls).toEqual({
      enabled: true,
      certPath: './certs/custom.crt',
      keyPath: './certs/custom.key',
      minVersion: 'TLSv1.3',
    });
    expect(config.security.allowedBackendHosts).toEqual(['localhost', '127.0.0.1']);

    const wildcardHost = createTempConfigFile(
      'wildcard.yaml',
      `
security:
  allowedBackendHosts: ['*']
`,
    );
    expect(() => loadConfig({ filePath: wildcardHost, env: {} })).toThrow(ConfigError);

    const disallowedBackend = createTempConfigFile(
      'disallowed-backend.yaml',
      `
backends:
  - id: meta
    url: http://169.254.169.254/latest/meta-data
`,
    );
    expect(() => loadConfig({ filePath: disallowedBackend, env: {} })).toThrow(ConfigError);
  });
});
