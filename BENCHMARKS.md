# NexusLB Performance Benchmarks

> **Document Status:** Benchmark Plan Ready — **No Benchmarks Executed Yet**  
> **Policy:** Benchmark numbers will NEVER be fabricated or estimated. All tables below will be populated exclusively with verbatim measured output from repeatable Autocannon executions in **Milestone 14**.

---

## 1. Benchmark Goals

Measure and understand the exact latency, throughput, CPU, and memory overhead introduced by NexusLB's Node.js reverse proxy pipeline compared to hitting a backend directly, across algorithms, concurrency levels, and failure modes.

---

## 2. Test Environment Specification (To Record During Milestone 14)

| Component | Value |
| :--- | :--- |
| **Host OS** | Windows 11 (and/or Linux Docker verification) |
| **CPU / Cores** | *Pending measurement* |
| **RAM** | *Pending measurement* |
| **Node.js Version** | `v24.13.0` (verified in workspace) |
| **Load Generator** | `autocannon` |
| **Warm-up Duration** | 5s (discarded before measurement) |
| **Measurement Window** | 30s per scenario |

---

## 3. Benchmark Matrix (Planned Scenarios)

1. **Baseline Direct vs. Proxy Overhead**
   - Direct request to `backend-1` vs. request routed through NexusLB (`1` backend).
2. **Single Backend vs. Multi-Backend Scaling**
   - `1` backend vs. `3` backends behind NexusLB.
3. **Algorithm Comparison**
   - `round-robin` vs. `weighted-round-robin` vs. `least-connections` vs. `consistent-hashing`.
4. **Concurrency & Rate Sweep**
   - Concurrency levels: `10`, `50`, `100`, `250` open connections.
5. **Resilience Overhead Toggles**
   - Rate limiter enabled vs. disabled.
   - Health checking enabled vs. disabled.
6. **Fault-Injection Under Load**
   - `3` healthy backends vs. `2` healthy + `1` failing/resetting backend (measuring failover latency & circuit breaker protection).

---

## 4. Results Log (Pending Milestone 14 Execution)

### 4.1 Throughput & Latency Summary

| Scenario | Concurrency | Req/sec (avg) | Latency Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Errors / Timeouts | Peak RSS (MB) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Direct Backend Baseline | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| NexusLB (1 Backend) | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| NexusLB (3 Backends, RR) | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| NexusLB (3 Backends, WRR) | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| NexusLB (3 Backends, Least Conn) | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| NexusLB (3 Backends, Consistent Hash) | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| Rate Limiter Enabled vs Disabled | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |
| Healthy vs 1 Failing Backend | — | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* | *Pending* |

---

## 5. Bottleneck Analysis Template (For Milestone 14)

Once real runs complete, this section will document:
- Measured proxy latency overhead (`proxy_p95 - direct_p95`) and why it occurs (socket copy, header rewriting, Pino serialization, Zod/metrics hooks).
- Event-loop utilization & GC pause observations (`perf_hooks.monitorEventLoopDelay`).
- Memory growth behavior over sustained runs (verifying zero socket/map leaks).
- Concrete optimization ideas identified from profiling.
