import type { Backend } from '../backend/backend.js';
import type { BackendSelector, SelectionInput } from './backend-selector.js';

/**
 * Distributes requests sequentially across eligible backends using an unsigned 32-bit cursor.
 */
export class RoundRobinSelector implements BackendSelector {
  public readonly algorithm = 'round-robin' as const;
  private cursor = 0;

  public select({ backends }: SelectionInput): Backend | undefined {
    if (backends.length === 0) {
      return undefined;
    }

    const index = this.cursor % backends.length;
    this.cursor = (this.cursor + 1) >>> 0;
    return backends[index];
  }
}
