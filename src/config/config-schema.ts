import { z } from 'zod';

import { parseBackendEndpoint } from '../backend/backend.js';
import { LOAD_BALANCER_ALGORITHMS } from '../load-balancer/backend-selector.js';
import { createBackendHostAllowlist, isBackendHostAllowed } from '../security/host-allowlist.js';
import {
  HASH_KEY_SOURCES,
  LOG_LEVELS,
  TLS_MIN_VERSIONS,
  type NexusConfig,
} from '../types/config.types.js';
import { DEFAULT_CONFIG } from './default-config.js';

const tlsConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.server.tls.enabled),
    certPath: z
      .string()
      .trim()
      .min(1, 'server.tls.certPath cannot be empty')
      .default(DEFAULT_CONFIG.server.tls.certPath),
    keyPath: z
      .string()
      .trim()
      .min(1, 'server.tls.keyPath cannot be empty')
      .default(DEFAULT_CONFIG.server.tls.keyPath),
    minVersion: z.enum(TLS_MIN_VERSIONS).default(DEFAULT_CONFIG.server.tls.minVersion),
  })
  .strict();

const serverConfigSchema = z
  .object({
    host: z
      .string()
      .trim()
      .min(1, 'server.host cannot be empty')
      .default(DEFAULT_CONFIG.server.host),
    port: z
      .number()
      .int('server.port must be an integer')
      .min(0, 'server.port must be >= 0')
      .max(65535, 'server.port must be <= 65535')
      .default(DEFAULT_CONFIG.server.port),
    requestTimeoutMs: z
      .number()
      .int()
      .positive('server.requestTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.server.requestTimeoutMs),
    headersTimeoutMs: z
      .number()
      .int()
      .positive('server.headersTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.server.headersTimeoutMs),
    keepAliveTimeoutMs: z
      .number()
      .int()
      .nonnegative('server.keepAliveTimeoutMs must be >= 0')
      .default(DEFAULT_CONFIG.server.keepAliveTimeoutMs),
    maxBodyBytes: z
      .number()
      .int()
      .positive('server.maxBodyBytes must be > 0')
      .default(DEFAULT_CONFIG.server.maxBodyBytes),
    shutdownTimeoutMs: z
      .number()
      .int()
      .positive('server.shutdownTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.server.shutdownTimeoutMs),
    tls: tlsConfigSchema.default(DEFAULT_CONFIG.server.tls),
  })
  .strict()
  .refine((server) => server.headersTimeoutMs > server.keepAliveTimeoutMs, {
    message:
      'server.headersTimeoutMs must be greater than server.keepAliveTimeoutMs to avoid Node.js keep-alive race conditions',
    path: ['headersTimeoutMs'],
  });

const loggingConfigSchema = z
  .object({
    level: z.enum(LOG_LEVELS).default(DEFAULT_CONFIG.logging.level),
  })
  .strict();

export const backendConfigSchema = z
  .object({
    id: z.string().trim().min(1, 'backend id cannot be empty'),
    url: z
      .string()
      .trim()
      .min(1, 'backend url cannot be empty')
      .superRefine((rawUrl, ctx) => {
        try {
          parseBackendEndpoint(rawUrl);
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: error instanceof Error ? error.message : 'Invalid backend URL',
          });
        }
      }),
    weight: z.number().int('backend weight must be an integer').min(1).default(1),
  })
  .strict();

const backendsConfigSchema = z
  .array(backendConfigSchema)
  .default([])
  .superRefine((backends, ctx) => {
    const seenIds = new Set<string>();
    for (let index = 0; index < backends.length; index += 1) {
      const item = backends[index];
      if (item === undefined) {
        continue;
      }
      if (seenIds.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'id'],
          message: `Duplicate backend id "${item.id}"`,
        });
      } else {
        seenIds.add(item.id);
      }
    }
  });

const routingConfigSchema = z
  .object({
    preserveHost: z.boolean().default(DEFAULT_CONFIG.routing.preserveHost),
    pathRewrite: z
      .object({
        stripPrefix: z
          .string()
          .trim()
          .refine((val) => val === '' || val.startsWith('/'), {
            message: 'routing.pathRewrite.stripPrefix must be empty or start with "/"',
          })
          .default(DEFAULT_CONFIG.routing.pathRewrite.stripPrefix),
      })
      .strict()
      .default(DEFAULT_CONFIG.routing.pathRewrite),
  })
  .strict();

const securityConfigSchema = z
  .object({
    trustedProxies: z
      .array(z.string().trim().min(1, 'trusted proxy entry cannot be empty'))
      .default([...DEFAULT_CONFIG.security.trustedProxies]),
    allowedBackendHosts: z
      .array(
        z
          .string()
          .trim()
          .min(1, 'allowedBackendHosts entry cannot be empty')
          .refine((val) => val !== '*', {
            message: 'Wildcard "*" is not permitted in security.allowedBackendHosts',
          }),
      )
      .default([...DEFAULT_CONFIG.security.allowedBackendHosts]),
  })
  .strict();

const healthCheckConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.healthCheck.enabled),
    path: z
      .string()
      .trim()
      .min(1, 'healthCheck.path cannot be empty')
      .refine((val) => val.startsWith('/'), {
        message: 'healthCheck.path must start with "/"',
      })
      .default(DEFAULT_CONFIG.healthCheck.path),
    intervalMs: z
      .number()
      .int('healthCheck.intervalMs must be an integer')
      .positive('healthCheck.intervalMs must be > 0')
      .default(DEFAULT_CONFIG.healthCheck.intervalMs),
    timeoutMs: z
      .number()
      .int('healthCheck.timeoutMs must be an integer')
      .positive('healthCheck.timeoutMs must be > 0')
      .default(DEFAULT_CONFIG.healthCheck.timeoutMs),
    unhealthyThreshold: z
      .number()
      .int('healthCheck.unhealthyThreshold must be an integer')
      .min(1, 'healthCheck.unhealthyThreshold must be >= 1')
      .default(DEFAULT_CONFIG.healthCheck.unhealthyThreshold),
    healthyThreshold: z
      .number()
      .int('healthCheck.healthyThreshold must be an integer')
      .min(1, 'healthCheck.healthyThreshold must be >= 1')
      .default(DEFAULT_CONFIG.healthCheck.healthyThreshold),
  })
  .strict();

const circuitBreakerConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.circuitBreaker.enabled),
    failureThreshold: z
      .number()
      .int('circuitBreaker.failureThreshold must be an integer')
      .min(1, 'circuitBreaker.failureThreshold must be >= 1')
      .default(DEFAULT_CONFIG.circuitBreaker.failureThreshold),
    recoveryTimeoutMs: z
      .number()
      .int('circuitBreaker.recoveryTimeoutMs must be an integer')
      .positive('circuitBreaker.recoveryTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.circuitBreaker.recoveryTimeoutMs),
    halfOpenMaxProbes: z
      .number()
      .int('circuitBreaker.halfOpenMaxProbes must be an integer')
      .min(1, 'circuitBreaker.halfOpenMaxProbes must be >= 1')
      .default(DEFAULT_CONFIG.circuitBreaker.halfOpenMaxProbes),
    failureStatusCodes: z
      .array(
        z
          .number()
          .int('circuitBreaker.failureStatusCodes entries must be integers')
          .min(500, 'circuitBreaker.failureStatusCodes entries must be >= 500')
          .max(599, 'circuitBreaker.failureStatusCodes entries must be <= 599'),
      )
      .default([...DEFAULT_CONFIG.circuitBreaker.failureStatusCodes]),
  })
  .strict();

const rateLimitConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.rateLimit.enabled),
    requestsPerSecond: z
      .number()
      .positive('rateLimit.requestsPerSecond must be > 0')
      .default(DEFAULT_CONFIG.rateLimit.requestsPerSecond),
    burstCapacity: z
      .number()
      .min(1, 'rateLimit.burstCapacity must be >= 1')
      .default(DEFAULT_CONFIG.rateLimit.burstCapacity),
    globalRequestsPerSecond: z
      .number()
      .positive('rateLimit.globalRequestsPerSecond must be > 0')
      .default(DEFAULT_CONFIG.rateLimit.globalRequestsPerSecond),
    globalBurstCapacity: z
      .number()
      .min(1, 'rateLimit.globalBurstCapacity must be >= 1')
      .default(DEFAULT_CONFIG.rateLimit.globalBurstCapacity),
    maxTrackedClients: z
      .number()
      .int('rateLimit.maxTrackedClients must be an integer')
      .min(1, 'rateLimit.maxTrackedClients must be >= 1')
      .default(DEFAULT_CONFIG.rateLimit.maxTrackedClients),
    clientTtlMs: z
      .number()
      .int('rateLimit.clientTtlMs must be an integer')
      .positive('rateLimit.clientTtlMs must be > 0')
      .default(DEFAULT_CONFIG.rateLimit.clientTtlMs),
  })
  .strict();

const retryConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.retry.enabled),
    maxRetries: z
      .number()
      .int('retry.maxRetries must be an integer')
      .min(0, 'retry.maxRetries must be >= 0')
      .default(DEFAULT_CONFIG.retry.maxRetries),
    baseDelayMs: z
      .number()
      .int('retry.baseDelayMs must be an integer')
      .min(0, 'retry.baseDelayMs must be >= 0')
      .default(DEFAULT_CONFIG.retry.baseDelayMs),
    maxDelayMs: z
      .number()
      .int('retry.maxDelayMs must be an integer')
      .min(0, 'retry.maxDelayMs must be >= 0')
      .default(DEFAULT_CONFIG.retry.maxDelayMs),
    jitter: z.boolean().default(DEFAULT_CONFIG.retry.jitter),
    retryableMethods: z
      .array(
        z
          .string()
          .trim()
          .min(1, 'retry.retryableMethods entries cannot be empty')
          .transform((method) => method.toUpperCase()),
      )
      .default([...DEFAULT_CONFIG.retry.retryableMethods]),
    retryableStatusCodes: z
      .array(
        z
          .number()
          .int('retry.retryableStatusCodes entries must be integers')
          .min(400, 'retry.retryableStatusCodes entries must be >= 400')
          .max(599, 'retry.retryableStatusCodes entries must be <= 599'),
      )
      .default([...DEFAULT_CONFIG.retry.retryableStatusCodes]),
  })
  .strict()
  .refine((retry) => retry.maxDelayMs >= retry.baseDelayMs, {
    message: 'retry.maxDelayMs must be >= retry.baseDelayMs',
    path: ['maxDelayMs'],
  });

const connectionPoolConfigSchema = z
  .object({
    keepAlive: z.boolean().default(DEFAULT_CONFIG.connectionPool.keepAlive),
    maxSocketsPerBackend: z
      .number()
      .int('connectionPool.maxSocketsPerBackend must be an integer')
      .min(1, 'connectionPool.maxSocketsPerBackend must be >= 1')
      .default(DEFAULT_CONFIG.connectionPool.maxSocketsPerBackend),
    maxFreeSocketsPerBackend: z
      .number()
      .int('connectionPool.maxFreeSocketsPerBackend must be an integer')
      .min(0, 'connectionPool.maxFreeSocketsPerBackend must be >= 0')
      .default(DEFAULT_CONFIG.connectionPool.maxFreeSocketsPerBackend),
    idleSocketTimeoutMs: z
      .number()
      .int('connectionPool.idleSocketTimeoutMs must be an integer')
      .positive('connectionPool.idleSocketTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.connectionPool.idleSocketTimeoutMs),
    connectTimeoutMs: z
      .number()
      .int('connectionPool.connectTimeoutMs must be an integer')
      .positive('connectionPool.connectTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.connectionPool.connectTimeoutMs),
    responseTimeoutMs: z
      .number()
      .int('connectionPool.responseTimeoutMs must be an integer')
      .positive('connectionPool.responseTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.connectionPool.responseTimeoutMs),
  })
  .strict()
  .refine((pool) => pool.maxFreeSocketsPerBackend <= pool.maxSocketsPerBackend, {
    message:
      'connectionPool.maxFreeSocketsPerBackend must be <= connectionPool.maxSocketsPerBackend',
    path: ['maxFreeSocketsPerBackend'],
  });

const metricsConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.metrics.enabled),
    host: z
      .string()
      .trim()
      .min(1, 'metrics.host cannot be empty')
      .default(DEFAULT_CONFIG.metrics.host),
    port: z
      .number()
      .int('metrics.port must be an integer')
      .min(0, 'metrics.port must be >= 0')
      .max(65535, 'metrics.port must be <= 65535')
      .default(DEFAULT_CONFIG.metrics.port),
    path: z
      .string()
      .trim()
      .min(1, 'metrics.path cannot be empty')
      .refine((val) => val.startsWith('/'), {
        message: 'metrics.path must start with "/"',
      })
      .default(DEFAULT_CONFIG.metrics.path),
  })
  .strict();

const adminConfigSchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_CONFIG.admin.enabled),
    host: z.string().trim().min(1, 'admin.host cannot be empty').default(DEFAULT_CONFIG.admin.host),
    port: z
      .number()
      .int('admin.port must be an integer')
      .min(0, 'admin.port must be >= 0')
      .max(65535, 'admin.port must be <= 65535')
      .default(DEFAULT_CONFIG.admin.port),
    authTokenEnv: z
      .string()
      .trim()
      .min(1, 'admin.authTokenEnv cannot be empty')
      .default(DEFAULT_CONFIG.admin.authTokenEnv),
    drainTimeoutMs: z
      .number()
      .int('admin.drainTimeoutMs must be an integer')
      .positive('admin.drainTimeoutMs must be > 0')
      .default(DEFAULT_CONFIG.admin.drainTimeoutMs),
  })
  .strict();

const loadBalancerConfigSchema = z
  .object({
    algorithm: z.enum(LOAD_BALANCER_ALGORITHMS).default(DEFAULT_CONFIG.loadBalancer.algorithm),
    consistentHash: z
      .object({
        keySource: z
          .enum(HASH_KEY_SOURCES)
          .default(DEFAULT_CONFIG.loadBalancer.consistentHash.keySource),
        headerName: z
          .string()
          .trim()
          .min(1, 'consistentHash.headerName cannot be empty')
          .default(DEFAULT_CONFIG.loadBalancer.consistentHash.headerName),
        cookieName: z
          .string()
          .trim()
          .min(1, 'consistentHash.cookieName cannot be empty')
          .default(DEFAULT_CONFIG.loadBalancer.consistentHash.cookieName),
        virtualNodes: z
          .number()
          .int()
          .min(1, 'consistentHash.virtualNodes must be >= 1')
          .default(DEFAULT_CONFIG.loadBalancer.consistentHash.virtualNodes),
      })
      .strict()
      .default(DEFAULT_CONFIG.loadBalancer.consistentHash),
  })
  .strict();

export const nexusConfigSchema = z
  .object({
    server: serverConfigSchema.default(DEFAULT_CONFIG.server),
    logging: loggingConfigSchema.default(DEFAULT_CONFIG.logging),
    loadBalancer: loadBalancerConfigSchema.default(DEFAULT_CONFIG.loadBalancer),
    backends: backendsConfigSchema,
    routing: routingConfigSchema.default(DEFAULT_CONFIG.routing),
    security: securityConfigSchema.default({
      trustedProxies: [...DEFAULT_CONFIG.security.trustedProxies],
      allowedBackendHosts: [...DEFAULT_CONFIG.security.allowedBackendHosts],
    }),
    healthCheck: healthCheckConfigSchema.default(DEFAULT_CONFIG.healthCheck),
    circuitBreaker: circuitBreakerConfigSchema.default({
      ...DEFAULT_CONFIG.circuitBreaker,
      failureStatusCodes: [...DEFAULT_CONFIG.circuitBreaker.failureStatusCodes],
    }),
    rateLimit: rateLimitConfigSchema.default(DEFAULT_CONFIG.rateLimit),
    retry: retryConfigSchema.default({
      ...DEFAULT_CONFIG.retry,
      retryableMethods: [...DEFAULT_CONFIG.retry.retryableMethods],
      retryableStatusCodes: [...DEFAULT_CONFIG.retry.retryableStatusCodes],
    }),
    connectionPool: connectionPoolConfigSchema.default(DEFAULT_CONFIG.connectionPool),
    metrics: metricsConfigSchema.default(DEFAULT_CONFIG.metrics),
    admin: adminConfigSchema.default(DEFAULT_CONFIG.admin),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const allowlist = createBackendHostAllowlist(cfg.security.allowedBackendHosts);
    for (let index = 0; index < cfg.backends.length; index += 1) {
      const backend = cfg.backends[index];
      if (backend === undefined) {
        continue;
      }
      try {
        const endpoint = parseBackendEndpoint(backend.url);
        if (!isBackendHostAllowed(endpoint.host, allowlist)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['backends', index, 'url'],
            message: `Backend host "${endpoint.host}" is not permitted by security.allowedBackendHosts`,
          });
        }
      } catch {
        // Invalid backend URLs are already reported by backendConfigSchema.
      }
    }
  }) satisfies z.ZodType<NexusConfig, z.ZodTypeDef, unknown>;
