import { utf8ByteLength } from "@workspace/agent-runtime";
import { redactSecretText } from "@workspace/gateway-contracts";

export function sanitizeLine(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function sliceToUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const adjusted =
      mid > 0 &&
      text.charCodeAt(mid - 1) >= 0xd800 &&
      text.charCodeAt(mid - 1) <= 0xdbff
        ? mid - 1
        : mid;
    if (utf8ByteLength(text.slice(0, adjusted)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  const end =
    lo > 0 &&
    text.charCodeAt(lo - 1) >= 0xd800 &&
    text.charCodeAt(lo - 1) <= 0xdbff
      ? lo - 1
      : lo;
  return text.slice(0, end);
}

export function boundText(
  text: string,
  maxChars: number,
  secrets: readonly string[],
  maxBytes?: number,
): string {
  const redacted = redactSecretText(text, secrets);
  const suffix =
    "\n[Summary abridged for text display; full structured data is in structuredContent.]";
  const withinChars = redacted.length <= maxChars;
  const withinBytes =
    maxBytes === undefined || utf8ByteLength(redacted) <= maxBytes;
  if (withinChars && withinBytes) return redacted;

  let candidate = redacted.slice(0, Math.max(64, maxChars - suffix.length));
  if (maxBytes !== undefined) {
    const suffixBytes = utf8ByteLength(suffix);
    if (maxBytes <= suffixBytes) return sliceToUtf8Bytes(redacted, maxBytes);
    candidate = sliceToUtf8Bytes(candidate, maxBytes - suffixBytes);
  }
  return candidate.trimEnd() + suffix;
}
