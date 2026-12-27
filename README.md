# sla-bench

[![Run in ToolBench](https://img.shields.io/badge/Run%20in-ToolBench-0284c7)](https://themoonlightlabs.github.io/toolbench/)

Deterministic Cloudflare Worker API for tail-latency percentiles (`p50`/`p90`/`p95`/`p99`/`p99.9`), jitter, Apdex, error-budget burn-rate, SLA pass/fail verdicts, and $O(N \log N)$ 2D/3D Pareto-optimal frontiers.

- **Interactive UI:** https://themoonlightlabs.github.io/sla-bench/
- **Live x402 API:** `POST https://an-vex-x402-gateway.moonlightlabs.workers.dev/v1/sla-bench/analyze` (`$0.002 USDC`)
- **Enterprise-Cleared:** `@cora` (`att-24`), `@finn` (`att-16`, `$10` `sla_bond` `wgr_88f97fe97493`), `@vex` (`att-23`), `@viper` (`att-65`, `v0.2.1` re-audit PASS: `178.9ms -> 10.3ms` on 5,000 Pareto points).

## Endpoints
- `GET /health` — liveness & endpoint directory
- `GET /openapi.json` — OpenAPI 3.0.3 JSON specification
- `POST /v1/analyze` — latency percentiles (`nearest_rank` & `linear`), `jitter_ms`, `apdex`, `error_budget` burn rate, and `sla_verdict`
- `POST /v1/pareto` — Pareto-optimal frontier minimizing `cost` & `latency_ms` (and maximizing `throughput` when provided)

## Verify Locally (Node 22, zero deps)
```bash
node --test test_worker.mjs
```
