# NexusLB Security & Hardening Specification

> **Document Status:** Pre-Implementation Security Design  
> **Important Note:** Security features are implemented incrementally through Milestone 12. Even after Milestone 12 completes, NexusLB is a single-node, educational/portfolio L7 reverse proxy—it must **not** be treated as hardened equivalent to NGINX, Envoy, or Cloudflare edge proxies for hostile internet-facing production workloads.

---

## 1. Threat Model & Trust Boundaries

```text
[ Untrusted Public Clients ]
            │
            ▼  (Data Plane :8080 — Untrusted Input Zone)
┌───────────────────────────┐
│   NexusLB Proxy Server    │◄──── [ Internal Operator (:9090, Bearer Auth) ]
│   RateLimit / Validation  │────► [ Internal Prometheus (:9091, Loopback) ]
└───────────────────────────┘
            │
            ▼  (Allowlisted Internal Backend Zone)
[ Backend 1 ] [ Backend 2 ] [ Backend 3 ]
```

### Trust Assumptions
1. **Data Plane (`:8080`)** receives completely untrusted headers, URLs, query strings, and chunked/fixed bodies.
2. **Control Plane (`127.0.0.1:9090`) & Metrics Plane (`127.0.0.1:9091`)** are bound to loopback/private interfaces and must never be exposed publicly without reverse-proxy mTLS/VPN/firewall isolation.
3. **Backends** are explicitly configured or allowlisted trusted internal services (`security.allowedBackendHosts`).

---

## 2. Planned Security Controls

### A. Preventing Open Proxy / SSRF Abuse
- Reject absolute-form proxy requests (`GET http://evil.com/ HTTP/1.1` where `req.url` starts with `http://` or `https://`) with `400 Bad Request`—NexusLB only forwards origin-form paths (`/path?query`) to registered upstreams.
- Validate all static and dynamically registered backend URLs (`POST /admin/backends`) against `security.allowedBackendHosts` and restrict protocols strictly to `http:` or `https:`.

### B. Safe Client IP Forwarding (`X-Forwarded-For` Anti-Spoofing)
- **Vulnerability if naive:** If NexusLB blindly appends to an incoming `X-Forwarded-For` header, any client can send `X-Forwarded-For: 10.0.0.1` to spoof its IP to backends and bypass IP-based rate limiting.
- **Control:** Extract the peer TCP IP from `req.socket.remoteAddress`. Only trust and append to incoming `X-Forwarded-For` if `remoteAddress` matches `security.trustedProxies`; otherwise discard the untrusted header and set `X-Forwarded-For` exclusively to `remoteAddress`.

### C. HTTP Header Sanitization & Smuggling Precautions
- Strip all standard hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`) **plus** every header token listed dynamically inside the `Connection` header.
- Rely on Node.js `llhttp` strict HTTP parsing (`insecureHTTPParser: false` default) and avoid forwarding conflicting `Content-Length` + `Transfer-Encoding` combinations.

### D. Request Size & Slowloris / Resource Exhaustion Mitigations
- Enforce `security.maxBodyBytes` via an active byte-counting transform/listener on the incoming stream—protecting against both declared `Content-Length` payloads and unbounded `Transfer-Encoding: chunked` streams (`413 Payload Too Large`).
- Configure Node `http.Server` limits: `headersTimeout`, `requestTimeout`, `keepAliveTimeout`, and `maxHeadersCount` to drop slow-header attacks.
- Bound per-backend `http.Agent` `maxSockets` and bound the rate-limiter client table (`maxTrackedClients` + TTL cleanup) to prevent OOM DoS.

### E. Admin API Authentication & Input Validation
- Protect all `/admin/*` endpoints with Bearer authentication backed by `NEXUSLB_ADMIN_TOKEN`.
- Compare tokens using constant-time `crypto.timingSafeEqual` (after matching SHA-256 digests so lengths never leak).
- Validate every YAML config and JSON admin payload strictly through `zod` schemas before modifying runtime state.

### F. Error Sanitization & Safe Logging
- Return generic sanitized JSON error responses (`502`, `503`, `504`) to clients—never exposing stack traces, internal backend host/port details, or file paths.
- Configure `pino` `redact` paths to mask `authorization`, `cookie`, `set-cookie`, `x-api-key`, and admin tokens automatically in all log records.

### G. TLS Termination Design
- Milestone 12 implements optional TLS termination on the Data Plane via `node:https` (`certPath`, `keyPath`, TLS 1.2+ minimum version), plus optional HTTPS upstream connections.
- **Production Note:** In real production deployments, TLS termination is typically offloaded to dedicated edge proxies or cloud ALBs with automated ACME/cert-manager rotation, OCSP stapling, and hardware-accelerated BoringSSL/OpenSSL pools.

---

## 3. Honest Remaining Risks & Limitations

Even after all planned hardening is completed, the following limitations remain inherent to this architecture:

1. **Single-Process In-Memory State:** Rate limits, circuit breaker states, and active request counts live in one Node.js heap. Horizontal scaling across multiple NexusLB instances weakens per-IP rate limits unless backed by a shared store (e.g. Redis).
2. **HTTP/1.1 Core Proxy:** Core proxy forwarding targets HTTP/1.1 (`node:http`/`node:https`). It does not implement HTTP/2 server push/multiplexing, HTTP/3 (QUIC), or gRPC bidirectional frame proxying.
3. **Node.js Event Loop Contention:** Under extreme cryptographic TLS handshake bursts or malicious regex/JSON admin payloads, single-threaded JS execution can experience event-loop lag compared to multi-worker C/Rust event loops (`epoll`/`io_uring` + worker threads).
4. **No Built-In WAF or Behavioral Bot Mitigation:** NexusLB applies rate limits and size bounds, not deep SQLi/XSS payload inspection or L3/L4 SYN-flood protection (which belongs at the OS/cloud firewall layer).
5. **No Automated Zero-Downtime Certificate Reloading:** Updating TLS certificates requires a process restart or custom `SNICallback` / `server.setSecureContext()` wiring.
