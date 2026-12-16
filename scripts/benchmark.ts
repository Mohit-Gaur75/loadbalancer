import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import autocannon, { type Result as AutocannonResult } from 'autocannon';

import {
  createSampleBackend,
  type SampleBackendInstance,
} from '../backend-servers/create-sample-backend.js';
import { BackendRegistry } from '../src/backend/backend-registry.js';
import { DEFAULT_CONFIG } from '../src/config/default-config.js';
import { HealthMonitor } from '../src/health/health-monitor.js';
import type { LoadBalancerAlgorithm } from '../src/load-balancer/backend-selector.js';
import { LoadBalancer } from '../src/load-balancer/load-balancer.js';
import { createLogger } from '../src/logging/logger.js';
import { createTrustedProxySet } from '../src/proxy/header-manager.js';
import { ProxyEngine } from '../src/proxy/proxy-engine.js';
import { CircuitBreakerRegistry } from '../src/resilience/circuit-breaker.js';
import { TokenBucketRateLimiter } from '../src/resilience/rate-limiter.js';
import { RetryPolicy } from '../src/resilience/retry-policy.js';
import { ProxyServer } from '../src/server/proxy-server.js';
import { createProxyRequestHandler } from '../src/server/request-handler.js';

export interface BenchmarkScenarioSpec {
  readonly name: string;
  readonly mode: 'direct' | 'proxy';
  readonly backendCount?: number;
  readonly failingBackends?: number;
  readonly algorithm?: LoadBalancerAlgorithm;
  readonly connections: number;
  readonly overallRate?: number;
  readonly rateLimitEnabled?: boolean;
  readonly healthCheckEnabled?: boolean;
  readonly durationSeconds: number;
  readonly warmupSeconds: number;
}

export interface BenchmarkMeasurement {
  readonly scenario: string;
  readonly connections: number;
  readonly durationSeconds: number;
  readonly requestsPerSec: number;
  readonly totalRequests: number;
  readonly avgLatencyMs: number;
  readonly p50Ms: number;
  readonly p97_5Ms: number;
  readonly p99Ms: number;
  readonly errors: number;
  readonly timeouts: number;
  readonly non2xx: number;
  readonly errorRatePct: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly rssMb: number;
  readonly heapUsedMb: number;
}

function runAutocannon(opts: autocannon.Options): Promise<AutocannonResult> {
  return new Promise<AutocannonResult>((resolve, reject) => {
    autocannon(opts, (err, result) => {
      if (err !== null && err !== undefined) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      resolve(result);
    });
  });
}

async function runProxyScenario(spec: BenchmarkScenarioSpec): Promise<BenchmarkMeasurement> {
  const logger = createLogger({ level: 'silent' });
  const backendCount = spec.backendCount ?? 3;
  const failingBackends = spec.failingBackends ?? 0;
  const weights = [3, 2, 1];
  const instances: SampleBackendInstance[] = [];
  const registry = new BackendRegistry([], {
    poolConfig: DEFAULT_CONFIG.connectionPool,
  });

  for (let i = 0; i < backendCount; i += 1) {
    const id = `backend-${String(i + 1)}`;
    const isFailing = i >= backendCount - failingBackends;
    if (isFailing) {
      // Reserve an ephemeral closed port to simulate an unreachable backend.
      const temp = createSampleBackend({ id, port: 0 });
      const addr = await temp.start();
      await temp.stop();
      registry.register({
        id,
        url: `http://127.0.0.1:${String(addr.port)}`,
        weight: weights[i] ?? 1,
      });
    } else {
      const instance = createSampleBackend({ id, port: 0 });
      const addr = await instance.start();
      instances.push(instance);
      registry.register({
        id,
        url: `http://127.0.0.1:${String(addr.port)}`,
        weight: weights[i] ?? 1,
      });
    }
  }

  const trustedProxies = createTrustedProxySet(DEFAULT_CONFIG.security.trustedProxies);
  const circuitBreakers = new CircuitBreakerRegistry({
    registry,
    config: DEFAULT_CONFIG.circuitBreaker,
    logger,
  });
  const rateLimiter = new TokenBucketRateLimiter({
    config: {
      ...DEFAULT_CONFIG.rateLimit,
      enabled: spec.rateLimitEnabled ?? false,
      requestsPerSecond: 10_000,
      burstCapacity: 20_000,
      globalRequestsPerSecond: 50_000,
      globalBurstCapacity: 50_000,
    },
  });
  const retryPolicy = new RetryPolicy({
    config: {
      ...DEFAULT_CONFIG.retry,
      baseDelayMs: 5,
      maxDelayMs: 20,
    },
  });
  const loadBalancer = new LoadBalancer({
    registry,
    config: {
      ...DEFAULT_CONFIG.loadBalancer,
      algorithm: spec.algorithm ?? 'round-robin',
    },
    trustedProxies,
    isBackendAvailable: (backend) => circuitBreakers.isAvailable(backend.id),
  });
  const proxyEngine = new ProxyEngine({
    logger,
    routing: DEFAULT_CONFIG.routing,
    trustedProxies,
    connectionPool: DEFAULT_CONFIG.connectionPool,
  });

  let serverRef: ProxyServer | null = null;
  const requestListener = createProxyRequestHandler({
    logger,
    proxyEngine,
    selectBackend: (req, excludeIds) => loadBalancer.selectBackend(req, excludeIds),
    circuitBreakers,
    rateLimiter,
    retryPolicy,
    trustedProxies,
    isDraining: () => serverRef?.isDraining() ?? false,
    maxBodyBytes: DEFAULT_CONFIG.server.maxBodyBytes,
  });

  const server = new ProxyServer({
    config: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port: 0 },
    logger,
    requestListener,
  });
  serverRef = server;

  const healthMonitor =
    spec.healthCheckEnabled === true
      ? new HealthMonitor({
          registry,
          config: { ...DEFAULT_CONFIG.healthCheck, enabled: true, intervalMs: 1000 },
          logger,
        })
      : null;

  try {
    const addr = await server.start();
    healthMonitor?.start();
    const targetUrl = `http://127.0.0.1:${String(addr.port)}/bench`;

    if (spec.warmupSeconds > 0) {
      await runAutocannon({
        url: targetUrl,
        connections: spec.connections,
        duration: spec.warmupSeconds,
        ...(spec.overallRate !== undefined ? { overallRate: spec.overallRate } : {}),
      });
    }

    const startCpu = process.cpuUsage();
    const result = await runAutocannon({
      url: targetUrl,
      connections: spec.connections,
      duration: spec.durationSeconds,
      ...(spec.overallRate !== undefined ? { overallRate: spec.overallRate } : {}),
    });
    const cpuDelta = process.cpuUsage(startCpu);
    const mem = process.memoryUsage();

    const totalRequests = result['2xx'] + result.non2xx + result.errors + result.timeouts;
    const failedCount = result.errors + result.timeouts + result.non2xx;
    const errorRatePct =
      totalRequests > 0 ? Number(((failedCount / totalRequests) * 100).toFixed(3)) : 0;

    return {
      scenario: spec.name,
      connections: spec.connections,
      durationSeconds: spec.durationSeconds,
      requestsPerSec: Number(result.requests.average.toFixed(1)),
      totalRequests,
      avgLatencyMs: Number(result.latency.average.toFixed(2)),
      p50Ms: Number(result.latency.p50.toFixed(2)),
      p97_5Ms: Number(result.latency.p97_5.toFixed(2)),
      p99Ms: Number(result.latency.p99.toFixed(2)),
      errors: result.errors,
      timeouts: result.timeouts,
      non2xx: result.non2xx,
      errorRatePct,
      cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
      cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(1)),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    };
  } finally {
    await healthMonitor?.stop();
    rateLimiter.stop();
    await server.gracefulStop(2000);
    registry.destroyAllPools();
    await Promise.all(instances.map((instance) => instance.stop()));
  }
}

async function runDirectScenario(spec: BenchmarkScenarioSpec): Promise<BenchmarkMeasurement> {
  const backend = createSampleBackend({ id: 'direct-backend', port: 0 });
  const addr = await backend.start();
  const targetUrl = `http://127.0.0.1:${String(addr.port)}/bench`;

  try {
    if (spec.warmupSeconds > 0) {
      await runAutocannon({
        url: targetUrl,
        connections: spec.connections,
        duration: spec.warmupSeconds,
      });
    }

    const startCpu = process.cpuUsage();
    const result = await runAutocannon({
      url: targetUrl,
      connections: spec.connections,
      duration: spec.durationSeconds,
    });
    const cpuDelta = process.cpuUsage(startCpu);
    const mem = process.memoryUsage();

    const totalRequests = result['2xx'] + result.non2xx + result.errors + result.timeouts;
    const failedCount = result.errors + result.timeouts + result.non2xx;
    const errorRatePct =
      totalRequests > 0 ? Number(((failedCount / totalRequests) * 100).toFixed(3)) : 0;

    return {
      scenario: spec.name,
      connections: spec.connections,
      durationSeconds: spec.durationSeconds,
      requestsPerSec: Number(result.requests.average.toFixed(1)),
      totalRequests,
      avgLatencyMs: Number(result.latency.average.toFixed(2)),
      p50Ms: Number(result.latency.p50.toFixed(2)),
      p97_5Ms: Number(result.latency.p97_5.toFixed(2)),
      p99Ms: Number(result.latency.p99.toFixed(2)),
      errors: result.errors,
      timeouts: result.timeouts,
      non2xx: result.non2xx,
      errorRatePct,
      cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
      cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(1)),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    };
  } finally {
    await backend.stop();
  }
}

/**
 * Runs a single Autocannon benchmark scenario (direct backend or full NexusLB proxy stack).
 */
export async function runBenchmarkScenario(
  spec: BenchmarkScenarioSpec,
): Promise<BenchmarkMeasurement> {
  return spec.mode === 'direct' ? runDirectScenario(spec) : runProxyScenario(spec);
}

export function buildDefaultScenarios(
  durationSeconds: number,
  warmupSeconds: number,
): readonly BenchmarkScenarioSpec[] {
  return [
    {
      name: 'Direct Backend Baseline',
      mode: 'direct',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Proxy (1 Backend, RR)',
      mode: 'proxy',
      backendCount: 1,
      algorithm: 'round-robin',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Proxy (3 Backends, RR)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'round-robin',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Proxy (3 Backends, WRR 3:2:1)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'weighted-round-robin',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Proxy (3 Backends, Least Conn)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'least-connections',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Proxy (3 Backends, Consistent Hash)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'consistent-hashing',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Concurrency c=10 (3 Backends, RR)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'round-robin',
      connections: 10,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Concurrency c=100 (3 Backends, RR)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'round-robin',
      connections: 100,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Rate Limit Enabled (500 req/s cap)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'round-robin',
      connections: 50,
      overallRate: 500,
      rateLimitEnabled: true,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Rate Limit Disabled (500 req/s cap)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'round-robin',
      connections: 50,
      overallRate: 500,
      rateLimitEnabled: false,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: 'Health Check Enabled (1s interval)',
      mode: 'proxy',
      backendCount: 3,
      algorithm: 'round-robin',
      connections: 50,
      healthCheckEnabled: true,
      durationSeconds,
      warmupSeconds,
    },
    {
      name: '2 Healthy + 1 Failing Backend (RR)',
      mode: 'proxy',
      backendCount: 3,
      failingBackends: 1,
      algorithm: 'round-robin',
      connections: 50,
      durationSeconds,
      warmupSeconds,
    },
  ];
}

async function main(): Promise<void> {
  const durationSeconds = Number(process.env['BENCH_DURATION_SECONDS'] ?? '5');
  const warmupSeconds = Number(process.env['BENCH_WARMUP_SECONDS'] ?? '2');
  const scenarios = buildDefaultScenarios(durationSeconds, warmupSeconds);

  const cpus = os.cpus();
  const totalRamGb = (os.totalmem() / (1024 * 1024 * 1024)).toFixed(1);
  process.stdout.write(
    `Environment: ${os.platform()} ${os.release()} | CPU: ${cpus[0]?.model ?? 'unknown'} (${String(cpus.length)} logical cores) | RAM: ${totalRamGb} GB | Node: ${process.version}\n`,
  );
  process.stdout.write(
    `Running ${String(scenarios.length)} Autocannon scenarios (warmup=${String(warmupSeconds)}s, measure=${String(durationSeconds)}s)...\n\n`,
  );

  const results: BenchmarkMeasurement[] = [];
  for (const scenario of scenarios) {
    process.stdout.write(`-> Running: ${scenario.name}...\n`);
    const measurement = await runBenchmarkScenario(scenario);
    results.push(measurement);
    process.stdout.write(
      `   RPS=${String(measurement.requestsPerSec)} avg=${String(measurement.avgLatencyMs)}ms p50=${String(measurement.p50Ms)}ms p97.5=${String(measurement.p97_5Ms)}ms p99=${String(measurement.p99Ms)}ms errRate=${String(measurement.errorRatePct)}% rss=${String(measurement.rssMb)}MB\n`,
    );
  }

  process.stdout.write('\n--- JSON SUMMARY ---\n');
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `Benchmark failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
