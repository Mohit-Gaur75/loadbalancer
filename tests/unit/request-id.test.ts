import { describe, expect, it } from 'vitest';

import { resolveRequestId } from '../../src/utils/request-id.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('resolveRequestId', () => {
  it('generates a UUID when header is missing', () => {
    expect(resolveRequestId(undefined)).toMatch(UUID_PATTERN);
  });

  it('preserves valid alphanumeric correlation IDs', () => {
    expect(resolveRequestId('req_123.abc-XYZ')).toBe('req_123.abc-XYZ');
    expect(resolveRequestId(['first-id', 'second-id'])).toBe('first-id');
  });

  it('rejects malformed or oversized IDs and generates a fresh UUID', () => {
    expect(resolveRequestId('bad\r\nid')).toMatch(UUID_PATTERN);
    expect(resolveRequestId('contains spaces')).toMatch(UUID_PATTERN);
    expect(resolveRequestId('a'.repeat(129))).toMatch(UUID_PATTERN);
  });
});
