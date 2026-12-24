import {
  collectExecutionDiagnostics,
  executeAssembledSearch,
  projectSearchResult,
} from "@workspace/agent-runtime";
import {
  employmentType,
  executionProfiles,
  searchRequestSchema,
  type SearchFilters,
} from "@workspace/core";
import { sinceDate, type parse } from "./args.js";
import {
  InputError,
  selection,
  type ResolvedExecutionConfig,
  type assemble,
  type loadConfig,
} from "./config.js";
import { searchText } from "./render.js";

type ParsedArgs = ReturnType<typeof parse>;
type CliValues = ParsedArgs["values"];
type CliConfig = Awaited<ReturnType<typeof loadConfig>>;
type AssembledRuntime = ReturnType<typeof assemble>;

function splitCsv(raw: string, flag: string): string[] {
  const values = raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (!values.length) {
    throw new InputError(`${flag} requires at least one value.`);
  }
  return values;
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new InputError(`${flag} requires a positive integer.`);
  }
  return Number(raw);
}

async function filterGatewayProfileProviders(params: {
  gatewayClient: NonNullable<AssembledRuntime["gatewayClient"]>;
  profile: NonNullable<CliConfig["profile"]>;
  providers: string[];
  explicit: boolean;
  signal: AbortSignal;
}): Promise<string[]> {
  const caps = await params.gatewayClient.capabilities(params.signal);
  if (!caps.allowedProfiles?.includes(params.profile)) {
    throw new InputError("Profile unavailable for Gateway principal.");
  }
  const available = caps.providers
    .filter((p) => p.available && p.operations.includes("search"))
    .map((p) => p.id);
  if (
    params.explicit &&
    params.providers.some((id) => !available.includes(id))
  ) {
    throw new InputError("Unauthorized profile provider.");
  }
  return params.providers.filter((id) => available.includes(id));
}

async function resolveSearchProviders(params: {
  values: CliValues;
  config: CliConfig;
  assembled: AssembledRuntime;
  executionConfig: ResolvedExecutionConfig;
  signal: AbortSignal;
}): Promise<string[]> {
  const { values, config, assembled, executionConfig, signal } = params;
  let providers = selection(values.providers, assembled.catalog);
  const preset = config.profile ? executionProfiles[config.profile] : undefined;
  if (config.profile && preset) {
    if (assembled.gatewayClient) {
      providers = await filterGatewayProfileProviders({
        gatewayClient: assembled.gatewayClient,
        profile: config.profile,
        providers,
        explicit: Boolean(values.providers),
        signal,
      });
    }
    if (
      !providers.length ||
      (values.providers && providers.length > preset.providers)
    ) {
      throw new InputError("Invalid profile provider selection.");
    }
    providers = providers.slice(0, preset.providers);
  }
  if (executionConfig.mode === "direct") {
    warnMissingDirectCredentials(providers, assembled.catalog);
  }
  return providers;
}

function warnMissingDirectCredentials(
  providers: readonly string[],
  catalog: AssembledRuntime["catalog"],
): void {
  for (const id of providers) {
    const entry = catalog.find((p) => p.id === id);
    if (entry && entry.credentials === "missing") {
      console.error(
        entry.setupHint ??
          `${id} requires credentials in the runtime environment.`,
      );
    }
  }
}

function buildSearchFilters(
  values: CliValues,
  base: SearchFilters | undefined,
): SearchFilters {
  const filters: SearchFilters = { ...base };
  if (values["include-unknown"] && values["confirmed-only"]) {
    throw new InputError(
      "Use either --include-unknown or --confirmed-only, not both.",
    );
  }
  if (values.remote) filters.remote = true;
  if (values["visa-sponsorship"]) filters.visaSponsorship = true;
  if (values["include-unknown"]) filters.unknownPolicy = "include";
  if (values["confirmed-only"]) filters.unknownPolicy = "confirmed-only";
  if (values.location !== undefined) {
    filters.locations = splitCsv(values.location, "--location");
  }
  if (values["employment-type"] !== undefined) {
    const parsedTypes = employmentType
      .array()
      .safeParse(splitCsv(values["employment-type"], "--employment-type"));
    if (!parsedTypes.success) {
      throw new InputError(
        "Invalid --employment-type. Use full-time, part-time, contract, temporary, internship, freelance, contract-to-hire, or paid-open-source.",
      );
    }
    filters.employmentTypes = parsedTypes.data;
  }
  if (values.since !== undefined) {
    filters.publishedFrom = sinceDate(values.since, Date.now());
  }
  return filters;
}

function buildSearchPolicy(
  values: CliValues,
  config: CliConfig,
  preset:
    | (typeof executionProfiles)[keyof typeof executionProfiles]
    | undefined,
) {
  const policy = {
    ...(preset && {
      totalRequestBudget: preset.totalRequestBudget,
      maxResults: preset.maxResults,
      retries: preset.retries,
    }),
    ...config.execution,
  };
  if (values.limit !== undefined) {
    policy.maxResults = parsePositiveInt(values.limit, "--limit");
  }
  if (values["max-candidates"] !== undefined) {
    policy.maxCandidates = parsePositiveInt(
      values["max-candidates"],
      "--max-candidates",
    );
  }
  if (values["page-size"] !== undefined) {
    policy.providerPageSize = parsePositiveInt(
      values["page-size"],
      "--page-size",
    );
  }
  const exceedsPreset =
    preset &&
    ((policy.totalRequestBudget ?? 0) > preset.totalRequestBudget ||
      (policy.maxResults ?? 0) > preset.maxResults ||
      (policy.retries ?? 0) > preset.retries);
  if (exceedsPreset) {
    throw new InputError("Execution overrides exceed profile bounds.");
  }
  return policy;
}

export async function runSearchCommand(params: {
  values: CliValues;
  query: string | undefined;
  config: CliConfig;
  assembled: AssembledRuntime;
  executionConfig: ResolvedExecutionConfig;
  json: boolean;
  signal: AbortSignal;
  emit: (data: unknown, text: string) => void;
}): Promise<number> {
  const { values, config, assembled, signal, json, emit } = params;
  const preset = config.profile ? executionProfiles[config.profile] : undefined;
  const providers = await resolveSearchProviders(params);
  const filters = buildSearchFilters(values, config.request?.filters);
  const request = searchRequestSchema.safeParse({
    ...config.request,
    query: params.query ?? config.request?.query,
    filters,
  });
  if (!request.success) {
    throw new InputError(
      "Supply a nonempty search query and a valid filter range.",
    );
  }
  const policy = buildSearchPolicy(values, config, preset);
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
  emit(
    preset && json ? projectSearchResult(result, preset.projection) : result,
    json ? "" : searchText(result),
  );
  if (signal.aborted) return 130;
  if (result.metadata.status === "complete") return 0;
  return result.metadata.status === "partial" ? 3 : 4;
}
