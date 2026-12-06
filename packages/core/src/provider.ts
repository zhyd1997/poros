import { z } from "zod";
import {
  providerId,
  upstreamFilterKeySchema,
  type SearchFilters,
  type SearchQuery,
  type UpstreamFilterKey,
} from "./request.js";
import type { JobOpportunity, SearchError, UsageMetrics } from "./result.js";

const capabilitiesSchema = z
  .strictObject({
    pagination: z.boolean(),
    filters: z.array(upstreamFilterKeySchema),
    /**
     * Subset of `filters` whose upstream implementation preserves candidates with
     * unknown or inferred values. Filters omitted from this list are withheld from
     * upstream pushdown when `unknownPolicy` is `"include"` so local evaluation
     * can retain uncertain matches.
     */
    inclusiveSafeFilters: z.array(upstreamFilterKeySchema).optional(),
  })
  .refine(
    ({ filters, inclusiveSafeFilters }) =>
      !inclusiveSafeFilters ||
      inclusiveSafeFilters.every((key) => filters.includes(key)),
    "inclusiveSafeFilters must be a subset of filters",
  );
export type ProviderCapabilities = z.infer<typeof capabilitiesSchema>;
export interface ProviderContext {
  cursor: string | null;
  limit: number;
  signal: AbortSignal;
}
export interface ProviderSearchResult {
  opportunities: JobOpportunity[];
  nextCursor: string | null;
  errors: SearchError[];
  usage: UsageMetrics;
}
export interface SearchProvider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  searchPage(
    query: SearchQuery,
    context: ProviderContext,
  ): Promise<ProviderSearchResult>;
}

export interface FilterPushdownPlan {
  upstream: SearchFilters;
  localOnly: UpstreamFilterKey[];
  withheldForRecall: UpstreamFilterKey[];
}

/**
 * Partition request filters into upstream-safe pushdown filters vs local-only
 * filters. Under `unknownPolicy: "include"`, upstream filters that are not
 * explicitly marked inclusive-safe are withheld to prevent upstream APIs from
 * dropping candidates with unknown or inferred eligibility.
 */
export function planFilterPushdown(
  filters: SearchFilters,
  capabilities: ProviderCapabilities,
): FilterPushdownPlan {
  const inclusive = filters.unknownPolicy === "include";
  const supported = new Set(capabilities.filters);
  const inclusiveSafe = new Set(capabilities.inclusiveSafeFilters ?? []);
  const upstreamEntries: [string, unknown][] = [];
  const localOnly: UpstreamFilterKey[] = [];
  const withheldForRecall: UpstreamFilterKey[] = [];

  for (const [key, value] of Object.entries(filters)) {
    if (key === "unknownPolicy" || value === undefined) continue;
    const filterKey = key as UpstreamFilterKey;
    if (!supported.has(filterKey)) {
      localOnly.push(filterKey);
      continue;
    }
    if (inclusive && !inclusiveSafe.has(filterKey)) {
      withheldForRecall.push(filterKey);
      localOnly.push(filterKey);
      continue;
    }
    upstreamEntries.push([key, value]);
  }

  return {
    upstream: Object.fromEntries(upstreamEntries) as SearchFilters,
    localOnly,
    withheldForRecall,
  };
}

/** Retain the original filters on the request for post-retrieval enforcement. */
export function supportedFilters(
  filters: SearchFilters,
  capabilities: ProviderCapabilities,
): SearchFilters {
  return planFilterPushdown(filters, capabilities).upstream;
}

export class ProviderRegistryError extends Error {
  constructor(readonly code: "duplicate-provider" | "unknown-provider") {
    super(code);
  }
}

export class ProviderRegistry {
  readonly #providers = new Map<string, SearchProvider>();
  register(provider: SearchProvider): void {
    providerId.parse(provider.id);
    capabilitiesSchema.parse(provider.capabilities);
    if (this.#providers.has(provider.id))
      throw new ProviderRegistryError("duplicate-provider");
    this.#providers.set(provider.id, provider);
  }
  get(id: string): SearchProvider {
    const provider = this.#providers.get(id);
    if (!provider) throw new ProviderRegistryError("unknown-provider");
    return provider;
  }
  list(): SearchProvider[] {
    return [...this.#providers.values()];
  }
}
