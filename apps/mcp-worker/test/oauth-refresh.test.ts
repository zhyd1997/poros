import { describe, expect, it } from "vitest";
import {
  origin,
  redirect,
  resource,
  proof,
  bindings,
  call,
  post,
  expectCompletion,
} from "./oauth-helpers.js";

describe("OAuth refresh and revocation", () => {
  it("revokes the entire token family when a rotated refresh token is replayed and enforces RFC 6749 Basic auth", async () => {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    bindings.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential Reuse Fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "client_secret_basic",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId, client_secret: clientSecret } =
      await reg.json<{ client_id: string; client_secret: string }>();
    const basicHeader =
      "Basic " +
      btoa(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      );

    // Malformed Basic header returns 401 with WWW-Authenticate: Basic.
    const badBasic = await post(
      "/oauth/token",
      { grant_type: "authorization_code", code: "abc" },
      { authorization: "Basic not-a-colon-pair" },
    );
    expect(badBasic.status).toBe(401);
    expect(badBasic.headers.get("www-authenticate")).toBe("Basic");

    // Multiple authentication methods (Basic + body client_id) returns 400 invalid_request.
    const multiAuth = await post(
      "/oauth/token",
      { grant_type: "authorization_code", code: "abc", client_id: clientId },
      { authorization: basicHeader },
    );
    expect(multiAuth.status).toBe(400);
    expect(await multiAuth.json()).toEqual({ error: "invalid_request" });

    // Complete authorization and exchange using Basic auth.
    const verifier = "z".repeat(48);
    const codeChallenge = btoa(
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
    const page = await call(
      "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read offline_access",
          resource,
          state: "reuse-test",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }),
    );
    const handle = (await page.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const approved = await post(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      { origin, cookie: page.headers.get("set-cookie")!.split(";")[0]! },
    );
    const callback = await expectCompletion(approved, await approved.text());
    const initial = await (
      await post(
        "/oauth/token",
        {
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          resource,
          redirect_uri: redirect,
          code_verifier: verifier,
        },
        { authorization: basicHeader },
      )
    ).json<{ access_token: string; refresh_token: string }>();

    // First rotation succeeds.
    const rotatedRes = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: initial.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(rotatedRes.status).toBe(200);
    const rotated = await rotatedRes.json<{
      access_token: string;
      refresh_token: string;
    }>();

    // Replaying the rotated (previous) refresh token fails AND revokes the entire family.
    const replayed = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: initial.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toEqual({ error: "invalid_grant" });

    // Both the newly rotated access token and refresh token are now invalidated.
    const afterReplayMcp = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + rotated.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        },
      }),
    });
    expect(afterReplayMcp.status).toBe(401);
    const afterReplayRefresh = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(afterReplayRefresh.status).toBe(400);
    expect(await afterReplayRefresh.json()).toEqual({ error: "invalid_grant" });
  });
});
