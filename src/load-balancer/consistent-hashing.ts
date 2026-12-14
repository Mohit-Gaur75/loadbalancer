import crypto from 'node:crypto';

import type { Backend } from '../backend/backend.js';
import type { BackendSelector, SelectionInput } from './backend-selector.js';

interface HashRingPoint {
  readonly hash: number;
  readonly backendId: string;
}

export interface ConsistentHashingOptions {
  readonly virtualNodes?: number;
}

const DEFAULT_VIRTUAL_NODES = 150;

function hashToUint32(value: string): number {
  return crypto.createHash('sha256').update(value).digest().readUInt32BE(0);
}

/**
 * Virtual-node Consistent Hashing selector using SHA-256 32-bit ring positions
 * and O(log(N * V)) binary search. Falls back to round-robin when no key is provided.
 */
export class ConsistentHashingSelector implements BackendSelector {
  public readonly algorithm = 'consistent-hashing' as const;
  private readonly virtualNodes: number;
  private ringSignature = '';
  private ring: HashRingPoint[] = [];
  private fallbackCursor = 0;

  public constructor(options: ConsistentHashingOptions = {}) {
    const virtualNodes = options.virtualNodes ?? DEFAULT_VIRTUAL_NODES;
    if (!Number.isInteger(virtualNodes) || virtualNodes < 1) {
      throw new RangeError('virtualNodes must be an integer >= 1');
    }
    this.virtualNodes = virtualNodes;
  }

  public select({ backends, hashKey }: SelectionInput): Backend | undefined {
    if (backends.length === 0) {
      this.ringSignature = '';
      this.ring = [];
      return undefined;
    }

    if (hashKey === undefined || hashKey.length === 0) {
      const index = this.fallbackCursor % backends.length;
      this.fallbackCursor = (this.fallbackCursor + 1) >>> 0;
      return backends[index];
    }

    this.ensureRing(backends);
    const keyHash = hashToUint32(hashKey);
    const backendMap = new Map<string, Backend>();
    for (const backend of backends) {
      backendMap.set(backend.id, backend);
    }

    const startIndex = this.findClockwiseIndex(keyHash);
    const point = this.ring[startIndex];
    if (point === undefined) {
      return backends[0];
    }
    return backendMap.get(point.backendId) ?? backends[0];
  }

  private ensureRing(backends: readonly Backend[]): void {
    const signature = backends
      .map((backend) => backend.id)
      .sort()
      .join('\0');

    if (signature === this.ringSignature) {
      return;
    }

    const points: HashRingPoint[] = [];
    for (const backend of backends) {
      for (let vnode = 0; vnode < this.virtualNodes; vnode += 1) {
        points.push({
          hash: hashToUint32(`${backend.id}#${String(vnode)}`),
          backendId: backend.id,
        });
      }
    }

    points.sort((a, b) => a.hash - b.hash || a.backendId.localeCompare(b.backendId));
    this.ring = points;
    this.ringSignature = signature;
  }

  private findClockwiseIndex(targetHash: number): number {
    let low = 0;
    let high = this.ring.length - 1;
    let result = 0;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const point = this.ring[mid];
      if (point !== undefined && point.hash >= targetHash) {
        result = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }

    return result;
  }
}
