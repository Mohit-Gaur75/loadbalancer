import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';

import {
  createBackendBodySchema,
  patchConfigBodySchema,
  updateBackendBodySchema,
} from '../../src/admin/admin-routes.js';
import {
  MAX_ADMIN_BODY_BYTES,
  parseBoundedJsonBody,
  verifyAdminBearerToken,
} from '../../src/admin/admin-server.js';
import { BadRequestError, PayloadTooLargeError } from '../../src/utils/errors.js';

function createMockIncomingRequest(
  body: string | Buffer,
  headers: Record<string, string | string[]> = {},
): IncomingMessage {
  const stream = Readable.from(typeof body === 'string' ? [Buffer.from(body, 'utf8')] : [body]);
  return Object.assign(stream, {
    headers,
    complete: true,
  }) as unknown as IncomingMessage;
}

describe('verifyAdminBearerToken', () => {
  it('fails closed when expected admin token is missing or whitespace', () => {
    expect(verifyAdminBearerToken('Bearer any-token', undefined)).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
    expect(verifyAdminBearerToken('Bearer any-token', '')).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
    expect(verifyAdminBearerToken('Bearer any-token', '   ')).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
  });

  it('rejects missing, malformed, wrong-scheme, and mismatched bearer tokens', () => {
    const secret = 'super-secret-admin-token-123';

    expect(verifyAdminBearerToken(undefined, secret)).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(verifyAdminBearerToken('', secret)).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(verifyAdminBearerToken('Basic dXNlcjpwYXNz', secret)).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(verifyAdminBearerToken('Bearer', secret)).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(verifyAdminBearerToken('Bearer wrong-length', secret)).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
    expect(verifyAdminBearerToken('Bearer super-secret-admin-token-999', secret)).toEqual({
      ok: false,
      reason: 'unauthorized',
    });
  });

  it('accepts matching bearer tokens regardless of Bearer scheme casing', () => {
    const secret = 'my-admin-token';
    expect(verifyAdminBearerToken(`Bearer ${secret}`, secret)).toEqual({ ok: true });
    expect(verifyAdminBearerToken(`bearer ${secret}`, secret)).toEqual({ ok: true });
    expect(verifyAdminBearerToken(`  Bearer   ${secret}  `, ` ${secret} `)).toEqual({ ok: true });
  });
});

describe('parseBoundedJsonBody', () => {
  it('parses valid JSON within the 64 KiB bound', async () => {
    const req = createMockIncomingRequest('{"id":"b1","url":"http://127.0.0.1:3001"}');
    await expect(parseBoundedJsonBody(req)).resolves.toEqual({
      id: 'b1',
      url: 'http://127.0.0.1:3001',
    });
  });

  it('rejects declared or streamed bodies exceeding MAX_ADMIN_BODY_BYTES with PayloadTooLargeError', async () => {
    const declaredOversized = createMockIncomingRequest('{}', {
      'content-length': String(MAX_ADMIN_BODY_BYTES + 1),
    });
    await expect(parseBoundedJsonBody(declaredOversized)).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );

    const streamedOversized = createMockIncomingRequest('x'.repeat(MAX_ADMIN_BODY_BYTES + 10));
    await expect(parseBoundedJsonBody(streamedOversized)).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  it('rejects empty or invalid JSON payloads with BadRequestError', async () => {
    await expect(parseBoundedJsonBody(createMockIncomingRequest('   '))).rejects.toBeInstanceOf(
      BadRequestError,
    );
    await expect(
      parseBoundedJsonBody(createMockIncomingRequest('{not-json')),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe('admin Zod payload schemas', () => {
  it('validates POST /admin/backends payloads strictly', () => {
    expect(createBackendBodySchema.parse({ id: ' b4 ', url: 'http://127.0.0.1:3004' })).toEqual({
      id: 'b4',
      url: 'http://127.0.0.1:3004',
      weight: 1,
    });
    expect(
      createBackendBodySchema.safeParse({
        id: 'b4',
        url: 'http://127.0.0.1:3004',
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      createBackendBodySchema.safeParse({
        id: 'b4',
        url: 'http://127.0.0.1:3004',
        weight: 0,
      }).success,
    ).toBe(false);
  });

  it('validates PATCH /admin/backends/:id and PATCH /admin/config payloads strictly', () => {
    expect(updateBackendBodySchema.safeParse({}).success).toBe(false);
    expect(updateBackendBodySchema.safeParse({ adminState: 'DRAINING' }).success).toBe(false);
    expect(updateBackendBodySchema.safeParse({ weight: 5, unknown: 1 }).success).toBe(false);
    expect(updateBackendBodySchema.safeParse({ weight: 5, adminState: 'DISABLED' }).success).toBe(
      true,
    );

    expect(patchConfigBodySchema.safeParse({}).success).toBe(false);
    expect(patchConfigBodySchema.safeParse({ algorithm: 'invalid' }).success).toBe(false);
    expect(
      patchConfigBodySchema.safeParse({
        algorithm: 'round-robin',
        loadBalancer: { algorithm: 'least-connections' },
      }).success,
    ).toBe(false);
    expect(patchConfigBodySchema.safeParse({ algorithm: 'least-connections' }).success).toBe(true);
    expect(
      patchConfigBodySchema.safeParse({ loadBalancer: { algorithm: 'consistent-hashing' } })
        .success,
    ).toBe(true);
  });
});
