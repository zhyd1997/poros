const ALLOWED_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "application/json",
  "application/ld+json",
  "text/plain",
];

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "instance-data",
  "ip6-localhost",
  "ip6-loopback",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".localdomain",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
];

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_OR_HEX_HOST = /^(?:0x[0-9a-f]+|\d+)$/i;

/**
 * Strict SSRF guard for optional public-page publication verification.
 * Permits only public HTTPS URLs on the default port without credentials,
 * IP literals, loopback, private, link-local, or internal hostnames.
 */
export function isSafePublicVerificationUrl(raw: string): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.port) return null;

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) return null;
  if (host.startsWith("[") || host.includes(":")) return null;
  if (IPV4_LITERAL.test(host) || NUMERIC_OR_HEX_HOST.test(host)) return null;
  if (BLOCKED_HOSTNAMES.has(host)) return null;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return null;
  }
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      host,
    )
  ) {
    return null;
  }
  return url;
}

export function isAllowedContentType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_CONTENT_TYPES.includes(mediaType);
}

export async function readBoundedText(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: false });
  try {
    for (;;) {
      if (signal.aborted) {
        void reader.cancel().catch(() => {});
        return null;
      }
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) {
        // Take the prefix within byteLimit so oversized HTML pages still yield <head> JSON-LD safely.
        const allowed = value.byteLength - (bytes - byteLimit);
        if (allowed > 0) {
          text += decoder.decode(value.subarray(0, allowed), { stream: false });
        }
        await reader.cancel().catch(() => {});
        return text;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch {
    void reader.cancel().catch(() => {});
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released.
    }
  }
}
