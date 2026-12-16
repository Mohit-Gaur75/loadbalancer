import { ForbiddenError } from '../utils/errors.js';

/**
 * Normalizes a backend hostname or IP literal for exact allowlist matching:
 * trims whitespace, lowercases, strips IPv6 brackets, and strips the "::ffff:" IPv4-mapped prefix.
 */
export function normalizeHost(host: string): string {
  let normalized = host.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.startsWith('::ffff:')) {
    normalized = normalized.slice('::ffff:'.length);
  }
  return normalized;
}

/**
 * Builds an exact-match backend host allowlist set from configured hostnames/IPs.
 * Wildcards like "*" are never treated as match-all entries.
 */
export function createBackendHostAllowlist(hosts: readonly string[]): ReadonlySet<string> {
  const allowlist = new Set<string>();
  for (const host of hosts) {
    const normalized = normalizeHost(host);
    if (normalized.length > 0) {
      allowlist.add(normalized);
    }
  }
  return allowlist;
}

/**
 * Checks whether a parsed backend host matches an entry in the configured allowlist.
 * Exact normalized membership only (no wildcard "*" support).
 */
export function isBackendHostAllowed(host: string, allowlist: ReadonlySet<string>): boolean {
  const normalized = normalizeHost(host);
  if (normalized.length === 0 || normalized === '*') {
    return false;
  }
  return allowlist.has(normalized);
}

/**
 * Asserts that a backend host is permitted by the allowlist, throwing ForbiddenError otherwise.
 */
export function assertAllowedBackendHost(host: string, allowlist: ReadonlySet<string>): void {
  if (!isBackendHostAllowed(host, allowlist)) {
    throw new ForbiddenError(`Backend host "${normalizeHost(host)}" is not in allowedBackendHosts`);
  }
}
