import { z } from "zod";
import type { ProviderSearchResult } from "@workspace/core";
import { cleanText, fail, publicUrl } from "./http.js";
import { appendSafeOpportunity, type EvidenceItem } from "./http/mapping.js";
import {
  buildWebOpportunity,
  candidateMatchesPlan,
  classifyCandidate,
  isUrlAllowedByPlan,
  type DiscoveryPlan,
  type WebSearchScope,
} from "./web-discovery.js";
import { isSafePublicVerificationUrl } from "./verification/url-guard.js";
import { isIndividualAtsPostingUrl } from "./web-discovery/domains.js";
const resultSchema = z.object({
  title: z.string().nullish(),
  url: z.string(),
  publishedDate: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  text: z.string().nullish(),
});

function seedFor(
  classification: ReturnType<typeof classifyCandidate>,
  url: URL,
  title: string,
  activePlan: DiscoveryPlan,
): { skip: true; seed?: string } {
  const landing =
    classification.kind === "career-landing-page" ||
    classification.kind === "listing-page";
  const recruiting =
    classification.originType === "ats" ||
    /careers?|jobs?|openings|positions|join-us|hiring|招聘/i.test(
      url.pathname + " " + title,
    );
  return landing && recruiting && acceptsUrl(url.href, activePlan)
    ? { skip: true, seed: url.href }
    : { skip: true };
}
function mapSingleExaRow(
  raw: unknown,
  activePlan: DiscoveryPlan,
  requestedScope: WebSearchScope | undefined,
  retrievedAt: string,
):
  | { invalid: true }
  | { skip: true; seed?: string }
  | { job: ReturnType<typeof buildWebOpportunity> } {
  const item = resultSchema.safeParse(raw);
  if (!item.success) return { invalid: true };
  const {
    url: rawUrl,
    title: rawTitle,
    highlights,
    text,
    publishedDate,
  } = item.data;
  const url = publicUrl(rawUrl);
  if (!url || !isUrlAllowedByPlan(url, activePlan)) return { skip: true };
  const title = cleanText(rawTitle ?? "");
  if (!title) return { invalid: true };
  const excerpt = cleanText(
    highlights?.length ? highlights.join(" ") : (text ?? ""),
  );
  const classification = classifyCandidate({ url, title, text: excerpt });
  if (!candidateMatchesPlan(classification, activePlan)) {
    return seedFor(classification, url, title, activePlan);
  }
  const extraEvidence: EvidenceItem[] =
    publishedDate && cleanText(publishedDate)
      ? [
          {
            field: "indexed_at",
            excerpt: cleanText(publishedDate),
            status: "unknown",
          },
        ]
      : [];
  return {
    job: buildWebOpportunity({
      provider: "exa",
      url,
      title,
      excerpt,
      retrievedAt,
      classification,
      ...(requestedScope ? { discoveryScope: requestedScope } : {}),
      extraEvidence,
    }),
  };
}

export function mapExaResults(params: {
  seedLimit?: number;
  parent?: string;
  results: readonly unknown[];
  activePlan: DiscoveryPlan;
  requestedScope?: WebSearchScope;
  retrievedAt: string;
  key: string;
  limit: number;
  page: ProviderSearchResult;
}): void {
  for (const raw of params.results) {
    const mapped = mapSingleExaRow(
      raw,
      params.activePlan,
      params.requestedScope,
      params.retrievedAt,
    );
    if ("invalid" in mapped) {
      fail(params.page, "exa", "invalid-response");
      continue;
    }
    if ("skip" in mapped) {
      addSeed(params, mapped.seed);
      continue;
    }
    if (
      params.parent &&
      !acceptChild(params.parent, mapped.job.sources[0]!, params)
    )
      continue;
    if (
      appendSafeOpportunity(
        params.page,
        "exa",
        mapped.job,
        params.key,
        params.limit,
      )
    ) {
      break;
    }
  }
}

export function acceptsUrl(raw: string, plan: DiscoveryPlan) {
  const url = isSafePublicVerificationUrl(raw);
  return Boolean(
    url &&
    raw.length <= 1024 &&
    !url.search &&
    !url.hash &&
    isUrlAllowedByPlan(url, plan) &&
    !/(?:^|\/)(?:auth|token|login|signin|private|account|profile|password|reset|privacy|blog|news)(?:\/|$)|@|%40/i.test(
      url.pathname,
    ),
  );
}

function acceptChild(
  parent: string,
  source: ProviderSearchResult["opportunities"][number]["sources"][number],
  params: Parameters<typeof mapExaResults>[0],
) {
  const url = new URL(source.url);
  const seed = new URL(parent);
  if (!acceptsUrl(source.url, params.activePlan) || source.url === parent)
    return false;
  if (url.origin !== seed.origin && !isIndividualAtsPostingUrl(url))
    return false;
  if (
    source.evidence.find((e) => e.field === "candidate_kind")?.excerpt !==
    "job-posting"
  )
    return false;
  if (
    params.page.opportunities.some((job) => job.sources[0]?.url === source.url)
  )
    return false;
  source.evidence.push({
    field: "discovery_parent",
    excerpt: parent,
    status: "confirmed",
  });
  return true;
}

function addSeed(params: Parameters<typeof mapExaResults>[0], seed?: string) {
  if (params.seedLimit && seed && !seed.includes(params.key)) {
    const seeds = (params.page.seeds ??= []);
    if (seeds.length < params.seedLimit && !seeds.includes(seed))
      seeds.push(seed);
  }
}
