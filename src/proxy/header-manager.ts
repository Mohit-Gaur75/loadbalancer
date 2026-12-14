import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

import type { BackendProtocol } from '../types/backend.types.js';

const STANDARD_HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
] as const;

export interface BackendHeaderTarget {
  readonly host: string;
  readonly port: number;
  readonly protocol: BackendProtocol;
}

export interface UpstreamHeadersInput {
  readonly incomingHeaders: IncomingHttpHeaders;
  readonly backend: BackendHeaderTarget;
  readonly requestId: string;
  readonly peerAddress: string | undefined;
  readonly isEncrypted: boolean;
  readonly preserveHost: boolean;
  readonly trustedProxies: ReadonlySet<string>;
}

export interface RewritePathOptions {
  readonly stripPrefix?: string;
  readonly backendBasePath?: string;
}

/**
 * Normalizes IPv4-mapped IPv6 addresses (e.g. "::ffff:127.0.0.1" -> "127.0.0.1")
 * so trusted-proxy matching behaves consistently on dual-stack sockets.
 */
export function normalizeIp(address: string | undefined): string {
  if (address === undefined) {
    return 'unknown';
  }
  const trimmed = address.trim();
  if (trimmed.length === 0) {
    return 'unknown';
  }
  return trimmed.startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed;
}

/**
 * Returns a normalized Set of trusted proxy IP addresses for O(1) lookup.
 */
export function createTrustedProxySet(proxies: readonly string[]): ReadonlySet<string> {
  return new Set(proxies.map((proxy) => normalizeIp(proxy)));
}

function collectHeaderStrings(value: string | string[] | undefined): readonly string[] {
  if (value === undefined) {
    return [];
  }
  return typeof value === 'string' ? [value] : value;
}

/**
 * Collects standard RFC 9110 hop-by-hop headers plus any dynamic header names listed
 * in the Connection header.
 */
export function collectHopByHopHeaders(headers: IncomingHttpHeaders): Set<string> {
  const hopByHop = new Set<string>(STANDARD_HOP_BY_HOP_HEADERS);
  const rawValues = collectHeaderStrings(headers['connection']);

  for (const raw of rawValues) {
    for (const token of raw.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length > 0) {
        hopByHop.add(normalized);
      }
    }
  }

  return hopByHop;
}

function getHeaderString(value: string | string[] | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const joined = Array.isArray(value) ? value.join(', ') : value;
  const trimmed = joined.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Formats the upstream Host header, bracketing IPv6 literals and omitting default ports.
 */
export function formatBackendHostHeader(backend: BackendHeaderTarget): string {
  const isDefaultPort =
    (backend.protocol === 'http:' && backend.port === 80) ||
    (backend.protocol === 'https:' && backend.port === 443);
  const hostLiteral = backend.host.includes(':') ? `[${backend.host}]` : backend.host;
  return isDefaultPort ? hostLiteral : `${hostLiteral}:${String(backend.port)}`;
}

/**
 * Resolves the effective client IP safely: incoming X-Forwarded-For is trusted ONLY
 * when the immediate TCP peer is listed in trustedProxies.
 */
export function resolveClientIp(
  peerAddress: string | undefined,
  incomingXff: string | string[] | undefined,
  trustedProxies: ReadonlySet<string>,
): string {
  const normalizedPeer = normalizeIp(peerAddress);
  if (!trustedProxies.has(normalizedPeer)) {
    return normalizedPeer;
  }

  const rawXff = getHeaderString(incomingXff);
  if (rawXff === undefined) {
    return normalizedPeer;
  }

  const firstEntry = rawXff.split(',')[0]?.trim();
  return firstEntry !== undefined && firstEntry.length > 0
    ? normalizeIp(firstEntry)
    : normalizedPeer;
}

/**
 * Builds sanitized headers for forwarding a request to an upstream backend.
 * Strips hop-by-hop headers (including dynamic Connection tokens) and updates
 * X-Forwarded-* headers without allowing untrusted peers to spoof client IPs.
 */
export function buildUpstreamHeaders(input: UpstreamHeadersInput): OutgoingHttpHeaders {
  const { incomingHeaders, backend, requestId, isEncrypted, preserveHost, trustedProxies } = input;
  const hopByHop = collectHopByHopHeaders(incomingHeaders);
  const peerIp = normalizeIp(input.peerAddress);
  const isPeerTrusted = trustedProxies.has(peerIp);

  const outbound: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incomingHeaders)) {
    if (value === undefined) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith(':') || hopByHop.has(lowerKey)) {
      continue;
    }
    outbound[lowerKey] = value;
  }

  const originalHost = getHeaderString(incomingHeaders['host']);
  outbound['host'] =
    preserveHost && originalHost !== undefined ? originalHost : formatBackendHostHeader(backend);

  const existingXff = isPeerTrusted
    ? getHeaderString(incomingHeaders['x-forwarded-for'])
    : undefined;
  outbound['x-forwarded-for'] = existingXff !== undefined ? `${existingXff}, ${peerIp}` : peerIp;

  const existingProto = isPeerTrusted
    ? getHeaderString(incomingHeaders['x-forwarded-proto'])?.toLowerCase()
    : undefined;
  outbound['x-forwarded-proto'] =
    existingProto === 'http' || existingProto === 'https'
      ? existingProto
      : isEncrypted
        ? 'https'
        : 'http';

  const existingForwardedHost = isPeerTrusted
    ? getHeaderString(incomingHeaders['x-forwarded-host'])
    : undefined;
  if (existingForwardedHost !== undefined) {
    outbound['x-forwarded-host'] = existingForwardedHost;
  } else if (originalHost !== undefined) {
    outbound['x-forwarded-host'] = originalHost;
  } else {
    delete outbound['x-forwarded-host'];
  }

  outbound['x-request-id'] = requestId;
  return outbound;
}

/**
 * Strips hop-by-hop headers (including dynamic Connection tokens) from an upstream
 * backend response before relaying headers back to the client.
 */
export function buildDownstreamHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  requestId: string,
): OutgoingHttpHeaders {
  const hopByHop = collectHopByHopHeaders(upstreamHeaders);
  const outbound: OutgoingHttpHeaders = {};

  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) {
      continue;
    }
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith(':') || hopByHop.has(lowerKey)) {
      continue;
    }
    outbound[lowerKey] = value;
  }

  outbound['x-request-id'] = requestId;
  return outbound;
}

/**
 * Rewrites an origin-form request URL by stripping an optional path prefix on segment
 * boundaries and prepending an optional backend base path, preserving the raw query string.
 */
export function rewriteRequestPath(rawUrl: string, options: RewritePathOptions = {}): string {
  if (rawUrl === '*') {
    return '*';
  }

  const queryIndex = rawUrl.indexOf('?');
  const originalPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  const query = queryIndex >= 0 ? rawUrl.slice(queryIndex) : '';

  let rewrittenPath = originalPath.startsWith('/') ? originalPath : `/${originalPath}`;

  const rawStripPrefix = options.stripPrefix?.trim() ?? '';
  const stripPrefix = rawStripPrefix.replace(/\/+$/, '');
  if (stripPrefix.length > 0) {
    if (rewrittenPath === stripPrefix) {
      rewrittenPath = '/';
    } else if (rewrittenPath.startsWith(`${stripPrefix}/`)) {
      rewrittenPath = rewrittenPath.slice(stripPrefix.length);
    }
  }

  const rawBasePath = options.backendBasePath?.trim() ?? '';
  const basePath = rawBasePath.replace(/\/+$/, '');
  if (basePath.length > 0) {
    rewrittenPath = rewrittenPath === '/' ? basePath : `${basePath}${rewrittenPath}`;
  }

  return `${rewrittenPath}${query}`;
}
