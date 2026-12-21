import { formatProviderPlanSummary } from "@workspace/agent-runtime";
import type { SearchResult } from "@workspace/core";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { assemble, loadConfig } from "./config.js";

function terminal(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

function formatOpportunityTags(
  item: SearchResult["opportunities"][number],
): string[] {
  const tags: string[] = [];
  if (item.job.remoteEligible === true) tags.push("remote");
  if (item.job.geoRestrictions?.length) {
    tags.push("geo: " + item.job.geoRestrictions.join(", "));
  }
  if (item.matchStatus === "uncertain") {
    tags.push(
      item.uncertainFields?.length
        ? "uncertain (" + item.uncertainFields.join(", ") + ")"
        : "uncertain",
    );
  }
  return tags;
}

export function searchText(result: SearchResult): string {
  const lines = [
    result.metadata.status +
      " — " +
      result.opportunities.length +
      " opportunities",
  ];
  if (result.metadata.providers.some((p) => p.provider === "mock")) {
    lines.push("Mock fixture provider selected.");
  }
  for (const p of result.metadata.providers) {
    const summary = formatProviderPlanSummary(p);
    if (summary) lines.push(terminal(summary));
  }
  for (const item of result.opportunities) {
    const { job, score } = item;
    const sources = [...new Set(job.sources.map((s) => s.provider))].join(", ");
    const tags = formatOpportunityTags(item);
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

export function formatGatewayProviderList(
  capabilities: CapabilitiesResponse,
  config: Awaited<ReturnType<typeof loadConfig>>,
) {
  const gatewayProviders = capabilities.providers.map((p) => {
    const settings = config.providers?.[p.id];
    return {
      id: p.id,
      category: p.category,
      enabled: settings?.enabled ?? false,
      configured: settings !== undefined,
      ready: p.available,
      requiresConfig: p.requiresConfig,
      credentials: "gateway-managed" as const,
      operations: p.operations,
      capabilities: p.capabilities ?? { pagination: false, filters: [] },
      fixture: p.fixture,
      available: p.available,
      ...(p.unavailableReason
        ? { unavailableReason: p.unavailableReason }
        : {}),
      quotaUnits: p.quotaUnits,
      ...(p.allowedModels ? { allowedModels: p.allowedModels } : {}),
    };
  });
  const text = gatewayProviders
    .map(
      (p) =>
        `${p.id}${p.fixture ? " (fixture)" : ""} [${p.category}] · gateway · ${p.available ? "configured" : "unavailable"} · ops ${p.operations.join(", ")}${p.allowedModels ? ` · models ${p.allowedModels.join(", ")}` : ""} · pagination ${p.capabilities.pagination ? "yes" : "no"} · filters ${p.capabilities.filters.join(", ") || "none"}`,
    )
    .join("\n");
  return {
    data: {
      schemaVersion: 1,
      executionMode: "gateway",
      principalId: capabilities.principalId,
      providers: gatewayProviders,
      limits: capabilities.limits,
    },
    text,
  };
}

export function formatDirectProviderList(
  catalog: ReturnType<typeof assemble>["catalog"],
) {
  const text = catalog
    .map(
      (p) =>
        `${p.id}${p.fixture ? " (fixture)" : ""} [${p.category}] · ${p.enabled ? "enabled" : "disabled"} · credentials ${p.credentials} · ${p.ready ? "ready" : "setup needed"} · pagination ${p.capabilities.pagination ? "yes" : "no"} · filters ${p.capabilities.filters.join(", ") || "none"}`,
    )
    .join("\n");
  return { data: { schemaVersion: 1, providers: catalog }, text };
}
