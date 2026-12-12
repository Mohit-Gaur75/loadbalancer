# NexusLB Architecture Specification

> **Document Status:** Pre-Implementation Design Specification  
> **Scope:** Module boundaries, network planes, end-to-end request lifecycle, and distributed systems tradeoffs.

---

## 1. Architectural Philosophy

NexusLB separates responsibilities into **three distinct network planes** and **layered domain modules** so that proxy traffic spikes, health monitoring, and runtime administration do not interfere with one another:

1. **Data Plane (Public Proxy Server — e.g. `:8080`)**  
   Handles untrusted client HTTP/HTTPS traffic, rate limiting, routing, circuit checking, streaming forwarding, and retries.
2. **Control Plane (Internal Admin Server — e.g. `127.0.0.1:9090`)**  
   Bound to loopback/private interface by default and protected by bearer authentication. Manages backend registration, graceful draining, and runtime inspection.
3. **Observability Plane (Internal Metrics Server — e.g. `127.0.0.1:9091`)**  
   Exposes Prometheus metrics (`GET /metrics`) and process readiness probes separately from client proxy traffic so backend path collisions (e.g. a backend app exposing its own `/metrics`) cannot conflict with NexusLB telemetry.

---

## 2. Module Responsibilities (`src/`)

| Directory / Module | Core Responsibility | Why It Exists Separately |
| :--- | :--- | :--- |
| **`server/`** | Owns `http.Server`/`https.Server` instances, request context creation, server-level socket timeouts, and graceful shutdown orchestration. | Isolates Node.js server lifecycle & OS signal handling from HTTP proxying logic. |
| **`proxy/`** | Implements the reverse proxy engine: hop-by-hop header stripping, `X-Forwarded-*` injection, path rewriting, stream piping, backpressure handling, and proxy error mapping (`502`/`503`/`504`). | Keeps core Node.js HTTP stream mechanics clean, testable, and free of routing or config logic. |
| **`load-balancer/`** | Strategy interface + concrete algorithms (`RoundRobin`, `WeightedRoundRobin`, `LeastConnections`, `ConsistentHashing`) + backend selection coordinator. | Enables swapping/testing balancing algorithms independently via a shared `LoadBalancerStrategy` contract. |
| **`backend/`** | Stores backend metadata, mutable runtime counters (`activeRequests`, `totalRequests`, `failureCount`, EWMA/windowed latency), health state, and dedicated keep-alive `http.Agent`. | Centralizes per-upstream state and connection pool isolation so one slow backend cannot starve others. |
| **`health/`** | Runs periodic active probes (`undici`) against configured health paths and emits transition events (`HEALTHY` ↔ `UNHEALTHY`) after threshold counts. | Decouples background probing timers from the synchronous request path. |
| **`resilience/`** | Implements the Token-Bucket `RateLimiter`, per-backend `CircuitBreaker`, `RetryPolicy`, and `TimeoutManager`. | Isolates fault-tolerance state machines so each can be unit-tested deterministically with mocked clocks. |
| **`config/`** | Parses `nexuslb.yaml`, merges environment overrides and defaults, validates via `zod`, and produces immutable configuration snapshots. | Prevents malformed config from starting the proxy or corrupting live routing during reloads. |
| **`metrics/`** | Defines `prom-client` counters, gauges, and histograms, and serves `/metrics`. | Subscribes to request/health/circuit events without polluting core proxy modules with Prometheus formatting. |
| **`logging/`** | Configures `pino` structured JSON logging with automatic redaction of sensitive headers and secrets. | Enforces consistent correlation (`requestId`) and zero secret leakage across all modules. |
| **`admin/`** | Internal authenticated management API (`GET/POST/PATCH/DELETE` backends, stats, circuit states). | Prevents administrative control routes from sharing the untrusted public data-plane router. |
| **`utils/`** & **`types/`** | Typed domain errors (`ProxyError`, `RateLimitError`, `CircuitOpenError`), UUID/nanoid request IDs, and strict TypeScript contracts. | Prevents circular dependencies and standardizes error translation to HTTP status codes. |

---

## 3. High-Level System Topology

```mermaid
flowchart LR
    Client["Client (HTTP/HTTPS)"] -->|"Data Plane (:8080)"| Server["server/proxy-server.ts"]
    Server --> RateLimit["resilience/rate-limiter.ts"]
    RateLimit -->|"Allowed"| LB["load-balancer/load-balancer.ts"]
    RateLimit -->|"Exceeded (429)"| Client
    LB -->|"Select Healthy + Non-Open Backend"| CB["resilience/circuit-breaker.ts"]
    CB --> Proxy["proxy/proxy-engine.ts"]
    Proxy -->|"http.Agent Keep-Alive Stream"| B1["Backend 1"]
    Proxy -->|"http.Agent Keep-Alive Stream"| B2["Backend 2"]
    Proxy -->|"http.Agent Keep-Alive Stream"| B3["Backend 3"]

    Health["health/health-checker.ts"] -.->|"Periodic undici Probes"| B1
    Health -.->|"Periodic undici Probes"| B2
    Health -.->|"Periodic undici Probes"| B3
    Health -->|"Updates Health State"| Registry["backend/backend-registry.ts"]

    AdminUser["Operator / CI"] -->|"Control Plane (127.0.0.1:9090)"| Admin["admin/admin-server.ts"]
    Admin -->|"Drain / Register / Inspect"| Registry

    Prom["Prometheus Scraper"] -->|"Observability Plane (127.0.0.1:9091)"| Metrics["metrics/metrics-server.ts"]
```

---

## 4. End-to-End Request Lifecycle

When a client sends an HTTP request to NexusLB, the request moves through a deterministic pipeline managed via a per-request `RequestContext`:

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant S as ProxyServer & RequestHandler
    participant RL as RateLimiter
    participant LB as LoadBalancer & Registry
    participant CB as CircuitBreaker
    participant P as ProxyEngine & HeaderManager
    participant B as Selected Backend

    C->>S: TCP Connect + HTTP Request
    S->>S: Enforce header/body size limits & generate X-Request-Id
    S->>RL: checkLimit(trustedClientIp)
    alt Rate limit exceeded
        RL-->>S: Reject + Retry-After / X-RateLimit-* headers
        S-->>C: 429 Too Many Requests
    else Allowed
        S->>LB: selectBackend(requestContext, excludeIds)
        LB->>CB: Check backend eligibility (HEALTHY && !OPEN)
        alt No eligible backend available
            LB-->>S: ServiceUnavailableError
            S-->>C: 503 Service Unavailable
        else Backend selected
            LB->>LB: Increment activeRequests
            S->>P: forward(req, res, backend, timeoutMs)
            P->>P: Strip hop-by-hop headers, set X-Forwarded-*, rewrite path
            P->>B: http.request() via backend keep-alive http.Agent
            P-->>B: Pipe req body stream (with backpressure)
            alt Backend responds cleanly
                B-->>P: Status + Headers + Response Stream
                P->>P: Strip backend hop-by-hop headers
                P-->>C: Pipe res stream (with backpressure)
                P->>CB: recordSuccess()
                LB->>LB: Decrement activeRequests & update latency stats
            else Network error / 5xx before headers sent
                P->>CB: recordFailure()
                LB->>LB: Decrement activeRequests
                P->>P: Evaluate RetryPolicy (idempotent? attempts left? pre-body/buffer safe?)
                alt Retryable
                    P->>LB: Select next backend (excluding failed ID) after backoff
                else Not retryable or retries exhausted
                    P-->>C: Sanitized 502 / 504 JSON error
                end
            end
        end
    end
```

### Detailed Lifecycle Stages

1. **Connection Accept & Parsing (`node:http`)**  
   Node's `http.Server` (backed by `libuv` and `llhttp`) accepts the TCP socket, parses the HTTP start-line and headers asynchronously, and fires the `'request'` event with `(req: IncomingMessage, res: ServerResponse)` **before** the request body finishes arriving.
2. **Pre-Validation & Context Creation**  
   NexusLB generates an `X-Request-Id`, checks if the server is shutting down (`503` with `Connection: close` if draining), verifies the target is a relative origin-form URL (blocking open-proxy absolute URLs), and initializes high-resolution timing (`process.hrtime.bigint()`).
3. **Trusted IP Resolution & Rate Limiting**  
   Client IP is resolved using the configured `trustedProxies` rule—never blindly trusting spoofable `X-Forwarded-For` headers from untrusted peers. The `RateLimiter` checks global and per-IP token buckets.
4. **Backend Selection & Eligibility Gate**  
   The `LoadBalancer` filters `BackendRegistry` entries to backends that are:
   - Administrative status `ACTIVE` (not `DRAINING` or `DISABLED`)
   - Active health status `HEALTHY`
   - Circuit breaker `CLOSED`, or `HALF_OPEN` with an available probe slot
   - Not in the current request's `attemptedBackendIds` set (during retries)
   Then the configured strategy (`round-robin`, `weighted-round-robin`, `least-connections`, or `consistent-hashing`) picks one backend.
5. **Header Transformation**  
   `HeaderManager` removes standard RFC 9110 hop-by-hop headers (`Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`) plus any custom header names listed inside the `Connection` header itself. It updates `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`, `X-Request-Id`, and applies any configured path rewrite.
6. **Streaming & Backpressure Management**  
   `req.pipe(proxyReq)` streams incoming request body chunks directly to the upstream socket, and `proxyRes.pipe(res)` streams response chunks back to the client. If the client reads slowly, Node's stream `highWaterMark` signals pause reading from the backend socket automatically (backpressure), keeping memory bounded per connection.
7. **Disconnects, Timeouts, and Cleanup**  
   - If the client closes prematurely (`req.on('close')` before response completion), NexusLB aborts `proxyReq.destroy()` immediately so the backend stops doing wasted work.
   - If the upstream exceeds `connectTimeoutMs` or `responseTimeoutMs`, `proxyReq` is aborted, `activeRequests` is decremented via a `finally`/cleanup guard (guaranteed once-only execution), and retry/error handling runs.

---

## 5. Key Systems Engineering Decisions & Tradeoffs

### A. Streaming vs. Buffering & The Retry Constraint
- **Decision:** Stream request and response bodies by default without full-payload buffering.
- **Implication for Retries:** A Node.js `IncomingMessage` is a single-use `Readable` stream. Once body bytes are piped to Backend A and consumed off the socket, NexusLB cannot "rewind" the stream to replay it to Backend B if Backend A fails mid-response.
- **Design Rule:** Retries are permitted **only** when:
  1. `res.headersSent === false` (no bytes sent to client yet), **AND**
  2. The request method is idempotent (`GET`, `HEAD`, `OPTIONS`, `PUT`, `DELETE` by policy config — defaulting to safe bodyless/idempotent methods), **AND**
  3. Either the request has no body (`content-length: 0` / `GET` / `HEAD`) or the failure happened before body bytes began streaming (e.g. `ECONNREFUSED` on socket connect).

### B. Active HTTP Request Counting vs. TCP Connection Counting
- **Decision:** `LeastConnections` explicitly tracks **active in-flight HTTP requests** (`backend.activeRequests`) rather than raw TCP socket counts.
- **Why:** With HTTP/1.1 keep-alive pooling (`http.Agent`), an idle backend keeps warm TCP sockets open in `freeSockets` with zero ongoing work. Routing by raw TCP socket count would penalize backends with warm keep-alive pools. We expose both `activeRequests` and `agent` pool counts (`activeSockets`, `freeSockets`) separately so telemetry remains exact.

### C. Active Health Checks vs. Passive Circuit Breakers
- **Active Health Checker:** Runs out-of-band (`intervalMs`), catches downed servers before users hit them, and detects recovery while `0` user traffic is routed to a node.
- **Passive Circuit Breaker:** Runs in-band per request; trips `OPEN` immediately after `N` consecutive failures (seconds faster than waiting for the next periodic probe) and uses `HALF_OPEN` limited probes to prevent thundering herds during recovery.
- **Combined Effect:** Health checks detect macro node availability; circuit breakers provide millisecond-level blast-radius containment.

### D. In-Memory Rate Limiter Limitations
- **Decision:** Implement Token Bucket with bounded LRU/TTL client-IP eviction in process memory.
- **Tradeoff:** Fast (`O(1)` lookup, zero network hop), but state is **local to one Node.js process**. If you scale horizontally to 4 NexusLB instances behind an L4 load balancer, each instance enforces limits independently (effectively up to `4 × limit`). Production multi-instance deployments require a centralized atomic store (e.g., Redis Lua scripts).

### E. Dynamic Admin Changes & Safe Draining
- **Decision:** Removing or disabling a backend via the Admin API transitions it to `DRAINING` first rather than killing active sockets.
- **Why:** In-flight requests finish cleanly while new requests immediately stop routing to that backend. Similarly, config reloads validate the entire payload via `zod` into a fresh immutable snapshot before atomically swapping active policy settings.
