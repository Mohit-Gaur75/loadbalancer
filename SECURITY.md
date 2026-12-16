# NexusLB Security & Hardening Specification

> **Document Status:** Audited through **Milestone 12** (Security Hardening, Admin Auth, Host Allowlist, Streaming `413`, & TLS Termination)  
> **Important Note:** Even with Milestone 12 controls implemented, NexusLB is a single-node, educational/portfolio L7 reverse proxy—it is **not** production-hardened and must **not** be treated as equivalent to NGINX, HAProxy, Envoy, or Cloudflare edge proxies for hostile internet-facing workloads.

---

## 1. Threat Model & Trust Boundaries

```text
[ Untrusted Public Clients ]
            │
            ▼  (Data Plane :8080 — HTTP/1.1 or Optional TLS 1.2+ Termination)
┌───────────────────────────┐
│   NexusLB Proxy Server    │◄──── [ Internal Operator (127.0.0.1:9090, Bearer Auth) ]
│   RateLimit / Validation  │────► [ Internal Prometheus (127.0.0.1:9091, Loopback) ]
└───────────────────────────┘
            │
            ▼  (Allowlisted Backend Zone — security.allowedBackendHosts)
[ Backend 1 ] [ Backend 2 ] [ Backend 3 ]
```

### Trust Assumptions
1. **Data Plane (`:8080`)** receives untrusted headers, URLs, query strings, and fixed/chunked payloads (bound to `127.0.0.1` by default).
2. **Control Plane (`127.0.0.1:9090`)** is bound to loopback by default, fails closed when `NEXUSLB_ADMIN_TOKEN` is unset, and requires constant-time bearer token verification.
3. **Observability Plane (`127.0.0.1:9091`)** is bound to loopback by default and exposes `/metrics` and `/health` without authentication; it must never be exposed publicly without firewall/network isolation.
4. **Backends** are restricted to hosts explicitly listed in `security.allowedBackendHosts` (default `['localhost', '127.0.0.1', '::1']`).

---

## 2. Implemented Security Controls (Milestones 1–12)

### A. Open-Proxy & SSRF Host Allowlist Protection
- **Origin-Form Request Targets:** `parseRequestTarget` (`src/server/request-handler.ts`) validates that incoming request targets start with `/` (or `*` for `OPTIONS *`), rejects control characters, and rejects absolute-form proxy URIs (`GET http://evil.com/ HTTP/1.1`) with `400 Bad Request` (`INVALID_REQUEST`).
- **Backend Host Allowlisting (`src/security/host-allowlist.ts`):** `normalizeHost` trims, lowercases, strips `[...]` IPv6 brackets, and strips `::ffff:` IPv4-mapped prefixes before performing exact membership matching against `security.allowedBackendHosts`. Wildcard `'*'` entries are rejected by schema validation and never treated as catch-all matches. Enforced at config validation (`nexusConfigSchema`), startup (`src/index.ts`), and dynamic `POST /admin/backends` (`403 FORBIDDEN`).

### B. Safe Client IP Forwarding (`X-Forwarded-For` Anti-Spoofing)
- `resolveClientIp` and `buildUpstreamHeaders` (`src/proxy/header-manager.ts`) check `req.socket.remoteAddress` against `security.trustedProxies` (default `['127.0.0.1', '::1']`).
- Incoming `X-Forwarded-For` headers from untrusted peers are discarded and replaced with the actual socket `remoteAddress` both when forwarding upstream and **before** `TokenBucketRateLimiter` evaluates per-IP buckets.

### C. HTTP Header Sanitization
- `buildUpstreamHeaders` and `buildDownstreamHeaders` (`src/proxy/header-manager.ts`) strip RFC 9110 hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`) plus any custom header names listed dynamically inside `Connection`.

### D. Streaming Request Body Limits (`413`) & Resource Bounds
- **Pre-Proxy & Streaming `413` Enforcement:** `createProxyRequestHandler` rejects declared `Content-Length > server.maxBodyBytes` before backend selection, and `forwardRequest` (`src/proxy/request-forwarder.ts`) pipes non-bodyless streams through a byte-counting `Transform` (`byteCounter`) that aborts with `PayloadTooLargeError` (`413`, `Connection: close`) if cumulative chunked/streamed bytes exceed `server.maxBodyBytes`.
- **Circuit-Breaker Isolation on `413`:** `ProxyEngine.proxy()` returns `outcome: 'client_rejected'` on `PayloadTooLargeError` without incrementing backend failure counts or tripping circuit breakers (releasing any reserved `HALF_OPEN` probe slot via `releaseAbort`).
- **Timeouts & Pool/Map Bounds:** `ProxyServer` configures `requestTimeout`, `headersTimeout`, and `keepAliveTimeout` (`headersTimeoutMs > keepAliveTimeoutMs` enforced by Zod); `AdminServer` bounds JSON request bodies to `65536` bytes (`413`); per-backend `http.Agent`/`https.Agent` instances bound `maxSocketsPerBackend`; `TokenBucketRateLimiter` bounds tracked clients via `maxTrackedClients` LRU eviction + `clientTtlMs`.

### E. Admin API Authentication & Input Validation
- `AdminServer` (`src/admin/admin-server.ts`) fails closed with `503 ADMIN_AUTH_UNCONFIGURED` if the token env var (`NEXUSLB_ADMIN_TOKEN` by default) is missing/whitespace, and verifies `Authorization: Bearer <token>` via SHA-256 digests + `crypto.timingSafeEqual` (`401 UNAUTHORIZED` on mismatch).
- All admin JSON payloads (`POST /admin/backends`, `PATCH /admin/backends/:id`, `PATCH /admin/config`) are validated with `.strict()` Zod schemas.

### F. Error Sanitization & Secret Log Redaction
- Proxy and Admin error handlers return sanitized JSON (`{ error: { code, message, requestId } }`) without stack traces, backend host/port details, or filesystem paths.
- `createLogger` (`src/logging/logger.ts`) redacts `authorization`, `proxy-authorization`, `token`, `adminToken`, `password`, `secret`, `cookie`, `set-cookie`, and `x-api-key` across top-level, wildcard nested (`*.token`, `*.secret`, etc.), and `headers`/`req.headers`/`res.headers` paths.

### G. Optional Data-Plane TLS Termination (`node:https`)
- When `server.tls.enabled` is `true`, `ProxyServer` reads `certPath` and `keyPath` (throwing `ConfigError` if unreadable), creates an `https.Server` enforcing `minVersion` (`TLSv1.2` or `TLSv1.3`), handles `'tlsClientError'` safely without crashing, and propagates `X-Forwarded-Proto: https`.

---

## 3. Honest Remaining Risks & Limitations

Even with Milestones 1–12 complete, the following limitations remain inherent to NexusLB's architecture:

1. **Single-Process In-Memory State:** Rate limits, circuit breaker states, and active request counts live in one Node.js heap. Horizontal scaling across multiple NexusLB instances weakens per-IP rate limits unless backed by an external atomic store (e.g., Redis).
2. **Manual Certificate Reloading:** Updating TLS certificates requires restarting the process; automated ACME/cert-manager rotation, OCSP stapling, and live `setSecureContext()` / `SNICallback` hot-reloading are not implemented.
3. **No Post-DNS-Resolution IP Check (DNS Rebinding Risk):** `security.allowedBackendHosts` validates configured/admin-submitted hostnames before connection, but does not re-verify the resolved IP address after OS DNS lookup inside `net.connect` (relevant only if non-IP DNS names are allowlisted in untrusted environments).
4. **HTTP/1.1 Core Proxy Only:** Core forwarding targets HTTP/1.1 (`node:http`/`node:https`). HTTP/2 multiplexing, HTTP/3 (QUIC), WebSocket upgrade tunneling, and gRPC bidirectional frame proxying are not supported.
5. **Node.js Event Loop Contention:** Single-threaded JavaScript execution can experience event-loop lag under heavy TLS handshakes or CPU spikes compared to multi-worker C/Rust proxies (`epoll`/`io_uring`).
6. **No Built-In WAF or L3/L4 DDoS Protection:** NexusLB enforces rate limits and payload/header bounds, not deep SQLi/XSS inspection or SYN-flood/L3-L4 mitigation (which belong at the OS/cloud firewall layer).
