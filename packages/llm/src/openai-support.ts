const MAX_RESPONSE_BYTES = 256 * 1024;

export type LlmUpstreamErrorKind =
  | "unauthorized"
  | "rate-limited"
  | "credit-exhausted"
  | "timeout"
  | "invalid-request"
  | "invalid-response"
  | "unavailable";

export class LlmUpstreamError extends Error {
  readonly kind: LlmUpstreamErrorKind;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly upstreamDispatched: boolean;

  constructor(params: {
    kind: LlmUpstreamErrorKind;
    message: string;
    status?: number;
    retryable: boolean;
    retryAfterMs?: number;
    upstreamDispatched: boolean;
  }) {
    super(params.message);
    this.name = "LlmUpstreamError";
    this.kind = params.kind;
    if (params.status !== undefined) this.status = params.status;
    this.retryable = params.retryable;
    if (params.retryAfterMs !== undefined) {
      this.retryAfterMs = params.retryAfterMs;
    }
    this.upstreamDispatched = params.upstreamDispatched;
  }
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Number(trimmed) * 1000);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, parsed - Date.now()));
  }
  return undefined;
}

async function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw signal.reason ?? new Error("Aborted");
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>(
    (resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error("Aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    },
  );
}

export async function readBoundedJson(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.body) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "Empty LLM response body",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let deferredRelease = false;
  try {
    for (;;) {
      const { done, value } = await readChunkWithSignal(reader, signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new LlmUpstreamError({
          kind: "invalid-response",
          message: "LLM response exceeded size limit",
          retryable: false,
          upstreamDispatched: true,
        });
      }
      text += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(text + decoder.decode());
    } catch {
      throw new LlmUpstreamError({
        kind: "invalid-response",
        message: "LLM returned invalid JSON",
        retryable: false,
        upstreamDispatched: true,
      });
    }
  } catch (error) {
    if (signal.aborted) {
      deferredRelease = true;
      void reader
        .cancel()
        .catch(() => {})
        .finally(() => {
          try {
            reader.releaseLock();
          } catch {
            // Stream lock already released.
          }
        });
    } else {
      await reader.cancel().catch(() => {});
    }
    throw error;
  } finally {
    if (!deferredRelease) {
      try {
        reader.releaseLock();
      } catch {
        // Stream lock already released.
      }
    }
  }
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
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM returned non-JSON expansion output",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM expansion output must be a JSON object",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 1 ||
    keys[0] !== "queries" ||
    !Array.isArray(record.queries)
  ) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM expansion output must contain only a queries array",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  if (record.queries.length > maxQueries) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM returned too many expanded queries",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  const queries: string[] = [];
  for (const item of record.queries) {
    if (typeof item !== "string") {
      throw new LlmUpstreamError({
        kind: "invalid-response",
        message: "LLM expanded query must be a string",
        retryable: false,
        upstreamDispatched: true,
      });
    }
    const trimmed = item
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (!trimmed || trimmed.length > 512 || trimmed.includes(secret)) {
      throw new LlmUpstreamError({
        kind: "invalid-response",
        message: "LLM expanded query failed validation",
        retryable: false,
        upstreamDispatched: true,
      });
    }
    queries.push(trimmed);
  }
  return queries;
}

export function readExpansionContent(payload: unknown): {
  content: string;
  usage: unknown;
} {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "Invalid LLM response envelope",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  const envelope = payload as Record<string, unknown>;
  const choices = envelope.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM response missing choices",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  const firstChoice = choices[0] as Record<string, unknown> | null;
  const message =
    firstChoice && typeof firstChoice === "object"
      ? (firstChoice.message as Record<string, unknown> | null)
      : null;
  const content =
    message && typeof message === "object" ? message.content : undefined;
  if (typeof content !== "string" || !content.trim()) {
    throw new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM response missing message content",
      retryable: false,
      upstreamDispatched: true,
    });
  }
  return { content, usage: envelope.usage };
}

export function parseUsage(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return undefined;
  const usage = raw as Record<string, unknown>;
  const inputTokens =
    typeof usage.prompt_tokens === "number" &&
    Number.isSafeInteger(usage.prompt_tokens) &&
    usage.prompt_tokens >= 0
      ? usage.prompt_tokens
      : null;
  const outputTokens =
    typeof usage.completion_tokens === "number" &&
    Number.isSafeInteger(usage.completion_tokens) &&
    usage.completion_tokens >= 0
      ? usage.completion_tokens
      : null;
  const reportedCost =
    typeof usage.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost >= 0
      ? { amount: usage.cost, currency: "USD" }
      : null;
  if (inputTokens === null && outputTokens === null && reportedCost === null)
    return undefined;
  return {
    inputTokens,
    outputTokens,
    reportedCost,
  };
}

export function mapLlmStatusError(response: Response): LlmUpstreamError {
  const status = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
  if (status === 401 || status === 403) {
    return new LlmUpstreamError({
      kind: "unauthorized",
      message: "LLM upstream status " + status,
      status,
      retryable: false,
      upstreamDispatched: true,
    });
  }
  if (status === 402) {
    return new LlmUpstreamError({
      kind: "credit-exhausted",
      message: "LLM upstream status " + status,
      status,
      retryable: false,
      retryAfterMs,
      upstreamDispatched: true,
    });
  }
  if (status === 429) {
    return new LlmUpstreamError({
      kind: "rate-limited",
      message: "LLM upstream status " + status,
      status,
      retryable: true,
      retryAfterMs,
      upstreamDispatched: true,
    });
  }
  if (status === 408) {
    return new LlmUpstreamError({
      kind: "timeout",
      message: "LLM upstream status " + status,
      status,
      retryable: true,
      retryAfterMs,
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
  if (status >= 300 && status < 400) {
    return new LlmUpstreamError({
      kind: "invalid-response",
      message: "LLM upstream redirect " + status,
      status,
      retryable: false,
      upstreamDispatched: true,
    });
  }
  return new LlmUpstreamError({
    kind: "invalid-request",
    message: "LLM upstream status " + status,
    status,
    retryable: false,
    upstreamDispatched: true,
  });
}
