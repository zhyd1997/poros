import {
  GATEWAY_LIMITS,
  delegationBodyHash,
  gatewayExecuteRequestSchema,
  gatewayProviderIdSchema,
  type GatewayExecuteRequest,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { jsonGatewayError } from "../http-error.js";
import { enforcePrincipalTierRateLimit } from "../middleware/rate-limit.js";
import { readBoundedRequestJson } from "../middleware/request-context.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export interface ParsedExecuteContext {
  readonly requestId: string;
  readonly principal: NonNullable<GatewayAppEnv["Variables"]["principal"]>;
  readonly providerId: string;
  readonly execRequest: GatewayExecuteRequest;
  readonly operation: GatewayExecuteRequest["operation"];
  readonly requestScope: string | undefined;
  readonly delegation: GatewayAppEnv["Variables"]["delegation"];
  readonly now: () => Date;
}

export type ParseExecuteResult =
  | { readonly ok: true; readonly value: ParsedExecuteContext }
  | { readonly ok: false; readonly response: Response };

async function readAndVerifyExecuteBody(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  providerId: string,
  now: () => Date,
): Promise<
  | { ok: true; execRequest: GatewayExecuteRequest }
  | { ok: false; response: Response }
> {
  const bodyRead = await readBoundedRequestJson(
    c.req.raw,
    GATEWAY_LIMITS.maxRequestBodyBytes,
  );
  if (!bodyRead.ok) {
    const tooLarge = bodyRead.reason === "too-large";
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: tooLarge
          ? "Request body exceeds maximum allowed size."
          : "Request body must be valid JSON.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        statusOverride: tooLarge ? 413 : 400,
        provider: providerId,
        event: "gateway.execute.invalid_body",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  const delegation = c.get("delegation");
  if (
    delegation &&
    (delegation.exp <= now().getTime() ||
      delegation.body !== (await delegationBodyHash(bodyRead.rawBytes)))
  ) {
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Invalid delegation.",
        source: "gateway",
        event: "gateway.auth.delegation_mismatch",
        usage: { upstreamDispatched: false, requests: 0 },
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  const parsedBody = gatewayExecuteRequestSchema.safeParse(bodyRead.value);
  if (!parsedBody.success) {
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Request payload failed schema validation.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        provider: providerId,
        event: "gateway.execute.invalid_payload",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  return { ok: true, execRequest: parsedBody.data };
}

export async function parseExecuteRequest(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
): Promise<ParseExecuteResult> {
  const principal = c.get("principal");
  if (!principal) {
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.execute.unauthenticated",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  const rlFailure = await enforcePrincipalTierRateLimit(c, principal, deps, {
    event: "gateway.execute.rate_limited",
  });
  if (rlFailure) return { ok: false, response: rlFailure };

  const parsedProviderId = gatewayProviderIdSchema.safeParse(
    c.req.param("providerId"),
  );
  if (!parsedProviderId.success) {
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message: "Invalid provider identifier.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.execute.invalid_provider",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }
  const now = deps.now ?? (() => new Date());
  const body = await readAndVerifyExecuteBody(
    c,
    deps,
    parsedProviderId.data,
    now,
  );
  if (!body.ok) return body;

  return {
    ok: true,
    value: {
      requestId: c.get("requestId"),
      principal,
      providerId: parsedProviderId.data,
      execRequest: body.execRequest,
      operation: body.execRequest.operation,
      requestScope:
        body.execRequest.operation === "search"
          ? body.execRequest.input.unit?.group
          : undefined,
      delegation: c.get("delegation"),
      now,
    },
  };
}
