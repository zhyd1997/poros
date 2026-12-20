import type { SearchQuery } from "@workspace/core";

export function buildSerpApiUrl(input: {
  query: SearchQuery;
  cursor: string | null;
  key: string;
  gl?: string;
  hl?: string;
  location?: string;
  googleDomain?: string;
}): string {
  const params = new URLSearchParams();
  params.set("engine", "google_jobs");
  params.set("q", input.query.text);
  params.set("api_key", input.key);
  if (input.gl) params.set("gl", input.gl.toLowerCase());
  const language =
    input.query.filters.language &&
    /^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i.test(input.query.filters.language)
      ? input.query.filters.language.toLowerCase()
      : input.hl?.toLowerCase();
  if (language) params.set("hl", language);
  if (input.location) params.set("location", input.location);
  if (input.googleDomain)
    params.set("google_domain", input.googleDomain.toLowerCase());
  if (input.cursor !== null) params.set("next_page_token", input.cursor);
  return "https://serpapi.com/search.json?" + params.toString();
}

export function serpApiEmptyResultError(error: string | undefined): boolean {
  return Boolean(error && /hasn't returned any results/i.test(error));
}

export function nextSerpApiCursor(
  token: string | null | undefined,
  key: string,
): string | null {
  return token && token.trim() && !token.includes(key) ? token : null;
}
