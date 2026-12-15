import { describe, expect, it, vi } from 'vitest';

import { BackendRegistry } from '../../src/backend/backend-registry.js';
import { ConfigError, ConflictError, NotFoundError } from '../../src/utils/errors.js';

describe('BackendRegistry', () => {
  it('initializes with initial backends and preserves insertion order', () => {
    const registry = new BackendRegistry([
      { id: 'backend-1', url: 'http://127.0.0.1:3001', weight: 3 },
      { id: 'backend-2', url: 'http://127.0.0.1:3002', weight: 2 },
    ]);

    expect(registry.size()).toBe(2);
    expect(registry.getAll().map((b) => b.id)).toEqual(['backend-1', 'backend-2']);
    expect(registry.getEligible().map((b) => b.id)).toEqual(['backend-1', 'backend-2']);
    expect(registry.has('backend-1')).toBe(true);
    expect(registry.get('missing')).toBeUndefined();
  });

  it('rejects duplicate backend ids during construction and registration', () => {
    expect(
      () =>
        new BackendRegistry([
          { id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 },
          { id: 'b1', url: 'http://127.0.0.1:3002', weight: 1 },
        ]),
    ).toThrow(ConflictError);

    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }]);
    expect(() => {
      registry.register({ id: 'b1', url: 'http://127.0.0.1:3002', weight: 2 });
    }).toThrow(ConflictError);
  });

  it('emits typed events on registration, removal, health transitions, and admin state changes', () => {
    const registry = new BackendRegistry();
    const onRegistered = vi.fn();
    const onRemoved = vi.fn();
    const onHealthChanged = vi.fn();
    const onStateChanged = vi.fn();

    registry.on('backend:registered', onRegistered);
    registry.on('backend:removed', onRemoved);
    registry.on('backend:healthChanged', onHealthChanged);
    registry.on('backend:stateChanged', onStateChanged);

    registry.register({ id: 'b1', url: 'http://127.0.0.1:3001', weight: 2 });
    expect(onRegistered).toHaveBeenCalledTimes(1);

    const t1 = new Date('2026-12-12T10:00:00.000Z');
    const t2 = new Date('2026-12-12T10:00:05.000Z');

    // Same status updates timestamp without emitting duplicate transition event.
    expect(registry.updateHealth('b1', 'HEALTHY', t1)).toBe(false);
    expect(onHealthChanged).toHaveBeenCalledTimes(0);
    expect(registry.getOrThrow('b1').getSnapshot().lastHealthCheckAt).toBe(t1.toISOString());

    // Actual transition emits healthChanged once.
    expect(registry.updateHealth('b1', 'UNHEALTHY', t2)).toBe(true);
    expect(onHealthChanged).toHaveBeenCalledTimes(1);
    expect(onHealthChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        previous: 'HEALTHY',
        current: 'UNHEALTHY',
      }),
    );

    expect(registry.updateAdminState('b1', 'DRAINING')).toBe(true);
    expect(registry.updateAdminState('b1', 'DRAINING')).toBe(false);
    expect(onStateChanged).toHaveBeenCalledTimes(1);

    registry.remove('b1');
    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(registry.size()).toBe(0);
  });

  it('filters eligible backends and calculates accurate registry summary', () => {
    const registry = new BackendRegistry([
      { id: 'b1', url: 'http://127.0.0.1:3001', weight: 3 },
      { id: 'b2', url: 'http://127.0.0.1:3002', weight: 2 },
      { id: 'b3', url: 'http://127.0.0.1:3003', weight: 1 },
    ]);

    registry.getOrThrow('b1').incrementActiveRequests();
    registry.getOrThrow('b1').incrementActiveRequests();
    registry.updateHealth('b2', 'UNHEALTHY');
    registry.updateAdminState('b3', 'DRAINING');

    expect(registry.getEligible().map((b) => b.id)).toEqual(['b1']);
    expect(registry.getSummary()).toEqual({
      total: 3,
      healthy: 2,
      unhealthy: 1,
      active: 2,
      draining: 1,
      disabled: 0,
      eligible: 1,
      activeRequests: 2,
    });

    registry.updateWeight('b1', 10);
    expect(registry.getOrThrow('b1').getWeight()).toBe(10);
    expect(() => {
      registry.updateWeight('b1', 0);
    }).toThrow(ConfigError);
  });

  it('throws NotFoundError when accessing or mutating unknown backend ids', () => {
    const registry = new BackendRegistry();

    expect(() => registry.getOrThrow('missing')).toThrow(NotFoundError);
    expect(() => registry.remove('missing')).toThrow(NotFoundError);
    expect(() => registry.updateHealth('missing', 'UNHEALTHY')).toThrow(NotFoundError);
    expect(() => registry.updateAdminState('missing', 'DISABLED')).toThrow(NotFoundError);
    expect(() => {
      registry.updateWeight('missing', 2);
    }).toThrow(NotFoundError);
  });

  it('propagates poolConfig and destroys backend pools on remove() and destroyAllPools()', () => {
    const registry = new BackendRegistry([{ id: 'b1', url: 'http://127.0.0.1:3001', weight: 1 }], {
      poolConfig: {
        keepAlive: true,
        maxSocketsPerBackend: 12,
        maxFreeSocketsPerBackend: 4,
        idleSocketTimeoutMs: 5_000,
        connectTimeoutMs: 1_000,
        responseTimeoutMs: 2_000,
      },
    });
    const b2 = registry.register({ id: 'b2', url: 'http://127.0.0.1:3002', weight: 1 });
    expect(registry.getOrThrow('b1').getAgent().maxSockets).toBe(12);
    expect(b2.getAgent().maxSockets).toBe(12);

    const b1DestroySpy = vi.spyOn(registry.getOrThrow('b1'), 'destroyPool');
    const b2DestroySpy = vi.spyOn(b2, 'destroyPool');

    registry.remove('b1');
    expect(b1DestroySpy).toHaveBeenCalledTimes(1);

    registry.destroyAllPools();
    expect(b2DestroySpy).toHaveBeenCalledTimes(1);
  });
});
