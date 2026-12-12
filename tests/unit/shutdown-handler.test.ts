import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../../src/logging/logger.js';
import { ShutdownHandler } from '../../src/server/shutdown-handler.js';

const handlersToCleanup: ShutdownHandler[] = [];

afterEach(() => {
  while (handlersToCleanup.length > 0) {
    const handler = handlersToCleanup.pop();
    handler?.uninstallSignalHandlers();
  }
});

describe('ShutdownHandler', () => {
  it('executes registered hooks sequentially with the configured timeout', async () => {
    const logger = createLogger({ level: 'silent' });
    const order: string[] = [];
    const onComplete = vi.fn();

    const handler = new ShutdownHandler({
      logger,
      timeoutMs: 2500,
      onComplete,
    });
    handlersToCleanup.push(handler);

    handler.register({
      name: 'first',
      run: async (timeoutMs) => {
        expect(timeoutMs).toBe(2500);
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push('first');
      },
    });
    handler.register({
      name: 'second',
      run: () => {
        order.push('second');
      },
    });

    const summary = await handler.shutdown('SIGTERM');

    expect(order).toEqual(['first', 'second']);
    expect(summary.reason).toBe('SIGTERM');
    expect(summary.hadErrors).toBe(false);
    expect(handler.isShuttingDown()).toBe(true);
    expect(onComplete).toHaveBeenCalledWith(summary);
  });

  it('is idempotent when shutdown is triggered multiple times concurrently', async () => {
    const logger = createLogger({ level: 'silent' });
    const runSpy = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const handler = new ShutdownHandler({ logger, timeoutMs: 1000 });
    handlersToCleanup.push(handler);
    handler.register({ name: 'only-once', run: runSpy });

    const [first, second] = await Promise.all([
      handler.shutdown('SIGINT'),
      handler.shutdown('SIGTERM'),
    ]);

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(first.reason).toBe('SIGINT');
  });

  it('continues executing remaining hooks if an earlier hook throws', async () => {
    const logger = createLogger({ level: 'silent' });
    const secondSpy = vi.fn();

    const handler = new ShutdownHandler({ logger, timeoutMs: 1000 });
    handlersToCleanup.push(handler);

    handler.register({
      name: 'failing-hook',
      run: () => {
        throw new Error('hook exploded');
      },
    });
    handler.register({
      name: 'cleanup-hook',
      run: secondSpy,
    });

    const summary = await handler.shutdown('manual');

    expect(secondSpy).toHaveBeenCalledTimes(1);
    expect(summary.hadErrors).toBe(true);
  });

  it('installs and uninstalls process signal listeners cleanly', () => {
    const logger = createLogger({ level: 'silent' });
    const handler = new ShutdownHandler({ logger, timeoutMs: 500 });
    handlersToCleanup.push(handler);

    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');

    handler.installSignalHandlers();
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm + 1);

    handler.uninstallSignalHandlers();
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
  });
});
