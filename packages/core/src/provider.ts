import type { FollowUp, FollowUpPolicy, Observation } from "./follow-up.js";
import { z } from "zod";
import {
  EXECUTION_LIMITS,
  employmentType,
  providerId,
  queryText,
  text,
  upstreamFilterKeySchema,
  type SearchFilters,
  type SearchQuery,
  type UpstreamFilterKey,
} from "./request.js";
import type { JobOpportunity, SearchError, UsageMetrics } from "./result.js";

const capabilitiesSchema = z
  .strictObject({
    pagination: z.boolean(),
    supportedEmploymentTypes: z.array(employmentType).optional(),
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

export interface ProviderExecutionUnit {
  /** Stable identifier unique within a provider's execution plan. */
  id: string;
  /** Optional provider-defined logical scope/partition name for fair allocation and reporting. */
  group?: string;
  /** Query text and upstream-supported filters for this execution unit. */
  query: SearchQuery;
  /** Priority tier (0 = primary/original query, 1+ = expanded variants). Defaults to 0. */
  priority?: number;
  /** Optional provider-opaque metadata passed back via `ProviderContext.unit`. */
  metadata?: Record<string, unknown>;
}

export interface ProviderExecutionPlan {
  /** Optional execution strategy identifier (e.g., "combined" or "per-scope"). */
  strategy?: string;
  /** Optional ordered list of configured scopes/groups reported by the provider. */
  groups?: readonly string[];
  /** Bounded execution units in deterministic order. */
  units: ProviderExecutionUnit[];
}

export interface ProviderPlanningContext {
  /** Original query followed by any distinct expanded query variants (with upstream-safe filters). */
  queries: readonly SearchQuery[];
  /** Structural upper bound on planned execution units for this provider. */
  maxUnits: number;
}

export interface ProviderUnitContext {
  id: string;
  group?: string;
  metadata?: Record<string, unknown>;
}

export interface ProviderContext {
  followUp?: FollowUp;
  cursor: string | null;
  limit: number;
  signal: AbortSignal;
  /** Optional effective per-attempt timeout in ms (already clamped to remaining deadline). */
  timeoutMs?: number;
  unit?: ProviderUnitContext;
}
export interface ProviderSearchResult {
  seeds?: string[];
  observations?: Observation[];
  upstreamTotal?: number;
  opportunities: JobOpportunity[];
  nextCursor: string | null;
  errors: SearchError[];
  usage: UsageMetrics;
}
export interface SearchProvider {
  readonly discovery?: FollowUpPolicy;
  readonly enrichment?: FollowUpPolicy;
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  planExecution?(context: ProviderPlanningContext): ProviderExecutionPlan;
  searchPage(
    query: SearchQuery,
    context: ProviderContext,
  ): Promise<ProviderSearchResult>;
}

const executionUnitSchema = z.strictObject({
  id: text.max(128),
  group: text.max(64).optional(),
  query: z.strictObject({
    text: queryText,
    filters: z.record(z.string(), z.unknown()),
  }),
  priority: z.int().nonnegative().max(1000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const executionPlanSchema = z.strictObject({
  strategy: text.max(64).optional(),
  groups: z.array(text.max(64)).min(1).max(32).optional(),
  units: z
    .array(executionUnitSchema)
    .min(1)
    .max(EXECUTION_LIMITS.maxPlannedUnitsPerProvider),
});

/**
 * Validate a provider-supplied execution plan to prevent malformed units or
 * uncontrolled request amplification before dispatch.
 */
export function validateProviderExecutionPlan(
  raw: ProviderExecutionPlan,
  maxUnits: number = EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
): ProviderExecutionPlan {
  const parsed = executionPlanSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TypeError("Invalid provider execution plan");
  }
  const effectiveMax = Math.min(
    maxUnits,
    EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
  );
  if (parsed.data.units.length > effectiveMax) {
    throw new TypeError("Provider execution plan exceeds maximum unit limit");
  }
  const seenIds = new Set<string>();
  const units: ProviderExecutionUnit[] = [];
  for (const unit of parsed.data.units) {
    if (seenIds.has(unit.id)) {
      throw new TypeError("Duplicate execution unit id: " + unit.id);
    }
    seenIds.add(unit.id);
    units.push({
      id: unit.id,
      ...(unit.group !== undefined ? { group: unit.group } : {}),
      query: {
        text: unit.query.text,
        filters: unit.query.filters as SearchFilters,
      },
      ...(unit.priority !== undefined ? { priority: unit.priority } : {}),
      ...(unit.metadata !== undefined ? { metadata: unit.metadata } : {}),
    });
  }
  return {
    ...(parsed.data.strategy !== undefined
      ? { strategy: parsed.data.strategy }
      : {}),
    ...(parsed.data.groups !== undefined
      ? { groups: [...new Set(parsed.data.groups)] }
      : {}),
    units,
  };
}

export const filterCapabilityModeSchema = z.enum([
  "hybrid",
  "conditional-upstream",
  "local-only",
  "unsupported",
]);
export type FilterCapabilityMode = z.infer<typeof filterCapabilityModeSchema>;

export interface FilterPushdownPlan {
  upstream: SearchFilters;
  /** All filters enforced locally without upstream pushdown (includes withheldForRecall for backward compatibility). */
  localOnly: UpstreamFilterKey[];
  /** Subset of localOnly that the provider genuinely does not support upstream. */
  unsupportedLocalOnly: UpstreamFilterKey[];
  /** Filters supported upstream by the provider, withheld only because unknownPolicy='include' requires recall of unknown values. */
  withheldForRecall: UpstreamFilterKey[];
  /** Per-filter semantic mode for each requested filter key. */
  filterModes: Partial<Record<UpstreamFilterKey, FilterCapabilityMode>>;
}

/**
 * Describe how each Poros filter key is supported by a provider:
 * - `"hybrid"`: pushed upstream AND validated locally (also safe under `unknownPolicy: "include"` if in `inclusiveSafeFilters`).
 * - `"conditional-upstream"`: pushed upstream under `"strict"` / `"confirmed-only"` (with local validation), withheld to local-only under `unknownPolicy: "include"` to preserve unknown-value recall.
 * - `"local-only"`: not supported upstream by this provider; enforced deterministically in Poros Core.
 */
export function describeProviderFilterCapabilities(
  capabilities: ProviderCapabilities,
): Record<UpstreamFilterKey, FilterCapabilityMode> {
  const supported = new Set(capabilities.filters);
  const inclusiveSafe = new Set(capabilities.inclusiveSafeFilters ?? []);
  const modes = {} as Record<UpstreamFilterKey, FilterCapabilityMode>;
  for (const key of upstreamFilterKeySchema.options) {
    if (!supported.has(key)) {
      modes[key] = "local-only";
    } else if (inclusiveSafe.has(key)) {
      modes[key] = "hybrid";
    } else {
      modes[key] = "conditional-upstream";
    }
  }
  return modes;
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
  if (
    capabilities.supportedEmploymentTypes &&
    filters.employmentTypes?.some(
      (t) => !capabilities.supportedEmploymentTypes!.includes(t),
    )
  ) {
    supported.delete("employmentTypes");
  }
  const upstreamEntries: [string, unknown][] = [];
  const localOnly: UpstreamFilterKey[] = [];
  const unsupportedLocalOnly: UpstreamFilterKey[] = [];
  const withheldForRecall: UpstreamFilterKey[] = [];
  const filterModes: Partial<Record<UpstreamFilterKey, FilterCapabilityMode>> =
    {};

  for (const [key, value] of Object.entries(filters)) {
    if (key === "unknownPolicy" || value === undefined) continue;
    const filterKey = key as UpstreamFilterKey;
    if (!supported.has(filterKey)) {
      localOnly.push(filterKey);
      unsupportedLocalOnly.push(filterKey);
      filterModes[filterKey] = "local-only";
      continue;
    }
    if (inclusive && !inclusiveSafe.has(filterKey)) {
      withheldForRecall.push(filterKey);
      localOnly.push(filterKey);
      filterModes[filterKey] = "conditional-upstream";
      continue;
    }
    upstreamEntries.push([key, value]);
    filterModes[filterKey] = inclusiveSafe.has(filterKey) ? "hybrid" : "hybrid";
  }

  return {
    upstream: Object.fromEntries(upstreamEntries) as SearchFilters,
    localOnly,
    unsupportedLocalOnly,
    withheldForRecall,
    filterModes,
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
