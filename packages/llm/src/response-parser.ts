import {
  LlmUpstreamError,
  type LlmUpstreamErrorKind,
} from "./stream-reader.js";

function invalidResponse(message: string): LlmUpstreamError {
  return new LlmUpstreamError({
    kind: "invalid-response",
    message,
    retryable: false,
    upstreamDispatched: true,
  });
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Number(trimmed) * 1000);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, parsed - Date.now()));
}

const STATUS_MAP: Readonly<
  Record<number, { kind: LlmUpstreamErrorKind; retryable: boolean }>
> = {
  401: { kind: "unauthorized", retryable: false },
  402: { kind: "credit-exhausted", retryable: false },
  403: { kind: "unauthorized", retryable: false },
  408: { kind: "timeout", retryable: true },
  429: { kind: "rate-limited", retryable: true },
};

export function mapLlmStatusError(response: Response): LlmUpstreamError {
  const status = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
  const direct = STATUS_MAP[status];
  if (direct) {
    return new LlmUpstreamError({
      kind: direct.kind,
      message: "LLM upstream status " + status,
      status,
      retryable: direct.retryable,
      ...(status === 401 || status === 403 ? {} : { retryAfterMs }),
      upstreamDispatched: true,
    });
  }
  if (status >= 500) {
    return new LlmUpstreamError({
      kind: "unavailable",
      message: "LLM upstream status " + status,
      status,
      retryable: [500, 502, 503, 504].includes(status),
      retryAfterMs,
      upstreamDispatched: true,
    });
  }
  const isRedirect = status >= 300 && status < 400;
  return new LlmUpstreamError({
    kind: isRedirect ? "invalid-response" : "invalid-request",
    message: isRedirect
      ? "LLM upstream redirect " + status
      : "LLM upstream status " + status,
    status,
    retryable: false,
    upstreamDispatched: true,
  });
}

function sanitizeExpandedQuery(item: unknown, secret: string): string {
  if (typeof item !== "string") {
    throw invalidResponse("LLM expanded query must be a string");
  }
  const trimmed = item
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes(secret)) {
    throw invalidResponse("LLM expanded query failed validation");
  }
  return trimmed;
}

export function parseExpansionContent(
  content: string,
  maxQueries: number,
  secret: string,
): string[] {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw invalidResponse("LLM returned non-JSON expansion output");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidResponse("LLM expansion output must be a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 1 ||
    keys[0] !== "queries" ||
    !Array.isArray(record.queries)
  ) {
    throw invalidResponse(
      "LLM expansion output must contain only a queries array",
    );
  }
  if (record.queries.length > maxQueries) {
    throw invalidResponse("LLM returned too many expanded queries");
  }
  return record.queries.map((item) => sanitizeExpandedQuery(item, secret));
}

function readSafeTokenInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function parseUsage(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const usage = raw as Record<string, unknown>;
  const inputTokens = readSafeTokenInt(usage.prompt_tokens);
  const outputTokens = readSafeTokenInt(usage.completion_tokens);
  const reportedCost =
    typeof usage.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost >= 0
      ? { amount: usage.cost, currency: "USD" }
      : null;
  if (inputTokens === null && outputTokens === null && reportedCost === null) {
    return undefined;
  }
  return { inputTokens, outputTokens, reportedCost };
}

export function extractChoiceContent(payload: unknown): {
  content: string;
  usage: ReturnType<typeof parseUsage>;
} {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw invalidResponse("Invalid LLM response envelope");
  }
  const envelope = payload as Record<string, unknown>;
  const choices = envelope.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw invalidResponse("LLM response missing choices");
  }
  const firstChoice = choices[0] as Record<string, unknown> | null;
  const message =
    firstChoice && typeof firstChoice === "object"
      ? (firstChoice.message as Record<string, unknown> | null)
      : null;
  const content =
    message && typeof message === "object" ? message.content : undefined;
  if (typeof content !== "string" || !content.trim()) {
    throw invalidResponse("LLM response missing message content");
  }
  return { content, usage: parseUsage(envelope.usage) };
}
