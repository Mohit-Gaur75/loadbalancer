import { EventEmitter } from 'node:events';

import type { BackendConfig, BackendSnapshot } from '../types/backend.types.js';
import type { ConnectionPoolConfig } from '../types/config.types.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';
import { Backend } from './backend.js';
import type { BackendAdminState, BackendHealthStatus } from './backend-status.js';

export interface BackendHealthChangeEvent {
  readonly backend: BackendSnapshot;
  readonly previous: BackendHealthStatus;
  readonly current: BackendHealthStatus;
}

export interface BackendStateChangeEvent {
  readonly backend: BackendSnapshot;
  readonly previous: BackendAdminState;
  readonly current: BackendAdminState;
}

export interface BackendRegistryEventMap {
  'backend:registered': BackendSnapshot;
  'backend:removed': BackendSnapshot;
  'backend:healthChanged': BackendHealthChangeEvent;
  'backend:stateChanged': BackendStateChangeEvent;
}

export interface RegistrySummary {
  readonly total: number;
  readonly healthy: number;
  readonly unhealthy: number;
  readonly active: number;
  readonly draining: number;
  readonly disabled: number;
  readonly eligible: number;
  readonly activeRequests: number;
}

export interface BackendRegistryOptions {
  readonly poolConfig?: ConnectionPoolConfig;
}

/**
 * Maintains the live inventory of upstream Backend instances and emits typed
 * lifecycle and health transition events for decoupled logging and metrics.
 */
export class BackendRegistry {
  private readonly backends = new Map<string, Backend>();
  private readonly emitter = new EventEmitter();
  private readonly poolConfig: ConnectionPoolConfig | undefined;

  public constructor(
    initialBackends: readonly BackendConfig[] = [],
    options?: BackendRegistryOptions,
  ) {
    this.poolConfig = options?.poolConfig;
    const seen = new Set<string>();
    const constructed: Backend[] = [];

    // Validate and instantiate all initial backends before mutating registry state.
    for (const config of initialBackends) {
      const backend = new Backend(config, this.poolConfig);
      if (seen.has(backend.id)) {
        throw new ConflictError(`Duplicate backend id "${backend.id}"`);
      }
      seen.add(backend.id);
      constructed.push(backend);
    }

    for (const backend of constructed) {
      this.backends.set(backend.id, backend);
    }
  }

  public on<K extends keyof BackendRegistryEventMap>(
    event: K,
    listener: (payload: BackendRegistryEventMap[K]) => void,
  ): this {
    this.emitter.on(event, listener);
    return this;
  }

  public off<K extends keyof BackendRegistryEventMap>(
    event: K,
    listener: (payload: BackendRegistryEventMap[K]) => void,
  ): this {
    this.emitter.off(event, listener);
    return this;
  }

  private emit<K extends keyof BackendRegistryEventMap>(
    event: K,
    payload: BackendRegistryEventMap[K],
  ): void {
    this.emitter.emit(event, payload);
  }

  public register(config: BackendConfig): Backend {
    const backend = new Backend(config, this.poolConfig);
    if (this.backends.has(backend.id)) {
      throw new ConflictError(`Backend "${backend.id}" is already registered`);
    }

    this.backends.set(backend.id, backend);
    this.emit('backend:registered', backend.getSnapshot());
    return backend;
  }

  public remove(id: string): BackendSnapshot {
    const backend = this.getOrThrow(id);
    const snapshot = backend.getSnapshot();
    this.backends.delete(backend.id);
    backend.destroyPool();
    this.emit('backend:removed', snapshot);
    return snapshot;
  }

  public destroyAllPools(): void {
    for (const backend of this.backends.values()) {
      backend.destroyPool();
    }
  }

  public get(id: string): Backend | undefined {
    return this.backends.get(id);
  }

  public getOrThrow(id: string): Backend {
    const backend = this.backends.get(id);
    if (backend === undefined) {
      throw new NotFoundError(`Backend "${id}" was not found`);
    }
    return backend;
  }

  public has(id: string): boolean {
    return this.backends.has(id);
  }

  public size(): number {
    return this.backends.size;
  }

  public getAll(): readonly Backend[] {
    return Array.from(this.backends.values());
  }

  public getEligible(): readonly Backend[] {
    const eligible: Backend[] = [];
    for (const backend of this.backends.values()) {
      if (backend.isEligible()) {
        eligible.push(backend);
      }
    }
    return eligible;
  }

  public getSnapshots(): readonly BackendSnapshot[] {
    return Array.from(this.backends.values(), (backend) => backend.getSnapshot());
  }

  /**
   * Updates health status and check timestamp; returns true only if healthStatus changed.
   */
  public updateHealth(
    id: string,
    status: BackendHealthStatus,
    checkedAt: Date = new Date(),
  ): boolean {
    const backend = this.getOrThrow(id);
    const previous = backend.getHealthStatus();
    backend.markHealthCheck(status, checkedAt);

    if (previous !== status) {
      this.emit('backend:healthChanged', {
        backend: backend.getSnapshot(),
        previous,
        current: status,
      });
      return true;
    }
    return false;
  }

  /**
   * Updates administrative state (ACTIVE / DRAINING / DISABLED); returns true only if changed.
   */
  public updateAdminState(id: string, state: BackendAdminState): boolean {
    const backend = this.getOrThrow(id);
    const previous = backend.getAdminState();
    backend.setAdminState(state);

    if (previous !== state) {
      this.emit('backend:stateChanged', {
        backend: backend.getSnapshot(),
        previous,
        current: state,
      });
      return true;
    }
    return false;
  }

  public updateWeight(id: string, weight: number): void {
    const backend = this.getOrThrow(id);
    backend.setWeight(weight);
  }

  public getSummary(): RegistrySummary {
    let healthy = 0;
    let unhealthy = 0;
    let active = 0;
    let draining = 0;
    let disabled = 0;
    let eligible = 0;
    let activeRequests = 0;

    for (const backend of this.backends.values()) {
      if (backend.getHealthStatus() === 'HEALTHY') {
        healthy += 1;
      } else {
        unhealthy += 1;
      }

      const adminState = backend.getAdminState();
      if (adminState === 'ACTIVE') {
        active += 1;
      } else if (adminState === 'DRAINING') {
        draining += 1;
      } else {
        disabled += 1;
      }

      if (backend.isEligible()) {
        eligible += 1;
      }
      activeRequests += backend.getActiveRequests();
    }

    return {
      total: this.backends.size,
      healthy,
      unhealthy,
      active,
      draining,
      disabled,
      eligible,
      activeRequests,
    };
  }
}
