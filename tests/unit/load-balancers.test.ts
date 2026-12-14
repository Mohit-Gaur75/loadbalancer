import { describe, expect, it } from 'vitest';

import { Backend } from '../../src/backend/backend.js';
import { ConsistentHashingSelector } from '../../src/load-balancer/consistent-hashing.js';
import { LeastConnectionsSelector } from '../../src/load-balancer/least-connections.js';
import { RoundRobinSelector } from '../../src/load-balancer/round-robin.js';
import { WeightedRoundRobinSelector } from '../../src/load-balancer/weighted-round-robin.js';

function makeBackends(specs: readonly { id: string; weight?: number }[]): Backend[] {
  return specs.map(
    (spec, idx) =>
      new Backend({
        id: spec.id,
        url: `http://127.0.0.1:${String(3001 + idx)}`,
        weight: spec.weight ?? 1,
      }),
  );
}

describe('Load balancing selectors', () => {
  it('RoundRobinSelector cycles evenly and returns undefined on empty pool', () => {
    const selector = new RoundRobinSelector();
    expect(selector.select({ backends: [] })).toBeUndefined();

    const pool = makeBackends([{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]);
    const sequence = Array.from({ length: 6 }, () => selector.select({ backends: pool })?.id);
    expect(sequence).toEqual(['b1', 'b2', 'b3', 'b1', 'b2', 'b3']);
  });

  it('WeightedRoundRobinSelector follows smooth weighted distribution without clumping', () => {
    const selector = new WeightedRoundRobinSelector();
    const pool = makeBackends([
      { id: 'b1', weight: 3 },
      { id: 'b2', weight: 2 },
      { id: 'b3', weight: 1 },
    ]);

    const sequence = Array.from({ length: 6 }, () => selector.select({ backends: pool })?.id);
    expect(sequence).toEqual(['b1', 'b2', 'b1', 'b3', 'b2', 'b1']);

    const counts: Record<string, number> = { b1: 0, b2: 0, b3: 0 };
    for (let i = 0; i < 60; i += 1) {
      const id = selector.select({ backends: pool })?.id;
      if (id !== undefined) {
        counts[id] = (counts[id] ?? 0) + 1;
      }
    }
    expect(counts).toEqual({ b1: 30, b2: 20, b3: 10 });
  });

  it('LeastConnectionsSelector chooses fewest active HTTP requests and rotates ties', () => {
    const selector = new LeastConnectionsSelector();
    const [b1, b2, b3] = makeBackends([{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]);
    if (!b1 || !b2 || !b3) {
      throw new Error('Expected 3 backends');
    }
    const pool = [b1, b2, b3];

    // All idle -> rotates across pool instead of sticking to b1.
    const idlePicks = Array.from({ length: 3 }, () => selector.select({ backends: pool })?.id);
    expect(new Set(idlePicks)).toEqual(new Set(['b1', 'b2', 'b3']));

    b1.incrementActiveRequests();
    b1.incrementActiveRequests();
    b2.incrementActiveRequests();
    // b3 has 0 active requests -> always picked.
    expect(selector.select({ backends: pool })?.id).toBe('b3');
    expect(selector.select({ backends: pool })?.id).toBe('b3');
  });

  it('ConsistentHashingSelector routes keys deterministically and minimizes remapping on scale-out', () => {
    const selector = new ConsistentHashingSelector({ virtualNodes: 150 });
    const pool3 = makeBackends([{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]);
    const pool4 = makeBackends([{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }, { id: 'b4' }]);

    // Deterministic sticky routing.
    const first = selector.select({ backends: pool3, hashKey: 'tenant-42' })?.id;
    for (let i = 0; i < 10; i += 1) {
      expect(selector.select({ backends: pool3, hashKey: 'tenant-42' })?.id).toBe(first);
    }

    // Missing hash key falls back smoothly across pool.
    const keyless = Array.from({ length: 3 }, () => selector.select({ backends: pool3 })?.id);
    expect(new Set(keyless)).toEqual(new Set(['b1', 'b2', 'b3']));

    // Verify all 3 nodes receive balanced traffic and adding a 4th node remaps ~1/4 of keys (< 45%).
    const keys = Array.from({ length: 400 }, (_, i) => `user-${String(i)}`);
    const before = new Map<string, string>();
    const distribution: Record<string, number> = { b1: 0, b2: 0, b3: 0 };
    for (const key of keys) {
      const id = selector.select({ backends: pool3, hashKey: key })?.id;
      if (id !== undefined) {
        before.set(key, id);
        distribution[id] = (distribution[id] ?? 0) + 1;
      }
    }
    expect(distribution['b1']).toBeGreaterThan(50);
    expect(distribution['b2']).toBeGreaterThan(50);
    expect(distribution['b3']).toBeGreaterThan(50);

    let remapped = 0;
    for (const key of keys) {
      const nextId = selector.select({ backends: pool4, hashKey: key })?.id;
      if (nextId !== before.get(key)) {
        remapped += 1;
      }
    }
    // Ideal consistent hashing remaps ~25% (100/400) when growing from 3 to 4 nodes.
    expect(remapped).toBeLessThan(180);
  });
});
