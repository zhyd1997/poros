import type {
  JobOpportunity,
  ProviderContext,
  ProviderSearchResult,
  SearchError,
} from "@workspace/core";

export interface HttpDependencies {
  fetch?: typeof fetch;
  now?: () => Date;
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

const maxBytes = 4 * 1024 * 1024;
async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw Error();
  const reader = response.body.getReader();
  let bytes = 0,
    text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw Error();
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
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
  if (status === 429) return "rate-limited";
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
    return await readJson(response);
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
export function publicUrl(raw: string) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    return null;
  url.hash = "";
  for (const key of new URLSearchParams(url.search).keys()) {
    if (!["gh_jid", "jobId", "job_id"].includes(key))
      url.searchParams.delete(key);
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
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    seniority: null,
    language: null,
    sources: [source],
  };
}
