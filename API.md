# NexusLB API & Configuration Reference

> **Document Status:** Implemented through **Milestone 10** (Admin API and M11–M12 config fields are planned and **not yet implemented**)  
> **Scope:** Proxy data-plane behavior, YAML configuration schema, Prometheus metrics contract, and planned Admin REST API.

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
| `413 Payload Too Large` | `PAYLOAD_TOO_LARGE` | Declared `Content-Length` exceeds `server.maxBodyBytes` (streaming chunked enforcement on proxy path is planned for Milestone 12) |
| `429 Too Many Requests` | `RATE_LIMIT_EXCEEDED` | Per-IP or global token bucket exhausted (includes `Retry-After` and `X-RateLimit-*` headers) |
| `502 Bad Gateway` | `BAD_GATEWAY` | Upstream connection refused, socket reset, or invalid HTTP response from backend |
| `503 Service Unavailable` | `NO_HEALTHY_BACKENDS` / `SERVER_SHUTTING_DOWN` | No eligible backend (`UNHEALTHY`, `DISABLED`, `DRAINING`, or `OPEN` circuit), or server is draining during shutdown |
| `504 Gateway Timeout` | `GATEWAY_TIMEOUT` | Backend connect, response, or idle timeout exceeded |

---

## 2. YAML Configuration Contract (`config/nexuslb.yaml`)

All configuration is parsed by `yaml`, merged with optional environment overrides (`NEXUSLB_CONFIG_PATH`, `NEXUSLB_HOST`, `NEXUSLB_PORT`, `NEXUSLB_LOG_LEVEL`, `NEXUSLB_METRICS_HOST`, `NEXUSLB_METRICS_PORT`), and validated strictly at startup by `zod` (`.strict()` rejects unknown fields).

```yaml
server:
  host: 127.0.0.1
  port: 8080
  requestTimeoutMs: 30000
  headersTimeoutMs: 10000
  keepAliveTimeoutMs: 5000
  maxBodyBytes: 1048576          # 1 MiB default
  shutdownTimeoutMs: 10000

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
```

> **Planned Config Sections (Not Yet Implemented):** `admin` (Milestone 11), `server.tls` (Milestone 12), and `security.allowedBackendHosts` (Milestone 12) are not yet part of `nexusConfigSchema` and will be rejected if added to `config/nexuslb.yaml` before those milestones are implemented.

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

## 4. Admin Management API (`127.0.0.1:9090` — Planned: Milestone 11, Not Yet Implemented)

> **Status:** Not yet implemented. The endpoints below represent the planned Milestone 11 control-plane contract and are **not** available in the current Milestone 10 codebase.

- Authentication (planned): `Authorization: Bearer <token>` verified against `NEXUSLB_ADMIN_TOKEN` via SHA-256 + `crypto.timingSafeEqual`.
- Planned endpoints:
  - `GET /admin/health` — Liveness, readiness, and backend summary counts.
  - `GET /admin/backends` — Live backend inventory, circuit state, and pool stats.
  - `POST /admin/backends` — Dynamic backend registration (`201 Created`, `409 Conflict`, `403 Forbidden`).
  - `PATCH /admin/backends/:id` — Update `weight` or `adminState` (`ACTIVE` | `DISABLED`).
  - `DELETE /admin/backends/:id` — Graceful drain (`DRAINING`) and removal.
  - `GET /admin/stats` — Aggregate registry, rate-limiter, and process telemetry.
  - `GET /admin/algorithms` — Active and supported load-balancing algorithms.
  - `PATCH /admin/config` — Runtime algorithm updates.
  - `GET /admin/circuit-breakers` — Detailed per-backend circuit breaker snapshots.
