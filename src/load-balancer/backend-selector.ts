import type { Backend } from '../backend/backend.js';

export const LOAD_BALANCER_ALGORITHMS = [
  'round-robin',
  'weighted-round-robin',
  'least-connections',
  'consistent-hashing',
] as const;

export type LoadBalancerAlgorithm = (typeof LOAD_BALANCER_ALGORITHMS)[number];

export interface SelectionInput {
  readonly backends: readonly Backend[];
  readonly hashKey?: string;
}

/**
 * Common strategy interface implemented by all NexusLB load-balancing algorithms.
 */
export interface BackendSelector {
  readonly algorithm: LoadBalancerAlgorithm;
  select(input: SelectionInput): Backend | undefined;
}
