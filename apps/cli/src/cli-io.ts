import { readFileSync } from "node:fs";
import { formatProviderPlanSummary } from "@workspace/agent-runtime";
import type { SearchResult } from "@workspace/core";

export const cliVersion = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.5.2";
  } catch {
    return "0.5.2";
  }
})();

export function wantsJson(argv: string[]): boolean {
  return argv.some(
    (arg, i) =>
      arg === "--format=json" || (arg === "--format" && argv[i + 1] === "json"),
  );
}

export function terminal(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

export function searchText(result: SearchResult) {
  const lines = [
    result.metadata.status +
      " — " +
      result.opportunities.length +
      " opportunities",
  ];
  if (result.metadata.providers.some((p) => p.provider === "mock"))
    lines.push("Mock fixture provider selected.");
  for (const p of result.metadata.providers) {
    const summary = formatProviderPlanSummary(p);
    if (summary) lines.push(terminal(summary));
  }
  for (const {
    job,
    score,
    matchStatus,
    uncertainFields,
  } of result.opportunities) {
    const sources = [...new Set(job.sources.map((s) => s.provider))].join(", ");
    const tags: string[] = [];
    if (job.remoteEligible === true) tags.push("remote");
    if (job.geoRestrictions?.length)
      tags.push("geo: " + job.geoRestrictions.join(", "));
    if (matchStatus === "uncertain") {
      tags.push(
        uncertainFields?.length
          ? "uncertain (" + uncertainFields.join(", ") + ")"
          : "uncertain",
      );
    }
    lines.push(
      terminal(
        [job.title, job.company, ...(job.locations ?? [])]
          .filter(Boolean)
          .join(" · "),
      ),
      "  " + [sources, "score " + score.toFixed(2), ...tags].join(" · "),
      "  " + terminal(job.applicationUrl ?? job.sources[0]!.url),
    );
  }
  return lines.join("\n");
}

export function emitResult(json: boolean, data: unknown, text: string): void {
  console.log(json ? JSON.stringify(data) : text);
}
