import type { McpWorkerBindings } from "../types.js";

export const metadataPath = "/.well-known/oauth-protected-resource/mcp";

export function issuer(env: McpWorkerBindings): string {
  const value = env.MCP_OAUTH_ISSUER;
  if (
    !value ||
    !URL.canParse(value) ||
    new URL(value).origin !== value ||
    (!value.startsWith("https://") &&
      !(
        env.MCP_ENV === "local" &&
        new URL(value).protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname)
      ))
  ) {
    throw new Error("Invalid OAuth issuer");
  }
  return value;
}

export function ttl(
  raw: string | undefined,
  fallback: number,
  maximum: number,
): number {
  const seconds = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > maximum) {
    throw new Error("Invalid OAuth TTL");
  }
  return seconds;
}

export function dcrLimit(
  raw: string | undefined,
  fallback: number,
  maximum = 1000,
): number {
  const limit = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new Error("Invalid OAuth DCR limit");
  }
  return limit;
}

export async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
