import { raceWithSignal } from "@workspace/agent-runtime";
import {
  containsAnySecret,
  normalizeSecrets,
} from "@workspace/gateway-contracts";

export const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const STRICT_CONTENT_LENGTH = /^\d+$/;

export function parseStrictContentLength(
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

function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stalledPossible: boolean,
): Promise<void> | void {
  if (stalledPossible) {
    // Do not let a stalled cancel() block past lifecycle deadline or abort.
    void reader
      .cancel()
      .catch(() => {})
      .finally(() => {
        try {
          reader.releaseLock();
        } catch {
          // Lock already released.
        }
      });
    return;
  }
  return reader
    .cancel()
    .catch(() => {})
    .finally(() => {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
    });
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
    void request.body?.cancel().catch(() => {});
    return { ok: false, reason: "aborted" };
  }

  const cl = parseStrictContentLength(request.headers.get("content-length"));
  if (cl.present) {
    if (!cl.valid) {
      void request.body?.cancel().catch(() => {});
      return { ok: false, reason: "invalid-content-length", status: 400 };
    }
    if (cl.value > maxBytes) {
      void request.body?.cancel().catch(() => {});
      return { ok: false, reason: "too-large", status: 413 };
    }
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let deferredRelease = false;

  try {
    for (;;) {
      const { done, value } = await raceWithSignal(reader.read(), signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        deferredRelease = true;
        await cancelReaderSafely(reader, false);
        return { ok: false, reason: "too-large", status: 413 };
      }
      chunks.push(value);
    }
    if (signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    return { ok: true, bytes: mergeChunks(chunks, total) };
  } catch {
    deferredRelease = true;
    if (signal?.aborted) {
      cancelReaderSafely(reader, true);
      return { ok: false, reason: "aborted" };
    }
    await cancelReaderSafely(reader, false);
    return { ok: false, reason: "stream-error", status: 400 };
  } finally {
    if (!deferredRelease) {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
    }
  }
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
    void response.body?.cancel().catch(() => {});
    return { ok: false, reason: "aborted" };
  }

  if (NULL_BODY_STATUSES.has(response.status) || response.body === null) {
    if (response.body !== null) {
      void response.body.cancel().catch(() => {});
    }
    return { ok: true, bytes: null };
  }

  const cl = parseStrictContentLength(response.headers.get("content-length"));
  if (cl.present && cl.valid && cl.value > maxBytes) {
    void response.body.cancel().catch(() => {});
    return { ok: false, reason: "too-large" };
  }

  const normalizedSecrets = normalizeSecrets(options.secrets);
  const maxSecretLen = normalizedSecrets.reduce(
    (max, secret) => Math.max(max, secret.length),
    0,
  );
  const overlapLen = Math.max(0, maxSecretLen - 1);
  const decoder =
    normalizedSecrets.length > 0 ? new TextDecoder("utf-8") : undefined;
  let tail = "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let deferredRelease = false;

  try {
    for (;;) {
      const { done, value } = await raceWithSignal(reader.read(), signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        deferredRelease = true;
        await cancelReaderSafely(reader, false);
        return { ok: false, reason: "too-large" };
      }

      if (decoder) {
        const decoded = decoder.decode(value, { stream: true });
        if (decoded.length > 0) {
          const window = tail + decoded;
          if (containsAnySecret(window, normalizedSecrets)) {
            deferredRelease = true;
            await cancelReaderSafely(reader, false);
            return { ok: false, reason: "secret-detected" };
          }
          tail = overlapLen > 0 ? window.slice(-overlapLen) : "";
        }
      }

      chunks.push(value);
    }

    if (signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    if (decoder) {
      const flushed = decoder.decode();
      if (
        flushed.length > 0 &&
        containsAnySecret(tail + flushed, normalizedSecrets)
      ) {
        return { ok: false, reason: "secret-detected" };
      }
    }

    if (total === 0 && response.status === 202) {
      return { ok: true, bytes: null };
    }

    return { ok: true, bytes: mergeChunks(chunks, total) };
  } catch {
    deferredRelease = true;
    if (signal?.aborted) {
      cancelReaderSafely(reader, true);
      return { ok: false, reason: "aborted" };
    }
    await cancelReaderSafely(reader, false);
    return { ok: false, reason: "stream-error" };
  } finally {
    if (!deferredRelease) {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
    }
  }
}
