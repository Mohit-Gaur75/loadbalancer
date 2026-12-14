import http from 'node:http';
import { describe, expect, it } from 'vitest';

import { mapUpstreamError, sendProxyError } from '../../src/proxy/error-handler.js';
import {
  BadGatewayError,
  GatewayTimeoutError,
  ServiceUnavailableError,
} from '../../src/utils/errors.js';

describe('proxy error-handler', () => {
  it('maps timeout and socket errors into sanitized domain errors', () => {
    const timeoutErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    expect(mapUpstreamError(timeoutErr)).toBeInstanceOf(GatewayTimeoutError);

    const refusedErr = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:3001'), {
      code: 'ECONNREFUSED',
    });
    const mappedRefused = mapUpstreamError(refusedErr);
    expect(mappedRefused).toBeInstanceOf(BadGatewayError);
    expect(mappedRefused.message).not.toContain('10.0.0.5');

    const passthrough = new ServiceUnavailableError();
    expect(mapUpstreamError(passthrough)).toBe(passthrough);
  });

  it('writes sanitized JSON proxy error responses only before headers are sent', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/already-sent') {
        res.writeHead(200);
        res.write('partial');
        const wrote = sendProxyError(res, new BadGatewayError(), 'req-late');
        expect(wrote).toBe(false);
        res.end();
        return;
      }

      const wrote = sendProxyError(res, new GatewayTimeoutError(), 'req-timeout', true);
      expect(wrote).toBe(true);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        throw new Error('Missing server address');
      }
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      const timeoutRes = await fetch(`${baseUrl}/timeout`);
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.headers.get('x-request-id')).toBe('req-timeout');
      expect(timeoutRes.headers.get('connection')).toBe('close');
      expect(await timeoutRes.json()).toEqual({
        error: {
          code: 'GATEWAY_TIMEOUT',
          message: 'Upstream server timed out',
          requestId: 'req-timeout',
        },
      });

      const lateRes = await fetch(`${baseUrl}/already-sent`);
      expect(lateRes.status).toBe(200);
      expect(await lateRes.text()).toBe('partial');
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
