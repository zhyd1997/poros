# Offline performance benchmarks

Poros ships a lightweight, reproducible offline benchmark harness for engineering baselines. It uses synthetic in-process providers only and never issues paid upstream API requests.

## Run

```sh
pnpm --filter @workspace/agent-runtime... build
pnpm bench:offline
```

Optional sample size:

```sh
POROS_BENCH_SAMPLES=50 pnpm bench:offline
```

## What is measured

- End-to-end wall-clock latency (min / p50 / p95 / p99 / max)
- Opportunity counts and request/retry counts from Core usage metadata
- UTF-8 JSON payload size of the final result (including optional projections)

## What is not measured

- Cloudflare Worker CPU time or memory (not exposed in this Node harness)
- Live CLI Gateway / remote MCP / Service Binding network paths as equivalent comparisons
- Provider dollar cost (no pricing data is invented)

## Scenarios

| Scenario | Intent |
| --- | --- |
| `single-provider` | Baseline fast path |
| `multi-provider` | Concurrent fan-out |
| `provider-timeout-partial` | Slow-provider isolation under timeout |
| `large-result-set` | Larger candidate pools |
| `high-duplicates` | Dedup under overlapping sources |
| `multilingual-compact` | Compact projection with non-ASCII text |

## Interpreting results

- Treat reports as baselines for the recorded Node version, sample size, and commit SHA.
- Do not claim statistically meaningful tail latency from tiny sample sizes.
- Do not compare unrelated execution environments as if they were equivalent.
- Speculative optimization is out of scope unless a concrete bottleneck is identified.
