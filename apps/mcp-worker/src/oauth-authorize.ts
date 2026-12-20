import {
  authorizationErrorRedirect,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import type { Context } from "hono";
import { createGatewayBearerAuthenticator } from "./auth.js";
import { coordinator, digest } from "./oauth-provider.js";
import { readScope, supportedScopes } from "./oauth-scopes.js";
import { redirectMatchesRegistration } from "./oauth-redirect.js";
import {
  authorizeFailure,
  callbackNavigation,
  consentPageCsp,
  isFormUrlEncoded,
} from "./oauth-ui.js";
import type { McpWorkerAppEnv, McpWorkerRuntimeDeps } from "./types.js";
import { consentDocument } from "./ui/consent.js";
import { oauthUiErrorFromAuthFailure } from "./ui/error.js";

export async function handleAuthorizeRequest(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly deps: McpWorkerRuntimeDeps;
  readonly req: Request;
  readonly origin: string;
  readonly api: OAuthHelpers;
}): Promise<Response> {
  if (params.req.method === "GET") {
    return handleAuthorizeGet(params);
  }
  return handleAuthorizePost(params);
}

async function handleAuthorizeGet(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly req: Request;
  readonly origin: string;
  readonly api: OAuthHelpers;
}): Promise<Response> {
  const { c, req, origin, api } = params;
  const auth = await api.parseAuthRequest(req);
  const callbackPreview = new URLSearchParams();
  if (auth.state) callbackPreview.set("state", auth.state);
  callbackPreview.set("iss", origin);
  // Reserve 512 chars for `?`/`&`, `code=<userId>:<grantId>:<secret>`,
  // and separators so URLSearchParams encoding (which expands
  // `! ' ( ) *` to 3 bytes) can never exceed redirectMatchesRegistration's 4096 cap.
  if (
    auth.redirectUri.length + callbackPreview.toString().length + 512 >
    4096
  ) {
    return authorizeFailure(
      req,
      "invalid_request",
      400,
      { error: "invalid_request" },
      c.get("requestId"),
    );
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
  // same-origin keeps native form POSTs from sending Origin: null
  // (no-referrer does). The POST answer is a same-origin completion
  // document, so Chrome's form-action checks never follow the
  // client's callback chain. That document uses no-referrer.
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

async function handleAuthorizePost(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly deps: McpWorkerRuntimeDeps;
  readonly req: Request;
  readonly origin: string;
  readonly api: OAuthHelpers;
}): Promise<Response> {
  const { c, deps, req, origin, api } = params;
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
    return authorizeFailure(
      req,
      "invalid_request",
      400,
      { error: "invalid_request" },
      c.get("requestId"),
    );
  }
  const claimConsent = async () =>
    coordinator(c.env).claim("consent:" + (await digest(handle)), 3600);
  if (decision === "deny") {
    return denyAuthorizeConsent({ c, req, api, handle, claimConsent });
  }
  return approveAuthorizeConsent({
    c,
    deps,
    req,
    origin,
    api,
    form,
    handle,
    claimConsent,
  });
}

async function denyAuthorizeConsent(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly req: Request;
  readonly api: OAuthHelpers;
  readonly handle: string;
  readonly claimConsent: () => Promise<boolean>;
}): Promise<Response> {
  const { c, req, api, handle, claimConsent } = params;
  const denied = await api.denyConsent(req, handle);
  if (!(await claimConsent())) {
    return authorizeFailure(
      req,
      "session_consumed",
      400,
      { error: "invalid_request" },
      c.get("requestId"),
      denied.headers,
    );
  }
  return callbackNavigation(
    denied.redirectTo,
    denied.request.redirectUri,
    denied.headers,
    c.get("requestId"),
  );
}

async function approveAuthorizeConsent(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly deps: McpWorkerRuntimeDeps;
  readonly req: Request;
  readonly origin: string;
  readonly api: OAuthHelpers;
  readonly form: URLSearchParams;
  readonly handle: string;
  readonly claimConsent: () => Promise<boolean>;
}): Promise<Response> {
  const { c, deps, req, origin, api, form, handle, claimConsent } = params;
  const consent = await api.approveConsent(req, handle);
  if (!(await claimConsent())) {
    return authorizeFailure(
      req,
      "session_consumed",
      400,
      { error: "invalid_request" },
      c.get("requestId"),
      consent.headers,
    );
  }
  const credential = form.get("credential") ?? "";
  if (!/^[!-~]{8,512}$/.test(credential)) {
    return authorizeFailure(
      req,
      "access_denied",
      403,
      { error: "access_denied" },
      c.get("requestId"),
      consent.headers,
    );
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
    return authorizeFailure(
      req,
      oauthUiErrorFromAuthFailure(proof),
      proof.status,
      { error: "access_denied" },
      c.get("requestId"),
      consent.headers,
    );
  }
  return completeApprovedAuthorization({
    c,
    api,
    origin,
    consent,
    principalId: proof.caller.principalId,
  });
}

async function completeApprovedAuthorization(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly api: OAuthHelpers;
  readonly origin: string;
  readonly consent: Awaited<ReturnType<OAuthHelpers["approveConsent"]>>;
  readonly principalId: string;
}): Promise<Response> {
  const { c, api, consent, principalId } = params;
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
