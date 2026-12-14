# NexusLB — Custom HTTP Load Balancer & Reverse Proxy

> **Project Status:** Active Incremental Development — **Milestone 4 Complete** (Round Robin, Smooth WRR, Least Connections, Consistent Hashing)  
> **Target Runtime:** Node.js LTS (verified locally on v24.13.0) + TypeScript (strict mode)

**NexusLB** is an HTTP/1.1 Layer-7 (L7) reverse proxy and load balancer built from scratch on top of Node.js core networking primitives (`node:http`, `node:https`, and Node.js Streams). It is designed as a serious systems-engineering portfolio project to explore and implement HTTP proxying, load balancing algorithms, active health checking, circuit breaking, token-bucket rate limiting, retry policies, connection management, observability, and fault tolerance without relying on pre-built proxy libraries.

---

## Why NexusLB?

In production infrastructure, tools like **NGINX**, **HAProxy**, and **Envoy** sit at the edge of distributed systems to route requests, isolate failing upstreams, and absorb traffic spikes. Building a stripped-down, transparent version from first principles illuminates how those systems actually work under the hood:

- How Node.js multiplexes thousands of concurrent I/O sockets on an event loop.
- How HTTP requests and responses stream byte-for-byte with backpressure instead of buffering entire payloads in RAM.
- How active health checks and passive circuit breakers work together to prevent cascading failures.
- Why subtle distributed systems issues (retry storms, `X-Forwarded-For` spoofing, keep-alive socket exhaustion, and non-idempotent retries) occur and how to engineer around them.

> **Honest Scope Statement:** NexusLB is a credible, well-tested, production-inspired engineering project—not a replacement for battle-tested C/C++/Rust proxies like NGINX, HAProxy, or Envoy. Known tradeoffs and single-node limitations are documented openly in [SECURITY.md](./SECURITY.md) and [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Core Capabilities (Planned Roadmap)

| Capability | Description | Target Milestone |
| :--- | :--- | :--- |
| **HTTP Server & Lifecycle** | Custom `node:http` listener, structured Pino logging, safe malformed-request handling, graceful shutdown | Milestone 1 (Done) |
| **Backend Registry** | Dynamic backend inventory tracking ID, URL, weight, health, active requests, failures, latency stats | Milestone 2 (Done) |
| **Streaming Reverse Proxy** | Zero-unnecessary-buffering request/response streaming, hop-by-hop header cleanup, `X-Forwarded-*`, request IDs, path rewriting | Milestone 3 (Done) |
| **Load Balancing** | Round Robin, Weighted Round Robin, Least Connections (explicitly modeled on active HTTP requests), Consistent Hashing (virtual nodes) | Milestone 4 (Done) |
| **Active Health Checks** | Periodic background HTTP probes via `undici` with configurable intervals, timeouts, and healthy/unhealthy thresholds | Milestone 5 |
| **Circuit Breaker** | Per-backend `CLOSED` / `OPEN` / `HALF_OPEN` state machine protecting upstreams from cascading overload | Milestone 6 |
| **Rate Limiting** | In-memory Token Bucket rate limiter (per client IP & global) with `429 Too Many Requests` and bounded memory eviction | Milestone 7 |
| **Retry Policy** | Idempotency-aware retries, exponential backoff + jitter, pre-response-sent guard, status/network error filtering | Milestone 8 |
| **Connection & Timeout Control** | Dedicated keep-alive `http.Agent` pooling, connect/request/response/idle timeouts, client abort cleanup | Milestone 9 |
| **Observability** | `prom-client` Prometheus metrics (`GET /metrics`), latency histograms, Prometheus + Grafana integration | Milestone 10 |
| **Admin Control Plane** | Authenticated internal Admin API for live backend management, draining, and runtime inspection | Milestone 11 |
| **Security & Hardening** | Trusted proxy IP validation, payload size limits, secret log redaction, open-proxy prevention, TLS termination | Milestone 12 |
| **Containerization** | Multi-service Docker Compose stack (NexusLB + 3 backend services + Prometheus + Grafana) | Milestone 13 |
| **Benchmarking** | Repeatable Autocannon performance suite comparing algorithms, concurrency, and failure scenarios | Milestone 14 |

---

## Planned Repository Structure

```text
nexuslb/
├── src/
│   ├── server/           # HTTP/HTTPS listener, request lifecycle orchestration, graceful shutdown
│   ├── proxy/            # Core proxy engine, streaming forwarder, header manager, error mapping
│   ├── load-balancer/    # Strategy selector, Round Robin, Weighted RR, Least Connections, Consistent Hash
│   ├── backend/          # Backend model, registry, health/circuit state, runtime counters
│   ├── health/           # Periodic active health prober and scheduler
│   ├── resilience/       # Circuit breaker, token-bucket rate limiter, retry policy, timeout manager
│   ├── config/           # YAML loader, Zod schema validation, default configuration
│   ├── metrics/          # Prometheus collectors and dedicated metrics HTTP server
│   ├── logging/          # Pino structured logger with redaction
│   ├── admin/            # Internal authenticated Admin API server and route handlers
│   ├── utils/            # Typed errors, request ID generator, helper utilities
│   ├── types/            # Shared TypeScript interfaces and domain types
│   └── index.ts          # Application entrypoint and dependency wiring
├── tests/
│   ├── unit/             # Pure logic tests (algorithms, circuit breaker, token bucket, config schema)
│   ├── integration/      # End-to-end proxy tests against local mock HTTP servers
│   ├── resilience/       # Fault injection (slow backends, mid-stream resets, timeouts, storms)
│   └── performance/      # Autocannon and latency benchmark suites
├── backend-servers/      # Sample backend servers (server-1, server-2, server-3) for demos & testing
├── config/               # Sample YAML configuration (nexuslb.yaml)
├── scripts/              # Local runners for demo backends and benchmarks
├── docker/               # Multi-stage Dockerfile and monitoring configs (Prometheus/Grafana)
├── docker-compose.yml    # Full local demo stack
├── README.md             # Project overview & quickstart
├── ARCHITECTURE.md       # System design, request lifecycle, and engineering tradeoffs
├── DEVELOPMENT.md        # 14-milestone roadmap, concepts, setup, and engineering standards
├── API.md                # YAML config contract, Admin API, Proxy behavior, and Prometheus metrics
├── BENCHMARKS.md         # Benchmark methodology and measured performance results
└── SECURITY.md           # Threat model, implemented controls, and honest limitations
```

---

## Tech Stack

- **Core Runtime:** Node.js LTS (v24.13.0 verified locally), TypeScript (strict mode, ESM `NodeNext`)
- **Networking:** Built-in `node:http`, `node:https`, `node:stream`, `node:events`, plus `undici` for active health probes
- **Configuration & Logging:** `yaml`, `zod`, `pino`
- **Testing & Quality:** Vitest, Supertest (where appropriate for Admin API tests), ESLint, Prettier
- **Observability & Benchmarking:** `prom-client`, Prometheus, Grafana, Autocannon
- **Deployment:** Docker, Docker Compose

---

## Documentation Map

Start here to understand the complete design before Milestone 1 implementation begins:

1. **[ARCHITECTURE.md](./ARCHITECTURE.md)** — Module responsibilities, separated data/control planes, request lifecycle diagrams, and systems tradeoffs.
2. **[DEVELOPMENT.md](./DEVELOPMENT.md)** — Complete 14-milestone incremental roadmap, acceptance criteria, learning objectives, and initial project setup.
3. **[API.md](./API.md)** — Proxy forwarding rules, `nexuslb.yaml` configuration schema, Admin API endpoints, and Prometheus metrics specification.
4. **[SECURITY.md](./SECURITY.md)** — Security model, hardening measures, trust boundaries, and known limitations.
5. **[BENCHMARKS.md](./BENCHMARKS.md)** — Repeatable Autocannon test plan and results tables (to be populated during Milestone 14).

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Run sample upstream backends (backend-1..3 on ports 3001-3003)
npm run backends

# 3. Run NexusLB in development mode (loads config/nexuslb.yaml)
npm run dev

# 4. Build TypeScript & run unit + integration tests
npm run build
npm test

# 5. Run full Docker demo stack (Planned: Milestone 13)
docker compose up --build
```
