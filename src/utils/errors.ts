/**
 * Base error class for domain-specific errors within NexusLB.
 */
export class NexusError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  public constructor(message: string, code: string, statusCode = 500, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Raised when YAML configuration parsing, file reading, or schema validation fails.
 */
export class ConfigError extends NexusError {
  public readonly issues: readonly string[];

  public constructor(message: string, issues: readonly string[] = [], cause?: unknown) {
    super(message, 'CONFIG_ERROR', 500, cause);
    this.issues = issues;
  }
}

/**
 * Raised when an incoming HTTP request violates protocol or proxy request rules.
 */
export class BadRequestError extends NexusError {
  public constructor(message = 'Malformed or invalid HTTP request', cause?: unknown) {
    super(message, 'INVALID_REQUEST', 400, cause);
  }
}

/**
 * Raised when an incoming request payload exceeds the configured byte limit.
 */
export class PayloadTooLargeError extends NexusError {
  public constructor(maxBodyBytes: number) {
    super(
      `Request body exceeds maximum allowed size of ${String(maxBodyBytes)} bytes`,
      'PAYLOAD_TOO_LARGE',
      413,
    );
  }
}

/**
 * Raised when attempting to register a resource that already exists.
 */
export class ConflictError extends NexusError {
  public constructor(message: string) {
    super(message, 'CONFLICT', 409);
  }
}

/**
 * Raised when a requested backend or resource identifier cannot be found.
 */
export class NotFoundError extends NexusError {
  public constructor(message: string) {
    super(message, 'NOT_FOUND', 404);
  }
}

/**
 * Raised when an upstream backend refuses connection, resets, or returns an invalid response.
 */
export class BadGatewayError extends NexusError {
  public constructor(message = 'Upstream server failed to respond', cause?: unknown) {
    super(message, 'BAD_GATEWAY', 502, cause);
  }
}

/**
 * Raised when no eligible backend server is available to handle the request.
 */
export class ServiceUnavailableError extends NexusError {
  public constructor(message = 'No healthy backend servers available', cause?: unknown) {
    super(message, 'NO_HEALTHY_BACKENDS', 503, cause);
  }
}

/**
 * Raised when an upstream backend fails to connect or respond within configured timeout bounds.
 */
export class GatewayTimeoutError extends NexusError {
  public constructor(message = 'Upstream server timed out', cause?: unknown) {
    super(message, 'GATEWAY_TIMEOUT', 504, cause);
  }
}

/**
 * Raised when an upstream backend's circuit breaker is OPEN and rejecting requests.
 */
export class CircuitOpenError extends NexusError {
  public readonly backendId: string;

  public constructor(backendId: string, message = 'Upstream circuit breaker is open') {
    super(message, 'CIRCUIT_OPEN', 503);
    this.backendId = backendId;
  }
}

export type RateLimitScope = 'ip' | 'global';

export interface RateLimitErrorDetails {
  readonly scope: RateLimitScope;
  readonly limit: number;
  readonly remaining: number;
  readonly resetEpochSeconds: number;
  readonly retryAfterSeconds: number;
}

/**
 * Raised when a client or global token bucket is exhausted.
 */
export class RateLimitError extends NexusError {
  public readonly scope: RateLimitScope;
  public readonly limit: number;
  public readonly remaining: number;
  public readonly resetEpochSeconds: number;
  public readonly retryAfterSeconds: number;

  public constructor(details: RateLimitErrorDetails, message = 'Rate limit exceeded') {
    super(message, 'RATE_LIMIT_EXCEEDED', 429);
    this.scope = details.scope;
    this.limit = details.limit;
    this.remaining = details.remaining;
    this.resetEpochSeconds = details.resetEpochSeconds;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

/**
 * Raised when admin authentication credentials are missing or invalid.
 */
export class UnauthorizedError extends NexusError {
  public constructor(message = 'Missing or invalid authentication token') {
    super(message, 'UNAUTHORIZED', 401);
  }
}

/**
 * Raised when an authenticated or validated action is forbidden by security policy.
 */
export class ForbiddenError extends NexusError {
  public constructor(message = 'Operation forbidden by security policy') {
    super(message, 'FORBIDDEN', 403);
  }
}
