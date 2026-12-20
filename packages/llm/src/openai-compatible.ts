import type { QueryExpander } from "@workspace/core";
import {
  validateOpenAICompatibleConfig,
  type OpenAICompatibleConfig,
  type OpenAICompatibleHostPolicy,
} from "./config-validation.js";
import {
  extractChoiceContent,
  mapLlmStatusError,
  parseExpansionContent,
} from "./response-parser.js";
import {
  LlmUpstreamError,
  readBoundedJson,
  type LlmUpstreamErrorKind,
} from "./stream-reader.js";

export {
  LlmUpstreamError,
  type LlmUpstreamErrorKind,
  type OpenAICompatibleConfig,
  type OpenAICompatibleHostPolicy,
};

export type LlmCredentialResolver = (
  name: string,
) => string | undefined | Promise<string | undefined>;

export function environmentLlmCredentialResolver(
  env: Readonly<Record<string, string | undefined>>,
): LlmCredentialResolver {
  return (name) => env[name];
}

export interface OpenAICompatibleDependencies {
  fetch?: typeof fetch;
  resolveCredential?: LlmCredentialResolver;
  hostPolicy?: OpenAICompatibleHostPolicy;
}

async function resolveLlmApiKey(
  credentialEnvVar: string,
  resolver?: LlmCredentialResolver,
): Promise<string> {
  let apiKey: string | undefined;
  try {
    apiKey = await resolver?.(credentialEnvVar);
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
  return apiKey;
}

async function executeChatCompletion(params: {
  endpoint: string;
  settings: Required<OpenAICompatibleConfig>;
  apiKey: string;
  model: string;
  query: string;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<unknown> {
  const { settings, apiKey, signal } = params;
  let response: Response;
  try {
    response = await params.fetchImpl(params.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey,
      },
      body: JSON.stringify({
        model: params.model,
        temperature: settings.temperature,
        max_tokens: settings.maxTokens,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `Generate up to ${settings.maxQueries} concise alternative job search query strings that preserve the original role intent without adding assumptions or personal details. Respond strictly with JSON: {"queries":["..."]}.`,
          },
          { role: "user", content: params.query },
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
  return readBoundedJson(response, signal);
}

/**
 * OpenAI-compatible Chat Completions query expander.
 */
export function createOpenAICompatibleQueryExpander(
  config: unknown = {},
  deps: OpenAICompatibleDependencies = {},
): QueryExpander {
  const settings = validateOpenAICompatibleConfig(config, deps.hostPolicy);
  const endpoint = settings.baseUrl + "/chat/completions";
  const fetchImpl = deps.fetch ?? fetch;

  return {
    id: settings.id,
    async expand(query, { model, signal }) {
      signal.throwIfAborted();
      const apiKey = await resolveLlmApiKey(
        settings.credentialEnvVar,
        deps.resolveCredential,
      );
      const payload = await executeChatCompletion({
        endpoint,
        settings,
        apiKey,
        model,
        query,
        signal,
        fetchImpl,
      });
      const { content, usage } = extractChoiceContent(payload);
      const queries = parseExpansionContent(
        content,
        settings.maxQueries,
        apiKey,
      );
      return usage ? { queries, usage } : { queries };
    },
  };
}
