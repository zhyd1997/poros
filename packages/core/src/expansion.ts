import { z } from "zod";
import { providerId, text } from "./request.js";
import { pageSchema } from "./page.js";

export const llmSelectionSchema = z.strictObject({
  provider: providerId,
  model: text,
});
export type LlmSelection = z.infer<typeof llmSelectionSchema>;

// A model adapter reports only usage it actually received from its upstream.
export const expansionUsageSchema = pageSchema.shape.usage
  .pick({
    inputTokens: true,
    outputTokens: true,
    reportedCost: true,
    estimatedCost: true,
  })
  .partial();
export const expansionResultSchema = z.strictObject({
  queries: z.array(text.max(512)).max(2),
  usage: expansionUsageSchema.optional(),
});
export interface QueryExpander {
  readonly id: string;
  expand(
    query: string,
    context: { model: string; signal: AbortSignal },
  ): Promise<z.infer<typeof expansionResultSchema>>;
}
export function distinctExpansions(query: string, variants: string[]) {
  const normalize = (s: string) =>
    s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  const seen = new Set([normalize(query)]);
  return variants.filter((variant) => {
    const normalized = normalize(variant);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}
