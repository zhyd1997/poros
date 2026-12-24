import { createExecutionContext } from "cloudflare:test";
import * as gatewayClient from "@workspace/gateway-client";
import { describe, expect, it, vi } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";
import { coordinator, digest } from "../src/oauth-provider.js";
import { origin, resource, proof, caps, bindings } from "./oauth-helpers.js";
import {
  withDelegationKeys,
  gatewayWithSearch,
  registerAndAuthorize,
  rpc,
} from "./oauth-gemini-helpers.js";

describe("Gemini-style OAuth compatibility (simulated; not a live Gemini session)", () => {
  it.each([
    ["bearer", "bearer-token", false],
    ["oauth", "oauth", true],
    ["hybrid", "bearer-token", true],
    ["hybrid", "oauth", true],
  ] as const)(
    "reports %s host capabilities for a %s caller",
    async (mode, scheme, oauthSupported) => {
      const env = await withDelegationKeys({
        ...bindings,
        MCP_AUTH_MODE: mode,
        MCP_LEGACY_TOKEN_DIGESTS: await digest(proof),
      });
      const token =
        scheme === "oauth"
          ? (await registerAndAuthorize(env, "poros:read")).tokens.access_token
          : proof;
      const response = await rpc(env, token, "tools/call", {
        name: "poros_get_capabilities",
        arguments: {},
      });
      expect(response.status).toBe(200);
      const data = (await response.text()).match(/^data: (.+)$/m);
      expect(data).toBeTruthy();
      const { result } = JSON.parse(data![1]!);
      const auth = result.structuredContent.authentication;
      expect(auth).toMatchObject({
        required: true,
        scheme,
        credentialSource: "http-authorization-header",
        oauthSupported,
      });
      expect(auth.oauthExtensionBoundary).toContain(
        oauthSupported ? "signed delegation" : "OAuth is disabled",
      );
      if (mode === "hybrid")
        expect(auth.oauthExtensionBoundary).toContain("Bearer");
      const text = result.content[0]!.text;
      expect(text).toContain(`scheme=${scheme}`);
      expect(text).toContain(`oauthSupported=${oauthSupported}`);
      expect(text).toContain(auth.oauthExtensionBoundary);
      expect(JSON.stringify(result)).not.toMatch(/v0\.3|OIDC|planned behind/);
    },
  );

  it.each(["oauth", "hybrid", "bearer"])(
    "checks unsupported methods in %s mode",
    async (mode) => {
      const paths: string[] = [];
      const executions = { value: 0 };
      const logs: McpWorkerLogEntry[] = [];
      const env = await withDelegationKeys({
        ...bindings,
        MCP_AUTH_MODE: mode,
        MCP_LEGACY_TOKEN_DIGESTS: await digest(proof),
        GATEWAY: gatewayWithSearch(executions, paths),
      });
      const grant =
        mode === "bearer"
          ? undefined
          : await registerAndAuthorize(env, "poros:read");
      const store = coordinator(env);
      let active = 0;
      const observed = {
        ...env,
        OAUTH_STATE: {
          getByName: () => ({
            active(id: string) {
              active++;
              return store.active(id);
            },
          }),
        } as unknown as McpWorkerBindings["OAUTH_STATE"],
      };
      const deny = { limit: async () => ({ success: false }) };
      let time = Date.now();
      const worker = createMcpWorkerApp({
        logSink: (entry) => logs.push(entry),
        now: () => new Date(time),
      });
      const clients = vi.spyOn(gatewayClient, "GatewayClient");
      try {
        async function probe(
          method: string,
          token: string | undefined,
          status: number,
          overrides: Partial<McpWorkerBindings> = {},
          requestOrigin?: string,
        ) {
          paths.length = active = logs.length = 0;
          clients.mockClear();
          const response = await worker.request(
            resource,
            {
              method,
              headers: {
                ...(token ? { authorization: "Bearer " + token } : {}),
                ...(requestOrigin ? { origin: requestOrigin } : {}),
              },
            },
            { ...observed, ...overrides },
            createExecutionContext(),
          );
          expect(response.status).toBe(status);
          const requestId = response.headers.get("x-request-id");
          expect(requestId).toBeTruthy();
          expect(await response.json()).toMatchObject({ requestId });
          expect(logs).toMatchObject([{ method, requestId, status }]);
          expect(response.headers.get("allow")).toBe(
            status === 405 ? "POST" : null,
          );
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(response.headers.get("x-content-type-options")).toBe(
            "nosniff",
          );
          if (status === 405)
            expect(logs[0]).toMatchObject({
              event: "mcp.method_not_allowed",
              principalId: caps.principalId,
            });
          if (status === 429)
            expect(response.headers.has("retry-after")).toBe(true);
          const header = response.headers.get("www-authenticate");
          if (status !== 401) expect(header).toBeNull();
          else if (token) expect(header).toContain('error="invalid_token"');
          else if (mode === "bearer")
            expect(header).toBe('Bearer realm="poros-mcp"');
          else
            expect(header).toBe(
              `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access"`,
            );
          const verified = token && !requestOrigin && !overrides.RL_MCP_PREAUTH;
          const bearer =
            verified &&
            (mode === "bearer" || (mode === "hybrid" && token === proof));
          const oauth = verified && !bearer;
          const expectedPaths = bearer ? ["GET /v1/capabilities"] : [];
          expect({
            active,
            paths,
            clients: clients.mock.calls.length,
            upstream: executions.value,
          }).toEqual({
            active: oauth ? 1 : 0,
            paths: expectedPaths,
            clients: expectedPaths.length,
            upstream: 0,
          });
        }
        for (const method of ["GET", "DELETE"]) {
          await probe(method, undefined, 401);
          await probe(method, undefined, 429, { RL_MCP_UNAUTHENTICATED: deny });
          const valid = grant?.tokens.access_token ?? proof;
          await probe(method, valid, 403, {}, "https://denied.example");
          await probe(method, valid, 429, { RL_MCP_PREAUTH: deny });
          await probe(method, "invalid-token", 401);
          if (mode !== "oauth") await probe(method, proof, 405);
          if (grant) {
            await probe(method, valid, 405);
            time += (grant.tokens.expires_in + 1) * 1000;
            await probe(method, valid, 401);
            expect(logs[0]?.oauthReason).toBe("token_expired");
            time -= (grant.tokens.expires_in + 1) * 1000;
          }
        }
        if (grant) {
          expect(
            (
              await grant.form("/oauth/token", {
                client_id: grant.client,
                token: grant.tokens.access_token,
              })
            ).status,
          ).toBe(200);
          for (const method of ["GET", "DELETE"]) {
            await probe(method, grant.tokens.access_token, 401);
            expect(logs[0]?.oauthReason).toBe("token_inactive_or_revoked");
          }
        }
      } finally {
        clients.mockRestore();
      }
    },
  );
});
