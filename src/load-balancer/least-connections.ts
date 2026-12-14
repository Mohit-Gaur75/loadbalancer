import type { Backend } from '../backend/backend.js';
import type { BackendSelector, SelectionInput } from './backend-selector.js';

/**
 * Routes each request to the eligible backend with the fewest active in-flight HTTP requests.
 * Explicitly tracks application-level HTTP requests (backend.getActiveRequests()), not raw TCP sockets.
 * Ties are rotated using a round-robin offset so idle pools share traffic evenly.
 */
export class LeastConnectionsSelector implements BackendSelector {
  public readonly algorithm = 'least-connections' as const;
  private tieBreakOffset = 0;

  public select({ backends }: SelectionInput): Backend | undefined {
    const count = backends.length;
    if (count === 0) {
      return undefined;
    }

    const start = this.tieBreakOffset % count;
    this.tieBreakOffset = (this.tieBreakOffset + 1) >>> 0;

    let selected: Backend | undefined;
    let minActive = Infinity;

    for (let i = 0; i < count; i += 1) {
      const candidate = backends[(start + i) % count];
      if (candidate === undefined) {
        continue;
      }
      const active = candidate.getActiveRequests();
      if (active < minActive) {
        minActive = active;
        selected = candidate;
      }
    }

    return selected;
  }
}
