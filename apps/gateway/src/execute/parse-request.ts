import {
  GATEWAY_LIMITS,
  delegationBodyHash,
  gatewayExecuteRequestSchema,
  gatewayProviderIdSchema,
  type GatewayExecuteRequest,
  type GatewayOperation,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { jsonGatewayError } from "../http-error.js";
import { readBoundedRequestJson } from "../middleware/request-context.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export type ParsedExecuteRequest =
  | { readonly ok: false; readonly response: Response }
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly execRequest: GatewayExecuteRequest;
      readonly operation: GatewayOperation;
      readonly requestScope?: string;
    };

export async function parseExecuteRequest(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
): Promise<ParsedExecuteRequest> {
  const rawProviderId = c.req.param("providerId");
  const parsedProviderId = gatewayProviderIdSchema.safeParse(rawProviderId);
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
  const providerId = parsedProviderId.data;

  const bodyRead = await readBoundedRequestJson(
    c.req.raw,
    GATEWAY_LIMITS.maxRequestBodyBytes,
  );
  if (!bodyRead.ok) {
    return {
      ok: false,
      response: jsonGatewayError(c, {
        code: "INVALID_REQUEST",
        message:
          bodyRead.reason === "too-large"
            ? "Request body exceeds maximum allowed size."
            : "Request body must be valid JSON.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        statusOverride: bodyRead.reason === "too-large" ? 413 : 400,
        provider: providerId,
        event: "gateway.execute.invalid_body",
        logSink: deps.logSink,
        now: deps.now,
      }),
    };
  }

  const now = deps.now ?? (() => new Date());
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
  const execRequest = parsedBody.data;
  const operation = execRequest.operation;
  const requestScope =
    execRequest.operation === "search"
      ? execRequest.input.unit?.group
      : undefined;
  return { ok: true, providerId, execRequest, operation, requestScope };
}
