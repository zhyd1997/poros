import type { QueryExpander } from "@workspace/core";
import {
  validateConfig,
  type OpenAICompatibleDependencies,
} from "./openai-config.js";
import {
  LlmUpstreamError,
  mapLlmStatusError,
  parseExpansionContent,
  parseUsage,
  readBoundedJson,
  readExpansionContent,
} from "./openai-support.js";

export {
  environmentLlmCredentialResolver,
  type LlmCredentialResolver,
  type OpenAICompatibleConfig,
  type OpenAICompatibleDependencies,
  type OpenAICompatibleHostPolicy,
} from "./openai-config.js";
export {
  LlmUpstreamError,
  type LlmUpstreamErrorKind,
} from "./openai-support.js";

/**
 * OpenAI-compatible Chat Completions query expander.
 * Works with OpenAI and any HTTPS OpenAI-compatible endpoint (e.g. OpenRouter, Groq, DeepSeek).
 */
export function createOpenAICompatibleQueryExpander(
  config: unknown = {},
  deps: OpenAICompatibleDependencies = {},
): QueryExpander {
  const settings = validateConfig(config, deps.hostPolicy);
  const endpoint = settings.baseUrl + "/chat/completions";

  return {
    id: settings.id,
    async expand(query, { model, signal }) {
      signal.throwIfAborted();
      let apiKey: string | undefined;
      try {
        apiKey = await deps.resolveCredential?.(settings.credentialEnvVar);
      } catch {
        throw new LlmUpstreamError({
          kind: "unauthorized",
          message: "LLM credential resolution failed",
          retryable: false,
          upstreamDispatched: false,
        });
      }
      if (typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey)) {
        throw new LlmUpstreamError({
          kind: "unauthorized",
          message: "Missing or invalid LLM credential",
          retryable: false,
          upstreamDispatched: false,
        });
      }

      let response: Response;
      try {
        response = await (deps.fetch ?? fetch)(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + apiKey,
          },
          body: JSON.stringify({
            model,
            temperature: settings.temperature,
            max_tokens: settings.maxTokens,
            response_format: { type: "json_object" },
            messages: [
              {
                role: "system",
                content: `Generate up to ${settings.maxQueries} concise alternative job search query strings that preserve the original role intent without adding assumptions or personal details. Respond strictly with JSON: {"queries":["..."]}.`,
              },
              {
                role: "user",
                content: query,
              },
            ],
          }),
          signal,
          redirect: "manual",
          credentials: "omit",
        });
      } catch {
        signal.throwIfAborted();
        throw new LlmUpstreamError({
          kind: "unavailable",
          message: "LLM transport error",
          retryable: true,
          upstreamDispatched: true,
        });
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw mapLlmStatusError(response);
      }

      const payload = await readBoundedJson(response, signal);
      const { content, usage: rawUsage } = readExpansionContent(payload);
      const queries = parseExpansionContent(
        content,
        settings.maxQueries,
        apiKey,
      );
      const usage = parseUsage(rawUsage);
      return usage ? { queries, usage } : { queries };
    },
  };
}
