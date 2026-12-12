import type { AppLogger } from '../logging/logger.js';

export interface ShutdownHook {
  readonly name: string;
  readonly run: (timeoutMs: number) => Promise<void> | void;
}

export interface ShutdownSummary {
  readonly reason: string;
  readonly hadErrors: boolean;
  readonly durationMs: number;
}

export interface ShutdownHandlerOptions {
  readonly logger: AppLogger;
  readonly timeoutMs: number;
  readonly onComplete?: (summary: ShutdownSummary) => void;
}

/**
 * Coordinates idempotent, ordered graceful shutdown across registered server and resource hooks
 * when OS signals (SIGINT, SIGTERM) or explicit shutdown triggers occur.
 */
export class ShutdownHandler {
  private readonly logger: AppLogger;
  private readonly timeoutMs: number;
  private readonly onComplete: ((summary: ShutdownSummary) => void) | undefined;
  private readonly hooks: ShutdownHook[] = [];
  private readonly signalListeners = new Map<NodeJS.Signals, () => void>();
  private inFlightShutdown: Promise<ShutdownSummary> | null = null;

  public constructor(options: ShutdownHandlerOptions) {
    this.logger = options.logger;
    this.timeoutMs = options.timeoutMs;
    this.onComplete = options.onComplete;
  }

  /**
   * Registers a teardown hook executed in FIFO order during shutdown.
   */
  public register(hook: ShutdownHook): void {
    this.hooks.push(hook);
  }

  /**
   * Attaches process signal handlers (SIGINT and SIGTERM by default).
   */
  public installSignalHandlers(signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM']): void {
    for (const signal of signals) {
      if (this.signalListeners.has(signal)) {
        continue;
      }
      const listener = (): void => {
        void this.shutdown(signal);
      };
      this.signalListeners.set(signal, listener);
      process.on(signal, listener);
    }
  }

  /**
   * Removes any process signal handlers installed by this instance.
   */
  public uninstallSignalHandlers(): void {
    for (const [signal, listener] of this.signalListeners.entries()) {
      process.off(signal, listener);
    }
    this.signalListeners.clear();
  }

  public isShuttingDown(): boolean {
    return this.inFlightShutdown !== null;
  }

  /**
   * Executes all registered hooks sequentially once; repeat calls await the active shutdown.
   */
  public shutdown(reason: string): Promise<ShutdownSummary> {
    if (this.inFlightShutdown !== null) {
      this.logger.debug({ reason }, 'Shutdown already in progress; ignoring duplicate trigger');
      return this.inFlightShutdown;
    }

    const startNs = process.hrtime.bigint();
    this.logger.info({ reason, hookCount: this.hooks.length }, 'Initiating graceful shutdown');

    this.inFlightShutdown = (async (): Promise<ShutdownSummary> => {
      let hadErrors = false;

      for (const hook of this.hooks) {
        try {
          this.logger.debug({ hook: hook.name }, 'Running shutdown hook');
          await hook.run(this.timeoutMs);
        } catch (error) {
          hadErrors = true;
          this.logger.error({ err: error, hook: hook.name }, 'Shutdown hook failed');
        }
      }

      const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(3));
      const summary: ShutdownSummary = { reason, hadErrors, durationMs };
      this.logger.info(summary, 'Graceful shutdown complete');
      this.uninstallSignalHandlers();
      this.onComplete?.(summary);
      return summary;
    })();

    return this.inFlightShutdown;
  }
}
