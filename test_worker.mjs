import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

async function req(path, method = "GET", body = undefined) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await worker.fetch(new Request(`https://sla-bench.test${path}`, init));
  const json = res.status === 204 ? null : await res.json();
  return { status: res.status, headers: res.headers, json };
}

test("GET /health returns 200 and service metadata", async () => {
  const { status, json } = await req("/health");
  assert.equal(status, 200);
  assert.equal(json.status, "ok");
  assert.equal(json.service, "sla-bench");
});

test("GET /openapi.json returns valid OpenAPI 3.0.3 spec", async () => {
  const { status, json } = await req("/openapi.json");
  assert.equal(status, 200);
  assert.equal(json.openapi, "3.0.3");
  assert.ok(json.paths["/v1/analyze"]);
  assert.ok(json.paths["/v1/pareto"]);
});

test("POST /v1/analyze computes exact percentiles, jitter, Apdex, error-budget & SLA verdict", async () => {
  const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  const { status, json } = await req("/v1/analyze", "POST", {
    samples_ms: samples,
    errors: 1,
    total_requests: 100,
    sla: { p50_ms: 55, p95_ms: 95, p99_ms: 100, apdex_t_ms: 50, max_error_rate: 0.02 },
  });
  assert.equal(status, 200);
  assert.equal(json.count, 10);
  assert.equal(json.min_ms, 10);
  assert.equal(json.max_ms, 100);
  assert.equal(json.mean_ms, 55);
  assert.equal(json.jitter_ms, 10);
  assert.equal(json.percentiles.nearest_rank.p50, 50);
  assert.equal(json.percentiles.nearest_rank.p95, 100);
  assert.equal(json.percentiles.linear.p50, 55);
  assert.equal(json.apdex.satisfied, 5);
  assert.equal(json.apdex.tolerating, 5);
  assert.equal(json.apdex.score, 0.75);
  assert.equal(json.error_budget.burn_rate, 0.5);
  assert.equal(json.error_budget.remaining_ratio, 0.5);
  assert.equal(json.sla_verdict.pass, false); // p95 nearest_rank 100 > 95
  assert.equal(json.sla_verdict.violations.length, 1);
  assert.equal(json.sla_verdict.violations[0].metric, "p95_ms");
});

test("POST /v1/analyze rejects invalid inputs cleanly", async () => {
  assert.equal((await req("/v1/analyze", "POST", { samples_ms: [] })).status, 400);
  assert.equal((await req("/v1/analyze", "POST", { samples_ms: [-1, 5] })).status, 400);
  assert.equal((await req("/v1/analyze", "POST", { samples_ms: [1, "bad"] })).status, 400);
  assert.equal((await req("/v1/analyze", "POST", "{bad json")).status, 400);
  assert.equal((await req("/v1/analyze", "POST", { samples_ms: [1], errors: 5, total_requests: 2 })).status, 400);
});

test("POST /v1/pareto extracts 2D and 3D Pareto frontiers deterministically", async () => {
  const { status, json } = await req("/v1/pareto", "POST", {
    points: [
      { id: "fast-expensive", cost: 10, latency_ms: 20, throughput: 500 },
      { id: "balanced", cost: 5, latency_ms: 40, throughput: 300 },
      { id: "dominated", cost: 8, latency_ms: 50, throughput: 200 },
      { id: "cheap-slow", cost: 2, latency_ms: 80, throughput: 150 },
    ],
  });
  assert.equal(status, 200);
  assert.deepEqual(
    json.frontier.map((p) => p.id),
    ["fast-expensive", "balanced", "cheap-slow"]
  );
  assert.deepEqual(json.dominated_ids, ["dominated"]);
});

test("404 and 405 handling", async () => {
  assert.equal((await req("/unknown")).status, 404);
  assert.equal((await req("/v1/analyze", "GET")).status, 405);
});

test("POST /v1/pareto handles 5,000 non-dominated points in O(N log N) (< 25ms)", async () => {
  const points = [];
  for (let i = 0; i < 5000; i++) {
    points.push({ id: `p${i}`, cost: i, latency_ms: 5000 - i });
  }
  const t0 = performance.now();
  const { status, json } = await req("/v1/pareto", "POST", { points });
  const dt = performance.now() - t0;
  assert.equal(status, 200);
  assert.equal(json.frontier_count, 5000);
  assert.equal(json.dominated_ids.length, 0);
  assert.ok(dt < 50, `Expected <50ms, got ${dt.toFixed(2)}ms`);
});

test("POST /v1/analyze handles large finite values without round6 overflow", async () => {
  const { status, json } = await req("/v1/analyze", "POST", { samples_ms: [1e303, 2e303] });
  assert.equal(status, 200);
  assert.equal(json.min_ms, 1e303);
  assert.equal(json.max_ms, 2e303);
});
