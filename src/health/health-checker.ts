import { request, type Dispatcher } from 'undici';

export interface HealthProbeOptions {
  readonly baseUrl: string;
  readonly path: string;
  readonly timeoutMs: number;
  readonly dispatcher?: Dispatcher;
  readonly signal?: AbortSignal;
}

export interface HealthProbeResult {
  readonly ok: boolean;
  readonly statusCode?: number;
  readonly latencyMs: number;
  readonly error?: string;
}

const MAX_HEALTH_BODY_BYTES = 131_072;

/**
 * Joins a backend base URL and health check path cleanly without double slashes.
 */
export function buildHealthCheckUrl(baseUrl: string, healthPath: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const trimmedPath = healthPath.trim();
  const normalizedPath = `/${trimmedPath.replace(/^\/+/, '')}`;
  return `${normalizedBase}${normalizedPath}`;
}

function measureLatencyMs(startNs: bigint): number {
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  return Number(Math.max(0, elapsedMs).toFixed(3));
}

function formatProbeError(error: unknown, timedOut: boolean, timeoutMs: number): string {
  if (timedOut) {
    return `Health check timed out after ${String(timeoutMs)}ms`;
  }
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return String(error);
}

/**
 * Performs a single active HTTP GET health probe against an upstream backend using undici.
 * Always drains or destroys the response body to avoid socket leaks.
 */
export async function probeBackendHealth(options: HealthProbeOptions): Promise<HealthProbeResult> {
  const targetUrl = buildHealthCheckUrl(options.baseUrl, options.path);
  const startNs = process.hrtime.bigint();

  if (options.signal?.aborted) {
    return {
      ok: false,
      latencyMs: 0,
      error: formatProbeError(options.signal.reason ?? new Error('Health probe aborted'), false, 0),
    };
  }

  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timeoutController.abort(
      new Error(`Health check timed out after ${String(options.timeoutMs)}ms`),
    );
  }, options.timeoutMs);
  timeoutTimer.unref();

  const probeSignal =
    options.signal !== undefined
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;

  try {
    const response = await request(targetUrl, {
      method: 'GET',
      headersTimeout: options.timeoutMs,
      bodyTimeout: options.timeoutMs,
      signal: probeSignal,
      ...(options.dispatcher !== undefined ? { dispatcher: options.dispatcher } : {}),
    });

    try {
      await response.body.dump({ limit: MAX_HEALTH_BODY_BYTES, signal: probeSignal });
    } catch (dumpError) {
      response.body.destroy();
      throw dumpError;
    }

    const latencyMs = measureLatencyMs(startNs);
    const ok = response.statusCode >= 200 && response.statusCode < 300;
    if (ok) {
      return {
        ok: true,
        statusCode: response.statusCode,
        latencyMs,
      };
    }

    return {
      ok: false,
      statusCode: response.statusCode,
      latencyMs,
      error: `Health check returned status ${String(response.statusCode)}`,
    };
  } catch (error) {
    const latencyMs = measureLatencyMs(startNs);
    return {
      ok: false,
      latencyMs,
      error: formatProbeError(error, timeoutController.signal.aborted, options.timeoutMs),
    };
  } finally {
    clearTimeout(timeoutTimer);
  }
}
