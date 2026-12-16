# NexusLB API & Configuration Reference

> **Document Status:** Implemented through **Milestone 12** (Milestones 13–14 Planned / Not Yet Implemented)  
> **Scope:** Proxy data-plane behavior, YAML configuration schema, Prometheus metrics contract, and Admin REST API.

---

## 1. Proxy Data Plane Behavior (`127.0.0.1:8080` default)

The data plane accepts HTTP/1.1 requests and forwards them to an eligible backend selected by the active load-balancing strategy.

### 1.1 Internal Liveness Endpoint

- `GET /__nexuslb/health` (on the proxy listener): returns `200 OK` JSON `{ status: 'ok', service: 'nexuslb', uptimeSeconds, requestId }`. Exempted from token-bucket rate limiting so orchestrator probes are never throttled.

### 1.2 Request Headers Handled by NexusLB

| Header | Behavior | Notes |
| :--- | :--- | :--- |
| **Hop-by-Hop Headers** | Stripped before forwarding | `Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding` (re-evaluated per hop by Node `http`), `Upgrade`, plus any headers named inside `Connection`. |
| `Host` | Rewritten or preserved per config | Defaults to backend `host:port` or preserved client `Host` if `routing.preserveHost: true`. |
| `X-Forwarded-For` | Appended or replaced safely | Appends peer IP only if peer `remoteAddress` is in `security.trustedProxies`; otherwise overwrites with actual socket `remoteAddress` to prevent client spoofing. |
| `X-Forwarded-Proto` | Set to `http` or `https` | Derived from incoming server socket encryption (`req.socket.encrypted`). |
| `X-Forwarded-Host` | Set from original `Host` header | Preserves the host requested by the client. |
| `X-Request-Id` | Preserved or generated | Propagated to backend and returned on response (`X-Request-Id`) for log correlation. |
| `X-RateLimit-*` | Added when `rateLimit.enabled` | `X-RateLimit-Limit` (aligned with `burstCapacity` on allowed/per-IP rejections, or `globalBurstCapacity` on global rejections so `Remaining <= Limit` always holds), `X-RateLimit-Remaining`, `X-RateLimit-Reset` (epoch seconds). |

### 1.3 Proxy-Generated Error Responses

When NexusLB itself rejects or fails to complete a request before upstream headers arrive, it returns a sanitized JSON error body (never raw stack traces or internal backend host/port details):

```json
{
  "error": {
    "code": "BAD_GATEWAY",
    "message": "Upstream server failed to respond",
    "requestId": "req_9f3c2a1b4e"
  }
}
```

| HTTP Status | Error Code | Condition |
| :--- | :--- | :--- |
| `400 Bad Request` | `INVALID_REQUEST` | Missing method, missing/invalid HTTP/1.1 `Host`, malformed target, or open-proxy absolute URI attempt |
| `413 Payload Too Large` | `PAYLOAD_TOO_LARGE` | Declared `Content-Length` or streamed/chunked request body exceeds `server.maxBodyBytes` |
| `429 Too Many Requests` | `RATE_LIMIT_EXCEEDED` | Per-IP or global token bucket exhausted (includes `Retry-After` and `X-RateLimit-*` headers) |
| `502 Bad Gateway` | `BAD_GATEWAY` | Upstream connection refused, socket reset, or invalid HTTP response from backend |
| `503 Service Unavailable` | `NO_HEALTHY_BACKENDS` / `SERVER_SHUTTING_DOWN` | No eligible backend (`UNHEALTHY`, `DISABLED`, `DRAINING`, or `OPEN` circuit), or server is draining during shutdown |
| `504 Gateway Timeout` | `GATEWAY_TIMEOUT` | Backend connect, response, or idle timeout exceeded |

---

## 2. YAML Configuration Contract (`config/nexuslb.yaml`)

All configuration is parsed by `yaml`, merged with optional environment overrides (`NEXUSLB_CONFIG_PATH`, `NEXUSLB_HOST`, `NEXUSLB_PORT`, `NEXUSLB_LOG_LEVEL`, `NEXUSLB_METRICS_HOST`, `NEXUSLB_METRICS_PORT`, `NEXUSLB_ADMIN_HOST`, `NEXUSLB_ADMIN_PORT`), and validated strictly at startup by `zod` (`.strict()` rejects unknown fields). The Admin API bearer token is read at request time from the env var named by `admin.authTokenEnv` (default `NEXUSLB_ADMIN_TOKEN`).

```yaml
server:
  host: 127.0.0.1
  port: 8080
  requestTimeoutMs: 30000
  headersTimeoutMs: 10000
  keepAliveTimeoutMs: 5000
  maxBodyBytes: 1048576          # 1 MiB default
  shutdownTimeoutMs: 10000
  tls:
    enabled: false
    certPath: ./certs/server.crt
    keyPath: ./certs/server.key
    minVersion: TLSv1.2          # TLSv1.2 | TLSv1.3

logging:
  level: info                    # fatal | error | warn | info | debug | trace | silent

loadBalancer:
  algorithm: weighted-round-robin # round-robin | weighted-round-robin | least-connections | consistent-hashing
  consistentHash:
    keySource: ip                # ip | header | cookie
    headerName: x-tenant-id      # used when keySource = header
    cookieName: nexus_session    # used when keySource = cookie
    virtualNodes: 150

backends:
  - id: backend-1
    url: http://127.0.0.1:3001
    weight: 3
  - id: backend-2
    url: http://127.0.0.1:3002
    weight: 2
  - id: backend-3
    url: http://127.0.0.1:3003
    weight: 1

routing:
  preserveHost: false
  pathRewrite:
    stripPrefix: ""              # e.g. "/api" -> "/api/users" becomes "/users"

security:
  trustedProxies: ["127.0.0.1", "::1"]
  allowedBackendHosts: ["localhost", "127.0.0.1", "::1"]

healthCheck:
  enabled: true
  path: /health
  intervalMs: 5000
  timeoutMs: 2000
  unhealthyThreshold: 3
  healthyThreshold: 2

circuitBreaker:
  enabled: true
  failureThreshold: 5
  recoveryTimeoutMs: 15000
  halfOpenMaxProbes: 2
  failureStatusCodes: [502, 503, 504]

rateLimit:
  enabled: true
  requestsPerSecond: 100
  burstCapacity: 200
  globalRequestsPerSecond: 1000
  globalBurstCapacity: 2000
  maxTrackedClients: 10000
  clientTtlMs: 300000

retry:
  enabled: true
  maxRetries: 2
  baseDelayMs: 50
  maxDelayMs: 500
  jitter: true
  retryableMethods: [GET, HEAD, OPTIONS]
  retryableStatusCodes: [502, 503, 504]

connectionPool:
  keepAlive: true
  maxSocketsPerBackend: 100
  maxFreeSocketsPerBackend: 20
  idleSocketTimeoutMs: 30000
  connectTimeoutMs: 3000
  responseTimeoutMs: 15000

metrics:
  enabled: true
  host: 127.0.0.1
  port: 9091
  path: /metrics

admin:
  enabled: true
  host: 127.0.0.1
  port: 9090
  authTokenEnv: NEXUSLB_ADMIN_TOKEN
  drainTimeoutMs: 10000
```

> **Validation Rules:** `server.headersTimeoutMs` must be strictly greater than `server.keepAliveTimeoutMs`; `security.allowedBackendHosts` forbids `'*'` wildcards and validates every static `backends[]` URL host at startup; `server.tls.certPath` and `server.tls.keyPath` must be readable when `server.tls.enabled` is `true`.

---

## 3. Prometheus Metrics Contract (`127.0.0.1:9091/metrics` — Implemented)

The dedicated `MetricsServer` (`src/metrics/metrics-server.ts`) serves:
- `GET <config.metrics.path>` (default `/metrics`): `200 OK` Prometheus text exposition (`Content-Type: collector.getContentType()`).
- `GET /health`: `200 OK` JSON `{ "status": "ok", "service": "nexuslb-metrics" }`.
- Non-`GET` requests: `405 Method Not Allowed` (`Allow: GET`).
- Unknown routes: `404 Not Found`.

| Metric Name | Type | Labels | Description |
| :--- | :--- | :--- | :--- |
| `nexuslb_http_requests_total` | Counter | `method`, `status_code`, `backend_id` | Total completed client HTTP requests (`backend_id="none"` for pre-selection rejections like `400`, `413`, `429`, `503 no_backend`) |
| `nexuslb_http_request_duration_seconds` | Histogram | `method`, `status_code`, `backend_id` | End-to-end client request duration in seconds; buckets: `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]` |
| `nexuslb_backend_active_requests` | Gauge | `backend_id` | Current in-flight HTTP requests per backend (reset & synced on scrape) |
| `nexuslb_backend_health_status` | Gauge | `backend_id` | `1` = `HEALTHY`, `0` = `UNHEALTHY` (reset & synced on scrape) |
| `nexuslb_circuit_breaker_state` | Gauge | `backend_id`, `state` | `1` for active state (`CLOSED`, `OPEN`, `HALF_OPEN`), `0` otherwise (reset & synced on scrape) |
| `nexuslb_circuit_breaker_transitions_total` | Counter | `backend_id`, `from`, `to` | Circuit breaker state transitions |
| `nexuslb_rate_limit_rejections_total` | Counter | `scope` (`ip` \| `global`) | Requests rejected with HTTP `429` |
| `nexuslb_retries_total` | Counter | `backend_id`, `outcome` (`success` \| `failure`) | Retry attempts executed (`attempt >= 1`), labeled with the target retry backend |
| `nexuslb_proxy_errors_total` | Counter | `type` (`connect` \| `timeout` \| `reset` \| `bad_response` \| `no_backend`) | Proxy-level errors classified by upstream failure category |
| `nexuslb_backend_pool_sockets` | Gauge | `backend_id`, `state` (`active` \| `free`) | Underlying Node `http.Agent`/`https.Agent` socket pool counts (reset & synced on scrape) |

---

## 4. Admin Management API (`127.0.0.1:9090` — Implemented)

The dedicated `AdminServer` (`src/admin/admin-server.ts`, `src/admin/admin-routes.ts`) exposes an internal HTTP control plane bound to `127.0.0.1:9090` by default. All responses set `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`, and `X-Request-Id`. JSON request bodies are strictly validated with Zod and capped at `65536` bytes (`413 PAYLOAD_TOO_LARGE`).

### 4.1 Authentication (Fail-Closed Bearer Auth)

- Every `/admin/*` request requires `Authorization: Bearer <token>`.
- The expected token is read from `process.env[config.admin.authTokenEnv]` (default `NEXUSLB_ADMIN_TOKEN`) and compared via SHA-256 digests + `crypto.timingSafeEqual`.
- **Missing/Empty Token Env Var:** Fails closed with `503 Service Unavailable` (`ADMIN_AUTH_UNCONFIGURED`).
- **Missing/Malformed/Invalid Header:** Returns `401 Unauthorized` (`UNAUTHORIZED`) with `WWW-Authenticate: Bearer`.

### 4.2 Endpoints

| Method & Path | Request Body / Query | Responses | Description |
| :--- | :--- | :--- | :--- |
| `GET /admin/health` | — | `200 OK` | Returns `{ status: "ok", uptimeSeconds, shuttingDown, backends: { total, healthy, unhealthy, draining, disabled, eligible } }`. |
| `GET /admin/backends` | — | `200 OK` | Returns `{ algorithm, backends }` where each entry includes backend snapshot fields, `circuitState`, and `poolStats`. |
| `POST /admin/backends` | `{ "id": string, "url": string, "weight"?: int >= 1 }` | `201 Created`, `400 INVALID_REQUEST`, `403 FORBIDDEN`, `409 CONFLICT` | Validates endpoint URL and enforces `security.allowedBackendHosts` (`403 FORBIDDEN` if disallowed), then registers the backend live. |
| `PATCH /admin/backends/:id` | `{ "weight"?: int >= 1, "adminState"?: "ACTIVE" \| "DISABLED" }` (at least one required) | `200 OK`, `400 INVALID_REQUEST`, `404 NOT_FOUND` | Updates backend weight and/or administrative availability without dropping active requests. |
| `DELETE /admin/backends/:id` | Optional query `?drainTimeoutMs=<0..300000>` | `200 OK`, `400 INVALID_REQUEST`, `404 NOT_FOUND`, `409 CONFLICT` | Marks backend `DRAINING`, waits up to `drainTimeoutMs` for `activeRequests === 0` (aborted immediately on server shutdown), destroys its agent pool, removes it from the registry, and returns `{ deleted: true, drained, remainingActiveRequests, backend }`. Returns `409` if already `DRAINING`. |
| `GET /admin/stats` | — | `200 OK` | Returns `{ uptimeSeconds, registry, rateLimiter, process: { pid, nodeVersion, memoryUsage } }`. |
| `GET /admin/algorithms` | — | `200 OK` | Returns `{ active, supported }` for load-balancing strategies. |
| `PATCH /admin/config` | `{ "algorithm"?: ..., "loadBalancer"?: { "algorithm": ... } }` | `200 OK`, `400 INVALID_REQUEST` | Switches the active `LoadBalancer` algorithm at runtime and returns `{ updated: true, loadBalancer: { algorithm } }`. |
| `GET /admin/circuit-breakers` | — | `200 OK` | Returns `{ enabled, circuitBreakers }` with per-backend state snapshots. |

Unsupported HTTP methods on known `/admin/*` paths return `405 Method Not Allowed` (`METHOD_NOT_ALLOWED`) with an `Allow` header; unknown paths return `404 Not Found` (`NOT_FOUND`).
