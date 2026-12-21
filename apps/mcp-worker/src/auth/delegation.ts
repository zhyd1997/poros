import { GatewayClient } from "@workspace/gateway-client";
import {
  DELEGATION_ISSUANCE_TTL_MS,
  delegationBodyHash,
  isGatewayContractCompatible,
  signDelegation,
} from "@workspace/gateway-contracts";
import type { RequestLifecycle } from "@workspace/agent-runtime";
import { issuer } from "../oauth/discovery.js";
import { readScope, searchScope } from "../oauth-scopes.js";
import type {
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "../types.js";

async function readDelegatedBodyBytes(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  inner: Request,
): Promise<string | Uint8Array> {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array) return init.body;
  if (init?.body instanceof ArrayBuffer) return new Uint8Array(init.body);
  if (init?.body !== undefined && init?.body !== null) {
    return new Uint8Array(await inner.clone().arrayBuffer());
  }
  if (input instanceof Request) {
    return new Uint8Array(await inner.clone().arrayBuffer());
  }
  return "";
}

export async function verifyDelegationGatewayHealth(params: {
  readonly transport: ResolvedGatewayTransport;
  readonly config: McpWorkerConfig;
  readonly deps: McpWorkerRuntimeDeps;
  readonly lifecycle?: RequestLifecycle;
  readonly correlationId?: string;
}): Promise<boolean> {
  const remainingMs = params.lifecycle?.remainingMs();
  const timeoutMs =
    remainingMs !== undefined
      ? Math.max(
          100,
          Math.min(params.config.requestDeadlineMs, Math.floor(remainingMs)),
        )
      : params.config.requestDeadlineMs;
  const client = new GatewayClient(
    {
      baseUrl: params.transport.baseUrl,
      token: "poros-delegation-context",
      allowInsecureLocalhost: params.transport.allowInsecureLocalhost,
      timeoutMs,
    },
    {
      fetch: params.transport.fetch,
      ...(params.correlationId ? { correlationId: params.correlationId } : {}),
      ...(params.deps.now ? { now: () => params.deps.now!().getTime() } : {}),
    },
  );
  const health = await client.health(params.lifecycle?.signal);
  return isGatewayContractCompatible({
    clientMinContractVersion: "1.2.0",
    serverContractVersion: health.contractVersion,
  }).compatible;
}

export function createDelegatedFetch(params: {
  readonly env: McpWorkerBindings;
  readonly transport: ResolvedGatewayTransport;
  readonly principalId: string;
  readonly scopes: readonly string[];
  readonly tokenExpiresAtSec: number;
  readonly lifecycle?: RequestLifecycle;
  readonly nowMs: () => number;
}): typeof fetch {
  return async (input, init) => {
    const inner = new Request(input, init);
    const path = new URL(inner.url).pathname;
    const isRead = inner.method === "GET" && path === "/v1/capabilities";
    if (
      !isRead &&
      (!params.scopes.includes(searchScope) || inner.method !== "POST")
    ) {
      throw new Error("Scope denied");
    }
    const body = isRead ? "" : await readDelegatedBodyBytes(input, init, inner);
    const currentMs = params.nowMs();
    const exp = Math.floor(
      Math.min(
        currentMs + DELEGATION_ISSUANCE_TTL_MS,
        params.tokenExpiresAtSec * 1000,
        params.lifecycle?.deadlineAtMs ?? Infinity,
      ),
    );
    if (exp <= currentMs) throw new Error("Delegation expired");
    inner.headers.set(
      "authorization",
      await signDelegation(
        {
          kid: params.env.MCP_DELEGATION_KID!,
          iss: issuer(params.env),
          aud: params.env.MCP_DELEGATION_AUDIENCE!,
          sub: params.principalId,
          method: isRead ? "GET" : "POST",
          path,
          body: await delegationBodyHash(body),
          scope: isRead ? readScope : searchScope,
          exp,
        },
        JSON.parse(params.env.MCP_DELEGATION_PRIVATE_JWK!),
      ),
    );
    return params.transport.fetch(inner, { redirect: "manual" });
  };
}
