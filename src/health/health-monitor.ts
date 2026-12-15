import { Agent } from 'undici';

import type { Backend } from '../backend/backend.js';
import { BackendHealthTracker, type BackendHealthTrackerState } from '../backend/backend-health.js';
import type { BackendRegistry } from '../backend/backend-registry.js';
import type { BackendHealthStatus } from '../backend/backend-status.js';
import type { AppLogger } from '../logging/logger.js';
import type { BackendSnapshot } from '../types/backend.types.js';
import type { HealthCheckConfig } from '../types/config.types.js';
import { probeBackendHealth } from './health-checker.js';

export interface HealthMonitorOptions {
  readonly registry: BackendRegistry;
  readonly config: HealthCheckConfig;
  readonly logger: AppLogger;
}

/**
 * Periodically executes active HTTP health probes against registered ACTIVE backends,
 * applies hysteresis thresholds, and updates BackendRegistry health status safely.
 */
export class HealthMonitor {
  private readonly registry: BackendRegistry;
  private readonly config: HealthCheckConfig;
  private readonly logger: AppLogger;
  private readonly trackers = new Map<string, BackendHealthTracker>();
  private readonly activeProbeControllers = new Map<string, AbortController>();
  private readonly inFlightBackendIds = new Set<string>();
  private readonly inFlightPromises = new Set<Promise<void>>();

  private dispatcher: Agent | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopping = false;
  private listenersAttached = false;
  private stopPromise: Promise<void> | null = null;

  public constructor(options: HealthMonitorOptions) {
    this.registry = options.registry;
    this.config = options.config;
    this.logger = options.logger;

    this.dispatcher = new Agent({ connectTimeout: this.config.timeoutMs });
    this.syncTrackersFromRegistry();
    this.attachRegistryListeners();
  }

  private readonly onBackendRegistered = (snapshot: BackendSnapshot): void => {
    this.getOrCreateTracker(snapshot.id, snapshot.healthStatus);
  };

  private readonly onBackendRemoved = (snapshot: BackendSnapshot): void => {
    const controller = this.activeProbeControllers.get(snapshot.id);
    if (controller !== undefined) {
      controller.abort(new Error(`Backend "${snapshot.id}" removed`));
      this.activeProbeControllers.delete(snapshot.id);
    }
    this.trackers.delete(snapshot.id);
  };

  private attachRegistryListeners(): void {
    if (this.listenersAttached) {
      return;
    }
    this.registry.on('backend:registered', this.onBackendRegistered);
    this.registry.on('backend:removed', this.onBackendRemoved);
    this.listenersAttached = true;
  }

  private detachRegistryListeners(): void {
    if (!this.listenersAttached) {
      return;
    }
    this.registry.off('backend:registered', this.onBackendRegistered);
    this.registry.off('backend:removed', this.onBackendRemoved);
    this.listenersAttached = false;
  }

  private syncTrackersFromRegistry(): void {
    for (const backend of this.registry.getAll()) {
      this.getOrCreateTracker(backend.id, backend.getHealthStatus());
    }
  }

  private getOrCreateTracker(
    backendId: string,
    initialStatus: BackendHealthStatus,
  ): BackendHealthTracker {
    let tracker = this.trackers.get(backendId);
    if (tracker === undefined) {
      tracker = new BackendHealthTracker({
        unhealthyThreshold: this.config.unhealthyThreshold,
        healthyThreshold: this.config.healthyThreshold,
        initialStatus,
      });
      this.trackers.set(backendId, tracker);
    }
    return tracker;
  }

  private getOrCreateDispatcher(): Agent {
    if (this.dispatcher === null || this.dispatcher.closed || this.dispatcher.destroyed) {
      this.dispatcher = new Agent({ connectTimeout: this.config.timeoutMs });
    }
    return this.dispatcher;
  }

  /**
   * Starts periodic health checks if enabled in configuration.
   */
  public start(): void {
    if (!this.config.enabled || this.running) {
      return;
    }

    this.stopping = false;
    this.stopPromise = null;
    this.running = true;
    this.attachRegistryListeners();
    this.syncTrackersFromRegistry();
    this.getOrCreateDispatcher();

    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.config.intervalMs);
    this.timer.unref();

    this.logger.info(
      {
        intervalMs: this.config.intervalMs,
        timeoutMs: this.config.timeoutMs,
        path: this.config.path,
        unhealthyThreshold: this.config.unhealthyThreshold,
        healthyThreshold: this.config.healthyThreshold,
      },
      'Active health monitor started',
    );
  }

  /**
   * Stops periodic health checks, aborts in-flight probes, awaits completion, and closes the undici Agent.
   */
  public stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    this.stopping = true;
    this.running = false;

    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    this.detachRegistryListeners();

    for (const controller of this.activeProbeControllers.values()) {
      controller.abort(new Error('HealthMonitor stopped'));
    }
    this.activeProbeControllers.clear();

    this.stopPromise = (async (): Promise<void> => {
      if (this.inFlightPromises.size > 0) {
        await Promise.allSettled(Array.from(this.inFlightPromises));
      }

      if (this.dispatcher !== null) {
        const currentDispatcher = this.dispatcher;
        this.dispatcher = null;
        if (!currentDispatcher.closed && !currentDispatcher.destroyed) {
          try {
            await currentDispatcher.close();
          } catch {
            await currentDispatcher.destroy();
          }
        }
      }

      this.logger.info('Active health monitor stopped');
    })();

    return this.stopPromise;
  }

  /**
   * Executes one health-check sweep across all ACTIVE backends, respecting single-flight guards.
   */
  public async runOnce(): Promise<void> {
    if (this.stopping) {
      return;
    }

    const backends = this.registry.getAll();
    const batch: Promise<void>[] = [];

    for (const backend of backends) {
      if (backend.getAdminState() !== 'ACTIVE') {
        continue;
      }
      if (this.inFlightBackendIds.has(backend.id)) {
        continue;
      }

      const promise = this.probeSingleBackend(backend);
      this.inFlightPromises.add(promise);
      const tracked = promise.finally(() => {
        this.inFlightPromises.delete(promise);
      });
      batch.push(tracked);
    }

    await Promise.allSettled(batch);
  }

  private isStopping(): boolean {
    return this.stopping;
  }

  private async probeSingleBackend(backend: Backend): Promise<void> {
    if (this.isStopping() || !this.registry.has(backend.id)) {
      return;
    }

    const tracker = this.getOrCreateTracker(backend.id, backend.getHealthStatus());
    const probeController = new AbortController();
    this.inFlightBackendIds.add(backend.id);
    this.activeProbeControllers.set(backend.id, probeController);

    try {
      const result = await probeBackendHealth({
        baseUrl: backend.url,
        path: this.config.path,
        timeoutMs: this.config.timeoutMs,
        dispatcher: this.getOrCreateDispatcher(),
        signal: probeController.signal,
      });

      if (this.isStopping() || probeController.signal.aborted || !this.registry.has(backend.id)) {
        return;
      }

      const checkedAt = new Date();
      const evaluation = result.ok
        ? tracker.recordSuccess(checkedAt, result.latencyMs)
        : tracker.recordFailure(result.error ?? 'Health check failed', checkedAt, result.latencyMs);

      if (!this.registry.has(backend.id)) {
        return;
      }

      const changed = this.registry.updateHealth(backend.id, evaluation.current, checkedAt);
      if (changed) {
        this.logger.warn(
          {
            backendId: backend.id,
            previous: evaluation.previous,
            current: evaluation.current,
            statusCode: result.statusCode,
            latencyMs: result.latencyMs,
            error: result.error,
          },
          'Active health check changed backend health status',
        );
      } else {
        this.logger.debug(
          {
            backendId: backend.id,
            status: evaluation.current,
            ok: result.ok,
            statusCode: result.statusCode,
            latencyMs: result.latencyMs,
          },
          'Active health check completed',
        );
      }
    } catch (error) {
      if (this.isStopping() || probeController.signal.aborted || !this.registry.has(backend.id)) {
        return;
      }

      const checkedAt = new Date();
      const message = error instanceof Error ? error.message : String(error);
      const evaluation = tracker.recordFailure(message, checkedAt);
      if (this.registry.has(backend.id)) {
        this.registry.updateHealth(backend.id, evaluation.current, checkedAt);
      }
      this.logger.error({ err: error, backendId: backend.id }, 'Unexpected health probe error');
    } finally {
      this.inFlightBackendIds.delete(backend.id);
      if (this.activeProbeControllers.get(backend.id) === probeController) {
        this.activeProbeControllers.delete(backend.id);
      }
    }
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getInFlightCount(): number {
    return this.inFlightBackendIds.size;
  }

  public getTracker(backendId: string): BackendHealthTracker | undefined {
    return this.trackers.get(backendId);
  }

  public getTrackerStates(): ReadonlyMap<string, BackendHealthTrackerState> {
    const states = new Map<string, BackendHealthTrackerState>();
    for (const [id, tracker] of this.trackers.entries()) {
      states.set(id, tracker.getState());
    }
    return states;
  }
}
