import type { GatewayClient } from "@workspace/gateway-client";
import { assemble } from "./config.js";
import { emitResult } from "./cli-io.js";

type Catalog = ReturnType<typeof assemble>["catalog"];

export async function listProviders(options: {
  json: boolean;
  executionMode: "direct" | "gateway";
  catalog: Catalog;
  gatewayClient: GatewayClient | null | undefined;
  config: { providers?: Record<string, { enabled?: boolean } | undefined> };
  signal: AbortSignal;
}): Promise<number> {
  const { json, executionMode, catalog, gatewayClient, config, signal } =
    options;
  if (executionMode === "gateway" && gatewayClient) {
    const capabilities = await gatewayClient.capabilities(signal);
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
    emitResult(
      json,
      {
        schemaVersion: 1,
        executionMode: "gateway",
        principalId: capabilities.principalId,
        providers: gatewayProviders,
        limits: capabilities.limits,
      },
      gatewayProviders
        .map(
          (p) =>
            `${p.id}${p.fixture ? " (fixture)" : ""} [${p.category}] · gateway · ${p.available ? "configured" : "unavailable"} · ops ${p.operations.join(", ")}${p.allowedModels ? ` · models ${p.allowedModels.join(", ")}` : ""} · pagination ${p.capabilities.pagination ? "yes" : "no"} · filters ${p.capabilities.filters.join(", ") || "none"}`,
        )
        .join("\n"),
    );
    return 0;
  }
  emitResult(
    json,
    { schemaVersion: 1, providers: catalog },
    catalog
      .map(
        (p) =>
          `${p.id}${p.fixture ? " (fixture)" : ""} [${p.category}] · ${p.enabled ? "enabled" : "disabled"} · credentials ${p.credentials} · ${p.ready ? "ready" : "setup needed"} · pagination ${p.capabilities.pagination ? "yes" : "no"} · filters ${p.capabilities.filters.join(", ") || "none"}`,
      )
      .join("\n"),
  );
  return 0;
}
