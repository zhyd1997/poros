import { GatewayClient } from "@workspace/gateway-client";
import {
  DELEGATION_ISSUANCE_TTL_MS,
  delegationBodyHash,
  signDelegation,
  isGatewayContractCompatible,
} from "@workspace/gateway-contracts";
import type { RequestLifecycle } from "@workspace/agent-runtime";
import { coordinator, digest, issuer, oauthServer } from "./oauth-provider.js";
import { readScope, searchScope } from "./oauth-scopes.js";
import { resolveGatewayTransport } from "./transport.js";
import type {
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
} from "./types.js";

export type VerifiedOAuthToken = NonNullable<
  Awaited<ReturnType<ReturnType<typeof oauthServer>["validateToken"]>>
>;

export async function verifyOAuthAccessToken(params: {
  readonly env: McpWorkerBindings;
  readonly request: Request;
  readonly token: string | undefined;
  readonly resource: string;
  readonly resourceMatches: boolean;
}): Promise<
  | { readonly ok: true; readonly verified: VerifiedOAuthToken }
  | {
      readonly ok: false;
      readonly isActive: boolean;
      readonly verified: VerifiedOAuthToken | null;
      readonly storageUnavailable?: true;
    }
> {
  const { env, token, resource, resourceMatches } = params;
  let isActive = false;
  let verified: VerifiedOAuthToken | null = null;
  if (resourceMatches && token) {
    try {
      isActive = await coordinator(env).active(await digest(token));
      if (isActive) {
        verified = await oauthServer(env).validateToken<{
          principalId: string;
        }>(resource, token, env);
      }
    } catch {
      return {
        ok: false,
        isActive,
        verified,
        storageUnavailable: true,
      };
    }
  }
  if (!verified) {
    return { ok: false, isActive, verified };
  }
  return { ok: true, verified };
}

export function oauthUnauthorizedReason(params: {
  readonly token: string | undefined;
  readonly extracted: { token: string } | { error: "missing" | "malformed" };
  readonly resourceMatches: boolean;
  readonly isActive: boolean;
  readonly verified: VerifiedOAuthToken | null;
  readonly resource: string;
  readonly nowMs: number;
}): string {
  const {
    token,
    extracted,
    resourceMatches,
    isActive,
    verified,
    resource,
    nowMs,
  } = params;
  if (!token) {
    return "error" in extracted && extracted.error === "malformed"
      ? "token_malformed"
      : "token_missing";
  }
  if (!resourceMatches) return "resource_mismatch";
  if (!isActive) return "token_inactive_or_revoked";
  if (!verified) return "token_invalid_or_expired";
  if (verified.audience !== resource) return "audience_mismatch";
  if (verified.expiresAt * 1000 <= nowMs) return "token_expired";
  return "token_invalid_or_expired";
}

export async function assertDelegationGatewayCompatible(params: {
  readonly env: McpWorkerBindings;
  readonly config: McpWorkerConfig;
  readonly deps: McpWorkerRuntimeDeps;
  readonly lifecycle?: RequestLifecycle;
  readonly correlationId?: string;
}): Promise<
  | {
      readonly ok: true;
      readonly transport: ReturnType<typeof resolveGatewayTransport>;
    }
  | { readonly ok: false }
> {
  const { env, config, deps, lifecycle } = params;
  const transport = resolveGatewayTransport(env, config, deps);
  const remainingMs = lifecycle?.remainingMs();
  const healthTimeoutMs =
    remainingMs !== undefined
      ? Math.max(
          100,
          Math.min(config.requestDeadlineMs, Math.floor(remainingMs)),
        )
      : config.requestDeadlineMs;
  const client = new GatewayClient(
    {
      baseUrl: transport.baseUrl,
      token: "poros-delegation-context",
      allowInsecureLocalhost: transport.allowInsecureLocalhost,
      timeoutMs: healthTimeoutMs,
    },
    {
      fetch: transport.fetch,
      ...(params.correlationId ? { correlationId: params.correlationId } : {}),
      ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
    },
  );
  const health = await client.health(lifecycle?.signal);
  if (
    !isGatewayContractCompatible({
      clientMinContractVersion: "1.2.0",
      serverContractVersion: health.contractVersion,
    }).compatible
  ) {
    return { ok: false };
  }
  return { ok: true, transport };
}

export function createDelegatedFetch(params: {
  readonly env: McpWorkerBindings;
  readonly verified: VerifiedOAuthToken;
  readonly principalId: string;
  readonly transportFetch: typeof fetch;
  readonly lifecycle?: RequestLifecycle;
  readonly nowMs: () => number;
}): typeof fetch {
  const { env, verified, principalId, transportFetch, lifecycle, nowMs } =
    params;
  return async (input, init) => {
    const inner = new Request(input, init);
    const path = new URL(inner.url).pathname;
    const read = inner.method === "GET" && path === "/v1/capabilities";
    if (
      !read &&
      (!verified.scope.includes(searchScope) || inner.method !== "POST")
    )
      throw new Error("Scope denied");
    let body: string | Uint8Array = "";
    if (!read) {
      if (typeof init?.body === "string") body = init.body;
      else if (init?.body instanceof Uint8Array) body = init.body;
      else if (init?.body instanceof ArrayBuffer)
        body = new Uint8Array(init.body);
      else if (init?.body !== undefined && init?.body !== null)
        body = new Uint8Array(await inner.clone().arrayBuffer());
      else if (input instanceof Request)
        body = new Uint8Array(await inner.clone().arrayBuffer());
    }
    const currentMs = nowMs();
    const exp = Math.floor(
      Math.min(
        currentMs + DELEGATION_ISSUANCE_TTL_MS,
        verified.expiresAt * 1000,
        lifecycle?.deadlineAtMs ?? Infinity,
      ),
    );
    if (exp <= currentMs) throw new Error("Delegation expired");
    inner.headers.set(
      "authorization",
      await signDelegation(
        {
          kid: env.MCP_DELEGATION_KID!,
          iss: issuer(env),
          aud: env.MCP_DELEGATION_AUDIENCE!,
          sub: principalId,
          method: read ? "GET" : "POST",
          path,
          body: await delegationBodyHash(body),
          scope: read ? readScope : searchScope,
          exp,
        },
        JSON.parse(env.MCP_DELEGATION_PRIVATE_JWK!),
      ),
    );
    return transportFetch(inner, { redirect: "manual" });
  };
}
