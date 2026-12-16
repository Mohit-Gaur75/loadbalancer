import { describe, expect, it } from 'vitest';

import {
  assertAllowedBackendHost,
  createBackendHostAllowlist,
  isBackendHostAllowed,
  normalizeHost,
} from '../../src/security/host-allowlist.js';
import { ForbiddenError } from '../../src/utils/errors.js';

describe('host-allowlist', () => {
  it('normalizes case, whitespace, IPv6 brackets, and ::ffff: IPv4-mapped prefixes', () => {
    expect(normalizeHost(' LOCALHOST ')).toBe('localhost');
    expect(normalizeHost('[::1]')).toBe('::1');
    expect(normalizeHost('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeHost('[::FFFF:127.0.0.1]')).toBe('127.0.0.1');
  });

  it('performs exact membership matching without wildcard "*" support', () => {
    const allowlist = createBackendHostAllowlist(['localhost', '127.0.0.1', '[::1]', '*']);

    expect(isBackendHostAllowed('LOCALHOST', allowlist)).toBe(true);
    expect(isBackendHostAllowed('::ffff:127.0.0.1', allowlist)).toBe(true);
    expect(isBackendHostAllowed('::1', allowlist)).toBe(true);

    // "*" must never act as a catch-all wildcard
    expect(isBackendHostAllowed('169.254.169.254', allowlist)).toBe(false);
    expect(isBackendHostAllowed('evil.example', allowlist)).toBe(false);
    expect(isBackendHostAllowed('*', allowlist)).toBe(false);
    expect(isBackendHostAllowed('', allowlist)).toBe(false);
  });

  it('throws ForbiddenError when assertAllowedBackendHost rejects a host', () => {
    const allowlist = createBackendHostAllowlist(['127.0.0.1']);
    expect(() => {
      assertAllowedBackendHost('127.0.0.1', allowlist);
    }).not.toThrow();
    expect(() => {
      assertAllowedBackendHost('169.254.169.254', allowlist);
    }).toThrow(ForbiddenError);
  });
});
