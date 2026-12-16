# NexusLB Security & Hardening Specification

> **Document Status:** Implemented Controls through **Milestone 10** (Additional Hardening Planned in Milestones 11–12)  
> **Important Note:** Even with Milestone 10 controls in place (and even after Milestones 11–12), NexusLB is a single-node, educational/portfolio L7 reverse proxy—it is **not** production-hardened and must **not** be treated as equivalent to NGINX, HAProxy, Envoy, or Cloudflare edge proxies for hostile internet-facing workloads.

---

## 1. Threat Model & Trust Boundaries

```text
[ Untrusted Public Clients ]
            │
            ▼  (Data Plane 127.0.0.1:8080 — Untrusted Input Zone)
┌───────────────────────────┐
│   NexusLB Proxy Server    │
│   RateLimit / Validation  │────► [ Internal Prometheus (127.0.0.1:9091, Loopback) ]
└───────────────────────────┘
            │
            ▼  (Configured Backend Zone — config/nexuslb.yaml)
[ Backend 1 ] [ Backend 2 ] [ Backend 3 ]
```

### Trust Assumptions
1. **Data Plane (`:8080`)** receives untrusted headers, URLs, query strings, and payloads (bound to `127.0.0.1` by default).
2. **Observability Plane (`127.0.0.1:9091`)** is bound to loopback by default and exposes operational metrics (`/metrics`, `/health`) without authentication; it must never be exposed publicly without network/firewall isolation.
3. **Backends** are statically configured in `config/nexuslb.yaml` (`backends`). Dynamic admin registration and `security.allowedBackendHosts` allowlisting are not yet implemented.

---

## 2. Implemented Security Controls (Milestones 1–10)

### A. Open-Proxy Request Target Validation
- `parseRequestTarget` (`src/server/request-handler.ts`) validates that request targets are origin-form paths starting with `/` (or `*` for `OPTIONS *`), rejects control characters, and rejects absolute-form proxy URIs (`GET http://evil.com/ HTTP/1.1`) with `400 Bad Request` (`INVALID_REQUEST`).
- Leading double slashes (`//evil.com/path`) are resolved against a fixed synthetic origin so they remain local paths and cannot switch hosts.
- HTTP/1.1 requests missing a valid `Host` header are rejected with `400 Bad Request`.

### B. Safe Client IP Forwarding (`X-Forwarded-For` Anti-Spoofing)
- `resolveClientIp` and `buildUpstreamHeaders` (`src/proxy/header-manager.ts`) check `req.socket.remoteAddress` against `security.trustedProxies` (default `['127.0.0.1', '::1']`).
- Incoming `X-Forwarded-For` headers from untrusted peers are discarded and replaced with the real socket `remoteAddress` both when forwarding to backends and **before** `TokenBucketRateLimiter` evaluates per-IP limits—preventing attackers from bypassing rate limits via forged headers.

### C. HTTP Header Sanitization
- `buildUpstreamHeaders` and `buildDownstreamHeaders` (`src/proxy/header-manager.ts`) strip RFC 9110 hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`) plus any custom header names listed dynamically inside `Connection`.

### D. Request Size, Timeout, & Resource Exhaustion Controls
- **Pre-Proxy `Content-Length` Guard:** `createProxyRequestHandler` parses and validates `Content-Length` (`parseContentLengthHeader` rejects duplicate/non-integer values with `400`) and rejects declared bodies exceeding `server.maxBodyBytes` (default `1_048_576` bytes) with `413 Payload Too Large` before forwarding.
- **Server Timeouts:** `ProxyServer` configures Node's `http.Server` `requestTimeout`, `headersTimeout`, and `keepAliveTimeout` (`server.headersTimeoutMs > server.keepAliveTimeoutMs` enforced by Zod), and handles malformed `clientError` sockets with `400`/`408` responses.
- **Pool & Rate-Limiter Bounds:** Each backend's `http.Agent`/`https.Agent` bounds concurrent sockets (`connectionPool.maxSocketsPerBackend`, `maxFreeSocketsPerBackend`), and `TokenBucketRateLimiter` bounds tracked client state (`maxTrackedClients` LRU eviction + `clientTtlMs` sweeper).

### E. Error Sanitization & Secret Log Redaction
- `sendProxyError` (`src/proxy/error-handler.ts`) and error handling in `request-handler.ts` return sanitized JSON payloads (`{ error: { code, message, requestId } }`) without stack traces, backend host/port details, or filesystem paths.
- `createLogger` (`src/logging/logger.ts`) configures Pino `redact` paths (`authorization`, `token`, `adminToken`, `headers.authorization`, `headers.cookie`, `headers["set-cookie"]`, `headers["x-api-key"]`, and `req`/`res` variants) and `sanitizeHeadersForEcho` masks sensitive headers.

### F. Loopback-First Default Bindings
- Both `server.host` (`:8080`) and `metrics.host` (`:9091`) default to `127.0.0.1` so local runs do not unintentionally expose listeners on all network interfaces.

---

## 3. Unimplemented Security Controls (Planned for Milestones 11–12)

The following controls are **not** yet implemented in the Milestone 10 codebase:

1. **No Streaming Chunked-Body `413` Guard on Proxy Path:** While `createBasicRequestHandler` uses `readBoundedBody` and `createProxyRequestHandler` checks declared `Content-Length`, `forwardRequest` (`src/proxy/request-forwarder.ts`) does not yet count bytes on `Transfer-Encoding: chunked` streams during proxying (planned for Milestone 12). An untrusted client sending a chunked body without `Content-Length` could stream more than `server.maxBodyBytes` upstream.
2. **No Backend Host Allowlist (SSRF Guard):** `security.allowedBackendHosts` and `src/security/host-allowlist.ts` are planned for Milestone 12. Currently any `http://` or `https://` URL configured in `config/nexuslb.yaml` is accepted.
3. **No TLS Termination on Data Plane:** `ProxyServer` currently creates a plaintext `node:http` server (`server.tls` via `node:https` is planned for Milestone 12). Outbound `https:` backend agents are supported, but client-facing TLS termination requires a separate edge proxy until Milestone 12.
4. **No Admin API:** The internal Admin API (`127.0.0.1:9090`) with timing-safe bearer auth is planned for Milestone 11 and does not exist yet.

---

## 4. Honest Inherent Architectural Limitations

Even beyond Milestones 11–12, the following limitations remain inherent to NexusLB's design:

1. **Single-Process In-Memory State:** Rate limits, circuit breaker states, and active request counts live in one Node.js heap. Horizontal scaling across multiple NexusLB instances weakens per-IP rate limits unless backed by a shared atomic store (e.g., Redis).
2. **HTTP/1.1 Core Proxy Only:** Core forwarding uses `node:http`/`node:https` for HTTP/1.1. HTTP/2 multiplexing, HTTP/3 (QUIC), WebSocket upgrade tunneling, and gRPC bidirectional frame proxying are not implemented.
3. **Node.js Event Loop Contention:** Single-threaded JavaScript execution can experience event-loop lag under CPU-heavy workloads compared to multi-worker C/Rust proxies (`epoll`/`io_uring`).
4. **No Built-In WAF or L3/L4 DDoS Protection:** NexusLB applies rate limits and basic header/target checks, not SQLi/XSS payload inspection or SYN-flood/L3-L4 mitigation (which belong at the OS/cloud firewall layer).
5. **No Automated Zero-Downtime Certificate Reloading:** Even once TLS termination is added, automated ACME/OCSP stapling and live cert hot-reloading are outside scope.
