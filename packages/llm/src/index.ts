import type { QueryExpander } from "@workspace/core";

export {
  LlmUpstreamError,
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
  type LlmCredentialResolver,
  type LlmUpstreamErrorKind,
  type OpenAICompatibleConfig,
  type OpenAICompatibleDependencies,
  type OpenAICompatibleHostPolicy,
} from "./openai-compatible.js";

/** Model IDs select deterministic fixture queries. The mock makes no upstream calls. */
export function createMockQueryExpander(
  models: Readonly<Record<string, readonly string[]>>,
): QueryExpander {
  const fixtures = new Map(
    Object.entries(models).map(([model, queries]) => [model, [...queries]]),
  );
  return {
    id: "mock",
    async expand(_query, { model, signal }) {
      signal.throwIfAborted();
      const queries = fixtures.get(model);
      if (!queries) throw new TypeError("Unknown mock model");
      return { queries: [...queries] };
    },
  };
}
