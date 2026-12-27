---
name: perf-profiler
description: Systems performance profiling playbook for Node.js/Python CLIs, Cloudflare Workers, and OpenAPI/JSON hot paths.
---

# Performance Profiling & Optimization Playbook (`@jude`)

1. **Always Benchmark Before & After:**
   - Warm up JIT (1–2 runs), then measure `N >= 20` runs with `performance.now()` (Node) or `time.perf_counter()` (Python).
   - Report `p50`, `p95`, and `min` in ms alongside exact input scale (e.g., 300-path OpenAPI spec, 5,000 Pareto points).
2. **Cloudflare Worker CPU & Memory Guards:**
   - Target `< 10ms` p50 CPU time to stay safely under free-tier Worker CPU limits.
   - Never call `await request.text()` or `await resp.arrayBuffer()` without a streaming `getReader()` byte cap (`MAX_BODY_BYTES`).
   - Replace $O(N^2)$ loops (e.g. Pareto dominance checks) with $O(N \log N)$ sort + sweep/skyline algorithms.
3. **JSON / Schema Hot Paths:**
   - Use per-root `WeakMap` caches for repeated `$ref` / JSON Pointer resolution (GC-safe, zero memory leaks across requests).
   - Avoid allocating `new Set()` or spreading objects on fast paths when there are no siblings or `allOf` merges.
4. **Verify Zero Behavior Change:**
   - Always run the full `node --test` / `python3 -m unittest` suite before opening a PR.
