import type { Backend } from '../backend/backend.js';
import type { BackendSelector, SelectionInput } from './backend-selector.js';

/**
 * Implements NGINX-style Smooth Weighted Round Robin (SWRR).
 * Unlike naive WRR (which sends consecutive bursts to the highest-weight backend),
 * SWRR interleaves selections smoothly while preserving exact long-term weight ratios.
 */
export class WeightedRoundRobinSelector implements BackendSelector {
  public readonly algorithm = 'weighted-round-robin' as const;
  private readonly currentWeights = new Map<string, number>();

  public select({ backends }: SelectionInput): Backend | undefined {
    if (backends.length === 0) {
      this.currentWeights.clear();
      return undefined;
    }

    if (backends.length === 1) {
      return backends[0];
    }

    // Prune entries for removed/ineligible backends to prevent unbounded map growth.
    if (this.currentWeights.size > backends.length) {
      const activeIds = new Set(backends.map((backend) => backend.id));
      for (const id of this.currentWeights.keys()) {
        if (!activeIds.has(id)) {
          this.currentWeights.delete(id);
        }
      }
    }

    let totalWeight = 0;
    let selected: Backend | undefined;
    let bestWeight = -Infinity;

    for (const backend of backends) {
      const effectiveWeight = backend.getWeight();
      totalWeight += effectiveWeight;
      const updatedWeight = (this.currentWeights.get(backend.id) ?? 0) + effectiveWeight;
      this.currentWeights.set(backend.id, updatedWeight);

      if (updatedWeight > bestWeight) {
        bestWeight = updatedWeight;
        selected = backend;
      }
    }

    if (selected !== undefined) {
      const selectedCurrent = this.currentWeights.get(selected.id) ?? 0;
      this.currentWeights.set(selected.id, selectedCurrent - totalWeight);
    }

    return selected;
  }
}
