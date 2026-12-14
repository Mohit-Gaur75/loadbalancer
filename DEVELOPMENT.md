# NexusLB Development Guide & Milestone Roadmap

> **Document Status:** Pre-Implementation Roadmap & Standards  
> **Development Strategy:** Incremental, milestone-by-milestone implementation with runnable builds, automated tests, and manual verification after every stage.

---

## 1. Local Environment & Recommended Initial Setup

### Verified Workspace Prerequisites
- **Node.js:** `v24.13.0` (Node.js LTS)
- **npm:** `11.6.2`
- **Git:** `2.53.0` (initialized on `main`, zero commits yet)
- **Docker:** `29.8.0`

### Recommended Project Setup (To Initialize in Milestone 1)
- **Module Format:** Native ES Modules (`"type": "module"` in `package.json`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"` in `tsconfig.json`) so imports match modern Node.js LTS standards cleanly.
- **TypeScript Strictness:** `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `noImplicitOverride: true`, compiling cleanly to `dist/`.
- **Execution & DX:** `tsx` for running TypeScript entrypoints and scripts in local dev; `tsc` for production builds.
- **Code Quality:** ESLint v9 flat config (`@typescript-eslint`) + Prettier.
- **Testing:** Vitest (`vitest run`, coverage via `@vitest/coverage-v8`), using real local `node:http` mock servers for integration and fault-injection tests.

### Cross-Platform Guidelines (Windows 11 ↔ Linux / Docker)
1. **Path Handling:** Always use `node:path` (`path.resolve`, `path.join`)—never hardcode `/` or `\` in file paths.
2. **Line Endings:** Configure `.gitattributes` or Prettier (`endOfLine: "lf"`) so shell scripts and Docker files never break due to Windows CRLF endings.
3. **Graceful Shutdown Signals:** Windows does not deliver POSIX `SIGTERM` reliably across all shells the way Linux/Docker does; listen for both `SIGINT` and `SIGTERM` cleanly.
4. **Loopback Binding:** Bind test and admin servers explicitly to `127.0.0.1` (instead of relying on ambiguous `localhost` IPv4/IPv6 resolution on Windows vs Linux).

---

## 2. Complete 14-Milestone Roadmap

### Milestone 1 — Basic HTTP Server & Project Bootstrap (`Completed`)
- **Build:** Project scaffolding (`package.json`, `tsconfig.json`, ESLint/Prettier, `.gitignore`, `.env.example`), `src/logging/logger.ts` (`pino`), `src/config/` base server config (`zod` + `yaml`), `src/server/proxy-server.ts`, `src/server/request-handler.ts`, `src/server/shutdown-handler.ts`, and `src/index.ts`.
- **Concepts Learned:** TCP socket accept vs HTTP parsing (`llhttp`), Node.js event loop phases, non-blocking asynchronous I/O via `libuv`, why single-threaded JS execution handles high I/O concurrency, structured logging, and graceful server draining.
- **Acceptance Criteria:**
  - [x] `npm run build` compiles with zero TypeScript errors.
  - [x] Server listens on configured port, parses method/URL/headers/body safely, handles malformed requests (`400`), shuts down cleanly on `SIGINT`/`SIGTERM`.
  - [x] Unit & integration tests pass in Vitest.

### Milestone 2 — Backend Server Registry & Sample Upstreams (`Completed`)
- **Build:** `src/types/backend.types.ts`, `src/backend/backend.ts`, `src/backend/backend-status.ts`, `src/backend/backend-registry.ts`, `src/config/config-schema.ts` & `config-loader.ts`, plus `backend-servers/server-1..3.ts` and `scripts/start-backends.ts`.
- **Concepts Learned:** State modeling for upstream pools, latency tracking (moving average / rolling stats), immutability vs controlled mutable counters, EventEmitter-based state notifications.
- **Acceptance Criteria:**
  - [x] `config/nexuslb.yaml` parses and validates strictly via Zod (invalid URLs/weights fail fast on startup).
  - [x] Registry stores backend ID, host, port, URL, weight, health status, active request count, total requests, failures, response time stats, and last check timestamp.
  - [x] Sample backends start locally and respond with distinct server IDs.

### Milestone 3 — Core Streaming Reverse Proxy Engine (`Completed`)
- **Build:** `src/proxy/proxy-engine.ts`, `src/proxy/request-forwarder.ts`, `src/proxy/response-handler.ts`, `src/proxy/header-manager.ts`, `src/proxy/error-handler.ts`, `src/utils/request-id.ts`, `src/utils/errors.ts`.
- **Concepts Learned:** Reverse proxy vs forward proxy, RFC 9110 hop-by-hop headers and `Connection` token parsing, `X-Forwarded-For/Proto/Host`, streaming vs buffering, Node.js stream **backpressure** (`highWaterMark`), client abort cleanup (`req.on('close')`), and latency/memory tradeoffs.
- **Acceptance Criteria:**
  - [x] Streams request and response bodies end-to-end without full-payload buffering (verified with multi-MB streaming test).
  - [x] Preserves status codes, paths, query strings, methods; supports prefix path rewriting; strips hop-by-hop headers.
  - [x] Handles backend offline (`502`) and client mid-stream disconnect without unhandled exceptions or socket leaks.

### Milestone 4 — Load Balancing Algorithms (`Completed`)
- **Build:** `src/load-balancer/backend-selector.ts`, `round-robin.ts`, `weighted-round-robin.ts`, `least-connections.ts`, `consistent-hashing.ts`, `load-balancer.ts`.
- **Concepts Learned:** Traffic distribution algorithms, smooth Weighted Round Robin (NGINX-style smooth WRR vs naive bursty WRR), **active HTTP requests vs TCP sockets** distinction, Consistent Hashing rings with virtual nodes, and session affinity tradeoffs.
- **Acceptance Criteria:**
  - [x] Round Robin rotates evenly across eligible backends.
  - [x] Smooth Weighted Round Robin distributes traffic proportionally to weights without clumping.
  - [x] Least Connections selects the backend with fewest `activeRequests`.
  - [x] Consistent Hashing deterministically routes identical keys (`ip`/`header`/`cookie`) to the same backend and minimizes key remapping when a backend is added/removed.

### Milestone 5 — Active Backend Health Checks
- **Build:** `src/backend/backend-health.ts`, `src/health/health-checker.ts`, `src/health/health-monitor.ts`.
- **Concepts Learned:** Active vs passive health checks, flapping prevention via `unhealthyThreshold` and `healthyThreshold` hysteresis, timeout bounding, and FLP/impossibility of perfect distributed failure detection (false positives under GC/network jitter).
- **Acceptance Criteria:**
  - Periodic `undici` probes check `healthCheck.path` at `intervalMs` with `timeoutMs`.
  - Consecutive failures >= `unhealthyThreshold` mark a backend `UNHEALTHY` and remove it from routing.
  - Consecutive successes >= `healthyThreshold` restore it automatically.
  - Single-flight guard prevents overlapping probe pileups if checks run slow.

### Milestone 6 — Per-Backend Circuit Breaker
- **Build:** `src/resilience/circuit-breaker.ts`, integration with `LoadBalancer` and `ProxyEngine`.
- **Concepts Learned:** `CLOSED` / `OPEN` / `HALF_OPEN` state machine, cascading failure containment, retry storm prevention, half-open probe concurrency capping, and why circuit breakers complement (rather than replace) periodic health checks.
- **Acceptance Criteria:**
  - Trips `OPEN` immediately after `failureThreshold` failures.
  - Rejects/skips `OPEN` backends in `O(1)` without sending traffic.
  - Transitions to `HALF_OPEN` after `recoveryTimeoutMs`, allows up to `halfOpenMaxProbes`, and transitions to `CLOSED` on success or back to `OPEN` on failure.
  - Logs structured state transitions with timestamps.

### Milestone 7 — Token-Bucket Rate Limiting
- **Build:** `src/resilience/rate-limiter.ts`.
- **Concepts Learned:** Token bucket refill math (`tokens = min(capacity, tokens + elapsed * rate)`), burst allowance vs sustained rate, DoS/noisy-neighbor mitigation, bounded LRU/TTL memory eviction, and why in-memory rate limiting is single-instance only (vs Redis in distributed setups).
- **Acceptance Criteria:**
  - Enforces configurable per-IP and global RPS + burst capacity.
  - Returns `429 Too Many Requests` with `Retry-After` and `X-RateLimit-*` headers.
  - Bounded client map (`maxTrackedClients` + `clientTtlMs`) prevents memory leaks under high IP cardinality.

### Milestone 8 — Retry Policy & Failure Handling
- **Build:** `src/resilience/retry-policy.ts`.
- **Concepts Learned:** HTTP idempotency (`GET`/`HEAD`/`OPTIONS` vs `POST`), exponential backoff with full jitter, retry amplification math (`retries × layers`), why retrying consumed body streams is unsafe without buffering, and `res.headersSent` guards.
- **Acceptance Criteria:**
  - Retries only eligible methods/errors up to `maxRetries` against distinct backends.
  - Never retries after response headers are sent to the client or on non-idempotent methods by default.
  - Applies exponential backoff + jitter between attempts.

### Milestone 9 — Connection Management & Timeouts
- **Build:** `src/resilience/timeout-manager.ts`, per-backend keep-alive `http.Agent` tuning in `src/backend/backend.ts`, server timeout hardening, full request-draining shutdown in `src/server/shutdown-handler.ts`.
- **Concepts Learned:** TCP 3-way handshake vs HTTP keep-alive reuse, connection pooling (`maxSockets`, `maxFreeSockets`), connect vs response vs idle timeouts, resource exhaustion prevention, and zero-drop graceful shutdown.
- **Acceptance Criteria:**
  - Keep-alive sockets are reused across sequential requests to the same backend (verified in integration tests).
  - Connect timeout, response timeout, idle timeout, and max socket limits trigger predictably without leaked sockets or hanging promises.
  - Shutdown stops accepting new requests, drains in-flight requests cleanly up to timeout, and destroys idle pools.

### Milestone 10 — Observability & Prometheus Metrics
- **Build:** `src/metrics/metrics-collector.ts`, `src/metrics/metrics-server.ts`, Grafana dashboard JSON (`docker/grafana/`), Prometheus scrape config (`docker/prometheus/`).
- **Concepts Learned:** Three pillars (metrics vs logs vs traces), Prometheus metric types (`Counter`, `Gauge`, `Histogram`), latency percentiles (`p50`, `p95`, `p99`) and why averages hide tail latency.
- **Acceptance Criteria:**
  - `GET /metrics` on internal metrics port returns valid Prometheus text format for all required counters, gauges, and histograms.
  - Metrics accurately reflect requests, latency buckets, backend health, circuit breaker state, rate limits, retries, and errors.

### Milestone 11 — Admin API & Dynamic Configuration
- **Build:** `src/admin/admin-server.ts`, `src/admin/admin-routes.ts`.
- **Concepts Learned:** Control-plane vs data-plane isolation, timing-safe bearer auth, Zod input validation, graceful backend draining before deletion, and safe immutable snapshot updates.
- **Acceptance Criteria:**
  - Internal admin server enforces bearer auth (`401` when missing/invalid).
  - Supports `GET` (`health`, `backends`, `stats`, `algorithms`, `circuit-breakers`), `POST /admin/backends`, `PATCH /admin/backends/:id`, and `DELETE /admin/backends/:id` (with graceful drain).
  - Concurrent load tests verify zero dropped in-flight requests when adding/draining backends.

### Milestone 12 — Security & Hardening
- **Build:** Streaming body-size limiter (`413`), trusted proxy `X-Forwarded-For` validation, open-proxy rejection (`400`), backend host allowlisting, Pino secret redaction paths, TLS termination (`https.createServer`), and finalized `SECURITY.md` audit.
- **Concepts Learned:** Trust boundaries, IP spoofing via forwarded headers, HTTP request smuggling basics, Slowloris mitigation, TLS termination architecture, and honest risk analysis.
- **Acceptance Criteria:**
  - Integration tests verify spoofed `X-Forwarded-For` headers from untrusted peers are rejected/overwritten.
  - Oversized chunked/fixed bodies return `413`; absolute-form open-proxy requests return `400`; TLS termination works end-to-end with test certs.

### Milestone 13 — Docker & Deployment Stack
- **Build:** `docker/Dockerfile` (multi-stage build), `docker-compose.yml` (NexusLB + 3 backend services + Prometheus + Grafana), updated `README.md`.
- **Concepts Learned:** Multi-stage Docker builds (smaller attack surface & image size), Docker bridge networking/DNS service discovery, container healthchecks, and observability stack wiring.
- **Acceptance Criteria:**
  - `docker compose up --build` starts all 6 services cleanly.
  - Proxy distributes traffic across containerized backends and Prometheus/Grafana display live metrics.

### Milestone 14 — Performance Benchmarking & Analysis
- **Build:** `scripts/benchmark.ts`, `tests/performance/`, populated `BENCHMARKS.md`.
- **Concepts Learned:** Load testing methodology (warm-up, saturation, tail latency vs throughput), interpreting `p50`/`p95`/`p99`, identifying event-loop/GC/serialization bottlenecks in Node.js proxies.
- **Acceptance Criteria:**
  - Repeatable Autocannon benchmark script covers all required comparisons (direct vs proxy, 1 vs 3 backends, algorithms, failures, concurrency levels, rate limiter & health check toggles).
  - Real measured metrics are recorded verbatim in `BENCHMARKS.md` with engineering analysis.

---

## 3. Technical Risks & Mitigations

| Risk | Why It Matters | Mitigation |
| :--- | :--- | :--- |
| **Stream Error / Premature Close Crashes** | Unhandled `'error'` events on Node streams crash the entire Node process. | Attach explicit error and close cleanup handlers on `req`, `proxyReq`, `proxyRes`, and `res` with a once-only finalizer. |
| **Memory Leaks Under Load** | Unbounded IP maps in rate limiter, dangling timers, or unclosed sockets leak RSS steadily. | Bounded client map + TTL sweeper; `.unref()` timers where safe; clear all timers on abort/response end; test under sustained Autocannon load. |
| **Retry + Stream Consumption Deadlock** | Piped request streams cannot be replayed after failing mid-body. | Restrict retries to idempotent methods whose failure occurs pre-stream/bodyless before `res.headersSent`. |
| **Flapping Health vs Circuit States** | Conflicting updates between background health checks and live traffic could oscillate. | Keep health state and circuit state as separate fields; require `HEALTHY && !OPEN` to route traffic. |
| **Timer/Clock Flakiness in Tests** | Real wall-clock timeouts make unit tests slow or flaky in CI. | Inject a `Clock` abstraction (`now(): number`) into `RateLimiter`, `CircuitBreaker`, and `TimeoutManager` for deterministic unit testing with `vi.useFakeTimers()`. |

---

## 4. Recommended Improvements Over the Initial Baseline Plan

1. **Separate Listener Ports for Data, Admin, and Metrics Planes:** Prevents backend path conflicts (`/metrics`) and guarantees internal admin controls are never exposed on the public proxy port (`:8080`).
2. **Smooth Weighted Round Robin (NGINX Algorithm):** Classic naive WRR (`B1, B1, B1, B2, B2, B3`) creates micro-bursts against high-weight backends. Smooth WRR interleaves selections (`B1, B2, B1, B3, B1, B2`) for smoother upstream latency.
3. **Explicit `Clock` Injection for Resilience Modules:** Makes circuit breaker cooldowns, token bucket refills, and backoff tests instant and 100% deterministic.
4. **Per-Backend `http.Agent` Pool Isolation:** Avoids head-of-line socket starvation where one degraded backend exhausts shared global keep-alive sockets.
5. **Explicit Graceful Draining State (`DRAINING`):** Adding a dedicated `DRAINING` administrative state makes live backend removal in Milestone 11 safe for in-flight HTTP requests.
6. **Trusted Proxy Boundary Before Rate Limiting:** Checking `trustedProxies` *before* extracting client IP prevents attackers from bypassing per-IP rate limits with a forged `X-Forwarded-For` header.
