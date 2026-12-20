import {
  getSearchableContent,
  type JobOpportunity,
  type ProviderSearchResult,
  type SearchError,
} from "@workspace/core";

export type CredentialResolver = (
  name: string,
) => string | undefined | Promise<string | undefined>;

export function environmentCredentialResolver(
  env: Readonly<Record<string, string | undefined>>,
): CredentialResolver {
  return (name) => env[name];
}

export interface HttpDependencies {
  fetch?: typeof fetch;
  now?: () => Date;
  maxResponseBytes?: number;
}

export interface ProviderRuntimeDependencies extends HttpDependencies {
  resolveCredential?: CredentialResolver;
}

export function newPage(): ProviderSearchResult {
  return {
    opportunities: [],
    nextCursor: null,
    errors: [],
    usage: {
      requests: 0,
      retries: 0,
      modelInvocations: 0,
      inputTokens: null,
      outputTokens: null,
      reportedCost: null,
      estimatedCost: null,
    },
  };
}

export function fail(
  page: ProviderSearchResult,
  provider: string,
  code: SearchError["code"],
  retryable = false,
  retryAfterMs?: number,
) {
  if (!page.errors.some((e) => e.code === code))
    page.errors.push({
      provider,
      code,
      message: "Provider " + code,
      retryable,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  return page;
}

export async function resolveApiKey(
  deps: ProviderRuntimeDependencies,
  envNames: readonly string[],
): Promise<string | null> {
  if (!deps.resolveCredential) return null;
  for (const name of envNames) {
    let key: string | undefined;
    try {
      key = await deps.resolveCredential(name);
    } catch {
      return null;
    }
    if (typeof key === "string" && /^[!-~]+$/.test(key)) return key;
  }
  return null;
}

export function containsSecret(job: JobOpportunity, secret: string): boolean {
  if (!secret) return false;
  const values: (string | null | undefined)[] = [
    job.title,
    job.company,
    job.excerpt,
    getSearchableContent(job),
    job.applicationUrl,
    job.seniority,
    job.language,
    ...(job.locations ?? []),
    ...(job.geoRestrictions ?? []),
    ...(job.geoEligibility?.originalWording ?? []),
    ...(job.requiredSkills ?? []),
    ...(job.timezones ?? []),
    ...(job.workingHourOverlap ?? []),
    ...job.sources.flatMap((s) => [
      s.url,
      s.postingId,
      ...s.evidence.map((e) => e.excerpt),
    ]),
  ];
  return values.some(
    (value) => typeof value === "string" && value.includes(secret),
  );
}
