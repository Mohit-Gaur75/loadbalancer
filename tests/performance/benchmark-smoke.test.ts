import { describe, expect, it } from 'vitest';

import { runBenchmarkScenario } from '../../scripts/benchmark.js';

describe('Autocannon benchmark harness smoke test', () => {
  it('measures direct and proxy scenarios without errors', async () => {
    const direct = await runBenchmarkScenario({
      name: 'Smoke Direct',
      mode: 'direct',
      connections: 5,
      durationSeconds: 1,
      warmupSeconds: 0,
    });

    expect(direct.totalRequests).toBeGreaterThan(0);
    expect(direct.requestsPerSec).toBeGreaterThan(0);
    expect(direct.errors).toBe(0);

    const proxied = await runBenchmarkScenario({
      name: 'Smoke Proxy',
      mode: 'proxy',
      backendCount: 2,
      algorithm: 'round-robin',
      connections: 5,
      durationSeconds: 1,
      warmupSeconds: 0,
    });

    expect(proxied.totalRequests).toBeGreaterThan(0);
    expect(proxied.requestsPerSec).toBeGreaterThan(0);
    expect(proxied.errors).toBe(0);
  });
});
