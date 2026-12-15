import { GatewayClient } from "@workspace/gateway-client";
import {
  DELEGATION_ISSUANCE_TTL_MS,
  delegationBodyHash,
  signDelegation,
  isGatewayContractCompatible,
} from "@workspace/gateway-contracts";
import {
  AuthorizationError,
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import type { Hono } from "hono";
import {
  createGatewayBearerAuthenticator,
  extractBearerToken,
  type McpRequestAuthenticator,
} from "./auth.js";
import {
  coordinator,
  defaultResourceChallengeScope,
  digest,
  issuer,
  metadataPath,
  oauthServer,
  resourceScopes,
  scopes,
} from "./oauth-provider.js";
import {
  checkEdgeRateLimit,
  extractTrustedCallerKey,
} from "./middleware/security.js";
import { readBoundedRequestBody } from "./stream.js";
import { resolveGatewayTransport } from "./transport.js";
import type {
  McpWorkerAppEnv,
  McpWorkerBindings,
  McpWorkerRuntimeDeps,
} from "./types.js";
import {
  completionDocument,
  completionOutcomeFromRedirect,
} from "./ui/completion.js";
import { consentDocument } from "./ui/consent.js";
import {
  oauthErrorDocument,
  oauthUiErrorFromAuthFailure,
  prefersHtml,
  type OAuthUiErrorKind,
} from "./ui/error.js";
import { oauthUiStyleHash } from "./ui/styles.js";

// Wrangler serves the public issuer on a proxy and rewrites request.url to the
// internal runtime address. Loopback issuers therefore match `/mcp` exactly.
// Public issuers still require the canonical origin.
export function presentedResourceMatches(requestUrl: string, resource: string) {
  const url = new URL(requestUrl);
  if (url.origin + url.pathname === resource) return true;
  if (url.pathname !== "/mcp") return false;
  const canonical = new URL(resource);
  return (
    canonical.protocol === "http:" &&
    (canonical.hostname === "127.0.0.1" ||
      canonical.hostname === "localhost" ||
      canonical.hostname === "[::1]")
  );
}

// Parameters the authorization server adds or replaces on the registered URI.
const OAUTH_RESPONSE_PARAMS = new Set([
  "code",
  "state",
  "iss",
  "error",
  "error_description",
  "error_uri",
]);

/**
 * The callback must be the client's exact registered redirect URI, plus OAuth
 * response parameters. Origin, path, and any other registered query must match.
 */
function hasControlCharacter(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function nonOauthParamSignature(params: URLSearchParams) {
  const pairs: string[] = [];
  for (const [key, value] of params) {
    if (OAUTH_RESPONSE_PARAMS.has(key)) continue;
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  pairs.sort();
  return pairs.join("&");
}

function oauthResponseParamsAreConsistent(params: URLSearchParams) {
  const codes = params.getAll("code");
  const errors = params.getAll("error");
  if (codes.length > 0 && errors.length > 0) return false;
  for (const key of OAUTH_RESPONSE_PARAMS) {
    if (params.getAll(key).length > 1) return false;
  }
  return true;
}

export function redirectMatchesRegistration(
  redirectTo: string,
  redirectUri: string,
) {
  if (
    redirectTo.length > 4096 ||
    redirectUri.length > 2048 ||
    hasControlCharacter(redirectTo) ||
    hasControlCharacter(redirectUri)
  )
    return false;
  let target: URL;
  let registered: URL;
  try {
    target = new URL(redirectTo);
    registered = new URL(redirectUri);
  } catch {
    return false;
  }
  if (target.username || target.password || target.hash) return false;
  if (registered.username || registered.password || registered.hash)
    return false;
  if (target.protocol !== "https:" || registered.protocol !== "https:")
    return false;
  if (
    target.origin !== registered.origin ||
    target.pathname !== registered.pathname
  )
    return false;
  if (
    nonOauthParamSignature(target.searchParams) !==
    nonOauthParamSignature(registered.searchParams)
  )
    return false;
  if (!oauthResponseParamsAreConsistent(target.searchParams)) return false;
  return true;
}

/** JSON text that cannot close the surrounding script element. */
export function serializeInlineScript(value: string) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function callbackNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function consentPageCsp() {
  const styleHash = await oauthUiStyleHash();
  return `default-src 'none'; style-src '${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

async function completionPageCsp(nonce: string) {
  const styleHash = await oauthUiStyleHash();
  return `default-src 'none'; style-src '${styleHash}'; script-src 'nonce-${nonce}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
}

async function errorPageCsp() {
  const styleHash = await oauthUiStyleHash();
  return `default-src 'none'; style-src '${styleHash}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
}

async function htmlErrorResponse(
  kind: OAuthUiErrorKind,
  status: number,
  requestId?: string,
) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": await errorPageCsp(),
  });
  return new Response(String(await oauthErrorDocument({ kind, requestId })), {
    status,
    headers,
  });
}

async function authorizeFailure(
  request: Request,
  kind: OAuthUiErrorKind,
  status: number,
  jsonBody: Record<string, unknown>,
  requestId?: string,
) {
  if (prefersHtml(request)) return htmlErrorResponse(kind, status, requestId);
  return Response.json(jsonBody, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

async function callbackNavigation(
  redirectTo: string,
  redirectUri: string,
  headers: Headers,
) {
  if (!redirectMatchesRegistration(redirectTo, redirectUri)) {
    return Response.json(
      { error: "invalid_request" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  const nonce = callbackNonce();
  const outcome = completionOutcomeFromRedirect(redirectTo);
  headers.delete("location");
  headers.delete("content-length");
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", await completionPageCsp(nonce));
  return new Response(
    String(
      await completionDocument(
        redirectTo,
        nonce,
        outcome,
        serializeInlineScript(redirectTo),
      ),
    ),
    {
      status: 200,
      headers,
    },
  );
}

export function challenge(
  env: McpWorkerBindings,
  scope: string,
  error?: string,
) {
  return (
    'Bearer resource_metadata="' +
    issuer(env) +
    metadataPath +
    '", scope="' +
    scope +
    '"' +
    (error ? ', error="' + error + '"' : "")
  );
}

export function modeAuthenticator(): McpRequestAuthenticator {
  const bearer = createGatewayBearerAuthenticator();
  return {
    async authenticate(request, config, deps, lifecycle, context) {
      const env = context?.env ?? {};
      if ((env.MCP_AUTH_MODE ?? "bearer") === "bearer")
        return bearer.authenticate(request, config, deps, lifecycle, context);
      const header = request.headers.get("authorization");
      const extracted = extractBearerToken(header);
      if (
        "token" in extracted &&
        env.MCP_AUTH_MODE === "hybrid" &&
        env
          .MCP_LEGACY_TOKEN_DIGESTS!.split(",")
          .includes(await digest(extracted.token))
      ) {
        return bearer.authenticate(request, config, deps, lifecycle, context);
      }
      const token = "token" in extracted ? extracted.token : undefined;
      const resource = issuer(env) + "/mcp";
      const verified =
        presentedResourceMatches(request.url, resource) &&
        token &&
        (await coordinator(env).active(await digest(token)))
          ? await oauthServer(env).validateToken<{ principalId: string }>(
              resource,
              token,
              env,
            )
          : null;
      const nowMs = () => (deps.now?.() ?? new Date()).getTime();
      if (
        !verified ||
        verified.audience !== resource ||
        verified.expiresAt * 1000 <= nowMs()
      )
        return {
          ok: false,
          status: 401,
          code: "AUTHENTICATION_FAILED",
          message: "OAuth authorization required.",
          reasonEvent: "mcp.oauth.unauthorized",
          wwwAuthenticate: challenge(
            env,
            defaultResourceChallengeScope,
            header ? "invalid_token" : undefined,
          ),
        };
      if (!verified.scope.includes("poros:read"))
        return {
          ok: false,
          status: 403,
          code: "AUTHORIZATION_FAILED",
          message: "Read permission required.",
          reasonEvent: "mcp.oauth.insufficient_scope",
          requiredScope: "poros:read",
          missingScope: "poros:read",
          wwwAuthenticate: challenge(
            env,
            defaultResourceChallengeScope,
            "insufficient_scope",
          ),
        };
      const principalId = verified.props.principalId;
      const transport = resolveGatewayTransport(env, config, deps);
      const marker = "poros-delegation-context";
      const remainingMs = lifecycle?.remainingMs();
      const healthTimeoutMs =
        remainingMs !== undefined
          ? Math.max(
              100,
              Math.min(config.requestDeadlineMs, Math.floor(remainingMs)),
            )
          : config.requestDeadlineMs;
      const client = new GatewayClient(
        {
          baseUrl: transport.baseUrl,
          token: marker,
          allowInsecureLocalhost: transport.allowInsecureLocalhost,
          timeoutMs: healthTimeoutMs,
        },
        {
          fetch: transport.fetch,
          ...(context?.correlationId
            ? { correlationId: context.correlationId }
            : {}),
          ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
        },
      );
      const health = await client.health(lifecycle?.signal);
      if (
        !isGatewayContractCompatible({
          clientMinContractVersion: "1.2.0",
          serverContractVersion: health.contractVersion,
        }).compatible
      )
        return {
          ok: false,
          status: 409,
          code: "PROTOCOL_INCOMPATIBLE",
          message: "Gateway delegation requires contract 1.2.0.",
          reasonEvent: "mcp.oauth.gateway_incompatible",
        };
      const delegatedFetch: typeof fetch = async (input, init) => {
        const inner = new Request(input, init);
        const path = new URL(inner.url).pathname;
        const read = inner.method === "GET" && path === "/v1/capabilities";
        if (
          !read &&
          (!verified.scope.includes("poros:search") || inner.method !== "POST")
        )
          throw new Error("Scope denied");
        let body = "";
        if (!read) {
          if (typeof init?.body === "string") body = init.body;
          else if (init?.body !== undefined && init?.body !== null)
            body = await inner.clone().text();
          else if (input instanceof Request) body = await inner.clone().text();
        }
        const currentMs = nowMs();
        const exp = Math.floor(
          Math.min(
            currentMs + DELEGATION_ISSUANCE_TTL_MS,
            verified.expiresAt * 1000,
            lifecycle?.deadlineAtMs ?? Infinity,
          ),
        );
        if (exp <= currentMs) throw new Error("Delegation expired");
        inner.headers.set(
          "authorization",
          await signDelegation(
            {
              kid: env.MCP_DELEGATION_KID!,
              iss: issuer(env),
              aud: env.MCP_DELEGATION_AUDIENCE!,
              sub: principalId,
              method: read ? "GET" : "POST",
              path,
              body: await delegationBodyHash(body),
              scope: read ? "poros:read" : "poros:search",
              exp,
            },
            JSON.parse(env.MCP_DELEGATION_PRIVATE_JWK!),
          ),
        );
        return transport.fetch(inner, { redirect: "manual" });
      };
      const result = await bearer.authenticate(
        new Request(request.url, {
          headers: { authorization: "Bearer " + marker },
          signal: request.signal,
        }),
        config,
        deps,
        lifecycle,
        {
          ...context,
          resolveTransport: () => ({ ...transport, fetch: delegatedFetch }),
        },
      );
      if (!result.ok)
        return result.status === 401
          ? {
              ...result,
              wwwAuthenticate: challenge(
                env,
                defaultResourceChallengeScope,
                "invalid_token",
              ),
            }
          : result;
      if (result.caller.principalId !== principalId)
        throw new Error("Gateway principal mismatch");
      return {
        ...result,
        caller: { ...result.caller, delegatedFetch, scopes: verified.scope },
      };
    },
  };
}

export function registerOAuth(
  app: Hono<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
) {
  app.on(
    ["GET", "POST"],
    [
      metadataPath,
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
      "/oauth/token",
      "/authorize",
    ],
    async (c) => {
      const env = c.env;
      if ((env.MCP_AUTH_MODE ?? "bearer") === "bearer") return c.notFound();
      const url = new URL(c.req.url);
      const origin = issuer(env);
      if (url.origin !== origin || url.href.length > 8192)
        return c.json({ error: "invalid_request" }, 400);
      if (url.pathname === "/authorize" || c.req.method === "POST") {
        const rate = await checkEdgeRateLimit(
          env.RL_MCP_UNAUTHENTICATED,
          "oauth:" + url.pathname + ":" + extractTrustedCallerKey(c.req.raw),
        );
        if (rate.outcome !== "allowed") {
          const status = rate.outcome === "rate-limited" ? 429 : 503;
          if (url.pathname === "/authorize" && prefersHtml(c.req.raw))
            return htmlErrorResponse(
              "temporarily_unavailable",
              status,
              c.get("requestId"),
            );
          return c.json({ error: "temporarily_unavailable" }, status);
        }
      }
      const server = oauthServer(env);
      const api = server.getOAuthApi(env);
      let req = c.req.raw;
      if (req.method === "POST") {
        const bounded = await readBoundedRequestBody(
          req,
          16384,
          AbortSignal.any([
            req.signal,
            AbortSignal.timeout(c.get("config").requestDeadlineMs),
          ]),
        );
        if (!bounded.ok)
          return c.json(
            { error: "invalid_request" },
            bounded.reason === "aborted" ? 408 : bounded.status,
          );
        req = new Request(req, {
          method: "POST",
          body: new Uint8Array(bounded.bytes),
        });
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        if (req.method !== "GET")
          return c.json({ error: "invalid_request" }, 405);
        return c.json({
          resource: origin + "/mcp",
          authorization_servers: [origin],
          scopes_supported: [...resourceScopes],
          bearer_methods_supported: ["header"],
        });
      }
      try {
        if (url.pathname === "/authorize") {
          if (req.method === "GET") {
            const auth = await api.parseAuthRequest(req);
            const invalidPkce =
              !auth.codeChallenge || auth.codeChallengeMethod !== "S256";
            if (
              invalidPkce ||
              !auth.scope.includes("poros:read") ||
              auth.scope.some((s) => !scopes.includes(s))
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
          if (
            req.headers.get("origin") !== origin ||
            !req.headers
              .get("content-type")
              ?.startsWith("application/x-www-form-urlencoded")
          )
            return c.json({ error: "invalid_request" }, 403);
          const form = new URLSearchParams(await req.clone().text());
          const handle = form.get("handle") ?? "";
          const decision = form.get("decision");
          if (decision !== "approve" && decision !== "deny")
            return authorizeFailure(
              req,
              "invalid_request",
              400,
              { error: "invalid_request" },
              c.get("requestId"),
            );
          const claimConsent = async () =>
            coordinator(env).claim("consent:" + (await digest(handle)), 3600);
          if (decision === "deny") {
            const denied = await api.denyConsent(req, handle);
            if (!(await claimConsent()))
              return authorizeFailure(
                req,
                "session_consumed",
                400,
                { error: "invalid_request" },
                c.get("requestId"),
              );
            return callbackNavigation(
              denied.redirectTo,
              denied.request.redirectUri,
              denied.headers,
            );
          }
          const consent = await api.approveConsent(req, handle);
          if (!(await claimConsent()))
            return authorizeFailure(
              req,
              "session_consumed",
              400,
              { error: "invalid_request" },
              c.get("requestId"),
            );
          const credential = form.get("credential") ?? "";
          if (!/^[!-~]{8,512}$/.test(credential))
            return authorizeFailure(
              req,
              "access_denied",
              403,
              { error: "access_denied" },
              c.get("requestId"),
            );
          const proof = await createGatewayBearerAuthenticator().authenticate(
            new Request(origin, {
              headers: { authorization: "Bearer " + credential },
              signal: AbortSignal.timeout(c.get("config").requestDeadlineMs),
            }),
            c.get("config"),
            deps,
            undefined,
            { env, correlationId: c.get("requestId") },
          );
          if (!proof.ok)
            return authorizeFailure(
              req,
              oauthUiErrorFromAuthFailure(proof),
              proof.status,
              { error: "access_denied" },
              c.get("requestId"),
            );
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
          )
            throw new Error("Authorization code unavailable");
          await coordinator(env).registerCode(await digest(code));
          return callbackNavigation(
            completed.redirectTo,
            consent.request.redirectUri,
            consent.headers,
          );
        }
        if (
          url.pathname === "/oauth/register" &&
          req.method === "POST" &&
          !(await coordinator(env).admitRegistration())
        )
          return c.json({ error: "temporarily_unavailable" }, 429);
        let result;
        if (url.pathname === "/oauth/token") {
          if (
            req.method !== "POST" ||
            !req.headers
              .get("content-type")
              ?.startsWith("application/x-www-form-urlencoded")
          )
            return c.json({ error: "invalid_request" }, 400);
          result = await coordinator(env).exchange(req);
        } else
          result = await server.fetch(
            req,
            env,
            c.executionCtx as ExecutionContext,
          );
        const headers = new Headers(result.headers);
        headers.delete("access-control-allow-origin");
        headers.set("cache-control", "no-store");
        return new Response(result.body, { status: result.status, headers });
      } catch (error) {
        if (error instanceof AuthorizationError) {
          if (req.method === "POST" && error.redirectTo && error.redirectUri)
            return callbackNavigation(
              error.redirectTo,
              error.redirectUri,
              new Headers({ "cache-control": "no-store" }),
            );
          // GET failures are ordinary navigations. form-action does not apply.
          if (error.redirectTo)
            return new Response(null, {
              status: 303,
              headers: {
                location: error.redirectTo,
                "referrer-policy": "no-referrer",
                "cache-control": "no-store",
              },
            });
          if (url.pathname === "/authorize" && prefersHtml(req))
            return htmlErrorResponse(
              "invalid_request",
              400,
              c.get("requestId"),
            );
          return c.json({ error: "invalid_request" }, 400);
        }
        if (url.pathname === "/authorize" && prefersHtml(req))
          return htmlErrorResponse(
            "temporarily_unavailable",
            503,
            c.get("requestId"),
          );
        return c.json({ error: "temporarily_unavailable" }, 503);
      }
    },
  );
}
