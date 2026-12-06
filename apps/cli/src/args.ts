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

export function parse(argv: string[]) {
  const options = {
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
  let args;
  try {
    args = parseArgs({
      args: argv,
      options,
      allowPositionals: true,
      strict: true,
    });
  } catch {
    throw new InputError(
      "Invalid option or missing option value. Use poros --help.",
    );
  }
  const { values, positionals } = args;
  if (values.format !== undefined && !["human", "json"].includes(values.format))
    throw new InputError("Use --format human or --format json.");
  if (
    values["execution-mode"] !== undefined &&
    !["direct", "gateway"].includes(values["execution-mode"])
  )
    throw new InputError(
      "Use --execution-mode direct or --execution-mode gateway.",
    );
  const [first, second, ...rest] = positionals;
  if (values.help || !argv.length) return { command: "help" as const, values };
  if (values.version || (first === "version" && !second && !rest.length))
    return { command: "version" as const, values };
  if (first === "search" && !rest.length)
    return { command: "search" as const, query: second, values };
  if (
    values.providers !== undefined ||
    values.since !== undefined ||
    values.remote ||
    values.location !== undefined ||
    values["employment-type"] !== undefined ||
    values["visa-sponsorship"] ||
    values["include-unknown"] ||
    values["confirmed-only"] ||
    values.limit !== undefined ||
    values["max-candidates"] !== undefined ||
    values["page-size"] !== undefined
  )
    throw new InputError("Search options require the search command.");
  if (!rest.length && first === "providers" && second === "list")
    return { command: "list" as const, values };
  if (!rest.length && first === "config" && second === "validate")
    return { command: "validate" as const, values };
  throw new InputError(
    "Unknown command or extra argument. Quote multiword queries and use poros --help.",
  );
}
export function sinceDate(value: string, now: number) {
  const match = /^([1-9]\d*)(m|h|d)$/.exec(value);
  if (match) {
    const unit =
      match[2] === "m" ? 60000 : match[2] === "h" ? 3600000 : 86400000;
    const date = new Date(now - Number(match[1]) * unit);
    if (Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 0)
      return date.toISOString();
  }
  throw new InputError("Use a positive duration such as --since 48h.");
}
