import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createExaProvider,
  createJobsPipeProvider,
} from "@workspace/providers";
import { cases, instant, children, summaries } from "./fixtures.mjs";
import { evaluate } from "./metrics.mjs";
const { values } = parseArgs({
  options: {
    enhanced: { type: "boolean" },
    replay: { type: "string" },
    json: { type: "boolean" },
    baseline: { type: "string" },
  },
});
if (values.replay) {
  const { replay } = await import("./capture.mjs");
  console.log(
    JSON.stringify(
      await replay(JSON.parse(readFileSync(values.replay, "utf8"))),
    ),
  );
  process.exit(0);
}
const clock = {
  now: () => Date.parse(instant),
  monotonic: () => 0,
  schedule: () => () => {},
};
async function run({ name, request, rows, duplicate, labels }) {
  const registry = new ProviderRegistry();
  const deps = {
    now: () => new Date(instant),
    resolveCredential: () => "fixture-key",
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === "https://api.exa.ai/search")
        return Response.json({ results: rows });
      if (url === "https://api.exa.ai/contents")
        return Response.json({
          statuses: body.urls.map((id) => ({ id, status: "success" })),
          results: body.urls.map((url) => ({
            url,
            ...(body.summary
              ? { summary: JSON.stringify(summaries.get(url) ?? {}) }
              : { subpages: children.get(url) ?? [] }),
          })),
        });
      if (url === "https://api.jobspipe.dev/v1/jobs/search" && duplicate)
        return Response.json({
          data: [{ id: 101, job_title: rows[0].title, final_url: rows[0].url }],
        });
      throw new Error("Unexpected fixture request");
    },
  };
  registry.register(
    createExaProvider(
      {
        ...(values.enhanced
          ? { discovery: { enabled: true }, enrichment: { enabled: true } }
          : {}),
        scopes: ["web", "ats", "open-source"],
      },
      deps,
    ),
  );
  if (duplicate) registry.register(createJobsPipeProvider({}, deps));
  const result = await new SearchEngine(registry, clock).search(request, {
    providers: registry.list().map((p) => p.id),
  });
  return { name, result, labels };
}
function differences(candidate, before) {
  return Object.fromEntries(
    Object.entries(candidate).map(([key, value]) => [
      key,
      value == null || before[key] == null
        ? null
        : Number((value - before[key]).toFixed(4)),
    ]),
  );
}
const report = evaluate(await Promise.all(cases.map(run)));
if (values.baseline) {
  const before = JSON.parse(readFileSync(values.baseline, "utf8"));
  if (before.version !== report.version || before.k !== report.k)
    throw new Error("Incompatible baseline");
  report.delta = differences(report.metrics, before.metrics);
  report.coverageDelta = Object.fromEntries(
    Object.entries(report.coverage).map(([key, states]) => [
      key,
      differences(states, before.coverage[key]),
    ]),
  );
}
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log("Synthetic search @" + report.k + " (null = unavailable)");
  console.table(
    Object.fromEntries(
      Object.entries(report.metrics).map(([key, candidate]) => [
        key,
        { candidate, ...(report.delta ? { delta: report.delta[key] } : {}) },
      ]),
    ),
  );
  console.table(report.coverage);
  if (report.coverageDelta) {
    console.log("Coverage change from baseline");
    console.table(report.coverageDelta);
  }
  console.table(report.scenarios);
}
