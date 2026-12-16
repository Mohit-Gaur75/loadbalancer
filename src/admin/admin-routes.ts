import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';

import { parseBackendEndpoint } from '../backend/backend.js';
import type { BackendRegistry } from '../backend/backend-registry.js';
import {
  LOAD_BALANCER_ALGORITHMS,
  type LoadBalancerAlgorithm,
} from '../load-balancer/backend-selector.js';
import type { LoadBalancer } from '../load-balancer/load-balancer.js';
import type { AppLogger } from '../logging/logger.js';
import type { CircuitBreakerRegistry } from '../resilience/circuit-breaker.js';
import type { TokenBucketRateLimiter } from '../resilience/rate-limiter.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../utils/errors.js';

const DRAIN_POLL_INTERVAL_MS = 20;
const MAX_DRAIN_TIMEOUT_MS = 300_000;

export const createBackendBodySchema = z
  .object({
    id: z.string().trim().min(1, 'id cannot be empty'),
    url: z.string().trim().min(1, 'url cannot be empty'),
    weight: z.number().int('weight must be an integer').min(1, 'weight must be >= 1').default(1),
  })
  .strict();

export const updateBackendBodySchema = z
  .object({
    weight: z.number().int('weight must be an integer').min(1, 'weight must be >= 1').optional(),
    adminState: z.enum(['ACTIVE', 'DISABLED']).optional(),
  })
  .strict()
  .refine((val) => val.weight !== undefined || val.adminState !== undefined, {
    message: 'At least one of "weight" or "adminState" must be provided',
  });

export const patchConfigBodySchema = z
  .object({
    algorithm: z.enum(LOAD_BALANCER_ALGORITHMS).optional(),
    loadBalancer: z
      .object({
        algorithm: z.enum(LOAD_BALANCER_ALGORITHMS),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (val) => {
      const top = val.algorithm;
      const nested = val.loadBalancer?.algorithm;
      if (top === undefined && nested === undefined) {
        return false;
      }
      if (top !== undefined && nested !== undefined && top !== nested) {
        return false;
      }
      return true;
    },
    {
      message:
        'Provide a valid "algorithm" or "loadBalancer.algorithm" (and if both are set, they must match)',
    },
  );

export interface AdminRouteDependencies {
  readonly registry: BackendRegistry;
  readonly loadBalancer: LoadBalancer;
  readonly circuitBreakers: CircuitBreakerRegistry;
  readonly rateLimiter: TokenBucketRateLimiter;
  readonly logger: AppLogger;
  readonly drainTimeoutMs: number;
  readonly startedAtMs: number;
  readonly isShuttingDown: () => boolean;
  readonly isBackendHostAllowed?: (host: string) => boolean;
  readonly readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  readonly getDrainSignal: () => AbortSignal;
}

export interface AdminRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly requestId: string;
  readonly url: URL;
}

export type AdminJsonSender = (
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  requestId: string,
  extraHeaders?: Record<string, string>,
) => void;

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const fieldPath = issue.path.length > 0 ? issue.path.join('.') : '<body >';
      return `${fieldPath}: ${issue.message}`;
    })
    .join('; ');
}

function parseDrainTimeoutParam(url: URL, defaultTimeoutMs: number): number {
  const raw = url.searchParams.get('drainTimeoutMs');
  if (raw === null) {
    return defaultTimeoutMs;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new BadRequestError('Query parameter "drainTimeoutMs" must be a non-negative integer');
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_DRAIN_TIMEOUT_MS) {
    throw new BadRequestError(
      `Query parameter "drainTimeoutMs" must be between 0 and ${String(MAX_DRAIN_TIMEOUT_MS)}`,
    );
  }
  return parsed;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForBackendDrain(
  getActiveRequests: () => number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<number> {
  let remaining = getActiveRequests();
  if (remaining === 0 || timeoutMs === 0 || signal.aborted) {
    return remaining;
  }

  const deadlineMs = Date.now() + timeoutMs;
  while (remaining > 0) {
    const timeLeftMs = deadlineMs - Date.now();
    if (timeLeftMs <= 0) {
      break;
    }
    const slept = await sleepWithSignal(Math.min(DRAIN_POLL_INTERVAL_MS, timeLeftMs), signal);
    remaining = getActiveRequests();
    if (!slept) {
      break;
    }
  }

  return remaining;
}

function decodeBackendIdSegment(rawSegment: string): string {
  try {
    const decoded = decodeURIComponent(rawSegment).trim();
    if (decoded.length === 0) {
      throw new BadRequestError('Backend ID cannot be empty');
    }
    return decoded;
  } catch (error) {
    if (error instanceof BadRequestError) {
      throw error;
    }
    throw new BadRequestError('Malformed backend ID path segment', error);
  }
}

function formatBackendDetail(
  deps: AdminRouteDependencies,
  backendId: string,
): Record<string, unknown> {
  const backend = deps.registry.getOrThrow(backendId);
  return {
    ...backend.getSnapshot(),
    circuitState: deps.circuitBreakers.get(backend.id)?.getState() ?? 'CLOSED',
    poolStats: backend.getPoolStats(),
  };
}

/**
 * Dispatches authenticated Admin API requests across `/admin/*` endpoints.
 */
export async function dispatchAdminRoute(
  ctx: AdminRouteContext,
  deps: AdminRouteDependencies,
  sendJson: AdminJsonSender,
): Promise<void> {
  const { req, res, requestId, url } = ctx;
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = url.pathname;

  if (pathname === '/admin/health') {
    if (method !== 'GET') {
      sendJson(
        res,
        405,
        { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
        requestId,
        { Allow: 'GET' },
      );
      return;
    }

    const summary = deps.registry.getSummary();
    sendJson(
      res,
      200,
      {
        status: 'ok',
        uptimeSeconds: Number(((Date.now() - deps.startedAtMs) / 1000).toFixed(2)),
        shuttingDown: deps.isShuttingDown(),
        backends: {
          total: summary.total,
          healthy: summary.healthy,
          unhealthy: summary.unhealthy,
          draining: summary.draining,
          disabled: summary.disabled,
          eligible: summary.eligible,
        },
      },
      requestId,
    );
    return;
  }

  if (pathname === '/admin/backends') {
    if (method === 'GET') {
      const backends = deps.registry
        .getAll()
        .map((backend) => formatBackendDetail(deps, backend.id));
      sendJson(
        res,
        200,
        {
          algorithm: deps.loadBalancer.getAlgorithm(),
          backends,
        },
        requestId,
      );
      return;
    }

    if (method === 'POST') {
      const rawBody = await deps.readJsonBody(req);
      const parsed = createBackendBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new BadRequestError(`Invalid backend payload: ${formatZodIssues(parsed.error)}`);
      }

      let endpoint;
      try {
        endpoint = parseBackendEndpoint(parsed.data.url);
      } catch (error) {
        throw new BadRequestError(
          error instanceof Error ? error.message : 'Invalid backend URL',
          error,
        );
      }

      if (deps.isBackendHostAllowed !== undefined && !deps.isBackendHostAllowed(endpoint.host)) {
        throw new ForbiddenError('Backend host is not permitted by security policy');
      }

      const registered = deps.registry.register(parsed.data);
      deps.logger.info(
        {
          requestId,
          backendId: registered.id,
          url: registered.url,
          weight: registered.getWeight(),
        },
        'Registered backend via Admin API',
      );

      sendJson(
        res,
        201,
        {
          backend: formatBackendDetail(deps, registered.id),
        },
        requestId,
      );
      return;
    }

    sendJson(
      res,
      405,
      { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
      requestId,
      { Allow: 'GET, POST' },
    );
    return;
  }

  if (pathname.startsWith('/admin/backends/')) {
    const rest = pathname.slice('/admin/backends/'.length);
    if (rest.length === 0 || rest.includes('/')) {
      throw new NotFoundError('Admin endpoint not found');
    }
    const backendId = decodeBackendIdSegment(rest);

    if (method === 'PATCH') {
      const rawBody = await deps.readJsonBody(req);
      const parsed = updateBackendBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new BadRequestError(
          `Invalid backend update payload: ${formatZodIssues(parsed.error)}`,
        );
      }

      deps.registry.getOrThrow(backendId);

      if (parsed.data.weight !== undefined) {
        deps.registry.updateWeight(backendId, parsed.data.weight);
      }
      if (parsed.data.adminState !== undefined) {
        deps.registry.updateAdminState(backendId, parsed.data.adminState);
      }

      deps.logger.info(
        {
          requestId,
          backendId,
          weight: parsed.data.weight,
          adminState: parsed.data.adminState,
        },
        'Updated backend via Admin API',
      );

      sendJson(
        res,
        200,
        {
          backend: formatBackendDetail(deps, backendId),
        },
        requestId,
      );
      return;
    }

    if (method === 'DELETE') {
      const backend = deps.registry.getOrThrow(backendId);
      if (backend.getAdminState() === 'DRAINING') {
        throw new ConflictError(`Backend "${backendId}" is already draining`);
      }

      const drainTimeoutMs = parseDrainTimeoutParam(url, deps.drainTimeoutMs);
      deps.registry.updateAdminState(backendId, 'DRAINING');

      const remaining = await waitForBackendDrain(
        () => backend.getActiveRequests(),
        drainTimeoutMs,
        deps.getDrainSignal(),
      );

      backend.destroyPool();
      const snapshot = deps.registry.has(backendId)
        ? deps.registry.remove(backendId)
        : backend.getSnapshot();

      deps.logger.info(
        {
          requestId,
          backendId,
          drained: remaining === 0,
          remainingActiveRequests: remaining,
        },
        'Removed backend via Admin API',
      );

      sendJson(
        res,
        200,
        {
          deleted: true,
          drained: remaining === 0,
          remainingActiveRequests: remaining,
          backend: snapshot,
        },
        requestId,
      );
      return;
    }

    sendJson(
      res,
      405,
      { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
      requestId,
      { Allow: 'PATCH, DELETE' },
    );
    return;
  }

  if (pathname === '/admin/stats') {
    if (method !== 'GET') {
      sendJson(
        res,
        405,
        { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
        requestId,
        { Allow: 'GET' },
      );
      return;
    }

    sendJson(
      res,
      200,
      {
        uptimeSeconds: Number(((Date.now() - deps.startedAtMs) / 1000).toFixed(2)),
        registry: deps.registry.getSummary(),
        rateLimiter: deps.rateLimiter.getStats(),
        process: {
          pid: process.pid,
          nodeVersion: process.version,
          memoryUsage: process.memoryUsage(),
        },
      },
      requestId,
    );
    return;
  }

  if (pathname === '/admin/algorithms') {
    if (method !== 'GET') {
      sendJson(
        res,
        405,
        { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
        requestId,
        { Allow: 'GET' },
      );
      return;
    }

    sendJson(
      res,
      200,
      {
        active: deps.loadBalancer.getAlgorithm(),
        supported: LOAD_BALANCER_ALGORITHMS,
      },
      requestId,
    );
    return;
  }

  if (pathname === '/admin/config') {
    if (method !== 'PATCH') {
      sendJson(
        res,
        405,
        { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
        requestId,
        { Allow: 'PATCH' },
      );
      return;
    }

    const rawBody = await deps.readJsonBody(req);
    const parsed = patchConfigBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestError(
        `Invalid configuration update payload: ${formatZodIssues(parsed.error)}`,
      );
    }

    const nextAlgorithm: LoadBalancerAlgorithm | undefined =
      parsed.data.algorithm ?? parsed.data.loadBalancer?.algorithm;
    if (nextAlgorithm === undefined) {
      throw new BadRequestError('A valid load balancer algorithm is required');
    }

    deps.loadBalancer.setAlgorithm(nextAlgorithm);
    deps.logger.info(
      { requestId, algorithm: nextAlgorithm },
      'Updated runtime configuration via Admin API',
    );

    sendJson(
      res,
      200,
      {
        updated: true,
        loadBalancer: {
          algorithm: deps.loadBalancer.getAlgorithm(),
        },
      },
      requestId,
    );
    return;
  }

  if (pathname === '/admin/circuit-breakers') {
    if (method !== 'GET') {
      sendJson(
        res,
        405,
        { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed', requestId } },
        requestId,
        { Allow: 'GET' },
      );
      return;
    }

    sendJson(
      res,
      200,
      {
        enabled: deps.circuitBreakers.isEnabled(),
        circuitBreakers: deps.circuitBreakers.getSnapshots(),
      },
      requestId,
    );
    return;
  }

  throw new NotFoundError('Admin endpoint not found');
}
