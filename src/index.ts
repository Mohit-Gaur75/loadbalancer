import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { AdminServer } from './admin/admin-server.js';
import { parseBackendEndpoint } from './backend/backend.js';
import { BackendRegistry } from './backend/backend-registry.js';
import { loadConfig } from './config/config-loader.js';
import { HealthMonitor } from './health/health-monitor.js';
import { LoadBalancer } from './load-balancer/load-balancer.js';
import { createLogger } from './logging/logger.js';
import { MetricsCollector } from './metrics/metrics-collector.js';
import { MetricsServer } from './metrics/metrics-server.js';
import { createTrustedProxySet } from './proxy/header-manager.js';
import { ProxyEngine } from './proxy/proxy-engine.js';
import { CircuitBreakerRegistry } from './resilience/circuit-breaker.js';
import { TokenBucketRateLimiter } from './resilience/rate-limiter.js';
import { RetryPolicy } from './resilience/retry-policy.js';
import { ProxyServer } from './server/proxy-server.js';
import { createProxyRequestHandler } from './server/request-handler.js';
import { ShutdownHandler } from './server/shutdown-handler.js';
import {
  assertAllowedBackendHost,
  createBackendHostAllowlist,
  isBackendHostAllowed,
} from './security/host-allowlist.js';

export interface AppMetadata {
  readonly name: string;
  readonly version: string;
  readonly nodeVersion: string;
}

/**
 * Returns basic application metadata used during startup and health diagnostics.
 */
export function getAppMetadata(): AppMetadata {
  return {
    name: 'NexusLB',
    version: '0.1.0',
    nodeVersion: process.version,
  };
}

function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entryPath)).href;
}

async function bootstrap(): Promise<void> {
  const startedAtMs = Date.now();
  const metadata = getAppMetadata();
  const config = loadConfig({ allowMissingFile: true });
  const logger = createLogger({ level: config.logging.level });
  const backendHostAllowlist = createBackendHostAllowlist(config.security.allowedBackendHosts);
  for (const backendConfig of config.backends) {
    assertAllowedBackendHost(parseBackendEndpoint(backendConfig.url).host, backendHostAllowlist);
  }
  const registry = new BackendRegistry(config.backends, {
    poolConfig: config.connectionPool,
  });

  registry.on('backend:healthChanged', ({ backend, previous, current }) => {
    logger.warn({ backendId: backend.id, previous, current }, 'Backend health status transitioned');
  });

  registry.on('backend:stateChanged', ({ backend, previous, current }) => {
    logger.info(
      { backendId: backend.id, previous, current },
      'Backend administrative state transitioned',
    );
  });

  const trustedProxies = createTrustedProxySet(config.security.trustedProxies);
  const metricsCollector = new MetricsCollector({
    registry,
    collectDefaultMetrics: true,
  });

  const circuitBreakers = new CircuitBreakerRegistry({
    registry,
    config: config.circuitBreaker,
    logger,
    onTransition: (event) => {
      metricsCollector.recordCircuitBreakerTransition(event.backendId, event.from, event.to);
    },
  });
  metricsCollector.setCircuitBreakers(circuitBreakers);

  const rateLimiter = new TokenBucketRateLimiter({
    config: config.rateLimit,
    sweepIntervalMs: Math.min(config.rateLimit.clientTtlMs, 60_000),
  });

  const retryPolicy = new RetryPolicy({
    config: config.retry,
  });

  const loadBalancer = new LoadBalancer({
    registry,
    config: config.loadBalancer,
    trustedProxies,
    isBackendAvailable: (backend) => circuitBreakers.isAvailable(backend.id),
  });

  const proxyEngine = new ProxyEngine({
    logger,
    routing: config.routing,
    trustedProxies,
    connectionPool: config.connectionPool,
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
    maxBodyBytes: config.server.maxBodyBytes,
    metricsCollector,
  });

  const metricsServer = config.metrics.enabled
    ? new MetricsServer({
        config: config.metrics,
        collector: metricsCollector,
        logger,
      })
    : null;

  const server = new ProxyServer({
    config: config.server,
    logger,
    requestListener,
  });
  serverRef = server;

  logger.info(
    {
      version: metadata.version,
      nodeVersion: metadata.nodeVersion,
      host: config.server.host,
      port: config.server.port,
      algorithm: loadBalancer.getAlgorithm(),
      backends: registry.getSummary(),
    },
    'Starting NexusLB reverse proxy server',
  );

  const healthMonitor = config.healthCheck.enabled
    ? new HealthMonitor({
        registry,
        config: config.healthCheck,
        logger,
      })
    : null;

  const shutdownHandler = new ShutdownHandler({
    logger,
    timeoutMs: config.server.shutdownTimeoutMs,
    onComplete: ({ hadErrors }) => {
      if (hadErrors) {
        process.exitCode = 1;
      }
    },
  });

  const adminServer = config.admin.enabled
    ? new AdminServer({
        config: config.admin,
        registry,
        loadBalancer,
        circuitBreakers,
        rateLimiter,
        logger,
        startedAtMs,
        isShuttingDown: () => shutdownHandler.isShuttingDown(),
        isBackendHostAllowed: (host) => isBackendHostAllowed(host, backendHostAllowlist),
      })
    : null;

  shutdownHandler.installSignalHandlers();

  try {
    if (healthMonitor !== null) {
      healthMonitor.start();
      shutdownHandler.register({
        name: 'health-monitor',
        run: async () => {
          await healthMonitor.stop();
        },
      });
    }

    shutdownHandler.register({
      name: 'rate-limiter',
      run: () => {
        rateLimiter.stop();
      },
    });

    if (adminServer !== null) {
      shutdownHandler.register({
        name: 'admin-server',
        run: async () => {
          await adminServer.stop();
        },
      });
      await adminServer.start();
    }

    shutdownHandler.register({
      name: 'proxy-http-server',
      run: async (timeoutMs) => {
        await server.gracefulStop(timeoutMs);
      },
    });

    shutdownHandler.register({
      name: 'backend-pools',
      run: () => {
        registry.destroyAllPools();
      },
    });

    if (metricsServer !== null) {
      shutdownHandler.register({
        name: 'metrics-server',
        run: async () => {
          await metricsServer.stop();
        },
      });
      await metricsServer.start();
    }

    await server.start();
  } catch (error) {
    await shutdownHandler.shutdown('startup-failure');
    throw error;
  }
}

if (isDirectExecution()) {
  bootstrap().catch((error: unknown) => {
    process.stderr.write(
      `Failed to start NexusLB: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
