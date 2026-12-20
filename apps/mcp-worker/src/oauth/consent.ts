import { authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import type { Context } from "hono";
import { createGatewayBearerAuthenticator } from "../auth.js";
import { coordinator, digest, type oauthServer } from "../oauth-provider.js";
import { readScope, supportedScopes } from "../oauth-scopes.js";
import type { McpWorkerAppEnv, McpWorkerRuntimeDeps } from "../types.js";
import { consentDocument } from "../ui/consent.js";
import { oauthUiErrorFromAuthFailure } from "../ui/error.js";
import { redirectMatchesRegistration } from "./redirect-validation.js";
import {
  authorizeFailure,
  callbackNavigation,
  consentPageCsp,
  isFormUrlEncoded,
} from "./responses.js";

type OAuthApi = ReturnType<ReturnType<typeof oauthServer>["getOAuthApi"]>;

export async function handleAuthorizeGet(
  c: Context<McpWorkerAppEnv>,
  req: Request,
  api: OAuthApi,
  origin: string,
): Promise<Response> {
  const auth = await api.parseAuthRequest(req);
  const callbackPreview = new URLSearchParams();
  if (auth.state) callbackPreview.set("state", auth.state);
  callbackPreview.set("iss", origin);
  if (
    auth.redirectUri.length + callbackPreview.toString().length + 512 >
    4096
  ) {
    return authorizeFailure({
      request: req,
      kind: "invalid_request",
      status: 400,
      jsonBody: { error: "invalid_request" },
      requestId: c.get("requestId"),
    });
  }
  const invalidPkce =
    !auth.codeChallenge || auth.codeChallengeMethod !== "S256";
  if (
    invalidPkce ||
    !auth.scope.includes(readScope) ||
    auth.scope.some((s) => !supportedScopes.some((scope) => scope === s))
  ) {
    return new Response(null, {
      status: 303,
      headers: {
        location: authorizationErrorRedirect(
          auth,
          invalidPkce ? "invalid_request" : "invalid_scope",
        ),
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-request-id": c.get("requestId"),
      },
    });
  }
  const info = await api.describeConsent(auth);
  const { handle, headers } = await api.beginConsent(auth);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("x-request-id", c.get("requestId"));
  headers.set("content-security-policy", await consentPageCsp());
  return new Response(
    String(
      await consentDocument({
        handle,
        clientName: info.clientName,
        redirectHost: info.redirectHost,
        scopes: auth.scope,
      }),
    ),
    { headers },
  );
}

export async function handleAuthorizePost(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly req: Request;
  readonly api: OAuthApi;
  readonly origin: string;
  readonly deps: McpWorkerRuntimeDeps;
}): Promise<Response> {
  const { c, req, api, origin, deps } = params;
  const env = c.env;
  if (
    req.headers.get("origin") !== origin ||
    !isFormUrlEncoded(req.headers.get("content-type"))
  ) {
    return c.json({ error: "invalid_request" }, 403);
  }
  const form = new URLSearchParams(await req.clone().text());
  const handle = form.get("handle") ?? "";
  const decision = form.get("decision");
  if (decision !== "approve" && decision !== "deny") {
    return authorizeFailure({
      request: req,
      kind: "invalid_request",
      status: 400,
      jsonBody: { error: "invalid_request" },
      requestId: c.get("requestId"),
    });
  }
  const claimConsent = async () =>
    coordinator(env).claim("consent:" + (await digest(handle)), 3600);
  if (decision === "deny") {
    const denied = await api.denyConsent(req, handle);
    if (!(await claimConsent())) {
      return authorizeFailure({
        request: req,
        kind: "session_consumed",
        status: 400,
        jsonBody: { error: "invalid_request" },
        requestId: c.get("requestId"),
        cookieSource: denied.headers,
      });
    }
    return callbackNavigation(
      denied.redirectTo,
      denied.request.redirectUri,
      denied.headers,
      c.get("requestId"),
    );
  }
  const consent = await api.approveConsent(req, handle);
  if (!(await claimConsent())) {
    return authorizeFailure({
      request: req,
      kind: "session_consumed",
      status: 400,
      jsonBody: { error: "invalid_request" },
      requestId: c.get("requestId"),
      cookieSource: consent.headers,
    });
  }
  return completeApprovedConsent({
    c,
    req,
    api,
    origin,
    deps,
    credential: form.get("credential") ?? "",
    consent,
  });
}

async function completeApprovedConsent(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly req: Request;
  readonly api: OAuthApi;
  readonly origin: string;
  readonly deps: McpWorkerRuntimeDeps;
  readonly credential: string;
  readonly consent: Awaited<ReturnType<OAuthApi["approveConsent"]>>;
}): Promise<Response> {
  const { c, req, api, origin, deps, credential, consent } = params;
  if (!/^[!-~]{8,512}$/.test(credential)) {
    return authorizeFailure({
      request: req,
      kind: "access_denied",
      status: 403,
      jsonBody: { error: "access_denied" },
      requestId: c.get("requestId"),
      cookieSource: consent.headers,
    });
  }
  const proof = await createGatewayBearerAuthenticator().authenticate(
    new Request(origin, {
      headers: { authorization: "Bearer " + credential },
      signal: AbortSignal.timeout(c.get("config").requestDeadlineMs),
    }),
    c.get("config"),
    deps,
    undefined,
    { env: c.env, correlationId: c.get("requestId") },
  );
  if (!proof.ok) {
    return authorizeFailure({
      request: req,
      kind: oauthUiErrorFromAuthFailure(proof),
      status: proof.status,
      jsonBody: { error: "access_denied" },
      requestId: c.get("requestId"),
      cookieSource: consent.headers,
    });
  }
  const principalId = proof.caller.principalId;
  const completed = await api.completeAuthorization({
    request: consent.request,
    userId: await digest(principalId),
    scope: consent.request.scope,
    metadata: {},
    props: { principalId },
    revokeExistingGrants: false,
  });
  const code = new URL(completed.redirectTo).searchParams.get("code");
  if (
    !code ||
    !redirectMatchesRegistration(
      completed.redirectTo,
      consent.request.redirectUri,
    )
  ) {
    throw new Error("Authorization code unavailable");
  }
  await coordinator(c.env).registerCode(await digest(code));
  return callbackNavigation(
    completed.redirectTo,
    consent.request.redirectUri,
    consent.headers,
    c.get("requestId"),
  );
}
