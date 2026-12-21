import {
  GATEWAY_LIMITS,
  sanitizeCorrelationId,
} from "@workspace/gateway-contracts";
import { createMiddleware } from "hono/factory";
import { loadGatewayRuntimeConfig } from "../config.js";
import { jsonGatewayError } from "../http-error.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

const FORBIDDEN_QUERY_CREDENTIAL_PARAMS = new Set([
  "token",
  "access_token",
  "gateway_token",
  "api_key",
  "apikey",
  "authorization",
  "auth",
  "key",
]);

export function createRequestContextMiddleware(deps: GatewayRuntimeDeps) {
  return createMiddleware<GatewayAppEnv>(
    async function handleRequestContext(c, next) {
      const requestId = crypto.randomUUID();
      const correlationId =
        sanitizeCorrelationId(c.req.header("x-correlation-id")) ??
        sanitizeCorrelationId(c.req.header("x-request-id"));
      const now = deps.now?.() ?? new Date();
      c.set("requestId", requestId);
      if (correlationId) {
        c.set("correlationId", correlationId);
      }
      c.set("startedAtMs", now.getTime());
      // Always advertise the Gateway-minted request id; echo correlation separately.
      c.header("X-Request-Id", requestId);
      if (correlationId) {
        c.header("X-Correlation-Id", correlationId);
      }
      c.header("Cache-Control", "no-store");
      c.header("X-Content-Type-Options", "nosniff");
      c.header("X-Frame-Options", "DENY");
      c.header("Referrer-Policy", "no-referrer");

      // Never permit tokens or API keys in URL query parameters.
      const url = new URL(c.req.url);
      for (const key of url.searchParams.keys()) {
        if (FORBIDDEN_QUERY_CREDENTIAL_PARAMS.has(key.toLowerCase())) {
          return jsonGatewayError(c, {
            code: "INVALID_REQUEST",
            message: "Credentials must not be passed in URL query parameters.",
            event: "gateway.request.rejected",
            logSink: deps.logSink,
            now: deps.now,
          });
        }
      }

      // Load and validate server-side runtime configuration cleanly.
      try {
        const runtimeConfig =
          deps.runtimeConfig ?? loadGatewayRuntimeConfig(c.env);
        c.set("runtimeConfig", runtimeConfig);
      } catch {
        return jsonGatewayError(c, {
          code: "INTERNAL_ERROR",
          message: "Gateway configuration is invalid.",
          event: "gateway.config.error",
          logSink: deps.logSink,
          now: deps.now,
        });
      }

      if (c.req.method === "POST") {
        const rawContentType = c.req.header("content-type") ?? "";
        const mediaType = rawContentType.split(";", 1)[0]?.trim().toLowerCase();
        if (mediaType !== "application/json") {
          return jsonGatewayError(c, {
            code: "INVALID_REQUEST",
            message: "Content-Type must be application/json.",
            source: "gateway",
            usage: { upstreamDispatched: false, requests: 0 },
            event: "gateway.request.rejected",
            logSink: deps.logSink,
            now: deps.now,
          });
        }

        const contentLengthHeader = c.req.header("content-length");
        if (contentLengthHeader !== undefined) {
          const declared = Number(contentLengthHeader);
          if (
            !Number.isFinite(declared) ||
            declared < 0 ||
            declared > GATEWAY_LIMITS.maxRequestBodyBytes
          ) {
            return jsonGatewayError(c, {
              code: "INVALID_REQUEST",
              message: "Request body exceeds maximum allowed size.",
              statusOverride: 413,
              event: "gateway.request.too_large",
              logSink: deps.logSink,
              now: deps.now,
            });
          }
        }
      }

      await next();
    },
  );
}

/**
 * Read a bounded UTF-8 JSON request body without buffering unbounded input.
 */
export async function readBoundedRequestJson(
  request: Request,
  maxBytes: number = GATEWAY_LIMITS.maxRequestBodyBytes,
): Promise<
  | { ok: true; value: unknown; rawText: string; rawBytes: Uint8Array }
  | { ok: false; reason: "too-large" | "invalid-json" }
> {
  if (!request.body) {
    return { ok: false, reason: "invalid-json" };
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too-large" };
      }
      chunks.push(value);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: "invalid-json" };
  } finally {
    reader.releaseLock();
  }

  const rawBytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    rawBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, value: JSON.parse(text), rawText: text, rawBytes };
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
}
