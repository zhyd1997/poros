export type ProviderCredentialKind =
  | "none"
  | "api-key"
  | "multi-secret"
  | "unsupported-auth";

export interface ProviderCredentials {
  readonly kind: ProviderCredentialKind;
  readonly values: Readonly<Record<string, string>>;
}

export interface GatewayCredentialResolver {
  resolve(providerId: string): Promise<ProviderCredentials>;
}

export class CredentialResolutionError extends Error {
  readonly code:
    | "missing-credential"
    | "unsupported-auth"
    | "secret-store-error";

  constructor(
    code: "missing-credential" | "unsupported-auth" | "secret-store-error",
    message: string,
  ) {
    super(message);
    this.name = "CredentialResolutionError";
    this.code = code;
  }
}

export interface SecretBindingSpec {
  readonly bindingName: string;
  readonly adapterEnvNames: readonly string[];
}

export interface ProviderCredentialMapping {
  readonly kind: ProviderCredentialKind;
  readonly secrets: readonly SecretBindingSpec[];
}

/**
 * Server-controlled static mapping from provider IDs to Cloudflare Secrets Store
 * binding names. Clients can never supply or override binding names or values.
 */
export const PROVIDER_CREDENTIAL_MAPPINGS: Readonly<
  Record<string, ProviderCredentialMapping>
> = {
  exa: {
    kind: "api-key",
    secrets: [
      { bindingName: "SECRET_EXA_API_KEY", adapterEnvNames: ["EXA_API_KEY"] },
    ],
  },
  firecrawl: {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_FIRECRAWL_API_KEY",
        adapterEnvNames: ["FIRECRAWL_API_KEY"],
      },
    ],
  },
  greenhouse: {
    kind: "none",
    secrets: [],
  },
  "headcount-labs": {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_HEADCOUNTLABS_API_KEY",
        adapterEnvNames: ["HEADCOUNTLABS_API_KEY"],
      },
    ],
  },
  jobo: {
    kind: "api-key",
    secrets: [
      { bindingName: "SECRET_JOBO_API_KEY", adapterEnvNames: ["JOBO_API_KEY"] },
    ],
  },
  jobpostings: {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_JOBPOSTINGS_API_KEY",
        adapterEnvNames: ["JOBPOSTINGS_API_KEY"],
      },
    ],
  },
  jobspipe: {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_JOBSPIPE_API_KEY",
        adapterEnvNames: ["JOBSPIPE_API_KEY"],
      },
    ],
  },
  mock: {
    kind: "none",
    secrets: [],
  },
  serpapi: {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_SERPAPI_API_KEY",
        adapterEnvNames: ["SERPAPI_API_KEY", "SERPAPI_KEY"],
      },
    ],
  },
  theirstack: {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_THEIRSTACK_API_KEY",
        adapterEnvNames: ["THEIRSTACK_API_KEY"],
      },
    ],
  },
  "openai-compatible": {
    kind: "api-key",
    secrets: [
      {
        bindingName: "SECRET_OPENAI_API_KEY",
        adapterEnvNames: ["OPENAI_API_KEY"],
      },
    ],
  },
};

export interface SecretBindingReader {
  get(): Promise<string | null>;
}

function isValidSecretValue(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && /^[!-~]+$/.test(value)
  );
}

/**
 * Resolve upstream provider credentials on demand from Cloudflare Secrets Store
 * bindings. Avoids cross-request caching so secret rotation takes effect immediately.
 */
export function createSecretsStoreCredentialResolver(
  bindings: Readonly<Record<string, unknown>>,
  mappings: Readonly<
    Record<string, ProviderCredentialMapping>
  > = PROVIDER_CREDENTIAL_MAPPINGS,
): GatewayCredentialResolver {
  return {
    async resolve(providerId: string): Promise<ProviderCredentials> {
      const mapping = mappings[providerId];
      if (!mapping) {
        throw new CredentialResolutionError(
          "missing-credential",
          "No server credential mapping configured for provider.",
        );
      }
      if (mapping.kind === "none") {
        return { kind: "none", values: {} };
      }
      if (mapping.kind === "unsupported-auth") {
        throw new CredentialResolutionError(
          "unsupported-auth",
          "Provider requires an authentication mechanism unsupported in Gateway v0.2.",
        );
      }

      const values: Record<string, string> = {};
      for (const spec of mapping.secrets) {
        const binding = bindings[spec.bindingName] as
          | SecretBindingReader
          | undefined;
        if (!binding || typeof binding.get !== "function") {
          throw new CredentialResolutionError(
            "missing-credential",
            "Required provider credential binding is unavailable.",
          );
        }
        let secretValue: string | null;
        try {
          secretValue = await binding.get();
        } catch {
          throw new CredentialResolutionError(
            "secret-store-error",
            "Provider credential retrieval failed.",
          );
        }
        if (!isValidSecretValue(secretValue)) {
          throw new CredentialResolutionError(
            "missing-credential",
            "Required provider credential is missing or empty.",
          );
        }
        for (const envName of spec.adapterEnvNames) {
          values[envName] = secretValue;
        }
      }

      return { kind: mapping.kind, values };
    },
  };
}

/**
 * Deterministic in-memory credential resolver for tests (no real secrets).
 */
export function createStaticCredentialResolver(
  credentialsByProvider: Readonly<Record<string, ProviderCredentials>>,
): GatewayCredentialResolver {
  return {
    async resolve(providerId: string): Promise<ProviderCredentials> {
      const creds = credentialsByProvider[providerId];
      if (!creds) {
        throw new CredentialResolutionError(
          "missing-credential",
          "Required provider credential is unavailable.",
        );
      }
      if (creds.kind === "unsupported-auth") {
        throw new CredentialResolutionError(
          "unsupported-auth",
          "Provider requires an unsupported authentication mechanism.",
        );
      }
      return creds;
    },
  };
}
