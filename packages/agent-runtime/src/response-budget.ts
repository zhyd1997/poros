import { redactSecretText } from "@workspace/gateway-contracts";
import { AgentRuntimeError } from "./config.js";
import type {
  ProjectedSearchResult,
  ResponseProjection,
} from "./projection.js";

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface FitSearchResultOptions<
  T extends ProjectedSearchResult = ProjectedSearchResult,
> {
  readonly maxResponseBytes: number;
  readonly requestedMaxResponseBytes?: number;
  readonly projection?: ResponseProjection;
  /**
   * Optional custom wire-size measurer (e.g., to include MCP `content[].text`,
   * `structuredContent`, JSON-RPC envelope, and SSE framing overhead).
   * Defaults to UTF-8 byte length of `JSON.stringify(candidate)`.
   */
  readonly measureBytes?: (candidate: T) => number;
  readonly secrets?: readonly string[];
}

function buildLimitedCandidate<T extends ProjectedSearchResult>(
  result: T,
  keepCount: number,
  options: {
    readonly maxResponseBytes: number;
    readonly requestedMaxResponseBytes?: number;
    readonly projection?: ResponseProjection;
    readonly serializedBytes?: number;
  },
): T {
  const originalCount = result.opportunities.length;
  const includeExtended =
    options.requestedMaxResponseBytes !== undefined ||
    options.projection !== undefined;
  return {
    ...result,
    opportunities: result.opportunities.slice(0, keepCount),
    metadata: {
      ...result.metadata,
      counts: {
        ...result.metadata.counts,
        returned: keepCount,
      },
      responseLimit: {
        limited: true as const,
        reason: "response-byte-limit" as const,
        maxResponseBytes: options.maxResponseBytes,
        ...(includeExtended && options.requestedMaxResponseBytes !== undefined
          ? { requestedMaxResponseBytes: options.requestedMaxResponseBytes }
          : {}),
        ...(includeExtended && options.serializedBytes !== undefined
          ? { serializedBytes: options.serializedBytes }
          : {}),
        ...(includeExtended && options.projection !== undefined
          ? { projection: options.projection }
          : {}),
        originalCount,
        returnedCount: keepCount,
        omittedCount: originalCount - keepCount,
      },
    },
  };
}

function buildOversizedErrorDetails(
  result: ProjectedSearchResult,
  maxResponseBytes: number,
  minimumResponseBytes: number,
  projection?: ResponseProjection,
): Record<string, unknown> {
  const originalCount = result.opportunities.length;
  return {
    executionId: result.metadata.executionId,
    status: result.metadata.status,
    ...(projection ? { projection } : {}),
    maxResponseBytes,
    minimumResponseBytes,
    counts: {
      retrieved: result.metadata.counts.retrieved,
      valid: result.metadata.counts.valid,
      unique: result.metadata.counts.unique,
      filteredOut: result.metadata.counts.filteredOut,
      originalCount,
      returned: 0,
      omitted: originalCount,
    },
    usage: result.metadata.usage,
    providerCount: result.metadata.providers.length,
    errorCount: result.errors.length,
    providers: result.metadata.providers.slice(0, 16).map((p) => ({
      provider: p.provider,
      status: p.status,
      stopReason: p.stopReason,
      retrieved: p.retrieved,
      valid: p.valid,
      requests: p.usage.requests,
    })),
  };
}

/**
 * Deterministically fit a Core or projected search result within
 * `maxResponseBytes` without re-ranking, truncating raw serialized JSON, or
 * issuing additional upstream requests.
 *
 * - If the complete result fits, returns it unchanged (zero additive fields).
 * - Otherwise selects the longest top-ranked prefix of complete opportunities
 *   that fits, updates `metadata.counts.returned`, preserves `metadata.status`,
 *   provider diagnostics, errors, and usage accounting, and attaches explicit
 *   `metadata.responseLimit` metadata.
 * - If even 0 opportunities cannot fit within `maxResponseBytes`, throws a
 *   bounded structured `AgentRuntimeError` (`RESPONSE_TOO_LARGE`) preserving
 *   available execution and usage accounting in `error.details`.
 */
export function fitSearchResultToByteLimit<T extends ProjectedSearchResult>(
  result: T,
  options: FitSearchResultOptions<T>,
): T {
  const {
    maxResponseBytes,
    requestedMaxResponseBytes,
    projection,
    secrets = [],
  } = options;
  const measure =
    options.measureBytes ??
    ((candidate: T) => utf8ByteLength(JSON.stringify(candidate)));

  if (measure(result) <= maxResponseBytes) {
    return result;
  }

  const includeExtended =
    requestedMaxResponseBytes !== undefined || projection !== undefined;

  const makeCandidate = (keepCount: number): T => {
    const base = buildLimitedCandidate(result, keepCount, {
      maxResponseBytes,
      requestedMaxResponseBytes,
      projection,
      ...(includeExtended ? { serializedBytes: maxResponseBytes } : {}),
    });
    if (!includeExtended) return base;
    // Two-pass exact measurement when serializedBytes is included so the
    // reported byte length never causes the candidate to exceed the budget.
    const measured = measure(base);
    const refined = buildLimitedCandidate(result, keepCount, {
      maxResponseBytes,
      requestedMaxResponseBytes,
      projection,
      serializedBytes: measured,
    });
    const finalBytes = measure(refined);
    if (finalBytes === measured) return refined;
    return buildLimitedCandidate(result, keepCount, {
      maxResponseBytes,
      requestedMaxResponseBytes,
      projection,
      serializedBytes: finalBytes,
    });
  };

  const originalCount = result.opportunities.length;
  const zeroCandidate = makeCandidate(0);
  const zeroBytes = measure(zeroCandidate);

  if (zeroBytes > maxResponseBytes) {
    throw new AgentRuntimeError({
      code: "RESPONSE_TOO_LARGE",
      message: redactSecretText(
        `Search response exceeded configured byte ceiling (${maxResponseBytes} bytes) and could not fit even after omitting all ${originalCount} opportunities. Execution status and usage are preserved in error details; do not automatically rerun this search.`,
        secrets,
      ),
      status: 500,
      details: buildOversizedErrorDetails(
        result,
        maxResponseBytes,
        zeroBytes,
        projection,
      ),
    });
  }

  if (originalCount === 0) {
    return zeroCandidate;
  }

  let lo = 0;
  let hi = originalCount - 1;
  let bestCandidate = zeroCandidate;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = makeCandidate(mid);
    if (measure(candidate) <= maxResponseBytes) {
      bestCandidate = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return bestCandidate;
}
