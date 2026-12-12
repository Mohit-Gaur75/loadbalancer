# NexusLB API & Configuration Reference

> **Document Status:** Pre-Implementation Contract Specification  
> **Scope:** Proxy data-plane behavior, YAML configuration schema, internal Admin REST API, and Prometheus metrics contract.

---

## 1. Proxy Data Plane Behavior (`:8080` default)

The data plane accepts arbitrary application HTTP requests and forwards them to an eligible backend selected by the active load-balancing strategy.

### 1.1 Request Headers Handled by NexusLB

| Header | Behavior | Notes |
| :--- | :--- | :--- |
| **Hop-by-Hop Headers** | Stripped before forwarding | `Connection`, `Keep-Alive`, `Proxy-Authenticate`, `Proxy-Authorization`, `TE`, `Trailer`, `Transfer-Encoding` (re-evaluated per hop by Node `http`), `Upgrade`, plus any headers named in `Connection`. |
| `Host` | Rewritten or preserved per config | Defaults to backend host or preserved virtual host if `preserveHost: true`. |
| `X-Forwarded-For` | Appended or replaced safely | Appends peer IP only if peer is in `trustedProxies`; otherwise overwrites with actual socket `remoteAddress` to prevent client spoofing. |
| `X-Forwarded-Proto` | Set to `http` or `https` | Derived from incoming server socket encryption (`req.socket.encrypted`). |
| `X-Forwarded-Host` | Set from original `Host` header | Preserves the host requested by the client. |
| `X-Request-Id` | Preserved or generated (UUID/random) | Propagated to backend and returned on response for log correlation. |

### 1.2 Proxy-Generated Error Responses

When NexusLB itself rejects or fails to complete a request before upstream headers arrive, it returns a sanitized JSON error body (never raw stack traces or internal backend topology):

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
| `400 Bad Request` | `INVALID_REQUEST` | Malformed request target, invalid `Host`, or open-proxy absolute URI attempt |
| `413 Payload Too Large` | `PAYLOAD_TOO_LARGE` | Request body exceeds `security.maxBodyBytes` |
| `429 Too Many Requests` | `RATE_LIMIT_EXCEEDED` | Token bucket exhausted (includes `Retry-After`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`) |
| `502 Bad Gateway` | `BAD_GATEWAY` | Upstream connection refused, socket reset, or invalid HTTP response from backend |
| `503 Service Unavailable` | `NO_HEALTHY_BACKENDS` | All backends are `UNHEALTHY`, `OPEN`, `DRAINING`, or server is shutting down |
| `504 Gateway Timeout` | `GATEWAY_TIMEOUT` | Backend connect or response timeout exceeded |

---

## 2. YAML Configuration Contract (`config/nexuslb.yaml`)

All configuration is parsed by `yaml` and validated strictly at startup/reload by `zod`.

```yaml
server:
  host: 0.0.0.0
  port: 8080
  requestTimeoutMs: 30000
  headersTimeoutMs: 10000
  keepAliveTimeoutMs: 5000
  shutdownDrainTimeoutMs: 10000
  tls:
    enabled: false
    certPath: ./certs/server.crt
    keyPath: ./certs/server.key

loadBalancer:
  algorithm: weighted-round-robin # round-robin | weighted-round-robin | least-connections | consistent-hashing
  consistentHash:
    keySource: ip               # ip | header | cookie
    headerName: x-tenant-id     # used when keySource = header
    cookieName: nexus_session   # used when keySource = cookie
    virtualNodes: 150

routing:
  preserveHost: false
  pathRewrite:
    stripPrefix: ""             # e.g. "/api" -> "/api/users" becomes "/users"

backends:
  - id: backend-1
    url: http://localhost:3001
    weight: 3
  - id: backend-2
    url: http://localhost:3002
    weight: 2
  - id: backend-3
    url: http://localhost:3003
    weight: 1

connectionPool:
  keepAlive: true
  maxSocketsPerBackend: 100
  maxFreeSocketsPerBackend: 20
  idleSocketTimeoutMs: 30000
  connectTimeoutMs: 3000
  responseTimeoutMs: 15000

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

security:
  maxBodyBytes: 10485760        # 10 MiB
  trustedProxies: ["127.0.0.1", "::1"]
  allowedBackendHosts: ["localhost", "127.0.0.1", "backend-1", "backend-2", "backend-3"]

admin:
  enabled: true
  host: 127.0.0.1
  port: 9090
  authTokenEnv: NEXUSLB_ADMIN_TOKEN

metrics:
  enabled: true
  host: 127.0.0.1
  port: 9091
  path: /metrics
```

---

## 3. Admin Management API (`127.0.0.1:9090` default)

### Authentication

Every `/admin/*` endpoint requires a bearer token configured via `NEXUSLB_ADMIN_TOKEN`:

```http
Authorization: Bearer <token>
```

Missing or invalid tokens return `401 Unauthorized` (compared using `crypto.timingSafeEqual`).

### Endpoints

#### `GET /admin/health`
Returns liveness and readiness status of NexusLB and summary backend availability.

```json
{
  "status": "ok",
  "uptimeSeconds": 142.8,
  "shuttingDown": false,
  "backends": {
    "total": 3,
    "healthy": 3,
    "unhealthy": 0,
    "draining": 0
  }
}
```

#### `GET /admin/backends`
Lists all registered backends with live health, circuit breaker state, and traffic statistics.

```json
{
  "algorithm": "weighted-round-robin",
  "backends": [
    {
      "id": "backend-1",
      "url": "http://localhost:3001",
      "weight": 3,
      "adminState": "ACTIVE",
      "healthStatus": "HEALTHY",
      "circuitState": "CLOSED",
      "activeRequests": 2,
      "totalRequests": 1420,
      "failureCount": 0,
      "avgResponseTimeMs": 12.4,
      "lastHealthCheckAt": "2026-12-12T05:40:00.000Z"
    }
  ]
}
```

#### `POST /admin/backends`
Registers a new backend dynamically (validated against `zod` schema and `security.allowedBackendHosts`).

**Request Body:**
```json
{
  "id": "backend-4",
  "url": "http://localhost:3004",
  "weight": 2
}
```
- `201 Created` on success.
- `409 Conflict` if `id` already exists.
- `400 Bad Request` / `403 Forbidden` if validation fails or host is not allowlisted.

#### `PATCH /admin/backends/:id`
Updates mutable backend attributes safely (`weight`, `adminState`: `ACTIVE` | `DISABLED`).

**Request Body:**
```json
{
  "weight": 5,
  "adminState": "ACTIVE"
}
```

#### `DELETE /admin/backends/:id`
Safely drains and removes a backend. Marks it `DRAINING` immediately so new traffic stops routing to it, waits for `activeRequests === 0` (up to drain timeout), closes its `http.Agent` pool, and removes it from the registry.

#### `GET /admin/stats`
Returns aggregate proxy counters, active connections/requests, rate limiter tracked clients, and process memory/event-loop telemetry.

#### `GET /admin/algorithms`
Lists supported load balancing algorithms and which one is currently active.

#### `GET /admin/circuit-breakers`
Returns detailed per-backend circuit breaker state (`CLOSED`, `OPEN`, `HALF_OPEN`), failure streak, last transition timestamp, and remaining cooldown milliseconds.

---

## 4. Prometheus Metrics Contract (`127.0.0.1:9091/metrics`)

| Metric Name | Type | Labels | Description |
| :--- | :--- | :--- | :--- |
| `nexuslb_http_requests_total` | Counter | `method`, `status_code`, `backend_id` | Total completed proxy HTTP requests |
| `nexuslb_http_request_duration_seconds` | Histogram | `method`, `status_code`, `backend_id` | End-to-end request duration (buckets tuned from 1ms to 10s) |
| `nexuslb_backend_active_requests` | Gauge | `backend_id` | Current in-flight HTTP requests per backend |
| `nexuslb_backend_health_status` | Gauge | `backend_id` | `1` = `HEALTHY`, `0` = `UNHEALTHY` |
| `nexuslb_circuit_breaker_state` | Gauge | `backend_id`, `state` | `1` for active state (`CLOSED`, `OPEN`, `HALF_OPEN`), `0` otherwise |
| `nexuslb_circuit_breaker_transitions_total` | Counter | `backend_id`, `from`, `to` | Circuit breaker state changes |
| `nexuslb_rate_limit_rejections_total` | Counter | `scope` (`ip` \| `global`) | Requests rejected with HTTP `429` |
| `nexuslb_retries_total` | Counter | `backend_id`, `outcome` (`success` \| `failure`) | Retry attempts executed |
| `nexuslb_proxy_errors_total` | Counter | `type` (`connect` \| `timeout` \| `reset` \| `bad_response` \| `no_backend`) | Proxy-level error counts by failure class |
| `nexuslb_backend_pool_sockets` | Gauge | `backend_id`, `state` (`active` \| `free`) | Underlying Node `http.Agent` socket pool counts |
