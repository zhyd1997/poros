# Concurrent Load Testing

Poros `v0.5.0` adds an independent, zero-cost concurrent load testing harness ([`scripts/load-test.mjs`](../../scripts/load-test.mjs)) to verify behavior when many agents execute searches concurrently.

> [!IMPORTANT]
> Concurrency levels (`1` → `100` concurrent searches) are **test scenarios** used to verify correctness, bounded resource usage, quota accuracy, and failure isolation. They are **not** production capacity claims.

## Design & Cost Control

We evaluated `k6`, `Artillery`, `autocannon`, and a native Node.js harness, selecting a zero-external-binary Node.js harness because it directly tests both in-process `SearchEngine` invariants (limiter queue wait, in-flight leaks, cancellation, budget enforcement) and real local Cloudflare Workers (`apps/gateway` and `apps/mcp-worker` via Wrangler `unstable_startWorker`) with zero additional runtime dependencies.

- **Default paid upstream API calls**: `0` (uses synthetic providers and `GATEWAY_ENABLE_MOCK_PROVIDER=true`).
- **Never targets production** by default.

## Running Load Tests

```bash
# Run full matrix (Core 1->100 + local Gateway Worker + local MCP Worker)
pnpm test:load

# Run Core-only scenarios (fast ~3s)
node scripts/load-test.mjs --skip-workers

# Emit JSON report to custom path
node scripts/load-test.mjs --out coverage/load-report.json
```

In GitHub Actions, load testing is available as an independent manual workflow (`.github/workflows/load-test.yml`, `workflow_dispatch`) and is **not** forced onto every pull request.

## Scenarios Covered

### Tier A — Core `SearchEngine` Concurrency Matrix
- Single-provider concurrency ramp: **Smoke (1)**, **Light (5)**, **Normal (10)**, **Medium (25)**, **High (50)**, **Stress (100)**
- Multi-provider mixed latency (`25` concurrent)
- Provider failure & timeout isolation (`10` concurrent — healthy provider continues returning results while sibling throws/times out)
- Request budget exhaustion (`25` concurrent, strict budget = `2` — verifies exact 50 total dispatches, zero budget breaches)
- Mid-flight request cancellation (`25` concurrent — verifies immediate abort and zero leaked in-flight tasks)
- Large responses (`10` concurrent × `100` opportunities)

### Tier B — Local Gateway Worker (`wrangler` `unstable_startWorker`)
- **Same Principal Quota Exhaustion** (`20` concurrent requests against `dailyQuotaUnits: 12`): verifies exact Durable Object quota accuracy (`12` allowed `200`, `8` rejected `429`).
- **Multi-Principal Isolation** (`30` concurrent requests split across Alpha `quota=5` and Beta `quota=20`): verifies Alpha gets exactly `5` allowed + `10` rejected `429` and Beta gets `15` allowed + `0` rejected, with zero cross-principal contamination.

### Tier C — Local MCP Worker + Gateway Worker (Hybrid Mode)
- **Concurrent Search & OAuth Token Validation** (`20` concurrent requests mixing valid legacy Bearer `poros_search` calls and invalid OAuth tokens): verifies valid calls complete cleanly while invalid tokens are rejected fail-closed (`401`/`429`).

## Metrics & Asserted Invariants

Every scenario records total/successful/failed requests, RPS, p50/p95/p99 latency, timeout rate, error rate, peak in-flight count, queue wait p95, Node RSS/heap memory, CPU user/system time, and quota/rate-limit accuracy, and fails automatically on any leaked in-flight task, budget breach, quota mismatch, or cross-principal contamination.
