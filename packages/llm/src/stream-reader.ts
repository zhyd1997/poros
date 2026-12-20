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

const MAX_RESPONSE_BYTES = 256 * 1024;

function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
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
  });
}

function releaseQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // Stream lock already released.
  }
}

function invalidResponse(message: string): LlmUpstreamError {
  return new LlmUpstreamError({
    kind: "invalid-response",
    message,
    retryable: false,
    upstreamDispatched: true,
  });
}

export async function readBoundedJson(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.body) throw invalidResponse("Empty LLM response body");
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
        throw invalidResponse("LLM response exceeded size limit");
      }
      text += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(text + decoder.decode());
    } catch {
      throw invalidResponse("LLM returned invalid JSON");
    }
  } catch (error) {
    if (signal.aborted) {
      deferredRelease = true;
      void reader
        .cancel()
        .catch(() => {})
        .finally(() => releaseQuietly(reader));
    } else {
      await reader.cancel().catch(() => {});
    }
    throw error;
  } finally {
    if (!deferredRelease) releaseQuietly(reader);
  }
}
