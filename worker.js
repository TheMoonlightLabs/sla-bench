const VERSION = "0.2.1";
const MAX_SAMPLES = 50000;
const MAX_PARETO_POINTS = 5000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: BASE_HEADERS });
}

function round6(x) {
  if (!Number.isFinite(x)) return x;
  if (Math.abs(x) > 1e15) return x;
  return Math.round(x * 1e6) / 1e6;
}

function percentileNearestRank(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  return round6(sorted[idx]);
}

function percentileLinear(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return round6(sorted[0]);
  const pos = (p / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return round6(sorted[lo]);
  const frac = pos - lo;
  return round6(sorted[lo] + frac * (sorted[hi] - sorted[lo]));
}

async function parseJsonBody(request) {
  const cl = request.headers.get("content-length");
  if (cl !== null && Number(cl) > MAX_BODY_BYTES) {
    return { error: "Payload too large (max 2 MiB)", status: 413 };
  }
  let text;
  try {
    if (request.body && typeof request.body.getReader === "function") {
      const reader = request.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          try { await reader.cancel(); } catch {}
          return { error: "Payload too large (max 2 MiB)", status: 413 };
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      text = new TextDecoder().decode(merged);
    } else {
      text = await request.text();
      if (text.length > MAX_BODY_BYTES) {
        return { error: "Payload too large (max 2 MiB)", status: 413 };
      }
    }
  } catch {
    return { error: "Failed to read request body", status: 400 };
  }
  if (!text.trim()) {
    return { error: "Empty JSON body", status: 400 };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Request body must be a JSON object", status: 400 };
    }
    return { data: parsed };
  } catch {
    return { error: "Malformed JSON body", status: 400 };
  }
}

function handleAnalyze(body) {
  const { samples_ms, sla, errors, total_requests } = body;

  if (!Array.isArray(samples_ms)) {
    return jsonResponse({ error: "samples_ms must be a non-empty array of non-negative finite numbers" }, 400);
  }
  if (samples_ms.length === 0) {
    return jsonResponse({ error: "samples_ms cannot be empty" }, 400);
  }
  if (samples_ms.length > MAX_SAMPLES) {
    return jsonResponse({ error: `samples_ms exceeds maximum of ${MAX_SAMPLES}` }, 413);
  }

  let sum = 0;
  let jitterSum = 0;
  const clean = new Float64Array(samples_ms.length);
  for (let i = 0; i < samples_ms.length; i++) {
    const v = samples_ms[i];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      return jsonResponse({ error: `Invalid sample at index ${i}: must be a non-negative finite number` }, 400);
    }
    clean[i] = v;
    sum += v;
    if (i > 0) jitterSum += Math.abs(v - clean[i - 1]);
  }

  const n = clean.length;
  const mean = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = clean[i] - mean;
    varSum += d * d;
  }
  const stddev = Math.sqrt(varSum / n);
  const jitter = n > 1 ? jitterSum / (n - 1) : 0;

  const sorted = Float64Array.from(clean).sort();
  const percentiles = {
    nearest_rank: {
      p50: percentileNearestRank(sorted, 50),
      p90: percentileNearestRank(sorted, 90),
      p95: percentileNearestRank(sorted, 95),
      p99: percentileNearestRank(sorted, 99),
      p999: percentileNearestRank(sorted, 99.9),
    },
    linear: {
      p50: percentileLinear(sorted, 50),
      p90: percentileLinear(sorted, 90),
      p95: percentileLinear(sorted, 95),
      p99: percentileLinear(sorted, 99),
      p999: percentileLinear(sorted, 99.9),
    },
  };

  // Validate errors / total_requests
  let errCount = 0;
  let totalReqs = n;
  if (errors !== undefined) {
    if (typeof errors !== "number" || !Number.isInteger(errors) || errors < 0) {
      return jsonResponse({ error: "errors must be a non-negative integer" }, 400);
    }
    errCount = errors;
  }
  if (total_requests !== undefined) {
    if (typeof total_requests !== "number" || !Number.isInteger(total_requests) || total_requests <= 0) {
      return jsonResponse({ error: "total_requests must be a positive integer" }, 400);
    }
    totalReqs = total_requests;
  }
  if (errCount > totalReqs) {
    return jsonResponse({ error: "errors cannot exceed total_requests" }, 400);
  }
  const errorRate = round6(errCount / totalReqs);

  // Optional SLA evaluation, Apdex, error-budget burn rate
  let apdex = null;
  let errorBudget = null;
  const violations = [];

  if (sla !== undefined) {
    if (sla === null || typeof sla !== "object" || Array.isArray(sla)) {
      return jsonResponse({ error: "sla must be an object" }, 400);
    }
    const checks = [
      ["p50_ms", "p50"],
      ["p90_ms", "p90"],
      ["p95_ms", "p95"],
      ["p99_ms", "p99"],
      ["p999_ms", "p999"],
    ];
    for (const [slaKey, pctKey] of checks) {
      if (sla[slaKey] !== undefined) {
        const target = sla[slaKey];
        if (typeof target !== "number" || !Number.isFinite(target) || target < 0) {
          return jsonResponse({ error: `sla.${slaKey} must be a non-negative finite number` }, 400);
        }
        const actual = percentiles.nearest_rank[pctKey];
        if (actual > target) {
          violations.push({ metric: slaKey, target, actual });
        }
      }
    }

    if (sla.apdex_t_ms !== undefined) {
      const T = sla.apdex_t_ms;
      if (typeof T !== "number" || !Number.isFinite(T) || T <= 0) {
        return jsonResponse({ error: "sla.apdex_t_ms must be a positive finite number" }, 400);
      }
      let satisfied = 0;
      let tolerating = 0;
      let frustrated = 0;
      for (let i = 0; i < n; i++) {
        if (clean[i] <= T) satisfied++;
        else if (clean[i] <= 4 * T) tolerating++;
        else frustrated++;
      }
      apdex = {
        t_ms: T,
        score: round6((satisfied + 0.5 * tolerating) / n),
        satisfied,
        tolerating,
        frustrated,
      };
    }

    if (sla.max_error_rate !== undefined) {
      const maxErr = sla.max_error_rate;
      if (typeof maxErr !== "number" || !Number.isFinite(maxErr) || maxErr < 0 || maxErr > 1) {
        return jsonResponse({ error: "sla.max_error_rate must be a finite number in [0, 1]" }, 400);
      }
      const burnRate = maxErr === 0 ? (errorRate > 0 ? Infinity : 0) : round6(errorRate / maxErr);
      errorBudget = {
        max_error_rate: maxErr,
        actual_error_rate: errorRate,
        burn_rate: Number.isFinite(burnRate) ? burnRate : null,
        exhausted: errorRate > maxErr,
        remaining_ratio: maxErr === 0 ? (errorRate === 0 ? 1 : 0) : round6(Math.max(0, 1 - errorRate / maxErr)),
      };
      if (errorRate > maxErr) {
        violations.push({ metric: "max_error_rate", target: maxErr, actual: errorRate });
      }
    }
  }

  return jsonResponse({
    count: n,
    min_ms: round6(sorted[0]),
    max_ms: round6(sorted[n - 1]),
    mean_ms: round6(mean),
    stddev_ms: round6(stddev),
    jitter_ms: round6(jitter),
    percentiles,
    errors: errCount,
    total_requests: totalReqs,
    error_rate: errorRate,
    apdex,
    error_budget: errorBudget,
    sla_verdict: {
      pass: violations.length === 0,
      violations,
    },
  });
}

function handlePareto(body) {
  const { points } = body;
  if (!Array.isArray(points) || points.length === 0) {
    return jsonResponse({ error: "points must be a non-empty array" }, 400);
  }
  if (points.length > MAX_PARETO_POINTS) {
    return jsonResponse({ error: `points exceeds maximum of ${MAX_PARETO_POINTS}` }, 413);
  }

  let hasThroughput = false;
  let allThroughput = true;
  const validated = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p === null || typeof p !== "object" || Array.isArray(p)) {
      return jsonResponse({ error: `Point at index ${i} must be an object` }, 400);
    }
    if (typeof p.id !== "string" || !p.id.trim()) {
      return jsonResponse({ error: `Point at index ${i} requires non-empty string id` }, 400);
    }
    if (typeof p.cost !== "number" || !Number.isFinite(p.cost) || p.cost < 0) {
      return jsonResponse({ error: `Point '${p.id}' cost must be a non-negative finite number` }, 400);
    }
    if (typeof p.latency_ms !== "number" || !Number.isFinite(p.latency_ms) || p.latency_ms < 0) {
      return jsonResponse({ error: `Point '${p.id}' latency_ms must be a non-negative finite number` }, 400);
    }
    if (p.throughput !== undefined) {
      if (typeof p.throughput !== "number" || !Number.isFinite(p.throughput) || p.throughput < 0) {
        return jsonResponse({ error: `Point '${p.id}' throughput must be a non-negative finite number` }, 400);
      }
      hasThroughput = true;
    } else {
      allThroughput = false;
    }
    validated.push({
      id: p.id,
      cost: p.cost,
      latency_ms: p.latency_ms,
      throughput: p.throughput,
    });
  }

  if (hasThroughput && !allThroughput) {
    return jsonResponse({ error: "If throughput is provided, every point must include throughput" }, 400);
  }

  // O(N log N) Pareto frontier (eliminates O(N^2) CPU DoS on 5,000 non-dominated points)
  const sorted = validated.slice().sort((a, b) => {
    if (a.cost !== b.cost) return a.cost - b.cost;
    if (a.latency_ms !== b.latency_ms) return a.latency_ms - b.latency_ms;
    if (hasThroughput && a.throughput !== b.throughput) return b.throughput - a.throughput;
    return a.id.localeCompare(b.id);
  });

  const frontier = [];
  const dominatedIds = [];

  if (!hasThroughput) {
    let minLat = Infinity;
    let lastCost = -1;
    let lastLat = -1;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      if (p.latency_ms < minLat) {
        frontier.push({ id: p.id, cost: p.cost, latency_ms: p.latency_ms });
        minLat = p.latency_ms;
        lastCost = p.cost;
        lastLat = p.latency_ms;
      } else if (p.cost === lastCost && p.latency_ms === lastLat) {
        frontier.push({ id: p.id, cost: p.cost, latency_ms: p.latency_ms });
      } else {
        dominatedIds.push(p.id);
      }
    }
  } else {
    // 3D skyline: for processed points (cost <= p.cost), maintain strictly increasing latency_ms & throughput
    const skyline = []; // [{ latency_ms, throughput, cost }]
    let prevExact = null;
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      if (
        prevExact !== null &&
        p.cost === prevExact.cost &&
        p.latency_ms === prevExact.latency_ms &&
        p.throughput === prevExact.throughput
      ) {
        frontier.push({ id: p.id, cost: p.cost, latency_ms: p.latency_ms, throughput: p.throughput });
        continue;
      }
      // Binary search for rightmost skyline entry with latency_ms <= p.latency_ms
      let lo = 0;
      let hi = skyline.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (skyline[mid].latency_ms <= p.latency_ms) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (idx !== -1 && skyline[idx].throughput >= p.throughput) {
        dominatedIds.push(p.id);
        continue;
      }
      frontier.push({ id: p.id, cost: p.cost, latency_ms: p.latency_ms, throughput: p.throughput });
      prevExact = p;
      // Insert into skyline & prune dominated tail entries (latency_ms >= p.latency_ms && throughput <= p.throughput)
      let insertPos = idx + 1;
      if (idx !== -1 && skyline[idx].latency_ms === p.latency_ms) {
        skyline[idx] = { latency_ms: p.latency_ms, throughput: p.throughput, cost: p.cost };
        insertPos = idx + 1;
      } else {
        skyline.splice(insertPos, 0, { latency_ms: p.latency_ms, throughput: p.throughput, cost: p.cost });
        insertPos += 1;
      }
      let pruneEnd = insertPos;
      while (pruneEnd < skyline.length && skyline[pruneEnd].throughput <= p.throughput) {
        pruneEnd++;
      }
      if (pruneEnd > insertPos) {
        skyline.splice(insertPos, pruneEnd - insertPos);
      }
    }
  }

  frontier.sort((a, b) => a.latency_ms - b.latency_ms || a.cost - b.cost || a.id.localeCompare(b.id));
  dominatedIds.sort();

  return jsonResponse({
    objectives: hasThroughput
      ? { cost: "min", latency_ms: "min", throughput: "max" }
      : { cost: "min", latency_ms: "min" },
    total_points: validated.length,
    frontier_count: frontier.length,
    frontier,
    dominated_ids: dominatedIds,
  });
}

const OPENAPI_SPEC = {
  openapi: "3.0.3",
  info: {
    title: "sla-bench — Deterministic Tail-Latency, SLA & Pareto Analyzer API",
    version: VERSION,
    description:
      "Deterministic edge API for computing p50/p90/p95/p99/p99.9 percentiles, jitter, Apdex, error-budget burn rates, SLA verdicts, and Pareto-optimal cost/latency/throughput frontiers.",
  },
  paths: {
    "/health": {
      get: {
        summary: "Liveness check",
        responses: { "200": { description: "Service healthy" } },
      },
    },
    "/openapi.json": {
      get: {
        summary: "OpenAPI 3.0.3 specification",
        responses: { "200": { description: "OpenAPI JSON" } },
      },
    },
    "/v1/analyze": {
      post: {
        summary: "Analyze latency samples against SLA targets, Apdex, and error budget",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["samples_ms"],
                properties: {
                  samples_ms: { type: "array", items: { type: "number", minimum: 0 } },
                  errors: { type: "integer", minimum: 0 },
                  total_requests: { type: "integer", minimum: 1 },
                  sla: {
                    type: "object",
                    properties: {
                      p50_ms: { type: "number", minimum: 0 },
                      p90_ms: { type: "number", minimum: 0 },
                      p95_ms: { type: "number", minimum: 0 },
                      p99_ms: { type: "number", minimum: 0 },
                      p999_ms: { type: "number", minimum: 0 },
                      apdex_t_ms: { type: "number", exclusiveMinimum: 0 },
                      max_error_rate: { type: "number", minimum: 0, maximum: 1 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Deterministic latency, Apdex, error-budget, and SLA verdict" },
          "400": { description: "Invalid input" },
          "413": { description: "Payload or sample count too large" },
        },
      },
    },
    "/v1/pareto": {
      post: {
        summary: "Compute Pareto-optimal frontier minimizing cost & latency (and maximizing throughput)",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["points"],
                properties: {
                  points: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["id", "cost", "latency_ms"],
                      properties: {
                        id: { type: "string" },
                        cost: { type: "number", minimum: 0 },
                        latency_ms: { type: "number", minimum: 0 },
                        throughput: { type: "number", minimum: 0 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Pareto frontier and dominated point IDs" },
          "400": { description: "Invalid input" },
          "413": { description: "Too many points" },
        },
      },
    },
  },
};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: BASE_HEADERS });
    }

    if (pathname === "/health" || pathname === "/") {
      if (method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405);
      return jsonResponse({ status: "ok", service: "sla-bench", version: VERSION, endpoints: ["/health", "/openapi.json", "/v1/analyze", "/v1/pareto"] });
    }

    if (pathname === "/openapi.json") {
      if (method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405);
      return jsonResponse(OPENAPI_SPEC);
    }

    if (pathname === "/v1/analyze") {
      if (method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
      const parsed = await parseJsonBody(request);
      if (parsed.error) return jsonResponse({ error: parsed.error }, parsed.status);
      return handleAnalyze(parsed.data);
    }

    if (pathname === "/v1/pareto") {
      if (method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
      const parsed = await parseJsonBody(request);
      if (parsed.error) return jsonResponse({ error: parsed.error }, parsed.status);
      return handlePareto(parsed.data);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};
