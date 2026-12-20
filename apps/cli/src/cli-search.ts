import { executionProfiles } from "@workspace/core";
import {
  collectExecutionDiagnostics,
  executeAssembledSearch,
  projectSearchResult,
} from "@workspace/agent-runtime";
import {
  employmentType,
  searchRequestSchema,
  type SearchFilters,
} from "@workspace/core";
import type { GatewayClient } from "@workspace/gateway-client";
import { sinceDate } from "./args.js";
import { assemble, InputError, selection } from "./config.js";
import { emitResult, searchText } from "./cli-io.js";

type ParsedValues = {
  providers?: string;
  "include-unknown"?: boolean;
  "confirmed-only"?: boolean;
  remote?: boolean;
  "visa-sponsorship"?: boolean;
  location?: string;
  "employment-type"?: string;
  since?: string;
  limit?: string;
  "max-candidates"?: string;
  "page-size"?: string;
};

function splitCsv(raw: string, flag: string): string[] {
  const values = raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (!values.length)
    throw new InputError(`${flag} requires at least one value.`);
  return values;
}

function parsePositiveInt(raw: string, flag: string) {
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new InputError(`${flag} requires a positive integer.`);
  return Number(raw);
}

async function resolveProfileProviders(options: {
  providers: string[];
  values: ParsedValues;
  profile: keyof typeof executionProfiles | undefined;
  gatewayClient: GatewayClient | null | undefined;
  signal: AbortSignal;
}): Promise<string[]> {
  const { values, profile, gatewayClient, signal } = options;
  let providers = options.providers;
  const preset = profile ? executionProfiles[profile] : undefined;
  if (!profile || !preset) return providers;
  if (gatewayClient) {
    const caps = await gatewayClient.capabilities(signal);
    if (!caps.allowedProfiles?.includes(profile))
      throw new InputError("Profile unavailable for Gateway principal.");
    const available = caps.providers
      .filter((p) => p.available && p.operations.includes("search"))
      .map((p) => p.id);
    if (values.providers && providers.some((id) => !available.includes(id)))
      throw new InputError("Unauthorized profile provider.");
    providers = providers.filter((id) => available.includes(id));
  }
  if (
    !providers.length ||
    (values.providers && providers.length > preset.providers)
  )
    throw new InputError("Invalid profile provider selection.");
  return providers.slice(0, preset.providers);
}

function applyCliFilters(
  configFilters: SearchFilters | undefined,
  values: ParsedValues,
): SearchFilters {
  const filters: SearchFilters = { ...configFilters };
  if (values["include-unknown"] && values["confirmed-only"]) {
    throw new InputError(
      "Use either --include-unknown or --confirmed-only, not both.",
    );
  }
  if (values.remote) filters.remote = true;
  if (values["visa-sponsorship"]) filters.visaSponsorship = true;
  if (values["include-unknown"]) filters.unknownPolicy = "include";
  if (values["confirmed-only"]) filters.unknownPolicy = "confirmed-only";
  if (values.location !== undefined)
    filters.locations = splitCsv(values.location, "--location");
  if (values["employment-type"] !== undefined) {
    const types = splitCsv(values["employment-type"], "--employment-type");
    const parsedTypes = employmentType.array().safeParse(types);
    if (!parsedTypes.success)
      throw new InputError(
        "Invalid --employment-type. Use full-time, part-time, contract, freelance, contract-to-hire, or paid-open-source.",
      );
    filters.employmentTypes = parsedTypes.data;
  }
  if (values.since !== undefined)
    filters.publishedFrom = sinceDate(values.since, Date.now());
  return filters;
}

function buildSearchPolicy(
  preset:
    | (typeof executionProfiles)[keyof typeof executionProfiles]
    | undefined
    | false,
  execution: object | undefined,
  values: ParsedValues,
) {
  const policy: {
    totalRequestBudget?: number;
    maxResults?: number;
    retries?: number;
    maxCandidates?: number;
    providerPageSize?: number;
  } = {
    ...(preset && {
      totalRequestBudget: preset.totalRequestBudget,
      maxResults: preset.maxResults,
      retries: preset.retries,
    }),
    ...execution,
  };
  if (values.limit !== undefined)
    policy.maxResults = parsePositiveInt(values.limit, "--limit");
  if (values["max-candidates"] !== undefined)
    policy.maxCandidates = parsePositiveInt(
      values["max-candidates"],
      "--max-candidates",
    );
  if (values["page-size"] !== undefined)
    policy.providerPageSize = parsePositiveInt(
      values["page-size"],
      "--page-size",
    );
  if (
    preset &&
    ((policy.totalRequestBudget ?? 0) > preset.totalRequestBudget ||
      (policy.maxResults ?? 0) > preset.maxResults ||
      (policy.retries ?? 0) > preset.retries)
  )
    throw new InputError("Execution overrides exceed profile bounds.");
  return policy;
}

export async function runCliSearch(options: {
  json: boolean;
  values: ParsedValues;
  query: string | undefined;
  config: Awaited<ReturnType<(typeof import("./config.js"))["loadConfig"]>>;
  assembled: ReturnType<typeof assemble>;
  executionMode: "direct" | "gateway";
  signal: AbortSignal;
}): Promise<number> {
  const { json, values, query, config, assembled, executionMode, signal } =
    options;
  let providers = selection(values.providers, assembled.catalog);
  const preset = config.profile && executionProfiles[config.profile];
  providers = await resolveProfileProviders({
    providers,
    values,
    profile: config.profile,
    gatewayClient: assembled.gatewayClient,
    signal,
  });
  if (executionMode === "direct") {
    for (const id of providers) {
      const entry = assembled.catalog.find((p) => p.id === id);
      if (entry && entry.credentials === "missing")
        console.error(
          entry.setupHint ??
            `${id} requires credentials in the runtime environment.`,
        );
    }
  }
  const filters = applyCliFilters(config.request?.filters, values);
  const request = searchRequestSchema.safeParse({
    ...config.request,
    query: query ?? config.request?.query,
    filters,
  });
  if (!request.success)
    throw new InputError(
      "Supply a nonempty search query and a valid filter range.",
    );
  const policy = buildSearchPolicy(preset, config.execution, values);
  const llm = config.llm && {
    provider: config.llm.provider,
    model: config.llm.model,
  };
  const result = await executeAssembledSearch({
    assembled,
    request: request.data,
    providers,
    policy,
    llm,
    signal,
  });
  const diagnostics = collectExecutionDiagnostics(result);
  for (const line of diagnostics.errorLines) console.error(line);
  for (const line of diagnostics.providerWarnings) console.error(line);
  if (diagnostics.responseLimitNotice) {
    console.error(diagnostics.responseLimitNotice);
  }
  emitResult(
    json,
    preset && json ? projectSearchResult(result, preset.projection) : result,
    json ? "" : searchText(result),
  );
  return signal.aborted
    ? 130
    : result.metadata.status === "complete"
      ? 0
      : result.metadata.status === "partial"
        ? 3
        : 4;
}
