import { measureCoverage } from "./metrics.mjs";
import { z } from "zod";
import {
  ProviderRegistry,
  SearchEngine,
  matchesKeyword,
} from "@workspace/core";
import {
  createExaProvider,
  isSafePublicVerificationUrl,
} from "@workspace/providers";
import { readFileSync } from "node:fs";

const version = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;
const query = "remote frontend engineer React TypeScript";
const plan = z.strictObject({
  type: z.enum(["auto", "lite"]).default("auto"),
  snapshot: z.iso.date().optional(),
  maxRequests: z.coerce.number().int().min(0).max(1).default(1),
  maxUsd: z.coerce.number().nonnegative(),
});
const words = [
  "frontend",
  "engineer",
  "software",
  "developer",
  "remote",
  "React",
  "TypeScript",
  "Next.js",
  "Singapore",
  "APAC",
  "China",
  "US",
  "worldwide",
  "closed",
  "senior",
  "junior",
  "hiring",
  "full-time",
  "前端",
  "远程",
];
const tags = (text) => words.filter((word) => matchesKeyword(text, word));
const artifactSchema = z.strictObject({
  format: z.literal(1),
  provider: z.literal("exa"),
  version: z.string(),
  query: z.literal(query),
  retrievedAt: z.iso.datetime(),
  config: plan,
  requested: z.literal(10),
  missing: z.int().nonnegative(),
  errors: z.int().nonnegative(),
  estimatedUSD: z.number().nonnegative().nullable(),
  captureCounts: z.strictObject({
    retrieved: z.int(),
    valid: z.int(),
    unique: z.int(),
    filteredOut: z.int(),
    returned: z.int(),
  }),
  coverage: z.record(z.string(), z.record(z.string(), z.number().nullable())),
  rows: z
    .array(
      z.strictObject({
        id: z.int().positive(),
        title: z.array(z.enum(words)),
        body: z.array(z.enum(words)),
      }),
    )
    .max(10),
});
const envelope = z.object({
  results: z.array(z.unknown()).max(10),
  statuses: z
    .array(
      z.object({
        id: z.string(),
        status: z.string(),
        source: z.string().optional(),
        error: z.object({ tag: z.string().optional() }).nullish(),
      }),
    )
    .default([]),
  costDollars: z.object({ total: z.number().nonnegative() }).nullish(),
});
const row = z.object({
  url: z.string(),
  title: z.string().min(1),
  highlights: z.array(z.string()).nullish(),
  source: z.string().optional(),
});

async function sanitize(payload, config, now) {
  const original = [];
  const { results, statuses, costDollars } = envelope.parse(payload);
  const rows = [],
    ids = new Map();
  const missing = statuses.filter(
    (s) => s.error?.tag === "CONTENT_NOT_CACHED",
  ).length;
  let errors = statuses.filter((s) => s.status !== "success").length;
  for (const raw of results) {
    const parsed = row.safeParse(raw);
    if (!parsed.success || !isSafePublicVerificationUrl(parsed.data.url)) {
      errors++;
      continue;
    }
    const { url, title, highlights, source } = parsed.data;
    const status = statuses.find((s) => s.id === url);
    if (status && status.status !== "success") continue;
    if (
      config.snapshot &&
      [source, status?.source].some((v) => v && v !== "cached")
    ) {
      errors++;
      continue;
    }
    original.push(parsed.data);
    if (!ids.has(url)) ids.set(url, ids.size + 1);
    rows.push({
      id: ids.get(url),
      title: tags(title),
      body: tags(highlights?.join(" ") ?? ""),
    });
  }
  const result = await normalize(
    original,
    config.type,
    config.snapshot ? config.snapshot + "T00:00:00Z" : now.toISOString(),
  );
  return artifactSchema.parse({
    captureCounts: result.metadata.counts,
    coverage: measureCoverage(result.opportunities.map((o) => o.job)),
    format: 1,
    provider: "exa",
    version,
    query,
    retrievedAt: now.toISOString(),
    config,
    requested: 10,
    missing,
    errors,
    estimatedUSD: costDollars?.total ?? null,
    rows,
  });
}

export async function collect(options, { key, fetchImpl, now = new Date() }) {
  const config = plan.parse(options);
  if (config.snapshot && config.snapshot > now.toISOString().slice(0, 10))
    throw new Error("future cutoff");
  // Conservative standard-rate allowance for one <=10-result search with highlights.
  if (!config.maxRequests || config.maxUsd < 0.02 || !key || !/^\S+$/.test(key))
    throw new Error("budget or credential missing");
  const contents = {
    highlights: true,
    ...(config.snapshot ? { snapshotAsOf: config.snapshot } : {}),
  };
  const res = await fetchImpl("https://api.exa.ai/search", {
    method: "POST",
    signal: AbortSignal.timeout(10000),
    credentials: "omit",
    redirect: "error",
    headers: { "Content-Type": "application/json", "x-api-key": key },
    body: JSON.stringify({
      query,
      type: config.type,
      numResults: 10,
      contents,
    }),
  });
  if (!res.ok) {
    await res.body?.cancel();
    return {
      provider: "exa",
      status: "failed",
      httpStatus: res.status,
      requests: 1,
      estimatedUSD: null,
    };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4194304) {
      await reader.cancel();
      throw new Error("oversize");
    }
    chunks.push(value);
  }
  return sanitize(
    JSON.parse(Buffer.concat(chunks).toString("utf8")),
    config,
    now,
  );
}

export async function replay(raw) {
  const data = artifactSchema.parse(raw);
  const reference = data.config.snapshot
    ? data.config.snapshot + "T00:00:00Z"
    : data.retrievedAt;

  const results = data.rows.map((r) => ({
    title: r.title.join(" ") || "Unknown",
    url: "https://example.com/jobs/" + r.id,
    highlights: [r.body.join(" ")],
  }));
  const result = await normalize(results, data.config.type, reference);
  return {
    provider: "exa",
    status:
      data.errors || data.rows.length < data.requested
        ? "partial"
        : result.metadata.status,
    reference,
    requested: data.requested,
    received: data.rows.length,
    missingCached: data.missing,
    errors: data.errors,
    captureRequests: 1,
    captureCounts: data.captureCounts,
    captureCoverage: data.coverage,
    overBudget:
      data.estimatedUSD === null
        ? null
        : data.estimatedUSD > data.config.maxUsd,
    estimatedUSD: data.estimatedUSD,
    replayCounts: result.metadata.counts,
    rankedIds: result.opportunities.map(({ job }) =>
      Number(job.sources[0].url.split("/").at(-1)),
    ),
    relevance: null,
  };
}

async function normalize(results, type, reference) {
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      { searchType: type, scopes: ["web"] },
      {
        now: () => new Date(reference),
        resolveCredential: () => "fixture-key",
        fetch: async () => Response.json({ results }),
      },
    ),
  );
  const clock = {
    now: () => Date.parse(reference),
    monotonic: () => 0,
    schedule: () => () => {},
  };
  return new SearchEngine(registry, clock).search(
    { query },
    { providers: ["exa"] },
  );
}
