# Offline performance benchmarks

Poros ships a lightweight, reproducible offline benchmark harness for engineering baselines. It uses synthetic in-process providers only and never issues paid upstream API requests.

For labeled provider responses, field coverage and Snapshot replay, see the [search quality evaluation](search-quality.md).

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

## Search quality corpus

The harness also runs the three named presets against version 1 of the [labeled corpus](../packages/agent-runtime/scripts/quality-corpus.json). The corpus fixes the query, reference time, provider order, raw postings, canonical jobs, graded relevance, duplicate groups, freshness cutoff and availability labels. Each profile runs through Core search and the response projector. The JSON report includes the dataset SHA-256, effective preset, sample count, runtime and commit.

| Metric | Definition |
| --- | --- |
| Precision and recall | Fraction of returned jobs judged relevant, and fraction of all relevant jobs in the corpus returned. Any positive grade is relevant. |
| Ranking | Normalized discounted cumulative gain with gain `2^grade − 1`, logarithmic rank discount, and an ideal ranking of the full corpus up to the preset result limit. |
| Freshness and availability accuracy | Fraction of returned jobs whose publication date falls on the labeled side of the fixture cutoff, or whose availability matches the labeled state. A correctly preserved unknown availability counts as a match. |
| Duplicate precision and recall | Correctly merged pairs divided by predicted pairs and by reference pairs among the selected feeds, respectively. A zero denominator produces JSON `null`. |
| Provider coverage | Distinct providers contributing provenance to returned jobs divided by all three reference feeds. |
| Bytes and estimated tokens | UTF-8 projected JSON bytes, and bytes divided by four rounded up. Token counts depend on model and tokenizer in live use. |
| Latency, requests and cost | Per-sample wall time for search and projection, and the request count reported by Core. Each fixture request costs one synthetic unit. Dollar cost requires real provider pricing. |

### Recorded baseline

Node v24.22.2, 30 iterations per profile, base commit `e4fe517` with the v0.4.0 working-tree changes. Dataset SHA-256 `f2496d3a9145842cab39a183adf29fdfb08ca00ea85f4bf0994955036fd40eb3`.

| Profile | Provider cap / request cap | Precision / recall | nDCG | Freshness / availability | Duplicate P / R | Coverage | Bytes / est. tokens | Requests / cost units | p50 / p95 ms |
| --- | --- | --- | ---: | --- | --- | --- | ---: | --- | ---: |
| quick | 1 / 1 | .50 / .33 | .745 | 1 / 1 | — / — | 1/3 | 1,750 / 438 | 1 / 1 | 6.72 / 14.21 |
| standard | 3 / 6 | .75 / 1 | .951 | 1 / 1 | 1 / 1 | 3/3 | 3,461 / 866 | 3 / 3 | 10.75 / 22.27 |
| deep | 8 / 12 | .75 / 1 | .951 | 1 / 1 | 1 / 1 | 3/3 | 6,770 / 1,693 | 3 / 3 | 8.06 / 20.06 |

Quick had no duplicate pairs to score. Standard and deep selected all three feeds and preserved one unknown availability each. Deep's standard projection returned more bytes for the same jobs. These results describe this synthetic query. Host load affects latency, and no live relevance, availability, cost or latency comparison was performed.

The pre-change v0.3.4 timing baseline (30 samples) was 1.06/7.61 ms for single-provider, 5.90/6.27 for multi-provider, 20.90/21.31 for timeout-partial, 13.04/41.52 for large-result-set, 0.86/1.32 for high-duplicates and 0.41/0.59 for multilingual-compact (p50/p95). The request counts were 1, 2, 2, 1, 2 and 1. For a performance comparison rerun both trees on the same idle machine.
