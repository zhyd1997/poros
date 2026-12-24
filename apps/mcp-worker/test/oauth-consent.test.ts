import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { McpWorkerBindings } from "../src/types.js";
import {
  origin,
  redirect,
  resource,
  proof,
  app,
  caps,
  bindings,
} from "./oauth-helpers.js";

describe("consent auth failure classification", () => {
  async function beginConsent(env: McpWorkerBindings) {
    const reg = await app.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Classifier Fixture",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
        }),
      },
      env,
      createExecutionContext(),
    );
    expect(reg.status).toBe(201);
    const client = (await reg.json<{ client_id: string }>()).client_id;
    const verifier = "y".repeat(48);
    const challenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(verifier),
          ),
        ),
      ),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    const page = await app.request(
      origin +
        "/authorize?" +
        new URLSearchParams({
          client_id: client,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read",
          resource,
          state: "classify",
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
      undefined,
      env,
      createExecutionContext(),
    );
    const html = await page.text();
    const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
    expect(handle).toBeTruthy();
    return {
      handle: handle!,
      cookie: page.headers.get("set-cookie")!.split(";")[0]!,
    };
  }

  async function approveWithGateway(
    gateway: NonNullable<McpWorkerBindings["GATEWAY"]>,
    expectHtml: boolean,
  ) {
    const env: McpWorkerBindings = {
      ...bindings,
      GATEWAY: gateway,
    };
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    env.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const session = await beginConsent(env);
    return app.request(
      origin + "/authorize",
      {
        method: "POST",
        headers: {
          origin,
          cookie: session.cookie,
          "content-type": "application/x-www-form-urlencoded",
          ...(expectHtml
            ? { accept: "text/html" }
            : { accept: "application/json" }),
        },
        body: new URLSearchParams({
          handle: session.handle,
          decision: "approve",
          credential: proof,
        }),
      },
      env,
      createExecutionContext(),
    );
  }

  it("keeps JSON access_denied while classifying HTML for auth and infrastructure failures", async () => {
    const cases: Array<{
      label: string;
      status: number;
      body: Record<string, unknown>;
      htmlTitle: string;
      avoidsRotateAdvice?: boolean;
    }> = [
      {
        label: "invalid token",
        status: 401,
        body: { error: { code: "AUTHENTICATION_FAILED", message: "nope" } },
        htmlTitle: "Access token rejected",
      },
      {
        label: "forbidden principal",
        status: 403,
        body: { error: { code: "AUTHORIZATION_FAILED", message: "denied" } },
        htmlTitle: "Authorization denied",
      },
      {
        label: "rate limited",
        status: 429,
        body: { error: { code: "RATE_LIMIT_EXCEEDED", message: "slow down" } },
        htmlTitle: "Authorization rate limited",
      },
      {
        label: "gateway unavailable",
        status: 503,
        body: { error: { code: "GATEWAY_UNAVAILABLE", message: "down" } },
        htmlTitle: "Authorization temporarily unavailable",
        avoidsRotateAdvice: true,
      },
      {
        label: "gateway timeout",
        status: 504,
        body: { error: { code: "PROVIDER_TIMEOUT", message: "timeout" } },
        htmlTitle: "Authorization verification timed out",
        avoidsRotateAdvice: true,
      },
    ];

    for (const entry of cases) {
      const gateway = {
        fetch: async () => Response.json(entry.body, { status: entry.status }),
      };
      const jsonResponse = await approveWithGateway(gateway, false);
      expect(jsonResponse.status, entry.label).toBe(entry.status);
      expect(await jsonResponse.json(), entry.label).toEqual({
        error: "access_denied",
      });

      const htmlResponse = await approveWithGateway(gateway, true);
      expect(htmlResponse.status, entry.label).toBe(entry.status);
      expect(htmlResponse.headers.get("content-type"), entry.label).toContain(
        "text/html",
      );
      const html = await htmlResponse.text();
      expect(html, entry.label).toContain(entry.htmlTitle);
      expect(html, entry.label).toContain(
        "Do not reuse this authorization page",
      );
      expect(html, entry.label).not.toContain(proof);
      expect(html, entry.label).not.toContain("stack");
      if (entry.avoidsRotateAdvice) {
        expect(html, entry.label).toContain("same Poros Access Token");
        expect(html, entry.label).not.toMatch(
          /Confirm the token with your Poros administrator/i,
        );
      }
    }

    const incompatibleGateway = {
      fetch: async () =>
        Response.json({
          ...caps,
          contractVersion: "2.0.0",
        }),
    };
    const incompatible = await approveWithGateway(incompatibleGateway, true);
    expect(incompatible.status).toBe(409);
    expect(await incompatible.text()).toContain(
      "Authorization service misconfigured",
    );
    const incompatibleJson = await approveWithGateway(
      incompatibleGateway,
      false,
    );
    expect(incompatibleJson.status).toBe(409);
    expect(await incompatibleJson.json()).toEqual({ error: "access_denied" });
  });
});
