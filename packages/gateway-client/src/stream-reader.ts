import { ResponseSizeLimitError } from "./errors.js";

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function abortReasonOf(signal: AbortSignal): unknown {
  return (
    signal.reason ?? new DOMException("Gateway request aborted", "AbortError")
  );
}

export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReasonOf(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReasonOf(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function sanitizeRequestId(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return SAFE_REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function parseRetryAfterHeader(
  header: string | null,
  nowMs: number,
): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Number(trimmed) * 1000);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, parsed - nowMs));
}

function releaseQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // Stream lock already released.
  }
}

export async function readBoundedText(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw abortReasonOf(signal);
  }
  if (!response.body) throw new Error("Empty Gateway response body");
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let deferredRelease = false;
  try {
    for (;;) {
      const { done, value } = await raceWithSignal(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) throw new ResponseSizeLimitError();
      text += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) throw abortReasonOf(signal);
    return text + decoder.decode();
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

export async function readBoundedJson(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<unknown> {
  return JSON.parse(await readBoundedText(response, byteLimit, signal));
}
