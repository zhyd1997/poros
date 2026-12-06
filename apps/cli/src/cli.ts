import {
  SearchEngine,
  searchRequestSchema,
  type SearchResult,
} from "@workspace/core";
import { help, parse, sinceDate } from "./args.js";
import { assemble, InputError, loadConfig, selection } from "./config.js";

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
  for (const { job, score } of result.opportunities) {
    const sources = [...new Set(job.sources.map((s) => s.provider))].join(", ");
    lines.push(
      terminal(
        [job.title, job.company, ...(job.locations ?? [])]
          .filter(Boolean)
          .join(" · "),
      ),
      "  " + sources + " · score " + score.toFixed(2),
      "  " + terminal(job.applicationUrl ?? job.sources[0]!.url),
    );
  }
  return lines.join("\n");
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
  try {
    const { command, values, ...args } = parse(argv);
    json = values.format === "json";
    if (command === "help") {
      emit({ schemaVersion: 1, help }, help);
      return 0;
    }
    const config = await loadConfig(values.config, command === "validate");
    const { registry, catalog, expanders } = assemble(config);
    if (command === "list") {
      emit(
        { schemaVersion: 1, providers: catalog },
        catalog
          .map(
            (p) =>
              `${p.id}${p.fixture ? " (fixture)" : ""} · ${p.enabled ? "enabled" : "disabled"} · credentials ${p.credentials} · ${p.ready ? "ready" : "setup needed"} · pagination ${p.capabilities.pagination ? "yes" : "no"} · filters ${p.capabilities.filters.join(", ") || "none"}`,
          )
          .join("\n"),
      );
      return 0;
    }
    if (command === "validate") {
      emit({ schemaVersion: 1, valid: true }, "Configuration is valid.");
      return 0;
    }
    const providers = selection(values.providers, catalog);
    if (
      providers.includes("exa") &&
      !catalog.find((p) => p.id === "exa")?.ready
    )
      console.error("Exa requires EXA_API_KEY in the runtime environment.");
    const filters = { ...config.request?.filters };
    if (values.remote) filters.remote = true;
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
    const policy = { ...config.execution };
    if (values.limit !== undefined) {
      if (
        !/^[1-9]\d*$/.test(values.limit) ||
        !Number.isSafeInteger(Number(values.limit))
      )
        throw new InputError("--limit requires a positive integer.");
      policy.maxResults = Number(values.limit);
    }
    const engine = new SearchEngine(registry, undefined, expanders);
    const llm = config.llm && {
      provider: config.llm.provider,
      model: config.llm.model,
    };
    const result = await engine.search(request.data, {
      providers,
      policy,
      llm,
      signal: interrupt.signal,
    });
    for (const issue of result.errors)
      console.error((issue.provider ?? "query-expansion") + " — " + issue.code);
    for (const p of result.metadata.providers)
      if (p.status !== "complete")
        console.error(
          p.provider + " — " + p.status + " (" + p.stopReason + ")",
        );
    emit(result, json ? "" : searchText(result));
    return interrupt.signal.aborted
      ? 130
      : result.metadata.status === "complete"
        ? 0
        : result.metadata.status === "partial"
          ? 3
          : 4;
  } catch (error) {
    const invalid = error instanceof InputError;
    const message = invalid ? error.message : "Search execution failed.";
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
