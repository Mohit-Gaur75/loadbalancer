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
