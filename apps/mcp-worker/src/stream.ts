import { raceWithSignal } from "@workspace/agent-runtime";
import {
  containsAnySecret,
  normalizeSecrets,
} from "@workspace/gateway-contracts";

export const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const STRICT_CONTENT_LENGTH = /^\d+$/;

function parseStrictContentLength(
  header: string | null,
):
  | { present: false }
  | { present: true; valid: true; value: number }
  | { present: true; valid: false } {
  if (header === null) return { present: false };
  const trimmed = header.trim();
  if (!STRICT_CONTENT_LENGTH.test(trimmed)) {
    return { present: true, valid: false };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { present: true, valid: false };
  }
  return { present: true, valid: true, value };
}

function mergeChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (total === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function releaseLockQuietly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): void {
  try {
    reader.releaseLock();
  } catch {
    // Lock already released.
  }
}

function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stalledPossible: boolean,
): Promise<void> | void {
  const cancellation = reader
    .cancel()
    .catch(() => {})
    .finally(() => releaseLockQuietly(reader));
  if (stalledPossible) {
    // Do not let a stalled cancel() block past lifecycle deadline or abort.
    void cancellation;
    return;
  }
  return cancellation;
}

interface SecretWindowScanner {
  scanChunk(chunk: Uint8Array): boolean;
  flush(): boolean;
}

function createSecretWindowScanner(
  secrets: readonly string[],
): SecretWindowScanner | undefined {
  const normalizedSecrets = normalizeSecrets(secrets);
  if (normalizedSecrets.length === 0) return undefined;
  const maxSecretLen = normalizedSecrets.reduce(
    (max, secret) => Math.max(max, secret.length),
    0,
  );
  const overlapLen = Math.max(0, maxSecretLen - 1);
  const decoder = new TextDecoder("utf-8");
  let tail = "";

  return {
    scanChunk(chunk: Uint8Array): boolean {
      const decoded = decoder.decode(chunk, { stream: true });
      if (decoded.length === 0) return false;
      const window = tail + decoded;
      if (containsAnySecret(window, normalizedSecrets)) return true;
      tail = overlapLen > 0 ? window.slice(-overlapLen) : "";
      return false;
    },
    flush(): boolean {
      const flushed = decoder.decode();
      return (
        flushed.length > 0 &&
        containsAnySecret(tail + flushed, normalizedSecrets)
      );
    },
  };
}

type StreamReadOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly total: number }
  | {
      readonly ok: false;
      readonly reason:
        | "too-large"
        | "secret-detected"
        | "aborted"
        | "stream-error";
    };

function checkChunkFailure(
  total: number,
  maxBytes: number,
  chunk: Uint8Array,
  scanner?: SecretWindowScanner,
): "too-large" | "secret-detected" | null {
  if (total > maxBytes) return "too-large";
  if (scanner?.scanChunk(chunk)) return "secret-detected";
  return null;
}

async function handleStreamError(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<StreamReadOutcome> {
  if (signal?.aborted) {
    cancelReaderSafely(reader, true);
    return { ok: false, reason: "aborted" };
  }
  await cancelReaderSafely(reader, false);
  return { ok: false, reason: "stream-error" };
}

async function readStreamChunksBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
  scanner?: SecretWindowScanner,
): Promise<StreamReadOutcome> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let deferredRelease = false;

  try {
    for (;;) {
      const { done, value } = await raceWithSignal(reader.read(), signal);
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      const failure = checkChunkFailure(total, maxBytes, value, scanner);
      if (failure) {
        deferredRelease = true;
        await cancelReaderSafely(reader, false);
        return { ok: false, reason: failure };
      }
      chunks.push(value);
    }
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (scanner?.flush()) return { ok: false, reason: "secret-detected" };
    return { ok: true, bytes: mergeChunks(chunks, total), total };
  } catch {
    deferredRelease = true;
    return handleStreamError(reader, signal);
  } finally {
    if (!deferredRelease) releaseLockQuietly(reader);
  }
}

export type BoundedRequestBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | {
      readonly ok: false;
      readonly reason: "too-large";
      readonly status: 413;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid-content-length" | "stream-error";
      readonly status: 400;
    }
  | {
      readonly ok: false;
      readonly reason: "aborted";
    };

function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null): void {
  void body?.cancel().catch(() => {});
}

function validateRequestContentLength(
  request: Request,
  maxBytes: number,
): Exclude<BoundedRequestBodyResult, { ok: true }> | null {
  const cl = parseStrictContentLength(request.headers.get("content-length"));
  if (!cl.present) return null;
  if (!cl.valid) {
    cancelBodyQuietly(request.body);
    return { ok: false, reason: "invalid-content-length", status: 400 };
  }
  if (cl.value > maxBytes) {
    cancelBodyQuietly(request.body);
    return { ok: false, reason: "too-large", status: 413 };
  }
  return null;
}

/**
 * Incrementally read a Request body enforcing UTF-8/raw byte bounds, strict
 * Content-Length validation (never trusting Content-Length alone), cancellation,
 * and lifecycle deadlines without stalling indefinitely on slow streams.
 */
export async function readBoundedRequestBody(
  request: Request,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BoundedRequestBodyResult> {
  if (signal?.aborted) {
    cancelBodyQuietly(request.body);
    return { ok: false, reason: "aborted" };
  }

  const headerError = validateRequestContentLength(request, maxBytes);
  if (headerError) return headerError;

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const outcome = await readStreamChunksBounded(request.body, maxBytes, signal);
  if (outcome.ok) return { ok: true, bytes: outcome.bytes };
  if (outcome.reason === "too-large") {
    return { ok: false, reason: "too-large", status: 413 };
  }
  if (outcome.reason === "aborted") {
    return { ok: false, reason: "aborted" };
  }
  return { ok: false, reason: "stream-error", status: 400 };
}

export type BoundedMcpResponseResult =
  | { readonly ok: true; readonly bytes: Uint8Array | null }
  | {
      readonly ok: false;
      readonly reason:
        | "too-large"
        | "secret-detected"
        | "aborted"
        | "stream-error";
    };

export interface ConsumeBoundedMcpResponseOptions {
  readonly maxBytes: number;
  readonly secrets: readonly string[];
  readonly signal?: AbortSignal;
}

/**
 * Incrementally consume an MCP SDK `Response` body while enforcing:
 * - UTF-8 raw byte ceilings (cancelling the reader immediately when exceeded),
 * - sliding tail-overlap secret scanning across arbitrary stream chunk
 *   boundaries (including multi-byte UTF-8 characters split across chunks),
 * - lifecycle deadline and abort-signal racing so stalled streams cannot hang,
 * - clean handling of empty-body and notification responses (`202`, `204`, `null`).
 */
export async function consumeBoundedMcpResponse(
  response: Response,
  options: ConsumeBoundedMcpResponseOptions,
): Promise<BoundedMcpResponseResult> {
  const { maxBytes, signal } = options;

  if (signal?.aborted) {
    cancelBodyQuietly(response.body);
    return { ok: false, reason: "aborted" };
  }

  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    cancelBodyQuietly(response.body);
    return { ok: true, bytes: null };
  }

  const cl = parseStrictContentLength(response.headers.get("content-length"));
  if (cl.present && cl.valid && cl.value > maxBytes) {
    cancelBodyQuietly(response.body);
    return { ok: false, reason: "too-large" };
  }

  const scanner = createSecretWindowScanner(options.secrets);
  const outcome = await readStreamChunksBounded(
    response.body,
    maxBytes,
    signal,
    scanner,
  );
  if (!outcome.ok) return outcome;
  if (outcome.total === 0 && response.status === 202) {
    return { ok: true, bytes: null };
  }
  return { ok: true, bytes: outcome.bytes };
}
