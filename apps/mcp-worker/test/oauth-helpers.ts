import { createExecutionContext, env } from "cloudflare:test";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings } from "../src/types.js";
import { oauthUiStyleHash } from "../src/ui/styles.js";
import { expect } from "vitest";

export const origin = "https://poros.example";
export const redirect = "https://agent.example/callback";
export const resource = origin + "/mcp";
export const proof = "synthetic-principal-proof";
export const app = createMcpWorkerApp();
export const limit = { limit: async () => ({ success: true }) };
export const caps = {
  apiVersion: "v1",
  principalId: "test-user",
  providers: [],
  limits: {
    maxRequestBodyBytes: 65536,
    maxResponseBodyBytes: 2097152,
    maxPageSize: 100,
    maxTimeoutMs: 8000,
  },
};
export const bindings: McpWorkerBindings = {
  ...env,
  MCP_AUTH_MODE: "oauth",
  MCP_OAUTH_ISSUER: origin,
  MCP_GATEWAY_TRANSPORT: "service-binding",
  RL_MCP_PREAUTH: limit,
  RL_MCP_PRINCIPAL: limit,
  RL_MCP_UNAUTHENTICATED: limit,
  GATEWAY: {
    async fetch(input, init) {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === "/health")
        return Response.json({
          status: "ok",
          apiVersion: "v1",
          contractVersion: "1.2.0",
        });
      const header = req.headers.get("authorization");
      if (
        header !== "Bearer " + proof &&
        !header?.startsWith("Poros-Delegation ")
      )
        return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json(caps);
    },
  },
  MCP_DELEGATION_KID: "fixture",
  MCP_DELEGATION_AUDIENCE: "local-gateway",
};
export function call(path: string, init?: RequestInit) {
  return app.request(origin + path, init, bindings, createExecutionContext());
}
export const post = (
  path: string,
  fields: Record<string, string>,
  headers?: Record<string, string>,
) =>
  call(path, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: headers ?? {},
  });
export function completionUrl(body: string) {
  const href = body.match(/<a[^>]*\shref="([^"]*)"/)?.[1];
  if (!href) throw new Error("missing continue link");
  return new URL(
    href
      .replaceAll("&amp;", "&")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">"),
  );
}

export async function expectCompletion(response: Response, body: string) {
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toContain("text/html");
  const csp = response.headers.get("content-security-policy") ?? "";
  const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)?.[1];
  const styleHash = await oauthUiStyleHash();
  expect(nonce).toBeTruthy();
  expect(csp).toContain(`style-src '${styleHash}'`);
  expect(csp).toContain("form-action 'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain(redirect);
  expect(body).toContain(`nonce="${nonce}"`);
  expect(body.match(/<script/g)).toHaveLength(1);
  expect(body).not.toContain(proof);
  expect(body).toMatch(/Authorization approved|Authorization cancelled/);
  return completionUrl(body);
}
