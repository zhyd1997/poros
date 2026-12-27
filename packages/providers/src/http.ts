import {
  getSearchableContent,
  type JobOpportunity,
  type ProviderContext,
  type ProviderSearchResult,
  type SearchError,
} from "@workspace/core";

export {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
  cleanRequisitionId,
  cleanText,
  normalizeEmploymentType,
  normalizeIsoTimestamp,
  normalizeSalaryPeriod,
  opportunity,
  plainText,
  publicUrl,
  setFieldState,
  type PorosEmploymentType,
  type PorosSalaryPeriod,
} from "./http/normalize.js";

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

export interface RequestJsonOptions {
  provider: string;
  url: string;
  init: RequestInit;
  ctx: ProviderContext;
  deps: HttpDependencies;
  page: ProviderSearchResult;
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
  if (!page.errors.some((e) => e.code === code)) {
    page.errors.push({
      provider,
      code,
      message: "Provider " + code,
      retryable,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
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
      s.employerRequisitionId,
      ...s.evidence.map((e) => e.excerpt),
    ]),
  ];
  return values.some(
    (value) => typeof value === "string" && value.includes(secret),
  );
}

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const HARD_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function resolveResponseByteLimit(configured?: number): number {
  if (
    typeof configured === "number" &&
    Number.isSafeInteger(configured) &&
    configured >= 1024
  ) {
    return Math.min(configured, HARD_MAX_RESPONSE_BYTES);
  }
  return DEFAULT_MAX_RESPONSE_BYTES;
}

async function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) throw signal.reason ?? new Error("Aborted");
  return new Promise<ReadableStreamReadResult<Uint8Array>>(
    (resolve, reject) => {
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
    },
  );
}

function releaseQuietly(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    reader.releaseLock();
  } catch {
    // Stream lock already released.
  }
}

async function readJson(
  response: Response,
  byteLimit: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!response.body) throw Error();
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
      if (bytes > byteLimit) throw Error();
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (signal?.aborted) {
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

function retryDelay(header: string | null, now: Date) {
  if (header === null) return undefined;
  const ms = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now.getTime();
  return Number.isFinite(ms)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, ms))
    : undefined;
}

function statusCode(status: number): SearchError["code"] {
  if (status === 429 || status === 402) return "rate-limited";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 408) return "timeout";
  if (status >= 500) return "unavailable";
  if (status >= 300 && status < 400) return "invalid-response";
  return "invalid-request";
}

// Only adapters construct upstream URLs. Redirects and HTTP error bodies never enter results.
export async function requestJson(req: RequestJsonOptions): Promise<unknown> {
  const { provider, url, init, ctx, deps, page } = req;
  if (ctx.signal.aborted) {
    fail(page, provider, "cancelled");
    return;
  }
  let response: Response;
  try {
    page.usage.requests++;
    response = await (deps.fetch ?? fetch)(url, {
      ...init,
      signal: ctx.signal,
      redirect: "manual",
      credentials: "omit",
    });
  } catch {
    fail(
      page,
      provider,
      ctx.signal.aborted ? "cancelled" : "unavailable",
      !ctx.signal.aborted,
    );
    return;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    fail(
      page,
      provider,
      statusCode(status),
      status === 429 || status === 408 || [500, 502, 503, 504].includes(status),
      retryDelay(
        response.headers.get("retry-after"),
        deps.now?.() ?? new Date(),
      ),
    );
    return;
  }
  try {
    return await readJson(
      response,
      resolveResponseByteLimit(deps.maxResponseBytes),
      ctx.signal,
    );
  } catch {
    fail(page, provider, ctx.signal.aborted ? "cancelled" : "invalid-response");
    return;
  }
}
