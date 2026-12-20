export interface OpenAICompatibleConfig {
  id?: string;
  baseUrl?: string;
  credentialEnvVar?: string;
  maxQueries?: number;
  maxTokens?: number;
  temperature?: number;
}

export interface OpenAICompatibleHostPolicy {
  allowedBaseUrlOrigins?: readonly string[];
  allowedCredentialEnvVars?: readonly string[];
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

function validateBaseUrl(
  rawUrl: unknown,
  hostPolicy?: OpenAICompatibleHostPolicy,
): string {
  if (typeof rawUrl !== "string" || !URL.canParse(rawUrl)) {
    throw new TypeError("Invalid OpenAI-compatible LLM baseUrl");
  }
  const parsed = new URL(rawUrl);
  const hasForbidden =
    parsed.protocol !== "https:" ||
    Boolean(parsed.username || parsed.password || parsed.search || parsed.hash);
  if (hasForbidden) {
    throw new TypeError(
      "OpenAI-compatible LLM baseUrl must be a clean HTTPS URL",
    );
  }
  if (
    hostPolicy?.allowedBaseUrlOrigins &&
    !hostPolicy.allowedBaseUrlOrigins.includes(parsed.origin)
  ) {
    throw new TypeError(
      "OpenAI-compatible LLM baseUrl origin is not permitted by host policy",
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

function validateCredentialVar(
  rawVar: unknown,
  hostPolicy?: OpenAICompatibleHostPolicy,
): string {
  if (typeof rawVar !== "string" || !ENV_VAR.test(rawVar)) {
    throw new TypeError("Invalid OpenAI-compatible LLM credentialEnvVar");
  }
  if (
    hostPolicy?.allowedCredentialEnvVars &&
    !hostPolicy.allowedCredentialEnvVars.includes(rawVar)
  ) {
    throw new TypeError(
      "OpenAI-compatible LLM credentialEnvVar is not permitted by host policy",
    );
  }
  return rawVar;
}

function validateBoundedInt(
  value: unknown,
  min: number,
  max: number,
  message: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new TypeError(message);
  }
  return value;
}

function validateAdapterId(raw: unknown): string {
  const id = raw ?? "openai-compatible";
  if (typeof id !== "string" || !PROVIDER_ID.test(id)) {
    throw new TypeError("Invalid OpenAI-compatible LLM adapter ID");
  }
  return id;
}

function validateTemperature(raw: unknown): number {
  const temperature = raw ?? 0.2;
  if (
    typeof temperature !== "number" ||
    !Number.isFinite(temperature) ||
    temperature < 0 ||
    temperature > 1
  ) {
    throw new TypeError("Invalid OpenAI-compatible LLM temperature");
  }
  return temperature;
}

export function validateOpenAICompatibleConfig(
  raw: unknown,
  hostPolicy?: OpenAICompatibleHostPolicy,
): Required<OpenAICompatibleConfig> {
  const source = raw === undefined ? {} : raw;
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    throw new TypeError("Invalid OpenAI-compatible LLM configuration");
  }
  const input = source as Record<string, unknown>;
  if (Object.keys(input).some((key) => !ALLOWED_KEYS.has(key))) {
    throw new TypeError("Invalid OpenAI-compatible LLM configuration");
  }
  return {
    id: validateAdapterId(input.id),
    baseUrl: validateBaseUrl(
      input.baseUrl ?? "https://api.openai.com/v1",
      hostPolicy,
    ),
    credentialEnvVar: validateCredentialVar(
      input.credentialEnvVar ?? "OPENAI_API_KEY",
      hostPolicy,
    ),
    maxQueries: validateBoundedInt(
      input.maxQueries ?? 2,
      1,
      2,
      "Invalid OpenAI-compatible LLM maxQueries",
    ),
    maxTokens: validateBoundedInt(
      input.maxTokens ?? 200,
      16,
      512,
      "Invalid OpenAI-compatible LLM maxTokens",
    ),
    temperature: validateTemperature(input.temperature),
  };
}
