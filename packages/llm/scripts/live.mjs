import {
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
} from "@workspace/llm";

async function main() {
  const credentialEnvVar =
    process.env.POROS_LLM_CREDENTIAL_ENV || "OPENAI_API_KEY";
  const model = process.env.POROS_LLM_MODEL;
  const baseUrl = process.env.POROS_LLM_BASE_URL;
  if (!process.env[credentialEnvVar])
    throw new Error(`Live LLM check requires ${credentialEnvVar}.`);
  if (!model) throw new Error("Live LLM check requires POROS_LLM_MODEL.");
  const expander = createOpenAICompatibleQueryExpander(
    {
      credentialEnvVar,
      ...(baseUrl ? { baseUrl } : {}),
    },
    { resolveCredential: environmentLlmCredentialResolver(process.env) },
  );
  const result = await expander.expand("Frontend Engineer", {
    model,
    signal: AbortSignal.timeout(10000),
  });
  console.log(
    `openai-compatible live request succeeded, ${result.queries.length} expanded queries.`,
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
