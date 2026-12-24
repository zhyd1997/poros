import { expect } from "vitest";
import {
  bindings,
  call,
  expectCompletion,
  origin,
  post,
  redirect,
} from "../oauth-helpers.js";

export const consentCopy = [
  "Poros Access Token",
  "Connect to Poros",
  "Discover Poros tools",
  "Search job opportunities",
  "Maintain connection",
  "poros:read",
  "poros:search",
  "offline_access",
  "are not verified identities",
  'value="approve"',
  'value="deny"',
  "formnovalidate",
  'rel="noreferrer noopener"',
  'referrerpolicy="no-referrer"',
];

export const publicClientRegistration = {
  client_name: "Fixture",
  redirect_uris: [redirect],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
};

export async function installDelegationKey() {
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in keys)) throw new Error("Expected key pair");
  bindings.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
    await crypto.subtle.exportKey("jwk", keys.privateKey),
  );
}

export async function pkcePair(verifier = "x".repeat(48)) {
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
  return { verifier, challenge };
}

export function mcpInitializeBody(id = 1) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fixture", version: "1" },
    },
  });
}

export function handleFromHtml(html: string) {
  return html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
}

export function cookieFrom(response: Response) {
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

export function bearerMcpInit(token: string, body: string): RequestInit {
  return {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body,
  };
}

export async function assertHostileDeny(query: URLSearchParams) {
  const hostileQuery = new URLSearchParams(query);
  hostileQuery.set("state", "</script><script>alert(1)</script>&");
  const hostilePage = await call("/authorize?" + hostileQuery);
  const hostileDenied = await post(
    "/authorize",
    {
      decision: "deny",
      handle: handleFromHtml(await hostilePage.text())!,
    },
    { origin, cookie: cookieFrom(hostilePage) },
  );
  const hostileHtml = await hostileDenied.text();
  const hostileCallback = await expectCompletion(hostileDenied, hostileHtml);
  expect(hostileCallback.searchParams.get("state")).toBe(
    "</script><script>alert(1)</script>&",
  );
  expect(hostileHtml).not.toContain("</script><script>");
}

export async function assertRejectedCredential(query: URLSearchParams) {
  const badCredential = "not-the-proof";
  const badPage = await call("/authorize?" + query);
  const rejectedCredential = await post(
    "/authorize",
    {
      handle: handleFromHtml(await badPage.text())!,
      decision: "approve",
      credential: badCredential,
    },
    { origin, cookie: cookieFrom(badPage) },
  );
  expect(rejectedCredential.status).toBe(401);
  const rejectedBody = await rejectedCredential.text();
  expect(rejectedBody).not.toContain(badCredential);
  expect(rejectedCredential.headers.get("location")).toBeNull();
  expect(JSON.parse(rejectedBody)).toEqual({ error: "access_denied" });

  const htmlFailPage = await call("/authorize?" + query);
  const rejectedHtmlResponse = await post(
    "/authorize",
    {
      handle: handleFromHtml(await htmlFailPage.text())!,
      decision: "approve",
      credential: badCredential,
    },
    {
      origin,
      cookie: cookieFrom(htmlFailPage),
      accept: "text/html",
    },
  );
  expect(rejectedHtmlResponse.status).toBe(401);
  expect(rejectedHtmlResponse.headers.get("content-type")).toContain(
    "text/html",
  );
  const rejectedHtmlBody = await rejectedHtmlResponse.text();
  expect(rejectedHtmlBody).toContain("Access token rejected");
  expect(rejectedHtmlBody).toContain("restart the connection");
  expect(rejectedHtmlBody).not.toContain(badCredential);
  expect(rejectedHtmlBody).not.toContain("stack");
}

export const searchCallBody = JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: {
    name: "poros_search",
    arguments: { query: "Engineer", profile: "quick" },
  },
});
