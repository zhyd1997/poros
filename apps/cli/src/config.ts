import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  AgentRuntimeError,
  agentExecutionOverridesSchema,
  assembleSearchRuntime,
  resolveExecutionConfig as resolveSharedExecutionConfig,
  type ResolvedExecutionConfig as SharedResolvedExecutionConfig,
} from "@workspace/agent-runtime";
import {
  executionProfileSchema,
  llmSelectionSchema,
  searchRequestSchema,
} from "@workspace/core";
import type { ValidatedGatewayClientConfig } from "@workspace/gateway-client";
import { findBuiltInProvider } from "@workspace/providers";

export class InputError extends Error {}

export type ExecutionMode = "direct" | "gateway";

export type ResolvedExecutionConfig =
  | { readonly mode: "direct" }
  | {
      readonly mode: "gateway";
      readonly gateway: ValidatedGatewayClientConfig;
    };

const entry = z.strictObject({
  enabled: z.boolean().default(false),
  options: z.record(z.string(), z.unknown()).optional(),
});

const mockLlmSchema = llmSelectionSchema.extend({
  provider: z.literal("mock"),
  queries: z.array(z.string().trim().min(1).max(512)).max(2),
});

const openAiLlmSchema = llmSelectionSchema.extend({
  provider: z.literal("openai-compatible"),
  options: z.record(z.string(), z.unknown()).optional(),
});

const schema = z.strictObject({
  schemaVersion: z.literal(1),
  profile: executionProfileSchema.optional(),
  request: searchRequestSchema.partial().optional(),
  execution: agentExecutionOverridesSchema.optional(),
  providers: z.record(z.string(), entry).optional(),
  llm: z
    .discriminatedUnion("provider", [mockLlmSchema, openAiLlmSchema])
    .optional(),
});

export function resolveExecutionConfig(
  flagMode: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedExecutionConfig {
  try {
    const resolved = resolveSharedExecutionConfig({
      overrideMode: flagMode,
      env,
      defaultMode: "direct",
      allowDirectMode: true,
      allowFixtureMode: false,
    });
    if (resolved.mode === "direct") {
      return { mode: "direct" };
    }
    if (resolved.mode === "gateway" && resolved.gateway) {
      return { mode: "gateway", gateway: resolved.gateway };
    }
    throw new InputError("Invalid Gateway configuration.");
  } catch (error) {
    if (error instanceof AgentRuntimeError) {
      throw new InputError(error.message);
    }
    throw error;
  }
}

async function readConfigJson(
  path: string | undefined,
  required: boolean,
): Promise<unknown> {
  let contents: string | undefined;
  try {
    contents = await readFile(path ?? "poros.json", "utf8");
  } catch (error) {
    const isMissingDefault =
      path === undefined &&
      !required &&
      (error as NodeJS.ErrnoException).code === "ENOENT";
    if (!isMissingDefault) {
      throw new InputError(
        "Cannot read configuration. Use --config FILE or create poros.json.",
      );
    }
  }
  if (contents === undefined) return { schemaVersion: 1 };
  try {
    return JSON.parse(contents);
  } catch {
    throw new InputError("Configuration must be valid JSON.");
  }
}

function assertKnownProviders(config: z.infer<typeof schema>): void {
  for (const id of Object.keys(config.providers ?? {})) {
    if (!findBuiltInProvider(id)) {
      throw new InputError("Unknown provider in providers: " + id + ".");
    }
  }
  for (const id of Object.keys(config.execution?.providerBudgets ?? {})) {
    if (!findBuiltInProvider(id)) {
      throw new InputError("Unknown provider in execution.providerBudgets.");
    }
  }
}

export async function loadConfig(path: string | undefined, required: boolean) {
  const data = await readConfigJson(path, required);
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
  assertKnownProviders(parsed.data);
  return parsed.data;
}

export function assemble(
  config: Awaited<ReturnType<typeof loadConfig>>,
  executionConfig: ResolvedExecutionConfig = { mode: "direct" },
) {
  try {
    const sharedConfig: SharedResolvedExecutionConfig =
      executionConfig.mode === "gateway"
        ? { mode: "gateway", gateway: executionConfig.gateway }
        : { mode: "direct" };
    return assembleSearchRuntime({
      executionConfig: sharedConfig,
      providers: config.providers,
      llm: config.llm,
      env: process.env,
    });
  } catch (error) {
    if (error instanceof AgentRuntimeError) {
      throw new InputError(error.message);
    }
    throw error;
  }
}

export function selection(
  value: string | undefined,
  catalog: ReturnType<typeof assemble>["catalog"],
): string[] {
  const knownIds = catalog.map((p) => p.id);
  const ids =
    value === undefined
      ? catalog.filter((p) => p.enabled).map((p) => p.id)
      : value.split(",").map((raw) => {
          const id = raw.trim();
          if (!knownIds.includes(id))
            throw new InputError(
              "Unknown provider '" +
                id +
                "'. Choose from: " +
                knownIds.join(", ") +
                ".",
            );
          return id;
        });
  if (!ids.length)
    throw new InputError(
      "Enable a provider in poros.json or use --providers mock for an offline search.",
    );
  for (const id of ids) {
    const entry = catalog.find((p) => p.id === id);
    if (entry?.requiresConfig && !entry.ready)
      throw new InputError(
        entry.setupHint ?? "Configure " + id + " before selecting it.",
      );
  }
  return [...new Set(ids)];
}
