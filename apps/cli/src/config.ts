import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  ProviderRegistry,
  executionPolicySchema,
  llmSelectionSchema,
  searchRequestSchema,
} from "@workspace/core";
import {
  createMockProvider,
  createGreenhouseProvider,
  createExaProvider,
  environmentCredentialResolver,
  greenhouseCapabilities,
} from "@workspace/providers";
import { createMockQueryExpander } from "@workspace/llm";

export class InputError extends Error {}
const providerIds = ["exa", "greenhouse", "mock"] as const;
const providerId = z.enum(providerIds);
export type ProviderId = z.infer<typeof providerId>;
const entry = z.strictObject({
  enabled: z.boolean().default(false),
  options: z.record(z.string(), z.unknown()).optional(),
});
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  request: searchRequestSchema.partial().optional(),
  execution: executionPolicySchema.optional(),
  providers: z.partialRecord(providerId, entry).optional(),
  llm: llmSelectionSchema
    .extend({
      provider: z.literal("mock"),
      queries: z.array(z.string().trim().min(1).max(512)).max(2),
    })
    .optional(),
});
export async function loadConfig(path: string | undefined, required: boolean) {
  let data: unknown = { schemaVersion: 1 };
  let contents: string | undefined;
  try {
    contents = await readFile(path ?? "poros.json", "utf8");
  } catch (error) {
    if (
      path !== undefined ||
      required ||
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    )
      throw new InputError(
        "Cannot read configuration. Use --config FILE or create poros.json.",
      );
  }
  if (contents !== undefined) {
    try {
      data = JSON.parse(contents);
    } catch {
      throw new InputError("Configuration must be valid JSON.");
    }
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const section =
      typeof field === "string" && Object.hasOwn(schema.shape, field)
        ? " in " + field
        : "";
    throw new InputError(
      "Invalid configuration" +
        section +
        ". See docs/cli.md for the version 1 format.",
    );
  }
  for (const id of Object.keys(parsed.data.execution?.providerBudgets ?? {})) {
    if (!providerId.safeParse(id).success)
      throw new InputError("Unknown provider in execution.providerBudgets.");
  }
  return parsed.data;
}
export function assemble(config: Awaited<ReturnType<typeof loadConfig>>) {
  const registry = new ProviderRegistry();
  const catalog = providerIds.map((id) => {
    const settings = config.providers?.[id];
    let adapter;
    try {
      if (id === "exa")
        adapter = createExaProvider(settings?.options, {
          resolveCredential: environmentCredentialResolver(process.env),
        });
      if (id === "mock") adapter = createMockProvider(settings?.options);
      if (id === "greenhouse" && (settings?.enabled || settings?.options))
        adapter = createGreenhouseProvider(settings?.options);
    } catch {
      throw new InputError(
        id === "greenhouse"
          ? "Configure greenhouse.options.boards with public board tokens."
          : "Invalid options for " + id + ".",
      );
    }
    if (adapter) registry.register(adapter);
    return {
      id,
      enabled: settings?.enabled ?? false,
      configured: settings !== undefined,
      ready: !!adapter && (id !== "exa" || !!process.env.EXA_API_KEY),
      credentials:
        id === "exa"
          ? process.env.EXA_API_KEY
            ? "present"
            : "missing"
          : "not-required",
      capabilities: adapter?.capabilities ?? greenhouseCapabilities,
      fixture: id === "mock",
    };
  });
  const expanders = config.llm
    ? [createMockQueryExpander({ [config.llm.model]: config.llm.queries })]
    : [];
  return { registry, catalog, expanders };
}
export function selection(
  value: string | undefined,
  catalog: ReturnType<typeof assemble>["catalog"],
): ProviderId[] {
  const ids =
    value === undefined
      ? catalog.filter((p) => p.enabled).map((p) => p.id)
      : value.split(",").map((id) => {
          const parsed = providerId.safeParse(id.trim());
          if (!parsed.success)
            throw new InputError(
              "Choose providers from exa, greenhouse, and mock.",
            );
          return parsed.data;
        });
  if (!ids.length)
    throw new InputError(
      "Enable a provider in poros.json or use --providers mock for an offline search.",
    );
  if (
    ids.includes("greenhouse") &&
    !catalog.find((p) => p.id === "greenhouse")?.ready
  )
    throw new InputError(
      "Configure greenhouse.options.boards before selecting greenhouse.",
    );
  return [...new Set(ids)];
}
