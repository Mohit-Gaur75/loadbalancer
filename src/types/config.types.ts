import type { LoadBalancerAlgorithm } from '../load-balancer/backend-selector.js';
import type { BackendConfig } from './backend.types.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export const HASH_KEY_SOURCES = ['ip', 'header', 'cookie'] as const;

export type HashKeySource = (typeof HASH_KEY_SOURCES)[number];

export const TLS_MIN_VERSIONS = ['TLSv1.2', 'TLSv1.3'] as const;

export type TlsMinVersion = (typeof TLS_MIN_VERSIONS)[number];

export interface TlsConfig {
  readonly enabled: boolean;
  readonly certPath: string;
  readonly keyPath: string;
  readonly minVersion: TlsMinVersion;
}

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly requestTimeoutMs: number;
  readonly headersTimeoutMs: number;
  readonly keepAliveTimeoutMs: number;
  readonly maxBodyBytes: number;
  readonly shutdownTimeoutMs: number;
  readonly tls: TlsConfig;
}

export interface LoggingConfig {
  readonly level: LogLevel;
}

export interface ConsistentHashConfig {
  readonly keySource: HashKeySource;
  readonly headerName: string;
  readonly cookieName: string;
  readonly virtualNodes: number;
}

export interface LoadBalancerConfig {
  readonly algorithm: LoadBalancerAlgorithm;
  readonly consistentHash: ConsistentHashConfig;
}

export interface PathRewriteConfig {
  readonly stripPrefix: string;
}

export interface RoutingConfig {
  readonly preserveHost: boolean;
  readonly pathRewrite: PathRewriteConfig;
}

export interface SecurityConfig {
  readonly trustedProxies: readonly string[];
  readonly allowedBackendHosts: readonly string[];
}

export interface HealthCheckConfig {
  readonly enabled: boolean;
  readonly path: string;
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly unhealthyThreshold: number;
  readonly healthyThreshold: number;
}

export interface CircuitBreakerConfig {
  readonly enabled: boolean;
  readonly failureThreshold: number;
  readonly recoveryTimeoutMs: number;
  readonly halfOpenMaxProbes: number;
  readonly failureStatusCodes: readonly number[];
}

export interface RateLimitConfig {
  readonly enabled: boolean;
  readonly requestsPerSecond: number;
  readonly burstCapacity: number;
  readonly globalRequestsPerSecond: number;
  readonly globalBurstCapacity: number;
  readonly maxTrackedClients: number;
  readonly clientTtlMs: number;
}

export interface RetryConfig {
  readonly enabled: boolean;
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitter: boolean;
  readonly retryableMethods: readonly string[];
  readonly retryableStatusCodes: readonly number[];
}

export interface ConnectionPoolConfig {
  readonly keepAlive: boolean;
  readonly maxSocketsPerBackend: number;
  readonly maxFreeSocketsPerBackend: number;
  readonly idleSocketTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly responseTimeoutMs: number;
}

export interface MetricsConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly path: string;
}

export interface AdminConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly authTokenEnv: string;
  readonly drainTimeoutMs: number;
}

export interface NexusConfig {
  readonly server: ServerConfig;
  readonly logging: LoggingConfig;
  readonly loadBalancer: LoadBalancerConfig;
  readonly backends: readonly BackendConfig[];
  readonly routing: RoutingConfig;
  readonly security: SecurityConfig;
  readonly healthCheck: HealthCheckConfig;
  readonly circuitBreaker: CircuitBreakerConfig;
  readonly rateLimit: RateLimitConfig;
  readonly retry: RetryConfig;
  readonly connectionPool: ConnectionPoolConfig;
  readonly metrics: MetricsConfig;
  readonly admin: AdminConfig;
}
