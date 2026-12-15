import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';

import { DEFAULT_CONFIG } from '../config/default-config.js';
import type {
  BackendConfig,
  BackendPoolStats,
  BackendProtocol,
  BackendSnapshot,
  ParsedBackendEndpoint,
} from '../types/backend.types.js';
import type { ConnectionPoolConfig } from '../types/config.types.js';
import { ConfigError } from '../utils/errors.js';
import {
  isBackendRoutable,
  ResponseTimeTracker,
  type BackendAdminState,
  type BackendHealthStatus,
} from './backend-status.js';

/**
 * Validates and normalizes an upstream backend base URL into protocol, host, port, and basePath.
 */
export function parseBackendEndpoint(rawUrl: string): ParsedBackendEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw new ConfigError(`Invalid backend URL "${rawUrl}"`, [], error);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(
      `Unsupported protocol "${parsed.protocol}" in backend URL "${rawUrl}"; expected http: or https:`,
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new ConfigError(`Backend URL "${rawUrl}" must not embed credentials`);
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigError(`Backend URL "${rawUrl}" must not include query parameters or fragments`);
  }

  if (parsed.hostname.length === 0) {
    throw new ConfigError(`Backend URL "${rawUrl}" is missing a valid hostname`);
  }

  const protocol: BackendProtocol = parsed.protocol;
  const port = parsed.port !== '' ? Number(parsed.port) : protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`Invalid port in backend URL "${rawUrl}"`);
  }

  const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const baseUrl = `${protocol}//${parsed.host}${basePath}`;

  return {
    protocol,
    host: parsed.hostname,
    port,
    basePath,
    baseUrl,
  };
}

function countAgentMapSockets(map: NodeJS.ReadOnlyDict<Socket[] | unknown[]>): number {
  let total = 0;
  for (const entries of Object.values(map)) {
    if (entries !== undefined) {
      total += entries.length;
    }
  }
  return total;
}

/**
 * Represents a single registered upstream backend server along with its live runtime
 * request counters, health status, administrative state, latency statistics, and agent pool.
 */
export class Backend {
  public readonly id: string;
  public readonly url: string;
  public readonly protocol: BackendProtocol;
  public readonly host: string;
  public readonly port: number;
  public readonly basePath: string;

  private readonly agent: http.Agent | https.Agent;
  private weight: number;
  private healthStatus: BackendHealthStatus = 'HEALTHY';
  private adminState: BackendAdminState = 'ACTIVE';
  private activeRequests = 0;
  private totalRequests = 0;
  private successCount = 0;
  private failureCount = 0;
  private lastHealthCheckAt: Date | null = null;
  private readonly latencyTracker = new ResponseTimeTracker();

  public constructor(
    config: BackendConfig,
    poolConfig: ConnectionPoolConfig = DEFAULT_CONFIG.connectionPool,
  ) {
    const trimmedId = config.id.trim();
    if (trimmedId.length === 0) {
      throw new ConfigError('Backend id cannot be empty');
    }
    if (!Number.isInteger(config.weight) || config.weight < 1) {
      throw new ConfigError(`Backend "${trimmedId}" weight must be an integer >= 1`);
    }

    const endpoint = parseBackendEndpoint(config.url);
    this.id = trimmedId;
    this.url = endpoint.baseUrl;
    this.protocol = endpoint.protocol;
    this.host = endpoint.host;
    this.port = endpoint.port;
    this.basePath = endpoint.basePath;
    this.weight = config.weight;

    const agentOptions: http.AgentOptions = {
      keepAlive: poolConfig.keepAlive,
      maxSockets: poolConfig.maxSocketsPerBackend,
      maxFreeSockets: poolConfig.maxFreeSocketsPerBackend,
      timeout: poolConfig.idleSocketTimeoutMs,
      keepAliveMsecs: 1_000,
    };
    this.agent =
      this.protocol === 'https:' ? new https.Agent(agentOptions) : new http.Agent(agentOptions);
  }

  public getAgent(): http.Agent | https.Agent {
    return this.agent;
  }

  public getPoolStats(): BackendPoolStats {
    return {
      activeSockets: countAgentMapSockets(this.agent.sockets),
      freeSockets: countAgentMapSockets(this.agent.freeSockets),
      pendingRequests: countAgentMapSockets(this.agent.requests),
    };
  }

  public destroyPool(): void {
    this.agent.destroy();
  }

  public getWeight(): number {
    return this.weight;
  }

  public setWeight(weight: number): void {
    if (!Number.isInteger(weight) || weight < 1) {
      throw new ConfigError(`Backend "${this.id}" weight must be an integer >= 1`);
    }
    this.weight = weight;
  }

  public getHealthStatus(): BackendHealthStatus {
    return this.healthStatus;
  }

  public getAdminState(): BackendAdminState {
    return this.adminState;
  }

  public setAdminState(state: BackendAdminState): void {
    this.adminState = state;
  }

  public getActiveRequests(): number {
    return this.activeRequests;
  }

  public incrementActiveRequests(): void {
    this.activeRequests += 1;
  }

  public decrementActiveRequests(): void {
    if (this.activeRequests > 0) {
      this.activeRequests -= 1;
    }
  }

  public recordSuccess(responseTimeMs: number): void {
    this.totalRequests += 1;
    this.successCount += 1;
    this.latencyTracker.record(responseTimeMs);
  }

  public recordFailure(responseTimeMs?: number): void {
    this.totalRequests += 1;
    this.failureCount += 1;
    if (responseTimeMs !== undefined) {
      this.latencyTracker.record(responseTimeMs);
    }
  }

  public markHealthCheck(status: BackendHealthStatus, checkedAt: Date = new Date()): void {
    this.healthStatus = status;
    this.lastHealthCheckAt = checkedAt;
  }

  public isEligible(): boolean {
    return isBackendRoutable(this.healthStatus, this.adminState);
  }

  /**
   * Returns an immutable point-in-time snapshot of backend metadata and metrics.
   */
  public getSnapshot(): BackendSnapshot {
    return Object.freeze({
      id: this.id,
      url: this.url,
      protocol: this.protocol,
      host: this.host,
      port: this.port,
      basePath: this.basePath,
      weight: this.weight,
      healthStatus: this.healthStatus,
      adminState: this.adminState,
      activeRequests: this.activeRequests,
      totalRequests: this.totalRequests,
      successCount: this.successCount,
      failureCount: this.failureCount,
      responseTimeStats: Object.freeze(this.latencyTracker.getStats()),
      lastHealthCheckAt: this.lastHealthCheckAt ? this.lastHealthCheckAt.toISOString() : null,
    });
  }
}
