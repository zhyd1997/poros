import {
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import type { Context } from "hono";
import { jsonMcpError } from "./middleware/security.js";
import { lifecycleAbortResponse } from "./mcp-lifecycle.js";
import { NULL_BODY_STATUSES, consumeBoundedMcpResponse } from "./stream.js";
import type { McpWorkerAppEnv, McpWorkerRuntimeDeps } from "./types.js";

export async function consumeMcpHandlerResponse(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly lifecycle: RequestLifecycle;
  readonly deps: McpWorkerRuntimeDeps;
  readonly mcpHandler: {
    fetch(request: Request): Promise<Response>;
    close(): Promise<void> | void;
  };
  readonly boundedRequest: Request;
  readonly secrets: readonly string[];
}): Promise<
  | {
      readonly ok: true;
      readonly mcpResponse: Response;
      readonly consumed: Extract<
        Awaited<ReturnType<typeof consumeBoundedMcpResponse>>,
        { ok: true }
      >;
    }
  | { readonly ok: false; readonly response: Response }
> {
  const { c, lifecycle, deps, mcpHandler, boundedRequest, secrets } = params;
  let handlerClosed = false;
  const closeHandlerOnce = async () => {
    if (handlerClosed) return;
    handlerClosed = true;
    const closed = mcpHandler.close();
    if (closed) await closed.catch(() => {});
  };

  let mcpResponse: Response;
  let consumed: Awaited<ReturnType<typeof consumeBoundedMcpResponse>>;
  try {
    try {
      mcpResponse = await raceWithSignal(
        mcpHandler.fetch(boundedRequest),
        lifecycle.signal,
      );
    } catch {
      if (lifecycle.signal.aborted) {
        return {
          ok: false,
          response: lifecycleAbortResponse(c, lifecycle, "handler", deps),
        };
      }
      return {
        ok: false,
        response: jsonMcpError(c, {
          status: 500,
          code: "INTERNAL_ERROR",
          message: "MCP handler failed to process request.",
          event: "mcp.handler.failed",
          deps,
        }),
      };
    }

    consumed = await consumeBoundedMcpResponse(mcpResponse, {
      maxBytes: c.get("config").maxResponseBodyBytes,
      secrets,
      signal: lifecycle.signal,
    });
  } finally {
    await closeHandlerOnce();
  }

  if (!consumed.ok) {
    return {
      ok: false,
      response: mapConsumedMcpFailure(c, lifecycle, deps, consumed),
    };
  }
  return { ok: true, mcpResponse, consumed };
}

function mapConsumedMcpFailure(
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  deps: McpWorkerRuntimeDeps,
  consumed: Extract<
    Awaited<ReturnType<typeof consumeBoundedMcpResponse>>,
    { ok: false }
  >,
): Response {
  if (consumed.reason === "aborted") {
    return lifecycleAbortResponse(c, lifecycle, "response", deps);
  }
  if (consumed.reason === "too-large") {
    return jsonMcpError(c, {
      status: 500,
      code: "RESPONSE_TOO_LARGE",
      message: "MCP response exceeded configured byte ceiling.",
      event: "mcp.response.oversized",
      deps,
    });
  }
  if (consumed.reason === "secret-detected") {
    return jsonMcpError(c, {
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Response blocked by secret redaction safeguard.",
      event: "mcp.response.secret_blocked",
      deps,
    });
  }
  return jsonMcpError(c, {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "Failed to read MCP response stream.",
    event: "mcp.response.stream_error",
    deps,
  });
}

export function reconstructMcpResponse(
  mcpResponse: Response,
  consumedBytes: Uint8Array | null,
  requestId: string,
): Response {
  const outHeaders = new Headers(mcpResponse.headers);
  // Never leave a stale Content-Length header on reconstructed responses.
  outHeaders.delete("content-length");
  outHeaders.set("X-Request-Id", requestId);
  outHeaders.set("Cache-Control", "no-store");
  outHeaders.set("X-Content-Type-Options", "nosniff");
  const responseBody =
    consumedBytes === null || NULL_BODY_STATUSES.has(mcpResponse.status)
      ? null
      : consumedBytes;
  return new Response(responseBody, {
    status: mcpResponse.status,
    headers: outHeaders,
  });
}
