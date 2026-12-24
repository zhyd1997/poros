const ratio = (n, d) => (d ? Number((n / d).toFixed(4)) : null);
const gain = (grades) =>
  grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
const sum = (values) => values.reduce((a, b) => a + b, 0);

export function evaluate(samples, k = 2) {
  let hits = 0,
    negatives = 0,
    positives = 0,
    valid = 0,
    duplicates = 0,
    requests = 0;
  const returned = [],
    scores = [],
    costs = [],
    scenarios = [];
  for (const { labels, result, name } of samples) {
    const { counts, usage, status } = result.metadata;
    if (status !== "complete") throw new Error("Incomplete fixture " + name);
    const jobs = result.opportunities.slice(0, k).map((row) => row.job);
    const grades = jobs.map((job) => labels.get(job.sources[0].url));
    const truth = [...labels.values()].sort((a, b) => b - a);
    if ([...grades, ...truth].some((g) => !Number.isInteger(g)))
      throw new Error("Missing label " + name);
    returned.push(...jobs);
    hits += grades.filter(Boolean).length;
    positives += truth.filter(Boolean).length;
    negatives += truth.filter((g) => !g).length;
    scores.push(gain(grades) / gain(truth.slice(0, k)));
    valid += counts.valid;
    duplicates += counts.valid - counts.unique;
    requests += usage.requests;
    costs.push(
      usage.estimatedCost?.currency === "USD"
        ? usage.estimatedCost.amount
        : null,
    );
    scenarios.push({ name, grades, requests: usage.requests });
  }
  const coverage = measureCoverage(returned);
  const usd = costs.includes(null) ? null : sum(costs);
  return {
    version: 1,
    k,
    scenarios,
    coverage,
    metrics: {
      precision: ratio(hits, samples.length * k),
      recall: ratio(hits, positives),
      ndcg: ratio(sum(scores), scores.length),
      relevant: hits,
      returned: returned.length,
      duplicateRate: ratio(duplicates, valid),
      falsePositiveRate: ratio(returned.length - hits, negatives),
      falseNegativeRate: ratio(positives - hits, positives),
      closedRate: ratio(
        returned.filter(
          (j) =>
            ["expired", "closed", "removed"].includes(j.listingAvailability) ||
            /filled|expired|applications are closed/i.test(j.excerpt ?? ""),
        ).length,
        returned.length,
      ),
      requests,
      estimatedUSD: usd,
      usdPerRelevant: usd === null ? null : ratio(usd, hits),
      p50Ms: null,
      p95Ms: null,
    },
  };
}

export function measureCoverage(returned) {
  const fields = [
    "publishedAt",
    "remoteEligible",
    "geoRestrictions",
    "visaSponsorship",
    "salary",
    "applicationUrl",
  ];
  const coverage = {};
  for (const field of fields) {
    const states = returned.map(
      (job) =>
        job.fieldStates?.[field] ??
        (job[field] != null ? "confirmed" : "unknown"),
    );
    coverage[field] = Object.fromEntries(
      ["confirmed", "inferred", "unknown", "conflicting"].map((state) => [
        state,
        ratio(states.filter((s) => s === state).length, returned.length),
      ]),
    );
    coverage[field].known = ratio(
      states.filter((s) => ["confirmed", "inferred"].includes(s)).length,
      returned.length,
    );
  }
  return coverage;
}
