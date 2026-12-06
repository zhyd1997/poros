import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  ProviderRegistry,
  executionPolicySchema,
  llmSelectionSchema,
  searchRequestSchema,
  type QueryExpander,
} from "@workspace/core";
import {
  GatewayClient,
  GatewayConfigError,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
  validateGatewayClientConfig,
  type ValidatedGatewayClientConfig,
} from "@workspace/gateway-client";
import {
  builtInProviders,
  environmentCredentialResolver,
  findBuiltInProvider,
} from "@workspace/providers";
import {
  createMockQueryExpander,
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
} from "@workspace/llm";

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
  request: searchRequestSchema.partial().optional(),
  execution: executionPolicySchema.optional(),
  providers: z.record(z.string(), entry).optional(),
  llm: z
    .discriminatedUnion("provider", [mockLlmSchema, openAiLlmSchema])
    .optional(),
});

export function resolveExecutionConfig(
  flagMode: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedExecutionConfig {
  const rawMode = (flagMode ?? env.POROS_EXECUTION_MODE ?? "direct")
    .trim()
    .toLowerCase();
  if (rawMode !== "direct" && rawMode !== "gateway") {
    throw new InputError(
      "Invalid POROS_EXECUTION_MODE. Use 'direct' or 'gateway'.",
    );
  }
  if (rawMode === "direct") {
    return { mode: "direct" };
  }

  const baseUrl = env.POROS_GATEWAY_URL ?? "";
  const token = env.POROS_GATEWAY_TOKEN ?? "";
  const allowInsecureLocalhost =
    env.POROS_GATEWAY_ALLOW_INSECURE_LOCAL?.trim().toLowerCase() === "true";

  if (!baseUrl.trim()) {
    throw new InputError(
      "Gateway mode requires POROS_GATEWAY_URL (no fallback to direct mode).",
    );
  }
  if (!token.trim()) {
    throw new InputError(
      "Gateway mode requires POROS_GATEWAY_TOKEN (no fallback to direct mode).",
    );
  }

  try {
    const gateway = validateGatewayClientConfig({
      baseUrl,
      token,
      allowInsecureLocalhost,
    });
    return { mode: "gateway", gateway };
  } catch (error) {
    if (error instanceof GatewayConfigError) {
      throw new InputError(error.message);
    }
    throw new InputError("Invalid Gateway configuration.");
  }
}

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
  for (const id of Object.keys(parsed.data.providers ?? {})) {
    if (!findBuiltInProvider(id))
      throw new InputError("Unknown provider in providers: " + id + ".");
  }
  for (const id of Object.keys(parsed.data.execution?.providerBudgets ?? {})) {
    if (!findBuiltInProvider(id))
      throw new InputError("Unknown provider in execution.providerBudgets.");
  }
  return parsed.data;
}

export function assemble(
  config: Awaited<ReturnType<typeof loadConfig>>,
  executionConfig: ResolvedExecutionConfig = { mode: "direct" },
) {
  const registry = new ProviderRegistry();

  if (executionConfig.mode === "gateway") {
    const client = new GatewayClient({
      baseUrl: executionConfig.gateway.baseUrl,
      token: executionConfig.gateway.token,
      allowInsecureLocalhost:
        executionConfig.gateway.baseUrl.startsWith("http://"),
      timeoutMs: executionConfig.gateway.timeoutMs,
      maxResponseBytes: executionConfig.gateway.maxResponseBytes,
    });

    const catalog = builtInProviders.map((descriptor) => {
      const settings = config.providers?.[descriptor.id];
      const shouldBuild =
        !descriptor.requiresConfig ||
        Boolean(settings?.enabled || settings?.options);
      let plannerAdapter;
      if (shouldBuild) {
        try {
          // Instantiate locally ONLY to validate options and reuse deterministic,
          // credential-free `planExecution` (e.g. Exa/Firecrawl per-scope planning).
          plannerAdapter = descriptor.create(settings?.options, {});
        } catch {
          throw new InputError(
            descriptor.requiresConfig && descriptor.setupHint
              ? descriptor.setupHint
              : "Invalid options for " + descriptor.id + ".",
          );
        }
      }
      if (plannerAdapter) {
        registry.register(
          createGatewaySearchProvider({
            id: descriptor.id,
            capabilities: plannerAdapter.capabilities,
            ...(settings?.options !== undefined
              ? { options: settings.options }
              : {}),
            ...(plannerAdapter.planExecution
              ? { planExecution: plannerAdapter.planExecution }
              : {}),
            client,
          }),
        );
      }
      return {
        id: descriptor.id,
        category: descriptor.category,
        enabled: settings?.enabled ?? false,
        configured: settings !== undefined,
        ready: Boolean(plannerAdapter),
        requiresConfig: descriptor.requiresConfig,
        credentials: "gateway-managed" as const,
        capabilities: plannerAdapter?.capabilities ?? descriptor.capabilities,
        fixture: descriptor.fixture ?? false,
        ...(descriptor.setupHint ? { setupHint: descriptor.setupHint } : {}),
      };
    });

    const expanders: QueryExpander[] = [];
    if (config.llm) {
      if (config.llm.provider === "mock") {
        expanders.push(
          createMockQueryExpander({ [config.llm.model]: config.llm.queries }),
        );
      } else {
        expanders.push(createGatewayQueryExpander(client, "openai-compatible"));
      }
    }
    return { registry, catalog, expanders, gatewayClient: client };
  }

  const deps = {
    resolveCredential: environmentCredentialResolver(process.env),
  };
  const catalog = builtInProviders.map((descriptor) => {
    const settings = config.providers?.[descriptor.id];
    const shouldBuild =
      !descriptor.requiresConfig ||
      Boolean(settings?.enabled || settings?.options);
    let adapter;
    if (shouldBuild) {
      try {
        adapter = descriptor.create(settings?.options, deps);
      } catch {
        throw new InputError(
          descriptor.requiresConfig && descriptor.setupHint
            ? descriptor.setupHint
            : "Invalid options for " + descriptor.id + ".",
        );
      }
    }
    if (adapter) registry.register(adapter);
    const sandboxNoKey =
      descriptor.id === "jobspipe" && settings?.options?.sandbox === true;
    const needsCredentials =
      descriptor.credentialEnvVars.length > 0 && !sandboxNoKey;
    const hasCredentials =
      !needsCredentials ||
      descriptor.credentialEnvVars.some((name) => Boolean(process.env[name]));
    return {
      id: descriptor.id,
      category: descriptor.category,
      enabled: settings?.enabled ?? false,
      configured: settings !== undefined,
      ready: Boolean(adapter) && hasCredentials,
      requiresConfig: descriptor.requiresConfig,
      credentials: !needsCredentials
        ? ("not-required" as const)
        : hasCredentials
          ? ("present" as const)
          : ("missing" as const),
      capabilities: adapter?.capabilities ?? descriptor.capabilities,
      fixture: descriptor.fixture ?? false,
      ...(descriptor.setupHint ? { setupHint: descriptor.setupHint } : {}),
    };
  });

  const expanders: QueryExpander[] = [];
  if (config.llm) {
    if (config.llm.provider === "mock") {
      expanders.push(
        createMockQueryExpander({ [config.llm.model]: config.llm.queries }),
      );
    } else {
      try {
        expanders.push(
          createOpenAICompatibleQueryExpander(config.llm.options, {
            resolveCredential: environmentLlmCredentialResolver(process.env),
          }),
        );
      } catch {
        throw new InputError("Invalid options in llm.");
      }
    }
  }
  return { registry, catalog, expanders, gatewayClient: undefined };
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
