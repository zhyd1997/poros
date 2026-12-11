import { executionProfiles } from "@workspace/core";
import { readFileSync } from "node:fs";
import {
  AgentRuntimeError,
  projectSearchResult,
  collectExecutionDiagnostics,
  collectRuntimeSecrets,
  executeAssembledSearch,
  formatProviderPlanSummary,
} from "@workspace/agent-runtime";
import {
  employmentType,
  searchRequestSchema,
  type SearchFilters,
  type SearchResult,
} from "@workspace/core";
import { GatewayClientError } from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import { help, parse, sinceDate } from "./args.js";
import {
  assemble,
  InputError,
  loadConfig,
  resolveExecutionConfig,
  selection,
} from "./config.js";

const cliVersion = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.4.0";
  } catch {
    return "0.4.0";
  }
})();

function terminal(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

function searchText(result: SearchResult) {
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

function splitCsv(raw: string, flag: string): string[] {
  const values = raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (!values.length)
    throw new InputError(`${flag} requires at least one value.`);
  return values;
}

async function main(argv: string[]) {
  // Recognize JSON mode even when strict argument parsing rejects another flag.
  let json = argv.some(
    (arg, i) =>
      arg === "--format=json" || (arg === "--format" && argv[i + 1] === "json"),
  );
  const emit = (data: unknown, text: string) =>
    console.log(json ? JSON.stringify(data) : text);
  const interrupt = new AbortController();
  const cancel = () => interrupt.abort();
  process.on("SIGINT", cancel);
  let redactList = collectRuntimeSecrets({
    executionConfig: { mode: "direct" },
    extraSecrets: [process.env.POROS_GATEWAY_TOKEN],
    directEnv: process.env,
  });
  try {
    const { command, values, ...args } = parse(argv);
    json = values.format === "json";
    if (command === "help") {
      emit({ schemaVersion: 1, help }, help);
      return 0;
    }
    if (command === "version") {
      emit({ schemaVersion: 1, version: cliVersion }, "poros " + cliVersion);
      return 0;
    }
    const executionConfig = resolveExecutionConfig(
      values["execution-mode"],
      process.env,
    );
    redactList = collectRuntimeSecrets({
      executionConfig,
      extraSecrets: [process.env.POROS_GATEWAY_TOKEN],
      directEnv: process.env,
    });
    const config = await loadConfig(values.config, command === "validate");
    const assembled = assemble(config, executionConfig);
    const { catalog, gatewayClient } = assembled;
    if (command === "list") {
      if (executionConfig.mode === "gateway" && gatewayClient) {
        const capabilities = await gatewayClient.capabilities(interrupt.signal);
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
        emit(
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
      emit(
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
    if (command === "validate") {
      emit(
        { schemaVersion: 1, valid: true, executionMode: executionConfig.mode },
        `Configuration is valid (${executionConfig.mode} mode).`,
      );
      return 0;
    }
    let providers = selection(values.providers, catalog);
    const preset = config.profile && executionProfiles[config.profile];
    if (config.profile && preset) {
      if (gatewayClient) {
        const caps = await gatewayClient.capabilities(interrupt.signal);
        if (!caps.allowedProfiles?.includes(config.profile))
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
      providers = providers.slice(0, preset.providers);
    }
    if (executionConfig.mode === "direct") {
      for (const id of providers) {
        const entry = catalog.find((p) => p.id === id);
        if (entry && entry.credentials === "missing")
          console.error(
            entry.setupHint ??
              `${id} requires credentials in the runtime environment.`,
          );
      }
    }
    const filters: SearchFilters = { ...config.request?.filters };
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
    const request = searchRequestSchema.safeParse({
      ...config.request,
      query: args.query ?? config.request?.query,
      filters,
    });
    if (!request.success)
      throw new InputError(
        "Supply a nonempty search query and a valid filter range.",
      );
    const parsePositiveInt = (raw: string, flag: string) => {
      if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw)))
        throw new InputError(`${flag} requires a positive integer.`);
      return Number(raw);
    };
    const policy = {
      ...(preset && {
        totalRequestBudget: preset.totalRequestBudget,
        maxResults: preset.maxResults,
        retries: preset.retries,
      }),
      ...config.execution,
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
      signal: interrupt.signal,
    });
    const diagnostics = collectExecutionDiagnostics(result);
    for (const line of diagnostics.errorLines) {
      console.error(line);
    }
    for (const line of diagnostics.providerWarnings) {
      console.error(line);
    }
    if (diagnostics.responseLimitNotice) {
      console.error(diagnostics.responseLimitNotice);
    }
    emit(
      preset && json ? projectSearchResult(result, preset.projection) : result,
      json ? "" : searchText(result),
    );
    return interrupt.signal.aborted
      ? 130
      : result.metadata.status === "complete"
        ? 0
        : result.metadata.status === "partial"
          ? 3
          : 4;
  } catch (error) {
    const invalid = error instanceof InputError;
    const rawMessage = invalid
      ? error.message
      : error instanceof GatewayClientError
        ? `Gateway error (${error.code}): ${error.message}`
        : error instanceof AgentRuntimeError
          ? error.message
          : "Search execution failed.";
    const message = redactSecretText(rawMessage, redactList);
    console.error(message);
    if (json)
      emit(
        {
          schemaVersion: 1,
          error: {
            code: invalid ? "invalid-input" : "execution-error",
            message,
          },
        },
        message,
      );
    return interrupt.signal.aborted ? 130 : invalid ? 2 : 4;
  } finally {
    process.off("SIGINT", cancel);
  }
}
process.exitCode = await main(process.argv.slice(2));
