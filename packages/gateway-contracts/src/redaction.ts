import { getSearchableContent, type JobOpportunity } from "@workspace/core";
import { GATEWAY_LIMITS } from "./schemas.js";

const MIN_SECRET_LENGTH = 4;

export function normalizeSecrets(
  secrets: readonly (string | null | undefined)[],
): string[] {
  const unique = new Set<string>();
  for (const value of secrets) {
    if (typeof value === "string" && value.length >= MIN_SECRET_LENGTH) {
      unique.add(value);
    }
  }
  return [...unique];
}

export function containsAnySecret(
  value: unknown,
  secrets: readonly string[],
  seen: Set<object> = new Set(),
): boolean {
  if (!secrets.length || value === null || value === undefined) return false;
  if (typeof value === "string") {
    return secrets.some((secret) => value.includes(secret));
  }
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  const searchable = getSearchableContent(value);
  if (searchable && secrets.some((secret) => searchable.includes(secret))) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.some((item) => containsAnySecret(item, secrets, seen));
  }
  for (const [k, v] of Object.entries(value)) {
    if (secrets.some((secret) => k.includes(secret))) return true;
    if (containsAnySecret(v, secrets, seen)) return true;
  }
  return false;
}

export function redactSecretText(
  text: string,
  secrets: readonly string[],
): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH && result.includes(secret)) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return result;
}

export interface SanitizedOpportunitiesResult {
  opportunities: JobOpportunity[];
  searchableContents: Record<string, string>;
  redactedCount: number;
}

function sanitizeSearchableText(raw: string): string {
  return raw
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, GATEWAY_LIMITS.maxSearchableContentChars);
}

/**
 * Filter out any opportunity whose serialized fields or internal searchable
 * content contain a resolved secret, and extract bounded clean searchable
 * contents keyed by opportunity index for parity across the Gateway boundary.
 */
export function sanitizeOpportunitiesForGateway(
  opportunities: readonly JobOpportunity[],
  rawSecrets: readonly (string | null | undefined)[],
): SanitizedOpportunitiesResult {
  const secrets = normalizeSecrets(rawSecrets);
  const clean: JobOpportunity[] = [];
  const searchableContents: Record<string, string> = {};
  let redactedCount = 0;

  for (const job of opportunities) {
    if (containsAnySecret(job, secrets)) {
      redactedCount++;
      continue;
    }
    const index = clean.length;
    clean.push(job);
    const searchable = getSearchableContent(job);
    if (searchable) {
      if (secrets.some((secret) => searchable.includes(secret))) {
        // Belt-and-suspenders: never emit tainted searchable text.
        continue;
      }
      const cleaned = sanitizeSearchableText(searchable);
      if (cleaned) {
        searchableContents[String(index)] = cleaned;
      }
    }
  }

  return { opportunities: clean, searchableContents, redactedCount };
}
