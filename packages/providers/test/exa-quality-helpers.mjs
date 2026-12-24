import { SearchEngine, ProviderRegistry } from "@workspace/core";
import { createExaProvider } from "@workspace/providers";

export const title = "Frontend Engineer";
export const url = "https://boards.greenhouse.io/example/jobs/123";
export const row = { url, title, publishedDate: "2025-01-01" };
export const second = { url: url + "4", title };
export const enrichment = { enabled: true };
export function success(url, fields) {
  return {
    statuses: [{ id: url, status: "success" }],
    results: [{ url, summary: JSON.stringify(fields) }],
    costDollars: { total: 0.02 },
  };
}
export async function run({
  rows = [row],
  options = { enrichment },
  contents = () => success(url, { company: "Example" }),
  filters = {},
  policy = {},
  signal,
} = {}) {
  const calls = [];
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(options, {
      resolveCredential: () => "placeholder-key",
      fetch: async (endpoint, init) => {
        const body = JSON.parse(init.body);
        calls.push({ endpoint, body });
        if (endpoint.endsWith("/search"))
          return Response.json({ results: rows, costDollars: { total: 0.01 } });
        const data = await contents(body, init.signal);
        return data instanceof Response ? data : Response.json(data);
      },
    }),
  );
  const result = await new SearchEngine(registry).search(
    { query: title, filters },
    { providers: ["exa"], policy, signal },
  );
  return { calls, ...result };
}
