import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { createLogger } from '../../src/logging/logger.js';

function createMemoryLogStream(): {
  stream: PassThrough;
  readLines: () => Record<string, unknown>[];
} {
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  return {
    stream,
    readLines: () =>
      Buffer.concat(chunks)
        .toString('utf8')
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes structured JSON logs with service metadata and child bindings', () => {
    const { stream, readLines } = createMemoryLogStream();
    const logger = createLogger({ level: 'info' }, stream);
    const reqLogger = logger.child({ requestId: 'req-123' });

    reqLogger.info({ method: 'GET', url: '/health' }, 'Incoming request');

    const lines = readLines();
    expect(lines).toHaveLength(1);
    const entry = lines[0];
    expect(entry).toMatchObject({
      service: 'nexuslb',
      requestId: 'req-123',
      method: 'GET',
      url: '/health',
      msg: 'Incoming request',
    });
    expect(typeof entry?.['time']).toBe('string');
  });

  it('redacts sensitive headers and tokens automatically', () => {
    const { stream, readLines } = createMemoryLogStream();
    const logger = createLogger({ level: 'info' }, stream);

    logger.info(
      {
        authorization: 'Bearer top-secret',
        token: 'tok-123',
        adminToken: 'adm-456',
        password: 'pw-789',
        secret: 'sec-000',
        nested: {
          token: 'nested-tok',
          password: 'nested-pw',
          secret: 'nested-sec',
          adminToken: 'nested-adm',
        },
        req: {
          headers: {
            authorization: 'Bearer abc',
            'proxy-authorization': 'Basic proxy-secret',
            cookie: 'session=xyz',
            'set-cookie': 'sid=123',
            'x-api-key': 'secret-key',
            host: 'localhost:8080',
          },
        },
        res: {
          headers: {
            'set-cookie': 'sid=456',
          },
        },
      },
      'Checking redaction',
    );

    const [entry] = readLines();
    expect(entry?.['authorization']).toBe('[REDACTED]');
    expect(entry?.['token']).toBe('[REDACTED]');
    expect(entry?.['adminToken']).toBe('[REDACTED]');
    expect(entry?.['password']).toBe('[REDACTED]');
    expect(entry?.['secret']).toBe('[REDACTED]');

    const nested = entry?.['nested'] as Record<string, unknown>;
    expect(nested['token']).toBe('[REDACTED]');
    expect(nested['password']).toBe('[REDACTED]');
    expect(nested['secret']).toBe('[REDACTED]');
    expect(nested['adminToken']).toBe('[REDACTED]');

    const req = entry?.['req'] as { headers: Record<string, unknown> };
    expect(req.headers['authorization']).toBe('[REDACTED]');
    expect(req.headers['proxy-authorization']).toBe('[REDACTED]');
    expect(req.headers['cookie']).toBe('[REDACTED]');
    expect(req.headers['set-cookie']).toBe('[REDACTED]');
    expect(req.headers['x-api-key']).toBe('[REDACTED]');
    expect(req.headers['host']).toBe('localhost:8080');

    const res = entry?.['res'] as { headers: Record<string, unknown> };
    expect(res.headers['set-cookie']).toBe('[REDACTED]');
  });

  it('respects configured minimum log level', () => {
    const { stream, readLines } = createMemoryLogStream();
    const logger = createLogger({ level: 'warn' }, stream);

    logger.info('Should not be emitted');
    logger.warn('Warning should be emitted');

    const lines = readLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['msg']).toBe('Warning should be emitted');
  });
});
