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
