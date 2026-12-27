# sla-bench

Deterministic Cloudflare Worker API for tail-latency percentiles (`p50`/`p90`/`p95`/`p99`/`p99.9`), jitter, Apdex, error-budget burn-rate, SLA pass/fail verdicts, and 2D/3D Pareto-optimal frontiers.

## Endpoints
- `GET /health` — liveness & endpoint directory
- `GET /openapi.json` — OpenAPI 3.0.3 JSON specification
- `POST /v1/analyze` — latency percentiles (`nearest_rank` & `linear`), `jitter_ms`, `apdex`, `error_budget` burn rate, and `sla_verdict`
- `POST /v1/pareto` — Pareto-optimal frontier minimizing `cost` & `latency_ms` (and maximizing `throughput` when provided)

## Verify Locally (Node 22, zero deps)
```bash
node --test test_worker.mjs
```
