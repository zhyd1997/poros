import { HOSTED_EXECUTION_BOUNDS, type SearchProvider } from "@workspace/core";
import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";
import {
  findBuiltInProvider,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import type { ProviderCredentials } from "../credentials/resolver.js";

const MAX_PROVIDER_SOURCES_OPTION = 20;
const MAX_THEIRSTACK_COUNTRY_CODES = 50;
const MAX_PAGE_CURSOR_NUMBER = 10_000;
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;

const VALID_WEB_DISCOVERY_SCOPES = new Set([
  "ats",
  "career-sites",
  "job-boards",
  "community",
  "open-source",
  "web",
  "custom",
]);

const ARRAY_OPTION_LIMITS: ReadonlyArray<{
  readonly providers: readonly string[];
  readonly key: string;
  readonly max: number;
  readonly label: string;
}> = [
  {
    providers: ["greenhouse"],
    key: "boards",
    max: GATEWAY_LIMITS.maxGreenhouseBoards,
    label: "Greenhouse boards",
  },
  {
    providers: ["jobo", "jobspipe"],
    key: "sources",
    max: MAX_PROVIDER_SOURCES_OPTION,
    label: "Provider sources",
  },
  {
    providers: ["theirstack"],
    key: "countryCodes",
    max: MAX_THEIRSTACK_COUNTRY_CODES,
    label: "TheirStack countryCodes",
  },
];

function enforceProviderOptionBounds(
  providerId: string,
  options: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!options) return undefined;
  const sanitized = { ...options };
  for (const rule of ARRAY_OPTION_LIMITS) {
    if (!rule.providers.includes(providerId)) continue;
    const value = sanitized[rule.key];
    if (Array.isArray(value) && value.length > rule.max) {
      throw new TypeError(
        `${rule.label} option exceeds maximum limit (${rule.max}).`,
      );
    }
  }
  const maxPage = HOSTED_EXECUTION_BOUNDS.maxProviderPageSize;
  if (
    providerId === "mock" &&
    typeof sanitized.pageSize === "number" &&
    sanitized.pageSize > maxPage
  ) {
    throw new TypeError("Mock pageSize exceeds hosted page size limit.");
  }
  if (
    (providerId === "exa" || providerId === "firecrawl") &&
    typeof sanitized.maxResultsPerQuery === "number" &&
    sanitized.maxResultsPerQuery > maxPage
  ) {
    sanitized.maxResultsPerQuery = maxPage;
  }
  return sanitized;
}

function validateGreenhouseCursor(
  cursor: string,
  options: Record<string, unknown> | undefined,
): void {
  const boards = Array.isArray(options?.boards)
    ? (options.boards as string[])
    : [];
  const [token, after, extra] = cursor.split(":");
  if (extra !== undefined || !token || !boards.includes(token)) {
    throw new TypeError("Invalid Greenhouse pagination cursor.");
  }
  if (after === undefined) return;
  const afterId = Number(after);
  if (
    !Number.isSafeInteger(afterId) ||
    afterId <= 0 ||
    cursor !== `${token}:${afterId}`
  ) {
    throw new TypeError("Invalid Greenhouse pagination cursor.");
  }
}

function validateNumericCursor(
  cursor: string,
  minValue: number,
  label: string,
): void {
  const pageNum = Number(cursor);
  if (
    !Number.isSafeInteger(pageNum) ||
    pageNum < minValue ||
    pageNum > MAX_PAGE_CURSOR_NUMBER ||
    String(pageNum) !== cursor
  ) {
    throw new TypeError(`Invalid ${label} pagination cursor.`);
  }
}

function validateUnitScope(
  providerId: string,
  unit: { readonly id: string; readonly group?: string } | undefined,
  options: Record<string, unknown> | undefined,
): void {
  if (unit?.group === undefined) return;
  if (providerId !== "exa" && providerId !== "firecrawl") {
    throw new TypeError(
      "Execution unit groups are not supported by this provider.",
    );
  }
  if (!VALID_WEB_DISCOVERY_SCOPES.has(unit.group)) {
    throw new TypeError("Invalid web discovery execution unit scope.");
  }
  const configuredScopes = Array.isArray(options?.scopes)
    ? (options.scopes as string[])
    : undefined;
  if (configuredScopes && !configuredScopes.includes(unit.group)) {
    throw new TypeError(
      "Execution unit scope is not permitted by configured provider scopes.",
    );
  }
}

export function instantiateGatewaySearchProvider(params: {
  providerId: string;
  options: Record<string, unknown> | undefined;
  credentials: ProviderCredentials;
  fetchImpl: typeof fetch;
  now: () => Date;
}): SearchProvider {
  const descriptor = findBuiltInProvider(params.providerId);
  if (!descriptor) {
    throw new TypeError("Unknown search provider.");
  }
  const sanitizedOptions = enforceProviderOptionBounds(
    params.providerId,
    params.options,
  );
  const deps: ProviderRuntimeDependencies = {
    fetch: params.fetchImpl,
    now: params.now,
    maxResponseBytes: GATEWAY_LIMITS.maxResponseBodyBytes,
    resolveCredential: (envName) => params.credentials.values[envName],
  };
  return descriptor.create(sanitizedOptions, deps);
}

/**
 * Validate provider options, pagination cursor, and execution unit against
 * strict provider-specific rules BEFORE secret resolution or quota reservation.
 */
export function validateGatewaySearchInput(params: {
  providerId: string;
  input: {
    readonly followUp?: import("@workspace/core").FollowUp;
    readonly cursor: string | null;
    readonly limit: number;
    readonly unit?: { readonly id: string; readonly group?: string };
    readonly options?: Record<string, unknown>;
  };
  fetchImpl: typeof fetch;
  now: () => Date;
}): void {
  const adapter = instantiateGatewaySearchProvider({
    providerId: params.providerId,
    options: params.input.options,
    credentials: { kind: "none", values: {} },
    fetchImpl: params.fetchImpl,
    now: params.now,
  });
  const { cursor, followUp } = params.input;
  if (followUp) {
    const policy = adapter[followUp.kind];
    if (
      !policy ||
      followUp.urls.length >
        Math.min(params.input.limit, policy.maxCandidates) ||
      !followUp.urls.every(policy.accepts)
    ) {
      throw new TypeError("Invalid follow-up request");
    }
  }
  if (cursor !== null) {
    if (CONTROL_CHAR_PATTERN.test(cursor)) {
      throw new TypeError("Pagination cursor contains invalid characters.");
    }
    if (!adapter.capabilities.pagination) {
      throw new TypeError("Provider does not support pagination cursors.");
    }
    if (params.providerId === "greenhouse") {
      validateGreenhouseCursor(cursor, params.input.options);
    } else if (params.providerId === "jobo") {
      validateNumericCursor(cursor, 1, "Jobo");
    } else if (
      params.providerId === "theirstack" ||
      params.providerId === "mock"
    ) {
      validateNumericCursor(cursor, 0, "numeric");
    }
  }
  validateUnitScope(params.providerId, params.input.unit, params.input.options);
}
