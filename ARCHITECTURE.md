# NexusLB Architecture Specification

> **Document Status:** Implemented through **Milestone 12** (Milestones 13–14 Planned / Not Yet Implemented)  
> **Scope:** Module boundaries, network planes, implemented request and shutdown lifecycles, and systems engineering tradeoffs.

---

## 1. Architectural Philosophy

NexusLB separates responsibilities into distinct network planes and layered domain modules so that proxy traffic, background health checks, and metrics scraping do not interfere with one another:

1. **Data Plane (`ProxyServer` — default `127.0.0.1:8080`)** — *Implemented*  
   Handles incoming HTTP/1.1 or optional TLS 1.2+ (`node:https`) proxy traffic, liveness probes (`GET /__nexuslb/health`), trusted-IP resolution, token-bucket rate limiting, load balancing, circuit breaking, streaming forwarding with chunked `413` enforcement, phase-aware timeouts, and retries.
2. **Observability Plane (`MetricsServer` — default `127.0.0.1:9091`)** — *Implemented*  
   Exposes Prometheus metrics (`GET /metrics` by default) and `GET /health` separately from client proxy traffic so backend path collisions (e.g., an upstream app exposing its own `/metrics`) cannot conflict with NexusLB telemetry.
3. **Control Plane (`AdminServer` — default `127.0.0.1:9090`)** — *Implemented*  
   Internal bearer-authenticated management API (`NEXUSLB_ADMIN_TOKEN` verified via SHA-256 + `crypto.timingSafeEqual`, fail-closed `503` when unconfigured) for dynamic backend registration (allowlist-checked), weight/state updates, graceful draining, runtime algorithm switching, and operational inspection.

---

## 2. Module Responsibilities (`src/`)

| Directory / Module | Status | Core Responsibility | Why It Exists Separately |
| :--- | :--- | :--- | :--- |
| **`server/`** | Implemented | `ProxyServer` (`http.Server` / `https.Server` TLS 1.2+ termination, timeouts, `clientError` / `tlsClientError`, graceful drain), `createProxyRequestHandler` (validation, rate-limit check, retry loop, metrics recording), and `ShutdownHandler` (`SIGINT`/`SIGTERM` FIFO hooks). | Isolates Node.js server lifecycle, TLS socket setup, and OS signal handling from low-level proxy stream forwarding. |
| **`proxy/`** | Implemented | `ProxyEngine`, `forwardRequest` (including streaming `Transform` `byteCounter` `413` guard), `relayUpstreamResponse`, `header-manager.ts`, and `error-handler.ts` (`mapUpstreamError`, `classifyUpstreamErrorType`, `sendProxyError`). | Keeps Node.js HTTP stream mechanics, backpressure, streaming payload bounds, hop-by-hop header stripping, and sanitized error formatting modular and testable. |
| **`load-balancer/`** | Implemented | `LoadBalancer` coordinator + `RoundRobin`, `WeightedRoundRobin` (smooth NGINX-style), `LeastConnections`, and `ConsistentHashing` strategies. | Allows swapping/testing balancing algorithms behind a common `BackendSelector` interface with eligibility & `excludeIds` filtering. |
| **`backend/`** | Implemented | `Backend` (per-backend `http.Agent`/`https.Agent` pool, active request counter, health/admin states, latency stats), `BackendHealthTracker` (hysteresis), and `BackendRegistry` (lifecycle events + pool cleanup). | Centralizes per-upstream state and connection pool isolation so one slow backend cannot starve others. |
| **`health/`** | Implemented | `probeBackendHealth` (`undici.request`) and `HealthMonitor` (dedicated `undici.Agent`, per-backend `AbortController`, single-flight guard, removal race guard). | Decouples background probing timers and `undici` sockets from the synchronous data plane. |
| **`resilience/`** | Implemented | `CircuitBreaker` & `CircuitBreakerRegistry` (epoch-isolated `CLOSED`/`OPEN`/`HALF_OPEN`), `TokenBucketRateLimiter` (global + per-IP LRU/TTL), `RetryPolicy` (idempotency, exponential backoff + jitter), and `TimeoutManager` (connect/response/idle phases). | Isolates fault-tolerance state machines with injectable `Clock` (`src/utils/clock.ts`) for deterministic testing. |
| **`config/`** | Implemented | Parses `config/nexuslb.yaml`, applies `NEXUSLB_*` env overrides, validates strictly via `zod`, and deep-freezes `NexusConfig`. | Prevents malformed configuration from starting the proxy. |
| **`metrics/`** | Implemented | `MetricsCollector` (isolated `promClient.Registry`, 10 `nexuslb_*` metrics, scrape-time `syncState()` with gauge reset) and `MetricsServer` (`GET /metrics`, `GET /health`). | Keeps Prometheus formatting and scrape-time state aggregation decoupled from proxy modules. |
| **`logging/`** | Implemented | Configures `pino` structured JSON logging with automatic redaction (`authorization`, `proxy-authorization`, `token`, `adminToken`, `password`, `secret`, `cookie`, `set-cookie`, `x-api-key` across top-level, wildcard nested, and `headers`/`req.headers`/`res.headers` paths). | Enforces consistent `requestId` correlation and secret masking across log records. |
| **`utils/` & `types/`** | Implemented | Injectable `Clock`, typed `NexusError` hierarchy (`BadRequestError`, `PayloadTooLargeError`, `UnauthorizedError`, `ForbiddenError`, `ConflictError`, `NotFoundError`, `RateLimitError`, `CircuitOpenError`, `BadGatewayError`, `ServiceUnavailableError`, `GatewayTimeoutError`), `resolveRequestId`, and strict TypeScript types. | Prevents circular dependencies and standardizes error mapping. |
| **`security/`** | Implemented | `host-allowlist.ts` (`normalizeHost`, `createBackendHostAllowlist`, `isBackendHostAllowed`, `assertAllowedBackendHost`) enforcing exact-match SSRF host allowlisting without `*` wildcards. | Centralizes host normalization (lowercasing, IPv6 bracket & `::ffff:` stripping) across config validation, startup, and Admin API registrations. |
| **`admin/`** | Implemented | `AdminServer` (`127.0.0.1:9090`, timing-safe SHA-256 bearer auth, bounded `65536`-byte JSON body parser, `AbortController` drain abort on stop) and `dispatchAdminRoute` (`/admin/*` CRUD, drain, config, stats). | Separates privileged operator control-plane endpoints from untrusted client proxy traffic. |

---

## 3. High-Level System Topology

```mermaid
flowchart LR
    Client["Client (HTTP/1.1 or TLS 1.2+)"] -->|"Data Plane (:8080)"| Server["server/proxy-server.ts"]
    Server --> Handler["server/request-handler.ts"]
    Handler --> RateLimit["resilience/rate-limiter.ts"]
    RateLimit -->|"Allowed"| LB["load-balancer/load-balancer.ts"]
    RateLimit -->|"Exceeded (429)"| Client
    LB -->|"Select HEALTHY + ACTIVE + !OPEN Backend"| CB["resilience/circuit-breaker.ts"]
    CB --> Proxy["proxy/proxy-engine.ts + timeout-manager.ts"]
    Proxy -->|"Per-Backend Agent Pool"| B1["Backend 1"]
    Proxy -->|"Per-Backend Agent Pool"| B2["Backend 2"]
    Proxy -->|"Per-Backend Agent Pool"| B3["Backend 3"]

    Health["health/health-monitor.ts"] -.->|"Periodic undici Probes"| B1
    Health -.->|"Periodic undici Probes"| B2
    Health -.->|"Periodic undici Probes"| B3
    Health -->|"Updates Health State"| Registry["backend/backend-registry.ts"]

    Operator["Operator (Bearer Auth)"] -->|"Control Plane (127.0.0.1:9090)"| Admin["admin/admin-server.ts + admin-routes.ts"]
    Admin -->|"Enforces Allowlist"| Allowlist["security/host-allowlist.ts"]
    Admin -->|"CRUD / Drain / Algorithm"| Registry
    Admin -->|"setAlgorithm()"| LB

    Prom["Prometheus Scraper"] -->|"Observability Plane (127.0.0.1:9091)"| Metrics["metrics/metrics-server.ts"]
    Metrics -->|"syncState()"| Collector["metrics/metrics-collector.ts"]
```

*(Note: Milestones 13–14 — the Docker Compose deployment stack and `autocannon` performance benchmarks — remain planned and are not yet implemented.)*

---

## 4. End-to-End Request Lifecycle (Implemented)

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant S as ProxyServer & RequestHandler
    participant RL as TokenBucketRateLimiter
    participant LB as LoadBalancer & Registry
    participant CB as CircuitBreakerRegistry
    participant P as ProxyEngine & TimeoutManager
    participant M as MetricsCollector
    participant B as Selected Backend

    C->>S: TCP Connect + HTTP Request
    S->>S: Generate X-Request-Id, check draining, validate method/Host/target/Content-Length
    S->>RL: consume(resolveClientIp(remoteAddress, X-Forwarded-For, trustedProxies))
    alt Rate limit exceeded
        RL-->>S: Reject + X-RateLimit-* + Retry-After
        S->>M: recordRateLimitRejection(scope) + recordHttpRequest(429, "none")
        S-->>C: 429 Too Many Requests
    else Allowed
        loop attempt = 0 .. maxRetries
            S->>LB: selectBackend(req, excludeIds) + circuitBreakers.tryAcquire(id)
            alt No eligible backend on attempt 0
                S->>M: recordProxyError("no_backend") + recordHttpRequest(503, "none")
                S-->>C: 503 Service Unavailable
            else Backend acquired
                S->>P: proxy({ req, res, backend, suppressErrorResponse?, shouldRetryStatus? })
                P->>B: http/https.request() via backend.getAgent() + TimeoutManager
                alt Backend responds cleanly
                    B-->>P: Status + Headers + Response Stream
                    P-->>C: pipeline(proxyRes, res)
                    P-->>S: completed
                    S->>CB: recordSuccess / recordFailure(5xx)
                    S->>M: recordRetry(if attempt >= 1) + recordHttpRequest(status, backendId)
                else Upstream error or retryable status
                    P-->>S: upstream_error / retry_status
                    S->>CB: recordFailure(backendId, epoch)
                    S->>M: recordProxyError(errorType) + recordRetry(if attempt >= 1)
                    S->>S: If retryable, add backendId to excludeIds + cancellable backoff sleep
                end
            end
        end
    end
```

### Detailed Lifecycle & Shutdown Stages

1. **Connection Accept & Parsing (`node:http` / `node:https`)**  
   `ProxyServer` wraps `http.Server` (or `https.Server` when `server.tls.enabled` is `true`, enforcing `minVersion` `TLSv1.2`/`TLSv1.3` and handling `'tlsClientError'`) with `requestTimeout`, `headersTimeout`, `keepAliveTimeout`, malformed `clientError` handling (`400` / `408`), and graceful connection draining (`closeIdleConnections()` + drain timeout).
2. **Pre-Validation & Liveness**  
   `createProxyRequestHandler` resolves/generates `X-Request-Id`, rejects requests while draining (`503 SERVER_SHUTTING_DOWN` with `Connection: close`), requires HTTP method and HTTP/1.1 `Host` header, validates origin-form request targets (`parseRequestTarget` blocks absolute-form open-proxy URIs with `400`), checks declared `Content-Length` against `server.maxBodyBytes` (`413`), and serves `GET /__nexuslb/health` (`200`) before rate limiting.
3. **Trusted IP Resolution & Rate Limiting**  
   `resolveClientIp` only trusts `X-Forwarded-For` when `req.socket.remoteAddress` is in `security.trustedProxies`. `TokenBucketRateLimiter` evaluates global and per-IP buckets atomically, attaches `X-RateLimit-*` headers, and returns `429` + `Retry-After` on exhaustion.
4. **Backend Selection & Circuit Breaker Probe Acquisition**  
   `LoadBalancer` filters `BackendRegistry` entries to `ACTIVE` + `HEALTHY` backends where `circuitBreakers.isAvailable(id)` is true and `id` is not in `excludeIds`. `acquireNextBackend` calls `circuitBreakers.tryAcquire(id)` so `HALF_OPEN` probe concurrency (`halfOpenMaxProbes`) is strictly enforced; if a concurrent race exhausts probe slots, that backend is added to `excludeIds` and another is selected.
5. **Streaming Forwarding, Chunked `413` Guard & Phase-Aware Timeouts**  
   `ProxyEngine` strips RFC 9110 + `Connection`-listed hop-by-hop headers, sets `X-Forwarded-*` (deriving `X-Forwarded-Proto` from socket encryption) and `X-Request-Id`, rewrites paths (`routing.pathRewrite.stripPrefix` + `backend.basePath`), and delegates to `forwardRequest` using `backend.getAgent()`. For non-bodyless requests with `maxBodyBytes`, `forwardRequest` pipes through a streaming `Transform` (`byteCounter`) that aborts with `PayloadTooLargeError` (`413`, `Connection: close`) if cumulative chunked/streamed bytes exceed the limit—returning `outcome: 'client_rejected'` so `request-handler.ts` calls `circuitBreakers.releaseAbort()` without counting a backend failure. `TimeoutManager` enforces `connectTimeoutMs` (cleared on socket connect or pooled reuse), `responseTimeoutMs` (cleared on upstream response headers), and `idleSocketTimeoutMs` (while response streams).
6. **Observability Recording & Scrape-Time Sync**  
   `request-handler.ts` records `nexuslb_http_requests_total` and `nexuslb_http_request_duration_seconds` once per client request, plus `nexuslb_rate_limit_rejections_total`, `nexuslb_retries_total`, and `nexuslb_proxy_errors_total`. `CircuitBreakerRegistry` emits transitions to `nexuslb_circuit_breaker_transitions_total`. On `GET /metrics`, `MetricsCollector.syncState()` resets snapshot gauges and refreshes active requests, health status, circuit states, and agent pool socket counts so removed backends leave zero stale series.
7. **Startup Rollback & Graceful Shutdown Order (`src/index.ts`)**  
   If startup fails, `ShutdownHandler` runs already-registered hooks before rethrowing. On `SIGINT`/`SIGTERM`, hooks run sequentially in FIFO order:
   1. `health-monitor` (`healthMonitor.stop()`)
   2. `rate-limiter` (`rateLimiter.stop()`)
   3. `admin-server` (`adminServer.stop()` — aborts any in-flight `DELETE /admin/backends/:id` drain waits via `drainController.abort()`, closes idle sockets, and stops the control-plane listener)
   4. `proxy-http-server` (`server.gracefulStop(timeoutMs)`)
   5. `backend-pools` (`registry.destroyAllPools()`)
   6. `metrics-server` (`metricsServer.stop()`)

---

## 5. Key Systems Engineering Decisions & Tradeoffs

### A. Streaming vs. Buffering & The Retry Constraint
- **Decision:** Stream request and response bodies without full-payload buffering (`req.pipe(proxyReq)` and `pipeline(proxyRes, res)`).
- **Implication for Retries:** A Node.js `IncomingMessage` is a single-use `Readable` stream. Once body bytes are consumed and forwarded to Backend A, they cannot be replayed to Backend B.
- **Implemented Rule:** `RetryPolicy` permits retries only when `retry.enabled` is true, `method` is in `retryableMethods` (default `GET`, `HEAD`, `OPTIONS`), `res.headersSent === false`, `bodyBytesForwarded === 0`, and the failure is a retryable error or status code (`[502, 503, 504]`).

### B. Active HTTP Request Counting vs. TCP Connection Counting
- **Decision:** `LeastConnections` routes by `backend.getActiveRequests()` (in-flight HTTP requests) rather than raw TCP socket counts.
- **Why:** With keep-alive pooling (`http.Agent`), idle warm sockets sit in `freeSockets` doing zero work. `Backend.getPoolStats()` tracks `activeSockets`, `freeSockets`, and `pendingRequests` separately for observability (`nexuslb_backend_pool_sockets`).

### C. Active Health Checks vs. Passive Circuit Breakers
- **Active Health Checker (`HealthMonitor`):** Runs out-of-band on `intervalMs` using a dedicated `undici.Agent`, applies hysteresis (`unhealthyThreshold` / `healthyThreshold`), skips `DRAINING`/`DISABLED` backends, and guards against overlapping probes and concurrent backend removal.
- **Passive Circuit Breaker (`CircuitBreaker`):** Runs in-band per request with monotonic `epoch` isolation so stale `HALF_OPEN` probe completions cannot corrupt subsequent `OPEN` or `HALF_OPEN` cycles.

### D. Single-Process In-Memory State Limitations
- **Decision:** Rate limiter token buckets, circuit breakers, backend health/counters, and metrics reside in a single Node.js process heap.
- **Tradeoff:** Fast (`O(1)` lookup, zero external datastore dependency), but limits and circuit states are per-instance rather than cluster-wide. Multi-instance horizontal scaling would multiply effective per-IP limits by the instance count unless backed by an external shared store (e.g., Redis).
