import type { NexusConfig } from '../types/config.types.js';

export const DEFAULT_CONFIG_PATH = 'config/nexuslb.yaml';

export const DEFAULT_CONFIG: NexusConfig = {
  server: {
    host: '127.0.0.1',
    port: 8080,
    requestTimeoutMs: 30_000,
    headersTimeoutMs: 10_000,
    keepAliveTimeoutMs: 5_000,
    maxBodyBytes: 1_048_576, // 1 MiB default limit for Milestone 1
    shutdownTimeoutMs: 10_000,
    tls: {
      enabled: false,
      certPath: './certs/server.crt',
      keyPath: './certs/server.key',
      minVersion: 'TLSv1.2',
    },
  },
  logging: {
    level: 'info',
  },
  loadBalancer: {
    algorithm: 'weighted-round-robin',
    consistentHash: {
      keySource: 'ip',
      headerName: 'x-tenant-id',
      cookieName: 'nexus_session',
      virtualNodes: 150,
    },
  },
  backends: [],
  routing: {
    preserveHost: false,
    pathRewrite: {
      stripPrefix: '',
    },
  },
  security: {
    trustedProxies: ['127.0.0.1', '::1'],
    allowedBackendHosts: ['localhost', '127.0.0.1', '::1'],
  },
  healthCheck: {
    enabled: true,
    path: '/health',
    intervalMs: 5_000,
    timeoutMs: 2_000,
    unhealthyThreshold: 3,
    healthyThreshold: 2,
  },
  circuitBreaker: {
    enabled: true,
    failureThreshold: 5,
    recoveryTimeoutMs: 15_000,
    halfOpenMaxProbes: 2,
    failureStatusCodes: [502, 503, 504],
  },
  rateLimit: {
    enabled: true,
    requestsPerSecond: 100,
    burstCapacity: 200,
    globalRequestsPerSecond: 1_000,
    globalBurstCapacity: 2_000,
    maxTrackedClients: 10_000,
    clientTtlMs: 300_000,
  },
  retry: {
    enabled: true,
    maxRetries: 2,
    baseDelayMs: 50,
    maxDelayMs: 500,
    jitter: true,
    retryableMethods: ['GET', 'HEAD', 'OPTIONS'],
    retryableStatusCodes: [502, 503, 504],
  },
  connectionPool: {
    keepAlive: true,
    maxSocketsPerBackend: 100,
    maxFreeSocketsPerBackend: 20,
    idleSocketTimeoutMs: 30_000,
    connectTimeoutMs: 3_000,
    responseTimeoutMs: 15_000,
  },
  metrics: {
    enabled: true,
    host: '127.0.0.1',
    port: 9091,
    path: '/metrics',
  },
  admin: {
    enabled: true,
    host: '127.0.0.1',
    port: 9090,
    authTokenEnv: 'NEXUSLB_ADMIN_TOKEN',
    drainTimeoutMs: 10_000,
  },
};
