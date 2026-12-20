import { parseArgs } from "node:util";
import { InputError } from "./config.js";

export const help = `Usage: poros <command> [options]

  search [query]       Search selected providers
  providers list       Show provider capabilities and configuration
  config validate      Check the configuration offline
  version              Print the Poros CLI version

  --config FILE              Read JSON configuration (default: ./poros.json)
  --execution-mode MODE      Select execution mode: direct (default) or gateway
  --format human|json        Select output format (default: human)
  --providers IDS            Select comma-separated provider IDs for this search
  --since DURATION           Require a posting date within Nm, Nh, or Nd
  --remote                   Require remote eligibility
  --location VALUE           Filter by location (comma-separated)
  --employment-type T        Filter by employment type (comma-separated)
  --visa-sponsorship         Require visa sponsorship
  --include-unknown          Include uncertain candidates with unknown/inferred eligibility
  --confirmed-only           Require confirmed matches only (exclude inferred and unknown)
  --limit N                  Return at most N final opportunities
  --max-candidates N         Retrieve at most N candidates across providers before ranking
  --page-size N              Request up to N candidates per upstream provider page
  --version, -v              Print the Poros CLI version
  --help, -h                 Show command help

Offline example: poros search "Frontend" --providers mock --format json`;

const CLI_OPTIONS = {
  config: { type: "string" },
  "execution-mode": { type: "string" },
  format: { type: "string" },
  providers: { type: "string" },
  since: { type: "string" },
  remote: { type: "boolean" },
  location: { type: "string" },
  "employment-type": { type: "string" },
  "visa-sponsorship": { type: "boolean" },
  "include-unknown": { type: "boolean" },
  "confirmed-only": { type: "boolean" },
  limit: { type: "string" },
  "max-candidates": { type: "string" },
  "page-size": { type: "string" },
  version: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
} as const;

type ParsedValues = ReturnType<
  typeof parseArgs<{ options: typeof CLI_OPTIONS }>
>["values"];

const SEARCH_ONLY_KEYS: readonly (keyof ParsedValues)[] = [
  "providers",
  "since",
  "remote",
  "location",
  "employment-type",
  "visa-sponsorship",
  "include-unknown",
  "confirmed-only",
  "limit",
  "max-candidates",
  "page-size",
];

function validateGlobalFlags(values: ParsedValues): void {
  if (
    values.format !== undefined &&
    values.format !== "human" &&
    values.format !== "json"
  ) {
    throw new InputError("Use --format human or --format json.");
  }
  const mode = values["execution-mode"];
  if (mode !== undefined && mode !== "direct" && mode !== "gateway") {
    throw new InputError(
      "Use --execution-mode direct or --execution-mode gateway.",
    );
  }
}

function hasSearchOnlyFlags(values: ParsedValues): boolean {
  return SEARCH_ONLY_KEYS.some((key) => {
    const val = values[key];
    return typeof val === "boolean" ? val : val !== undefined;
  });
}

const SUBCOMMANDS: Readonly<Record<string, "list" | "validate">> = {
  "providers list": "list",
  "config validate": "validate",
};

function resolveCliCommand(
  positionals: string[],
  values: ParsedValues,
  hasArgs: boolean,
) {
  const [first, second, ...rest] = positionals;
  if (values.help || !hasArgs) return { command: "help" as const, values };
  if (values.version || (first === "version" && !second && !rest.length)) {
    return { command: "version" as const, values };
  }
  if (first === "search" && !rest.length) {
    return { command: "search" as const, query: second, values };
  }
  if (hasSearchOnlyFlags(values)) {
    throw new InputError("Search options require the search command.");
  }
  const sub = !rest.length ? SUBCOMMANDS[`${first} ${second}`] : undefined;
  if (sub) return { command: sub, values };
  throw new InputError(
    "Unknown command or extra argument. Quote multiword queries and use poros --help.",
  );
}

export function parse(argv: string[]) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: CLI_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch {
    throw new InputError(
      "Invalid option or missing option value. Use poros --help.",
    );
  }
  validateGlobalFlags(args.values);
  return resolveCliCommand(args.positionals, args.values, argv.length > 0);
}

export function sinceDate(value: string, now: number) {
  const match = /^([1-9]\d*)(m|h|d)$/.exec(value);
  if (match) {
    const unit =
      match[2] === "m" ? 60000 : match[2] === "h" ? 3600000 : 86400000;
    const date = new Date(now - Number(match[1]) * unit);
    if (Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 0) {
      return date.toISOString();
    }
  }
  throw new InputError("Use a positive duration such as --since 48h.");
}
