import { describe, expect, it } from 'vitest';

import {
  buildDownstreamHeaders,
  buildUpstreamHeaders,
  collectHopByHopHeaders,
  createTrustedProxySet,
  formatBackendHostHeader,
  normalizeIp,
  resolveClientIp,
  rewriteRequestPath,
} from '../../src/proxy/header-manager.js';

describe('header-manager', () => {
  it('normalizes IPv4-mapped IPv6 addresses and formats backend host headers', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(normalizeIp('  ::1  ')).toBe('::1');
    expect(normalizeIp(undefined)).toBe('unknown');

    expect(formatBackendHostHeader({ host: '127.0.0.1', port: 3001, protocol: 'http:' })).toBe(
      '127.0.0.1:3001',
    );
    expect(formatBackendHostHeader({ host: 'api.local', port: 80, protocol: 'http:' })).toBe(
      'api.local',
    );
    expect(formatBackendHostHeader({ host: 'api.local', port: 443, protocol: 'https:' })).toBe(
      'api.local',
    );
    expect(formatBackendHostHeader({ host: '::1', port: 3001, protocol: 'http:' })).toBe(
      '[::1]:3001',
    );
  });

  it('collects standard and dynamic Connection hop-by-hop headers', () => {
    const hopByHop = collectHopByHopHeaders({
      connection: 'keep-alive, X-Custom-Hop, x-internal-token',
    });

    expect(hopByHop.has('connection')).toBe(true);
    expect(hopByHop.has('transfer-encoding')).toBe(true);
    expect(hopByHop.has('proxy-authorization')).toBe(true);
    expect(hopByHop.has('x-custom-hop')).toBe(true);
    expect(hopByHop.has('x-internal-token')).toBe(true);
  });

  it('strips hop-by-hop headers and ignores spoofed X-Forwarded-* from untrusted peers', () => {
    const trusted = createTrustedProxySet(['10.0.0.1']);

    const headers = buildUpstreamHeaders({
      incomingHeaders: {
        host: 'public.example.com',
        connection: 'X-Secret-Hop, upgrade',
        'x-secret-hop': 'should-remove',
        upgrade: 'websocket',
        'keep-alive': 'timeout=5',
        'transfer-encoding': 'chunked',
        'proxy-authorization': 'Basic abc',
        'x-forwarded-for': '1.2.3.4',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'spoofed.evil',
        'x-trace': 'ok',
      },
      backend: { host: '127.0.0.1', port: 3001, protocol: 'http:' },
      requestId: 'req-abc',
      peerAddress: '::ffff:203.0.113.9',
      isEncrypted: false,
      preserveHost: false,
      trustedProxies: trusted,
    });

    expect(headers['connection']).toBeUndefined();
    expect(headers['x-secret-hop']).toBeUndefined();
    expect(headers['upgrade']).toBeUndefined();
    expect(headers['keep-alive']).toBeUndefined();
    expect(headers['transfer-encoding']).toBeUndefined();
    expect(headers['proxy-authorization']).toBeUndefined();
    expect(headers['host']).toBe('127.0.0.1:3001');
    expect(headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(headers['x-forwarded-proto']).toBe('http');
    expect(headers['x-forwarded-host']).toBe('public.example.com');
    expect(headers['x-request-id']).toBe('req-abc');
    expect(headers['x-trace']).toBe('ok');
  });

  it('appends X-Forwarded-For and preserves forwarded proto/host when peer is trusted', () => {
    const trusted = createTrustedProxySet(['10.0.0.1']);

    expect(resolveClientIp('::ffff:10.0.0.1', '198.51.100.4, 10.0.0.2', trusted)).toBe(
      '198.51.100.4',
    );
    expect(resolveClientIp('203.0.113.9', '127.0.0.1', trusted)).toBe('203.0.113.9');

    const headers = buildUpstreamHeaders({
      incomingHeaders: {
        host: 'internal.local',
        'x-forwarded-for': '198.51.100.4',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'edge.example.com',
      },
      backend: { host: '127.0.0.1', port: 3001, protocol: 'http:' },
      requestId: 'req-xyz',
      peerAddress: '::ffff:10.0.0.1',
      isEncrypted: false,
      preserveHost: true,
      trustedProxies: trusted,
    });

    expect(headers['host']).toBe('internal.local');
    expect(headers['x-forwarded-for']).toBe('198.51.100.4, 10.0.0.1');
    expect(headers['x-forwarded-proto']).toBe('https');
    expect(headers['x-forwarded-host']).toBe('edge.example.com');
  });

  it('strips downstream hop-by-hop response headers and attaches X-Request-Id', () => {
    const downstream = buildDownstreamHeaders(
      {
        connection: 'X-Backend-Internal',
        'x-backend-internal': 'secret',
        'transfer-encoding': 'chunked',
        'content-type': 'application/json',
        'x-backend-id': 'backend-1',
      },
      'req-resp-1',
    );

    expect(downstream['connection']).toBeUndefined();
    expect(downstream['x-backend-internal']).toBeUndefined();
    expect(downstream['transfer-encoding']).toBeUndefined();
    expect(downstream['content-type']).toBe('application/json');
    expect(downstream['x-backend-id']).toBe('backend-1');
    expect(downstream['x-request-id']).toBe('req-resp-1');
  });

  it('rewrites request paths on segment boundaries and preserves raw query strings', () => {
    expect(rewriteRequestPath('/api/users?role=admin&a=1%202', { stripPrefix: '/api' })).toBe(
      '/users?role=admin&a=1%202',
    );
    expect(rewriteRequestPath('/api', { stripPrefix: '/api' })).toBe('/');
    expect(rewriteRequestPath('/api/', { stripPrefix: '/api/' })).toBe('/');
    expect(rewriteRequestPath('/apiv2/users', { stripPrefix: '/api' })).toBe('/apiv2/users');
    expect(
      rewriteRequestPath('/api/items?page=2', {
        stripPrefix: '/api',
        backendBasePath: '/v1',
      }),
    ).toBe('/v1/items?page=2');
    expect(rewriteRequestPath('/api', { stripPrefix: '/api', backendBasePath: '/v1' })).toBe('/v1');
    expect(rewriteRequestPath('*', { stripPrefix: '/api' })).toBe('*');
  });
});
