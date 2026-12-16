# NexusLB Performance Benchmarks

> **Document Status:** Measured Results Recorded (Milestone 14 Complete)  
> **Policy:** Every number below is verbatim output from running `npm run benchmark` ([scripts/benchmark.ts](./scripts/benchmark.ts)) with `autocannon`.

---

## 1. Test Environment & Methodology

| Component | Measured Value |
| :--- | :--- |
| **Host OS** | `win32 10.0.26300` (Windows 11) |
| **CPU** | `13th Gen Intel(R) Core(TM) i5-13420H` (`12` logical cores) |
| **RAM** | `15.6 GB` |
| **Node.js Version** | `v24.13.0` |
| **Load Generator** | `autocannon` (`scripts/benchmark.ts`) |
| **Warm-up / Measure** | `2s` warm-up (discarded) + `5s` measurement window per scenario |
| **Topology Note** | Single-process in-memory harness (`autocannon` client + NexusLB + sample HTTP backends share the same Node.js process/loopback) |

Reproduce locally:

```bash
npm run benchmark
```

---

## 2. Measured Throughput, Latency, CPU & Memory Results

*(Note: `autocannon` reports `p50`, `p97.5`, and `p99` latency percentiles directly; `p97.5` is shown verbatim without interpolation.)*

| Scenario | Concurrency | Req/sec (avg) | Total Req | Avg Latency (ms) | p50 (ms) | p97.5 (ms) | p99 (ms) | Error Rate | CPU User / Sys (ms) | RSS / Heap (MB) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Direct Backend Baseline | 50 | 3661.2 | 18300 | 13.25 | 12 | 28 | 40 | 0% | 3531 / 1766 | 121.1 / 26.7 |
| Proxy (1 Backend, RR) | 50 | 670.0 | 3350 | 74.43 | 61 | 226 | 251 | 0% | 3422 / 906 | 157.4 / 27.7 |
| Proxy (3 Backends, RR) | 50 | 820.0 | 4100 | 60.91 | 46 | 134 | 222 | 0% | 3344 / 1015 | 159.6 / 40.1 |
| Proxy (3 Backends, WRR 3:2:1) | 50 | 930.0 | 4650 | 53.36 | 49 | 103 | 152 | 0% | 3657 / 1110 | 176.2 / 63.2 |
| Proxy (3 Backends, Least Conn) | 50 | 880.0 | 4400 | 56.58 | 62 | 80 | 125 | 0% | 3766 / 954 | 215.2 / 38.1 |
| Proxy (3 Backends, Consistent Hash) | 50 | 696.0 | 3480 | 71.84 | 70 | 107 | 152 | 0% | 3610 / 1422 | 223.2 / 62.0 |
| Concurrency c=10 (3 Backends, RR) | 10 | 774.0 | 3870 | 12.40 | 12 | 19 | 22 | 0% | 3719 / 1110 | 226.4 / 55.8 |
| Concurrency c=100 (3 Backends, RR) | 100 | 812.8 | 4064 | 123.47 | 118 | 188 | 368 | 0% | 3891 / 1078 | 234.5 / 91.8 |
| Rate Limit Enabled (500 req/s cap) | 50 | 500.0 | 2500 | 34.79 | 31 | 123 | 169 | 0% | 2250 / 875 | 236.8 / 59.7 |
| Rate Limit Disabled (500 req/s cap) | 50 | 500.0 | 2500 | 38.09 | 29 | 167 | 210 | 0% | 2125 / 719 | 239.2 / 70.2 |
| Health Check Enabled (1s interval) | 50 | 864.8 | 4324 | 57.76 | 58 | 101 | 126 | 0% | 3891 / 1235 | 243.9 / 86.8 |
| 2 Healthy + 1 Failing Backend (RR) | 50 | 680.0 | 3400 | 72.60 | 71 | 98 | 197 | 0% | 3688 / 1203 | 246.6 / 86.0 |

---

## 3. Bottleneck & Engineering Analysis

1. **Direct Backend vs. Proxy Overhead (`3661.2` vs `670.0–930.0 req/s`):**
   - In the single-process harness, `autocannon`, NexusLB, and all sample backends share one Node.js event loop, magnifying CPU contention compared to separate-process or multi-host deployments.
   - Even in separate processes, every proxied request incurs two HTTP/1.1 socket hops (`client -> proxy -> backend`), header cloning & hop-by-hop filtering, `stream/promises` `pipeline()` + `byteCounter` `Transform` overhead, `TimeoutManager` timers, and `http.Agent` socket scheduling.
2. **Consistent Hashing Single-Key Concentration (`696.0 req/s` vs `820–930 req/s`):**
   - With `keySource: ip`, all 50 loopback connections share IP `127.0.0.1`, routing 100% of requests to a single backend while also running SHA-256 ring lookup per request—matching `1 Backend` throughput (`670 req/s`).
3. **Concurrency Saturation & Little's Law (`c=10` → `c=50` → `c=100`):**
   - Throughput saturates around `774–820 req/s` on this single-loop harness, while average latency scales linearly with concurrency (`12.40 ms` → `60.91 ms` → `123.47 ms`) and `p99` grows from `22 ms` to `368 ms` as requests queue behind event-loop saturation.
4. **Rate Limiter & Active Health Check Overhead:**
   - At `500 req/s`, enabling the in-memory Token Bucket (`34.79 ms avg`) vs disabling it (`38.09 ms avg`) adds negligible overhead. Similarly, 1-second background `undici` health probes (`864.8 req/s`) do not degrade throughput.
5. **Failover Under Load (`2 Healthy + 1 Failing Backend`):**
   - Across `3,400` requests with 1 offline backend (`ECONNREFUSED`), NexusLB maintained a **`0%` client error rate** (`0` errors, `0` timeouts, `0` non-2xx) because `RetryPolicy` failed over initial connection errors and `CircuitBreaker` tripped `OPEN` after `failureThreshold=5`, removing the failing backend from routing in $O(1)$.
