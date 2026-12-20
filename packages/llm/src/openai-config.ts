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

function invalidConfig(): never {
  throw new TypeError("Invalid OpenAI-compatible LLM configuration");
}

function readConfigInput(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    invalidConfig();
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) invalidConfig();
  }
  return input;
}

function readAdapterId(input: Record<string, unknown>): string {
  const id = input.id ?? "openai-compatible";
  if (typeof id !== "string" || !PROVIDER_ID.test(id))
    throw new TypeError("Invalid OpenAI-compatible LLM adapter ID");
  return id;
}

function readBaseUrl(
  input: Record<string, unknown>,
  hostPolicy?: OpenAICompatibleHostPolicy,
): string {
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
  return parsedUrl.href.replace(/\/+$/, "");
}

function readCredentialEnvVar(
  input: Record<string, unknown>,
  hostPolicy?: OpenAICompatibleHostPolicy,
): string {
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
  return credentialEnvVar;
}

function readBoundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  message: string,
): number {
  const resolved = value ?? fallback;
  if (
    typeof resolved !== "number" ||
    !Number.isSafeInteger(resolved) ||
    resolved < min ||
    resolved > max
  )
    throw new TypeError(message);
  return resolved;
}

export function validateConfig(
  raw: unknown,
  hostPolicy?: OpenAICompatibleHostPolicy,
): Required<OpenAICompatibleConfig> {
  const input = readConfigInput(raw);
  const temperature = input.temperature ?? 0.2;
  if (
    typeof temperature !== "number" ||
    !Number.isFinite(temperature) ||
    temperature < 0 ||
    temperature > 1
  )
    throw new TypeError("Invalid OpenAI-compatible LLM temperature");

  return {
    id: readAdapterId(input),
    baseUrl: readBaseUrl(input, hostPolicy),
    credentialEnvVar: readCredentialEnvVar(input, hostPolicy),
    maxQueries: readBoundedInteger(
      input.maxQueries,
      2,
      1,
      2,
      "Invalid OpenAI-compatible LLM maxQueries",
    ),
    maxTokens: readBoundedInteger(
      input.maxTokens,
      200,
      16,
      512,
      "Invalid OpenAI-compatible LLM maxTokens",
    ),
    temperature,
  };
}
