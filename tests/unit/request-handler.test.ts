import { describe, expect, it } from 'vitest';

import {
  parseContentLengthHeader,
  parseRequestTarget,
  sanitizeHeadersForEcho,
} from '../../src/server/request-handler.js';
import { BadRequestError } from '../../src/utils/errors.js';

describe('parseRequestTarget', () => {
  it('parses paths and single/multi-value query parameters', () => {
    expect(parseRequestTarget('/users/42?role=admin&tag=a&tag=b')).toEqual({
      pathname: '/users/42',
      query: {
        role: 'admin',
        tag: ['a', 'b'],
      },
    });
  });

  it('supports asterisk target for OPTIONS * and keeps double-slash paths local', () => {
    expect(parseRequestTarget('*')).toEqual({ pathname: '*', query: {} });
    expect(parseRequestTarget('//evil.com/path?x=1')).toEqual({
      pathname: '//evil.com/path',
      query: { x: '1' },
    });
  });

  it('rejects empty, control-character, and absolute-form URIs', () => {
    expect(() => parseRequestTarget(undefined)).toThrow(BadRequestError);
    expect(() => parseRequestTarget('')).toThrow(BadRequestError);
    expect(() => parseRequestTarget('/bad\npath')).toThrow(BadRequestError);
    expect(() => parseRequestTarget('http://example.com/secret')).toThrow(BadRequestError);
  });
});

describe('parseContentLengthHeader', () => {
  it('parses valid integer Content-Length headers', () => {
    expect(parseContentLengthHeader(undefined)).toBeNull();
    expect(parseContentLengthHeader('0')).toBe(0);
    expect(parseContentLengthHeader(' 256 ')).toBe(256);
  });

  it('rejects duplicate or non-integer Content-Length headers', () => {
    expect(() => parseContentLengthHeader(['10', '20'])).toThrow(BadRequestError);
    expect(() => parseContentLengthHeader('-5')).toThrow(BadRequestError);
    expect(() => parseContentLengthHeader('12.5')).toThrow(BadRequestError);
    expect(() => parseContentLengthHeader('abc')).toThrow(BadRequestError);
  });
});

describe('sanitizeHeadersForEcho', () => {
  it('redacts sensitive headers while preserving normal headers', () => {
    const result = sanitizeHeadersForEcho({
      host: 'localhost:8080',
      authorization: 'Bearer secret',
      cookie: 'sid=123',
      'x-api-key': 'k-123',
      'x-custom': 'ok',
    });

    expect(result).toEqual({
      host: 'localhost:8080',
      authorization: '[REDACTED]',
      cookie: '[REDACTED]',
      'x-api-key': '[REDACTED]',
      'x-custom': 'ok',
    });
  });
});
