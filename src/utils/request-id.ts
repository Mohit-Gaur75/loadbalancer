import crypto from 'node:crypto';

const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

/**
 * Resolves a safe correlation request ID from an incoming header or generates a fresh UUID.
 * Rejects malformed/oversized client-provided IDs to prevent header or log injection.
 */
export function resolveRequestId(headerValue: string | string[] | undefined): string {
  const candidate = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (candidate !== undefined) {
    const trimmed = candidate.trim();
    if (SAFE_REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}
