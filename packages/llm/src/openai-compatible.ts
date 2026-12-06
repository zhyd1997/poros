import type { QueryExpander } from "@workspace/core";

export type LlmCredentialResolver = (
  name: string,
) => string | undefined | Promise<string | undefined>;

export function environmentLlmCredentialResolver(
  env: Readonly<Record<string, string | undefined>>,
): LlmCredentialResolver {
  return (name) => env[name];
}

export interface OpenAICompatibleConfig {
  id?: string;
  baseUrl?: string;
  credentialEnvVar?: string;
  maxQueries?: number;
  maxTokens?: number;
  temperature?: number;
}

export interface OpenAICompatibleHostPolicy {
  /** Allowed HTTPS origins (e.g. `https://api.openai.com`) enforced by trusted hosts/Gateways. */
  allowedBaseUrlOrigins?: readonly string[];
  /** Allowed credential environment variable names enforced by trusted hosts/Gateways. */
  allowedCredentialEnvVars?: readonly string[];
}

export interface OpenAICompatibleDependencies {
  fetch?: typeof fetch;
  resolveCredential?: LlmCredentialResolver;
  hostPolicy?: OpenAICompatibleHostPolicy;
}

const ALLOWED_KEYS = new Set([
  "id",
  "baseUrl",
  "credentialEnvVar",
  "maxQueries",
  "maxTokens",
  "temperature",
]);
const PROVIDER_ID = /^[a-z][a-z0-9-]*$/;
const ENV_VAR = /^[A-Z][A-Z0-9_]*$/;
const MAX_RESPONSE_BYTES = 256 * 1024;

function validateConfig(
  raw: unknown,
  hostPolicy?: OpenAICompatibleHostPolicy,
): Required<OpenAICompatibleConfig> {
  if (raw === undefined) raw = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new TypeError("Invalid OpenAI-compatible LLM configuration");
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key))
      throw new TypeError("Invalid OpenAI-compatible LLM configuration");
  }
  const id = input.id ?? "openai-compatible";
  if (typeof id !== "string" || !PROVIDER_ID.test(id))
    throw new TypeError("Invalid OpenAI-compatible LLM adapter ID");

  const rawUrl = input.baseUrl ?? "https://api.openai.com/v1";
  if (typeof rawUrl !== "string" || !URL.canParse(rawUrl))
    throw new TypeError("Invalid OpenAI-compatible LLM baseUrl");
  const parsedUrl = new URL(rawUrl);
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  )
    throw new TypeError(
      "OpenAI-compatible LLM baseUrl must be a clean HTTPS URL",
    );
  if (
    hostPolicy?.allowedBaseUrlOrigins &&
    !hostPolicy.allowedBaseUrlOrigins.includes(parsedUrl.origin)
  ) {
    throw new TypeError(
      "OpenAI-compatible LLM baseUrl origin is not permitted by host policy",
    );
  }
  const baseUrl = parsedUrl.href.replace(/\/+$/, "");

  const credentialEnvVar = input.credentialEnvVar ?? "OPENAI_API_KEY";
  if (typeof credentialEnvVar !== "string" || !ENV_VAR.test(credentialEnvVar))
    throw new TypeError("Invalid OpenAI-compatible LLM credentialEnvVar");
  if (
    hostPolicy?.allowedCredentialEnvVars &&
    !hostPolicy.allowedCredentialEnvVars.includes(credentialEnvVar)
  ) {
    throw new TypeError(
      "OpenAI-compatible LLM credentialEnvVar is not permitted by host policy",
    );
  }

  const maxQueries = input.maxQueries ?? 2;
  if (
    typeof maxQueries !== "number" ||
    !Number.isSafeInteger(maxQueries) ||
    maxQueries < 1 ||
    maxQueries > 2
  )
    throw new TypeError("Invalid OpenAI-compatible LLM maxQueries");

  const maxTokens = input.maxTokens ?? 200;
  if (
    typeof maxTokens !== "number" ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 16 ||
    maxTokens > 512
  )
    throw new TypeError("Invalid OpenAI-compatible LLM maxTokens");

  const temperature = input.temperature ?? 0.2;
  if (
    typeof temperature !== "number" ||
    !Number.isFinite(temperature) ||
    temperature < 0 ||
    temperature > 1
  )
    throw new TypeError("Invalid OpenAI-compatible LLM temperature");

  return {
    id,
    baseUrl,
    credentialEnvVar,
    maxQueries,
    maxTokens,
    temperature,
  };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Empty LLM response body");
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES)
        throw new Error("LLM response exceeded size limit");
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

function parseExpansionContent(
  content: string,
  maxQueries: number,
  secret: string,
): string[] {
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error("LLM returned non-JSON expansion output");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("LLM expansion output must be a JSON object");
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 1 ||
    keys[0] !== "queries" ||
    !Array.isArray(record.queries)
  )
    throw new Error("LLM expansion output must contain only a queries array");
  if (record.queries.length > maxQueries)
    throw new Error("LLM returned too many expanded queries");
  const queries: string[] = [];
  for (const item of record.queries) {
    if (typeof item !== "string")
      throw new Error("LLM expanded query must be a string");
    const trimmed = item
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (!trimmed || trimmed.length > 512 || trimmed.includes(secret))
      throw new Error("LLM expanded query failed validation");
    queries.push(trimmed);
  }
  return queries;
}

function parseUsage(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return undefined;
  const usage = raw as Record<string, unknown>;
  const inputTokens =
    typeof usage.prompt_tokens === "number" &&
    Number.isSafeInteger(usage.prompt_tokens) &&
    usage.prompt_tokens >= 0
      ? usage.prompt_tokens
      : null;
  const outputTokens =
    typeof usage.completion_tokens === "number" &&
    Number.isSafeInteger(usage.completion_tokens) &&
    usage.completion_tokens >= 0
      ? usage.completion_tokens
      : null;
  const reportedCost =
    typeof usage.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost >= 0
      ? { amount: usage.cost, currency: "USD" }
      : null;
  if (inputTokens === null && outputTokens === null && reportedCost === null)
    return undefined;
  return {
    inputTokens,
    outputTokens,
    reportedCost,
  };
}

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
        throw new Error("LLM credential resolution failed");
      }
      if (typeof apiKey !== "string" || !/^[!-~]+$/.test(apiKey))
        throw new Error("Missing or invalid LLM credential");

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
        throw new Error("LLM transport error");
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error("LLM upstream status " + response.status);
      }

      const payload = await readBoundedJson(response);
      if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
      )
        throw new Error("Invalid LLM response envelope");
      const envelope = payload as Record<string, unknown>;
      const choices = envelope.choices;
      if (!Array.isArray(choices) || choices.length === 0)
        throw new Error("LLM response missing choices");
      const firstChoice = choices[0] as Record<string, unknown> | null;
      const message =
        firstChoice && typeof firstChoice === "object"
          ? (firstChoice.message as Record<string, unknown> | null)
          : null;
      const content =
        message && typeof message === "object" ? message.content : undefined;
      if (typeof content !== "string" || !content.trim())
        throw new Error("LLM response missing message content");

      const queries = parseExpansionContent(
        content,
        settings.maxQueries,
        apiKey,
      );
      const usage = parseUsage(envelope.usage);
      return usage ? { queries, usage } : { queries };
    },
  };
}
