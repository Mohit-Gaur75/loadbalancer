# NexusLB — Custom HTTP Load Balancer & Reverse Proxy

> **Project Status:** **All 14 Milestones Implemented & Verified** (`npm test`: 37 test files, 177 tests passing; `npm run benchmark`: 12 Autocannon scenarios measured)  
> **Target Runtime:** Node.js LTS (`>=22.0.0`, verified locally on `v24.13.0`) + TypeScript (strict mode)

**NexusLB** is an HTTP/1.1 Layer-7 (L7) reverse proxy and load balancer built from scratch on top of Node.js core networking primitives (`node:http`, `node:https`, `node:stream`, `node:events`). It is designed as a systems-engineering project to implement HTTP proxying, load balancing algorithms, active health checking, circuit breaking, token-bucket rate limiting, retry policies, connection pooling, and Prometheus observability without relying on pre-built proxy or load-balancer libraries.

---

## Why NexusLB?

In production infrastructure, tools like **NGINX**, **HAProxy**, and **Envoy** sit at the edge of distributed systems to route requests, isolate failing upstreams, and absorb traffic spikes. Building a transparent version from first principles illuminates how those systems work under the hood:

- How Node.js multiplexes concurrent I/O sockets on an event loop.
- How HTTP requests and responses stream byte-for-byte with backpressure instead of buffering entire payloads in RAM.
- How active health checks and passive circuit breakers work together to prevent cascading failures.
- Why subtle distributed systems issues (retry storms, `X-Forwarded-For` spoofing, keep-alive socket exhaustion, and non-idempotent retries) occur and how to engineer around them.

> **Honest Scope Statement:** NexusLB is a credible, well-tested, production-inspired engineering project—it is **not** production-hardened and is **not** a replacement for battle-tested C/C++/Rust proxies like NGINX, HAProxy, or Envoy. While Milestones 1–12 implement the core proxy engine, resilience policies, Prometheus observability, authenticated Admin API, streaming `413` enforcement, backend host allowlisting, and optional TLS 1.2+ termination, NexusLB remains a single-node HTTP/1.1 proxy (no HTTP/2, HTTP/3, WebSockets, WAF, automatic ACME/hot-reload certificates, post-DNS rebinding checks, or multi-node shared state). Milestones 13–14 (Docker Compose deployment stack and Autocannon benchmarks) are planned and not yet implemented. Known tradeoffs and limitations are documented openly in [SECURITY.md](./SECURITY.md) and [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Capabilities & Milestone Status

| Capability | Description | Milestone | Status |
| :--- | :--- | :--- | :--- |
| **HTTP Server & Lifecycle** | Custom `node:http` listener, structured Pino logging, safe malformed-request handling, graceful shutdown | Milestone 1 | Implemented |
| **Backend Registry** | Backend inventory tracking ID, URL, weight, health, active requests, failures, latency stats | Milestone 2 | Implemented |
| **Streaming Reverse Proxy** | Streaming request/response forwarding, hop-by-hop header cleanup, `X-Forwarded-*`, request IDs, path rewriting | Milestone 3 | Implemented |
| **Load Balancing** | Round Robin, Smooth Weighted Round Robin, Least Connections (active HTTP requests), Consistent Hashing (virtual nodes) | Milestone 4 | Implemented |
| **Active Health Checks** | Periodic background HTTP probes via `undici` with `intervalMs`, `timeoutMs`, single-flight guard, and hysteresis thresholds | Milestone 5 | Implemented |
| **Circuit Breaker** | Per-backend `CLOSED` / `OPEN` / `HALF_OPEN` state machine with epoch isolation and `LoadBalancer` integration | Milestone 6 | Implemented |
| **Rate Limiting** | In-memory Token Bucket rate limiter (per client IP & global) with `429 Too Many Requests`, `Retry-After`/`X-RateLimit-*` headers, and bounded LRU/TTL eviction | Milestone 7 | Implemented |
| **Retry Policy** | Idempotency-aware retries, exponential backoff + jitter, pre-`headersSent` / stream-safe guards, retryable status suppression | Milestone 8 | Implemented |
| **Connection & Timeout Control** | Per-backend keep-alive `http.Agent`/`https.Agent` pool isolation, phase-aware `TimeoutManager` (connect/response/idle), pool teardown on shutdown | Milestone 9 | Implemented |
| **Observability & Metrics** | Isolated `prom-client` `MetricsCollector`, dedicated `MetricsServer` (`127.0.0.1:9091/metrics`), Prometheus & Grafana provisioning configs | Milestone 10 | Implemented |
| **Admin Control Plane** | Authenticated internal Admin API (`127.0.0.1:9090`, timing-safe `NEXUSLB_ADMIN_TOKEN` bearer auth) for live backend CRUD, graceful draining, runtime config, and inspection | Milestone 11 | Implemented |
| **Security Hardening & TLS** | Streaming chunked `413` guard on proxy path, `security.allowedBackendHosts` SSRF allowlist, `server.tls` termination via `node:https`, expanded Pino secret redaction | Milestone 12 | Implemented |
| **Docker & Deployment Stack** | Multi-stage `docker/Dockerfile` and `docker-compose.yml` (NexusLB + 3 backends + Prometheus + Grafana) | Milestone 13 | Implemented |
| **Performance Benchmarking** | `autocannon` suite (`scripts/benchmark.ts`, `tests/performance/`) and measured results in `BENCHMARKS.md` | Milestone 14 | Implemented |

---

## Repository Structure

```text
nexuslb/
├── src/
│   ├── server/           # HTTP listener, request validation/orchestration, graceful shutdown
│   ├── proxy/            # Core proxy engine, streaming forwarder, header manager, error mapping
│   ├── load-balancer/    # Strategy selector, Round Robin, Weighted RR, Least Connections, Consistent Hash
│   ├── backend/          # Backend model, per-backend Agent pool, registry, health & latency tracking
│   ├── health/           # Periodic active health prober (undici) and monitor scheduler
│   ├── resilience/       # Circuit breaker, token-bucket rate limiter, retry policy, timeout manager
│   ├── config/           # YAML loader, Zod schema validation, default configuration
│   ├── metrics/          # Isolated prom-client MetricsCollector and internal MetricsServer
│   ├── logging/          # Pino structured JSON logger with redaction
│   ├── utils/            # Injectable Clock, typed domain errors, request ID generator
│   ├── types/            # Shared TypeScript interfaces and domain types
│   ├── security/         # Backend host normalization and exact-match SSRF allowlist (host-allowlist.ts)
│   ├── admin/            # Internal AdminServer (127.0.0.1:9090), bearer auth, and /admin/* route handlers
│   └── index.ts          # Application entrypoint, startup rollback, and shutdown wiring
├── tests/
│   ├── helpers/          # Test utilities including ephemeral TLS cert generation (tls-cert.ts)
│   ├── unit/             # Pure logic unit tests (algorithms, circuit breaker, token bucket, admin auth, allowlist)
│   ├── integration/      # End-to-end proxy, admin API, TLS termination, rate-limit, health-monitor, metrics tests
│   ├── resilience/       # Fault-injection tests (circuit breaker, retry policy, connection pool/timeouts)
│   └── performance/      # (Planned: Milestone 14 — not yet implemented)
├── backend-servers/      # Sample backend servers (server-1, server-2, server-3) for local testing
├── config/               # Default YAML configuration (nexuslb.yaml)
├── scripts/              # Local runner for demo backends (scripts/start-backends.ts)
├── docker/
│   ├── prometheus/       # Prometheus scrape config (scrapes nexuslb:9091/metrics every 5s)
│   └── grafana/          # Grafana Prometheus datasource & NexusLB dashboard JSON
├── README.md             # Project overview & quickstart
├── ARCHITECTURE.md       # System design, request lifecycle, and engineering tradeoffs
├── DEVELOPMENT.md        # 14-milestone roadmap, acceptance criteria, and engineering standards
├── API.md                # YAML config contract, proxy behavior, Prometheus metrics, and Admin API
├── BENCHMARKS.md         # Benchmark methodology (results to be populated in Milestone 14)
└── SECURITY.md           # Threat model, implemented controls (M1–M12), and honest limitations
```

---

## Configuration Overview (`config/nexuslb.yaml`)

NexusLB loads `config/nexuslb.yaml` (override via `NEXUSLB_CONFIG_PATH`), merges supported environment overrides (`NEXUSLB_HOST`, `NEXUSLB_PORT`, `NEXUSLB_LOG_LEVEL`, `NEXUSLB_METRICS_HOST`, `NEXUSLB_METRICS_PORT`, `NEXUSLB_ADMIN_HOST`, `NEXUSLB_ADMIN_PORT`), and validates strictly via Zod (`NEXUSLB_ADMIN_TOKEN` provides the Admin API bearer token at runtime):

- `server`: `host`, `port`, `requestTimeoutMs`, `headersTimeoutMs`, `keepAliveTimeoutMs`, `maxBodyBytes`, `shutdownTimeoutMs`, `tls` (`enabled`, `certPath`, `keyPath`, `minVersion`)
- `logging`: `level`
- `loadBalancer`: `algorithm` (`round-robin` | `weighted-round-robin` | `least-connections` | `consistent-hashing`), `consistentHash` (`keySource`, `headerName`, `cookieName`, `virtualNodes`)
- `backends`: array of `{ id, url, weight }`
- `routing`: `preserveHost`, `pathRewrite.stripPrefix`
- `security`: `trustedProxies`, `allowedBackendHosts`
- `healthCheck`: `enabled`, `path`, `intervalMs`, `timeoutMs`, `unhealthyThreshold`, `healthyThreshold`
- `circuitBreaker`: `enabled`, `failureThreshold`, `recoveryTimeoutMs`, `halfOpenMaxProbes`, `failureStatusCodes`
- `rateLimit`: `enabled`, `requestsPerSecond`, `burstCapacity`, `globalRequestsPerSecond`, `globalBurstCapacity`, `maxTrackedClients`, `clientTtlMs`
- `retry`: `enabled`, `maxRetries`, `baseDelayMs`, `maxDelayMs`, `jitter`, `retryableMethods`, `retryableStatusCodes`
- `connectionPool`: `keepAlive`, `maxSocketsPerBackend`, `maxFreeSocketsPerBackend`, `idleSocketTimeoutMs`, `connectTimeoutMs`, `responseTimeoutMs`
- `metrics`: `enabled`, `host` (default `127.0.0.1`), `port` (default `9091`), `path` (default `/metrics`)
- `admin`: `enabled`, `host` (default `127.0.0.1`), `port` (default `9090`), `authTokenEnv` (default `NEXUSLB_ADMIN_TOKEN`), `drainTimeoutMs` (default `10000`)

---

## Tech Stack

- **Core Runtime:** Node.js LTS (`>=22.0.0`, verified locally on `v24.13.0`), TypeScript (strict mode, ESM `NodeNext`)
- **Networking:** Built-in `node:http`, `node:https`, `node:stream`, `node:events`, plus `undici` for active background health probes
- **Configuration & Logging:** `yaml`, `zod`, `pino`
- **Observability:** `prom-client` (plus Prometheus & Grafana configuration files)
- **Testing & Quality:** Vitest, `@vitest/coverage-v8`, ESLint (`strictTypeChecked`), Prettier (`endOfLine: "lf"`)

---

## Documentation Map

1. **[ARCHITECTURE.md](./ARCHITECTURE.md)** — Module responsibilities, network planes, implemented request & shutdown lifecycle, and systems tradeoffs.
2. **[DEVELOPMENT.md](./DEVELOPMENT.md)** — Complete 14-milestone roadmap (Milestones 1–12 checked off, Milestones 13–14 planned), engineering standards, and setup.
3. **[API.md](./API.md)** — Proxy forwarding rules, `nexuslb.yaml` configuration schema, Prometheus metrics specification, and Admin REST API contract.
4. **[SECURITY.md](./SECURITY.md)** — Threat model, security controls implemented through Milestone 12, and honest remaining limitations.
5. **[BENCHMARKS.md](./BENCHMARKS.md)** — Autocannon test plan (to be executed and populated in Milestone 14).

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Run sample upstream backends (backend-1..3 on ports 3001-3003)
npm run backends

# 3. Run NexusLB in development mode (loads config/nexuslb.yaml)
#    Proxy listens on 127.0.0.1:8080, admin API on 127.0.0.1:9090, metrics on 127.0.0.1:9091/metrics
#    Set NEXUSLB_ADMIN_TOKEN to authorize requests to the Admin API (fails closed with 503 if unset)
npm run dev

# 4. Run full build, typecheck, lint, format check, and test suite
npm run build
npm run build:backends
npm run typecheck
npm run lint
npm run format:check
npm test

# 5. Run repeatable Autocannon performance benchmarks
npm run benchmark
```

## Docker Deployment (Milestone 13)

Start NexusLB, three sample backends (`backend-1..3`), Prometheus, and Grafana with one command:

```bash
docker compose up --build
```

- **Proxy Data Plane:** `http://127.0.0.1:8080`
- **Admin Control Plane (loopback-mapped, requires `NEXUSLB_ADMIN_TOKEN`):** `http://127.0.0.1:9090`
- **Prometheus Metrics:** `http://127.0.0.1:9091/metrics`
- **Prometheus UI:** `http://127.0.0.1:9092`
- **Grafana UI (`admin` / `admin` by default):** `http://127.0.0.1:3000`

### Docker Troubleshooting
- Ensure Docker Desktop / Docker Engine daemon is running before executing `docker compose up --build`.
- Containerized NexusLB uses [config/nexuslb.docker.yaml](./config/nexuslb.docker.yaml) via `NEXUSLB_CONFIG_PATH=/app/config/nexuslb.docker.yaml` so listeners bind to `0.0.0.0` inside the bridge network and `security.allowedBackendHosts` permits `backend-1`, `backend-2`, and `backend-3`.
