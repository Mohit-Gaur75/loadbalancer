# NexusLB Development Guide & Milestone Roadmap

> **Document Status:** **Milestones 1–12 Implemented & Verified** (`npm test`: 35 test files, 175 tests passing; Milestones 13–14 planned / not yet implemented)  
> **Development Strategy:** Incremental, milestone-by-milestone implementation with runnable builds, automated tests, and verification after every stage.

---

## 1. Local Environment & Project Setup

### Verified Workspace Setup
- **Node.js:** `>=22.0.0` (verified locally on `v24.13.0`)
- **npm:** `11.6.2`
- **Module Format:** Native ES Modules (`"type": "module"` in `package.json`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"` in `tsconfig.json`)
- **TypeScript Strictness:** `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `noImplicitOverride: true`, `verbatimModuleSyntax: true`, compiling cleanly to `dist/`
- **Execution & DX:** `tsx` for running TypeScript entrypoints and scripts in local dev; `tsc` for production builds
- **Code Quality:** ESLint v9 flat config (`@typescript-eslint` `strictTypeChecked` + `consistent-type-imports`) + Prettier (`endOfLine: "lf"`)
- **Testing:** Vitest (`vitest run`, coverage via `@vitest/coverage-v8`) using real local `node:http` mock servers for integration and fault-injection tests

### Available npm Scripts (`package.json`)
- `npm run dev` — Run `src/index.ts` in watch mode via `tsx`
- `npm run backends` — Start sample backend servers (`scripts/start-backends.ts` on ports `3001`–`3003`)
- `npm run start` — Run compiled `dist/index.js`
- `npm run build` — Compile `src/` to `dist/` via `tsc -p tsconfig.json`
- `npm run typecheck` — Type-check both `src/` and `tests/` via `tsc -p tsconfig.test.json --noEmit`
- `npm test` — Run all Vitest suites (`vitest run`)
- `npm run test:watch` — Run Vitest in watch mode
- `npm run test:coverage` — Run Vitest with V8 coverage
- `npm run lint` / `npm run lint:fix` — Run ESLint across the repository
- `npm run format` / `npm run format:check` — Format or check formatting with Prettier

### Cross-Platform Guidelines (Windows 11 ↔ Linux / Docker)
1. **Path Handling:** Always use `node:path` (`path.resolve`, `path.join`)—never hardcode `/` or `\` in file paths.
2. **Line Endings:** Prettier enforces `endOfLine: "lf"` (paired with `.gitattributes`) so files never break due to Windows CRLF endings.
3. **Graceful Shutdown Signals:** Listen for both `SIGINT` and `SIGTERM` cleanly (`ShutdownHandler`) and `.unref()` background timers so processes and tests never hang.
4. **Loopback Binding:** Bind test and internal servers (`metrics`) explicitly to `127.0.0.1` by default instead of relying on ambiguous `localhost` IPv4/IPv6 resolution.

---

## 2. Complete 14-Milestone Roadmap

### Milestone 1 — Basic HTTP Server & Project Bootstrap (`Completed`)
- **Build:** Project scaffolding (`package.json`, `tsconfig.json`, ESLint/Prettier, `.gitignore`, `.env.example`), `src/logging/logger.ts` (`pino`), `src/config/` base server config (`zod` + `yaml`), `src/server/proxy-server.ts`, `src/server/request-handler.ts`, `src/server/shutdown-handler.ts`, and `src/index.ts`.
- **Acceptance Criteria:**
  - [x] `npm run build` compiles with zero TypeScript errors.
  - [x] Server listens on configured port, parses method/URL/headers/body safely, handles malformed requests (`400`), shuts down cleanly on `SIGINT`/`SIGTERM`.
  - [x] Unit & integration tests pass in Vitest.

### Milestone 2 — Backend Server Registry & Sample Upstreams (`Completed`)
- **Build:** `src/types/backend.types.ts`, `src/backend/backend.ts`, `src/backend/backend-status.ts`, `src/backend/backend-registry.ts`, `src/config/config-schema.ts` & `config-loader.ts`, plus `backend-servers/server-1..3.ts` and `scripts/start-backends.ts`.
- **Acceptance Criteria:**
  - [x] `config/nexuslb.yaml` parses and validates strictly via Zod (invalid URLs/weights fail fast on startup).
  - [x] Registry stores backend ID, host, port, URL, weight, health status, active request count, total requests, failures, response time stats, and last check timestamp.
  - [x] Sample backends start locally and respond with distinct server IDs.

### Milestone 3 — Core Streaming Reverse Proxy Engine (`Completed`)
- **Build:** `src/proxy/proxy-engine.ts`, `src/proxy/request-forwarder.ts`, `src/proxy/response-handler.ts`, `src/proxy/header-manager.ts`, `src/proxy/error-handler.ts`, `src/utils/request-id.ts`, `src/utils/errors.ts`.
- **Acceptance Criteria:**
  - [x] Streams request and response bodies end-to-end without full-payload buffering (verified with multi-MB streaming test).
  - [x] Preserves status codes, paths, query strings, methods; supports prefix path rewriting; strips hop-by-hop headers.
  - [x] Handles backend offline (`502`) and client mid-stream disconnect without unhandled exceptions or socket leaks.

### Milestone 4 — Load Balancing Algorithms (`Completed`)
- **Build:** `src/load-balancer/backend-selector.ts`, `round-robin.ts`, `weighted-round-robin.ts`, `least-connections.ts`, `consistent-hashing.ts`, `load-balancer.ts`.
- **Acceptance Criteria:**
  - [x] Round Robin rotates evenly across eligible backends.
  - [x] Smooth Weighted Round Robin distributes traffic proportionally to weights without clumping.
  - [x] Least Connections selects the backend with fewest `activeRequests`.
  - [x] Consistent Hashing deterministically routes identical keys (`ip`/`header`/`cookie`) to the same backend and minimizes key remapping when a backend is added/removed.

### Milestone 5 — Active Backend Health Checks (`Completed`)
- **Build:** `src/backend/backend-health.ts`, `src/health/health-checker.ts`, `src/health/health-monitor.ts`.
- **Acceptance Criteria:**
  - [x] Periodic `undici` probes check `healthCheck.path` at `intervalMs` with `timeoutMs`.
  - [x] Consecutive failures >= `unhealthyThreshold` mark a backend `UNHEALTHY` and remove it from routing.
  - [x] Consecutive successes >= `healthyThreshold` restore it automatically.
  - [x] Single-flight guard prevents overlapping probe pileups if checks run slow, and removal race guard prevents errors on concurrent backend removal.

### Milestone 6 — Per-Backend Circuit Breaker (`Completed`)
- **Build:** `src/utils/clock.ts`, `src/resilience/circuit-breaker.ts`, integration with `LoadBalancer`, `ProxyEngine`, and `createProxyRequestHandler`.
- **Acceptance Criteria:**
  - [x] Trips `OPEN` immediately after `failureThreshold` failures.
  - [x] Rejects/skips `OPEN` backends in `O(1)` without sending traffic.
  - [x] Transitions to `HALF_OPEN` after `recoveryTimeoutMs`, allows up to `halfOpenMaxProbes` with epoch isolation, and transitions to `CLOSED` on success or back to `OPEN` on failure.
  - [x] Logs structured state transitions and releases `HALF_OPEN` slots safely on client abort.

### Milestone 7 — Token-Bucket Rate Limiting (`Completed`)
- **Build:** `src/resilience/rate-limiter.ts`.
- **Acceptance Criteria:**
  - [x] Enforces configurable per-IP and global RPS + burst capacity atomically.
  - [x] Returns `429 Too Many Requests` with `Retry-After` and `X-RateLimit-*` headers (`/__nexuslb/health` exempted).
  - [x] Resolves client IP via `trustedProxies` before rate limiting and bounds client map memory via LRU + `clientTtlMs`.

### Milestone 8 — Retry Policy & Failure Handling (`Completed`)
- **Build:** `src/resilience/retry-policy.ts`, status suppression & stream-safe guards in `src/proxy/request-forwarder.ts`, `src/proxy/response-handler.ts`, `src/proxy/proxy-engine.ts`, and `src/server/request-handler.ts`.
- **Acceptance Criteria:**
  - [x] Retries only eligible methods/errors/statuses up to `maxRetries` against distinct backends (`excludeIds`).
  - [x] Never retries after response headers are sent, after request body bytes begin forwarding, or on non-idempotent methods by default.
  - [x] Applies exponential backoff + jitter between attempts and cancels backoff immediately on client disconnect.

### Milestone 9 — Connection Management & Timeouts (`Completed`)
- **Build:** `src/resilience/timeout-manager.ts`, per-backend keep-alive `http.Agent`/`https.Agent` pooling in `src/backend/backend.ts` and `src/backend/backend-registry.ts`, startup rollback & ordered pool cleanup in `src/index.ts`.
- **Acceptance Criteria:**
  - [x] Keep-alive sockets are reused across sequential requests to the same backend (verified in integration tests).
  - [x] Connect timeout, response timeout, idle timeout, and max socket limits trigger predictably without leaked sockets or dangling timers.
  - [x] Shutdown stops accepting new requests, drains in-flight requests cleanly up to timeout, and destroys idle pools.

### Milestone 10 — Observability & Prometheus Metrics (`Completed`)
- **Build:** `src/metrics/metrics-collector.ts`, `src/metrics/metrics-server.ts`, error classification in `src/proxy/error-handler.ts`, Grafana dashboard JSON (`docker/grafana/`), Prometheus scrape config (`docker/prometheus/prometheus.yml`).
- **Acceptance Criteria:**
  - [x] `GET /metrics` on internal metrics port (`127.0.0.1:9091`) returns valid Prometheus text format for all 10 `nexuslb_*` counters, gauges, and histograms using an isolated registry.
  - [x] Metrics accurately reflect requests, latency buckets, backend health, active requests, socket pools, circuit breaker states/transitions, rate-limit rejections, retries, and proxy error types, with stale gauge cleanup on backend removal.

### Milestone 11 — Admin API & Dynamic Configuration (`Completed`)
- **Build:** `src/admin/admin-server.ts`, `src/admin/admin-routes.ts`, `admin` config schema & `NEXUSLB_ADMIN_HOST`/`NEXUSLB_ADMIN_PORT` overrides, wired into `src/index.ts` shutdown lifecycle.
- **Acceptance Criteria:**
  - [x] Internal admin server enforces timing-safe bearer auth (`401` when missing/invalid, fail-closed `503 ADMIN_AUTH_UNCONFIGURED` when token unconfigured).
  - [x] Supports `GET` (`health`, `backends`, `stats`, `algorithms`, `circuit-breakers`), `POST /admin/backends`, `PATCH /admin/backends/:id`, `PATCH /admin/config`, and `DELETE /admin/backends/:id` (with graceful drain and shutdown abort).
  - [x] Integration and concurrency tests verify zero dropped in-flight requests when adding/draining backends.

### Milestone 12 — Security & Hardening (`Completed`)
- **Build:** Streaming chunked body-size limiter (`413`) in `src/proxy/request-forwarder.ts` (`byteCounter` `Transform` + `client_rejected` isolation in `src/proxy/proxy-engine.ts` / `src/server/request-handler.ts`), backend host allowlisting (`src/security/host-allowlist.ts`, `security.allowedBackendHosts`), TLS termination (`server.tls` via `node:https` in `src/server/proxy-server.ts`), expanded Pino redaction (`src/logging/logger.ts`), `tests/helpers/tls-cert.ts`, and audited `SECURITY.md`.
- **Acceptance Criteria:**
  - [x] Oversized chunked/fixed proxy bodies return `413` during streaming forwarding without tripping backend circuit breakers.
  - [x] Static and dynamic backend registrations enforce `security.allowedBackendHosts` (rejecting `*` wildcards and normalizing IPv6/IPv4-mapped hosts).
  - [x] TLS termination works end-to-end with test certificates (`TLSv1.2`/`TLSv1.3`, `tlsClientError` handling, `X-Forwarded-Proto: https`).

### Milestone 13 — Docker & Deployment Stack (`Completed`)
- **Build:** Multi-stage `docker/Dockerfile`, `.dockerignore`, `tsconfig.backends.json`, `config/nexuslb.docker.yaml`, `docker-compose.yml` (NexusLB + 3 backend services + Prometheus + Grafana), `LICENSE`, and updated `README.md`.
- **Acceptance Criteria:**
  - [x] `docker compose config` validates service definitions, healthchecks, volumes, and bridge network cleanly.
  - [x] `npm run build` and `npm run build:backends` compile both NexusLB and sample backend containers for the multi-stage runtime image; `config/nexuslb.docker.yaml` passes strict Zod validation.
  - [ ] Live `docker compose up --build` runtime test *(Docker Desktop Linux engine pipe is inactive in this Windows workspace; validated compose schema and container config instead).*

### Milestone 14 — Performance Benchmarking & Analysis (`Completed`)
- **Build:** `scripts/benchmark.ts` (`npm run benchmark`), `tests/performance/benchmark-smoke.test.ts`, and verbatim measured results + analysis in [BENCHMARKS.md](./BENCHMARKS.md).
- **Acceptance Criteria:**
  - [x] Repeatable `autocannon` benchmark script covers direct vs proxy, 1 vs 3 backends, all 4 algorithms, failing backend failover, concurrency levels, and rate limiter/health check toggles.
  - [x] Real measured metrics are recorded verbatim in `BENCHMARKS.md` with bottleneck analysis.

---

## 3. Technical Risks & Implemented Mitigations

| Risk | Why It Matters | Mitigation Implemented |
| :--- | :--- | :--- |
| **Stream Error / Premature Close Crashes** | Unhandled `'error'` events on Node streams crash the entire Node process. | Explicit error and close cleanup handlers on `req`, `proxyReq`, `proxyRes`, and `res` with once-only settlement guards. |
| **Memory Leaks Under Load** | Unbounded IP maps in rate limiter, dangling timers, or unclosed sockets leak RSS steadily. | Bounded client map (`maxTrackedClients` LRU + `clientTtlMs` sweeper); `.unref()` timers; idempotent `TimeoutManager.cleanup()`; `destroyAllPools()` on shutdown. |
| **Retry + Stream Consumption Deadlock** | Piped request streams cannot be replayed after failing mid-body. | `RetryPolicy` restricts retries to idempotent methods with `res.headersSent === false` and `bodyBytesForwarded === 0`. |
| **Flapping Health vs Circuit States** | Conflicting updates between background health checks and live traffic could oscillate. | Health status (`HEALTHY`/`UNHEALTHY`) and circuit state (`CLOSED`/`OPEN`/`HALF_OPEN`) are tracked separately; routing requires `ACTIVE && HEALTHY && !OPEN`. |
| **Timer/Clock Flakiness in Tests** | Real wall-clock timeouts make unit tests slow or flaky in CI. | Injectable `Clock` (`src/utils/clock.ts`) across `CircuitBreaker`, `TokenBucketRateLimiter`, and `TimeoutManager`. |
| **Stale Prometheus Gauge Cardinality** | Removing backends dynamically would leave stale gauge series behind. | `MetricsCollector.syncState()` resets all 4 snapshot gauges before setting current backend/circuit labels on every scrape. |
