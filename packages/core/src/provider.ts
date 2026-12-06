import { z } from "zod";
import {
  providerId,
  upstreamFilterKeySchema,
  type SearchFilters,
  type SearchQuery,
} from "./request.js";
import type { JobOpportunity, SearchError, UsageMetrics } from "./result.js";

const capabilitiesSchema = z.strictObject({
  pagination: z.boolean(),
  filters: z.array(upstreamFilterKeySchema),
});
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

/** Retain the original filters on the request for post-retrieval enforcement. */
export function supportedFilters(
  filters: SearchFilters,
  capabilities: ProviderCapabilities,
): SearchFilters {
  return Object.fromEntries(
    Object.entries(filters).filter(([key]) =>
      capabilities.filters.some((supported) => supported === key),
    ),
  );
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
