import type { IncomingMessage } from 'node:http';

import type { Backend } from '../backend/backend.js';
import type { BackendRegistry } from '../backend/backend-registry.js';
import { resolveClientIp } from '../proxy/header-manager.js';
import type { ConsistentHashConfig, LoadBalancerConfig } from '../types/config.types.js';
import type { BackendSelector, LoadBalancerAlgorithm } from './backend-selector.js';
import { ConsistentHashingSelector } from './consistent-hashing.js';
import { LeastConnectionsSelector } from './least-connections.js';
import { RoundRobinSelector } from './round-robin.js';
import { WeightedRoundRobinSelector } from './weighted-round-robin.js';

export interface LoadBalancerOptions {
  readonly registry: BackendRegistry;
  readonly config: LoadBalancerConfig;
  readonly trustedProxies: ReadonlySet<string>;
  readonly isBackendAvailable?: (backend: Backend) => boolean;
}

/**
 * Parses a named cookie value from a raw HTTP Cookie header string.
 */
export function extractCookieValue(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (cookieHeader === undefined || cookieHeader.length === 0) {
    return undefined;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    if (name === cookieName) {
      const value = part.slice(eqIndex + 1).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

/**
 * Extracts the routing affinity key for consistent hashing from client IP, header, or cookie.
 */
export function extractConsistentHashKey(
  req: IncomingMessage,
  config: ConsistentHashConfig,
  trustedProxies: ReadonlySet<string>,
): string | undefined {
  if (config.keySource === 'ip') {
    const ip = resolveClientIp(
      req.socket.remoteAddress,
      req.headers['x-forwarded-for'],
      trustedProxies,
    );
    return ip === 'unknown' ? undefined : ip;
  }

  if (config.keySource === 'header') {
    const raw = req.headers[config.headerName.toLowerCase()];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    if (Array.isArray(raw) && raw[0] !== undefined) {
      const trimmed = raw[0].trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    return undefined;
  }

  return extractCookieValue(req.headers['cookie'], config.cookieName);
}

/**
 * Factory creating a concrete BackendSelector strategy for the configured algorithm.
 */
export function createBackendSelector(config: LoadBalancerConfig): BackendSelector {
  switch (config.algorithm) {
    case 'round-robin':
      return new RoundRobinSelector();
    case 'weighted-round-robin':
      return new WeightedRoundRobinSelector();
    case 'least-connections':
      return new LeastConnectionsSelector();
    case 'consistent-hashing':
      return new ConsistentHashingSelector({ virtualNodes: config.consistentHash.virtualNodes });
  }
}

/**
 * Coordinates backend pool filtering (health, admin state, optional circuit gate, retry exclusions)
 * and delegates selection to the active LoadBalancerStrategy.
 */
export class LoadBalancer {
  private readonly registry: BackendRegistry;
  private readonly trustedProxies: ReadonlySet<string>;
  private readonly isBackendAvailable: ((backend: Backend) => boolean) | undefined;
  private config: LoadBalancerConfig;
  private selector: BackendSelector;

  public constructor(options: LoadBalancerOptions) {
    this.registry = options.registry;
    this.config = options.config;
    this.trustedProxies = options.trustedProxies;
    this.isBackendAvailable = options.isBackendAvailable;
    this.selector = createBackendSelector(options.config);
  }

  public getAlgorithm(): LoadBalancerAlgorithm {
    return this.selector.algorithm;
  }

  public setAlgorithm(algorithm: LoadBalancerAlgorithm): void {
    this.config = { ...this.config, algorithm };
    this.selector = createBackendSelector(this.config);
  }

  public selectBackend(
    req: IncomingMessage,
    excludeIds?: ReadonlySet<string>,
  ): Backend | undefined {
    let candidates = this.registry.getEligible();

    if (this.isBackendAvailable !== undefined) {
      const predicate = this.isBackendAvailable;
      candidates = candidates.filter((backend) => predicate(backend));
    }

    if (excludeIds !== undefined && excludeIds.size > 0) {
      candidates = candidates.filter((backend) => !excludeIds.has(backend.id));
    }

    if (candidates.length === 0) {
      return undefined;
    }

    if (this.selector.algorithm === 'consistent-hashing') {
      const hashKey = extractConsistentHashKey(
        req,
        this.config.consistentHash,
        this.trustedProxies,
      );
      return this.selector.select({
        backends: candidates,
        ...(hashKey !== undefined ? { hashKey } : {}),
      });
    }

    return this.selector.select({ backends: candidates });
  }
}
