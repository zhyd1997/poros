import type { SearchResult } from "@workspace/core";
import { redactSecretText } from "@workspace/gateway-contracts";
import { AgentRuntimeError } from "./config.js";

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface FitSearchResultOptions {
  readonly maxResponseBytes: number;
  /**
   * Optional custom wire-size measurer (e.g., to include MCP `content[].text`,
   * `structuredContent`, JSON-RPC envelope, and SSE framing overhead).
   * Defaults to UTF-8 byte length of `JSON.stringify(candidate)`.
   */
  readonly measureBytes?: (candidate: SearchResult) => number;
  readonly secrets?: readonly string[];
}

function buildLimitedCandidate(
  result: SearchResult,
  keepCount: number,
  maxResponseBytes: number,
): SearchResult {
  const originalCount = result.opportunities.length;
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
        limited: true,
        reason: "response-byte-limit",
        maxResponseBytes,
        originalCount,
        returnedCount: keepCount,
        omittedCount: originalCount - keepCount,
      },
    },
  };
}

function buildOversizedErrorDetails(
  result: SearchResult,
  maxResponseBytes: number,
  minimumResponseBytes: number,
): Record<string, unknown> {
  const originalCount = result.opportunities.length;
  return {
    executionId: result.metadata.executionId,
    status: result.metadata.status,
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
 * Deterministically fit a Core `SearchResult` within `maxResponseBytes` without
 * re-ranking, stripping fields from retained opportunities, or issuing any
 * additional upstream requests.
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
export function fitSearchResultToByteLimit(
  result: SearchResult,
  options: FitSearchResultOptions,
): SearchResult {
  const { maxResponseBytes, secrets = [] } = options;
  const measure =
    options.measureBytes ??
    ((candidate: SearchResult) => utf8ByteLength(JSON.stringify(candidate)));

  if (measure(result) <= maxResponseBytes) {
    return result;
  }

  const originalCount = result.opportunities.length;
  const zeroCandidate = buildLimitedCandidate(result, 0, maxResponseBytes);
  const zeroBytes = measure(zeroCandidate);

  if (zeroBytes > maxResponseBytes) {
    throw new AgentRuntimeError({
      code: "RESPONSE_TOO_LARGE",
      message: redactSecretText(
        `Search response exceeded configured byte ceiling (${maxResponseBytes} bytes) and could not fit even after omitting all ${originalCount} opportunities. Execution status and usage are preserved in error details; do not automatically rerun this search.`,
        secrets,
      ),
      status: 500,
      details: buildOversizedErrorDetails(result, maxResponseBytes, zeroBytes),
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
    const candidate = buildLimitedCandidate(result, mid, maxResponseBytes);
    if (measure(candidate) <= maxResponseBytes) {
      bestCandidate = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return bestCandidate;
}
