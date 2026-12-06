import {
  attachSearchableContent,
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  getSearchableContent,
  isValidIsoCalendarDate,
  type FieldState,
  type JobOpportunity,
  type ProviderContext,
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
  if (!signal) {
    return reader.read();
  }
  if (signal.aborted) {
    throw signal.reason ?? new Error("Aborted");
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>(
    (resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error("Aborted"));
      };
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

async function readJson(
  response: Response,
  byteLimit: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!response.body) throw Error();
  const reader = response.body.getReader();
  let bytes = 0,
    text = "";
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
        .finally(() => {
          try {
            reader.releaseLock();
          } catch {
            // Stream lock already released.
          }
        });
    } else {
      await reader.cancel().catch(() => {});
    }
    throw error;
  } finally {
    if (!deferredRelease) {
      try {
        reader.releaseLock();
      } catch {
        // Stream lock already released.
      }
    }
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
export async function requestJson(
  provider: string,
  url: string,
  init: RequestInit,
  ctx: ProviderContext,
  deps: HttpDependencies,
  page: ProviderSearchResult,
): Promise<unknown> {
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

export function cleanText(raw: string) {
  // Provider text is display data. Strip terminal controls and normalize whitespace.
  return raw
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function plainText(html: string) {
  const entities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  const decode = (value: string) =>
    value.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (_, name: string) =>
      name === "#39" ? "'" : entities[name.toLowerCase()]!,
    );
  return cleanText(decode(decode(html)).replace(/<[^<>]*>/g, " "));
}

const TRACKING_QUERY_PARAMS =
  /^(?:utm_[a-z0-9_]+|gclid|fbclid|msclkid|mc_cid|mc_eid|ref|ref_src|trk|trkinfo|lever-origin|lever-source|gh_src|iis|iisn|_ga|_gl)$/i;

export function publicUrl(raw: string) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    return null;
  url.hash = "";
  for (const key of new URLSearchParams(url.search).keys()) {
    if (TRACKING_QUERY_PARAMS.test(key)) url.searchParams.delete(key);
  }
  return url;
}

export function opportunity(
  title: string,
  source: JobOpportunity["sources"][number],
): JobOpportunity {
  return {
    title,
    company: null,
    excerpt: null,
    locations: null,
    remoteEligible: null,
    geoRestrictions: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    updatedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: null,
    language: null,
    sources: [source],
  };
}

export function setFieldState(
  job: JobOpportunity,
  field: string,
  state: FieldState,
) {
  if (!job.fieldStates) job.fieldStates = {};
  job.fieldStates[field] = state;
}

export type PorosEmploymentType = NonNullable<
  JobOpportunity["employmentTypes"]
>[number];

export function normalizeEmploymentType(
  raw: string | null | undefined,
): PorosEmploymentType | null {
  if (!raw) return null;
  const key = cleanText(raw)
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
  if (key === "full-time" || key === "fulltime") return "full-time";
  if (key === "part-time" || key === "parttime") return "part-time";
  if (key === "contract" || key === "contractor") return "contract";
  if (key === "freelance" || key === "freelancer") return "freelance";
  if (key === "contract-to-hire") return "contract-to-hire";
  if (key === "paid-open-source") return "paid-open-source";
  return null;
}

export type PorosSalaryPeriod = NonNullable<
  NonNullable<JobOpportunity["salary"]>["period"]
>;

export function normalizeSalaryPeriod(
  raw: string | null | undefined,
): PorosSalaryPeriod | null {
  if (!raw) return null;
  const key = cleanText(raw).toLowerCase();
  if (["year", "yearly", "annual", "annually", "yr", "pa"].includes(key))
    return "year";
  if (["month", "monthly", "mo"].includes(key)) return "month";
  if (["week", "weekly", "wk"].includes(key)) return "week";
  if (["day", "daily", "per-diem"].includes(key)) return "day";
  if (["hour", "hourly", "hr"].includes(key)) return "hour";
  return null;
}

export function normalizeIsoTimestamp(
  raw: string | null | undefined,
): { timestamp: string; dateOnly: boolean } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!isValidIsoCalendarDate(trimmed)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const iso = trimmed + "T00:00:00Z";
    return Number.isFinite(Date.parse(iso))
      ? { timestamp: iso, dateOnly: true }
      : null;
  }
  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      trimmed,
    ) &&
    Number.isFinite(Date.parse(trimmed))
  ) {
    return { timestamp: trimmed, dateOnly: false };
  }
  return null;
}

/**
 * Populate `excerpt` (capped for display) and attach bounded internal
 * searchable content so keyword matching and relevance scoring can search
 * beyond the truncated display excerpt without exposing raw full text in JSON.
 */
export function applyDescriptionContent(
  job: JobOpportunity,
  description: string,
): void {
  if (!description) return;
  job.excerpt = description.slice(0, 2000) || null;
  attachSearchableContent(job, description);
}

/**
 * Normalize a publication timestamp while preserving date-only precision via
 * `publishedWindow` and original evidence rather than inventing midnight UTC.
 */
export function applyNormalizedPublishedAt(
  job: JobOpportunity,
  raw: string | null | undefined,
  state: FieldState = "confirmed",
): void {
  const parsed = normalizeIsoTimestamp(raw);
  if (!parsed) return;
  job.publishedAt = parsed.timestamp;
  setFieldState(job, "publishedAt", state);
  if (parsed.dateOnly && raw) {
    const dateStr = raw.trim();
    const win = createDateOnlyPublicationWindow(dateStr);
    if (win) job.publishedWindow = win;
    job.sources[0]?.evidence.push({
      field: "publishedAt",
      excerpt: dateStr,
      status: state,
    });
  } else {
    job.publishedWindow = createExactPublicationWindow(parsed.timestamp);
  }
}
