import type { BackendConfig } from './backend.types.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly requestTimeoutMs: number;
  readonly headersTimeoutMs: number;
  readonly keepAliveTimeoutMs: number;
  readonly maxBodyBytes: number;
  readonly shutdownTimeoutMs: number;
}

export interface LoggingConfig {
  readonly level: LogLevel;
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
}

export interface NexusConfig {
  readonly server: ServerConfig;
  readonly logging: LoggingConfig;
  readonly backends: readonly BackendConfig[];
  readonly routing: RoutingConfig;
  readonly security: SecurityConfig;
}
