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
  OAUTH_SCOPE_READ,
  OAUTH_SCOPE_SEARCH,
  coordinator,
  digest,
  hasControlCharacter,
  initialAuthChallengeScope,
  issuer,
  metadataPath,
  oauthServer,
  readInsufficientScopeChallenge,
  resourceScopes,
  scopes,
} from "./oauth-provider.js";
import {
  checkEdgeRateLimit,
  classifyRoute,
  emitMcpLog,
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

function isFormUrlEncoded(contentType: string | null) {
  return (
    contentType?.split(";", 1)[0]?.trim().toLowerCase() ===
    "application/x-www-form-urlencoded"
  );
}

function constantTimeDigestMatch(
  candidate: string,
  allowedCsv: string,
): boolean {
  let matched = false;
  for (const raw of allowedCsv.split(",")) {
    const entry = raw.trim();
    if (entry.length !== candidate.length) continue;
    let diff = 0;
    for (let i = 0; i < candidate.length; i += 1) {
      diff |= candidate.charCodeAt(i) ^ entry.charCodeAt(i);
    }
    if (diff === 0) matched = true;
  }
  return matched;
}

function copySetCookieHeaders(source: Headers, target: Headers) {
  const cookies =
    typeof source.getSetCookie === "function"
      ? source.getSetCookie()
      : source.has("set-cookie")
        ? [source.get("set-cookie")!]
        : [];
  for (const cookie of cookies) {
    target.append("set-cookie", cookie);
  }
}

async function htmlErrorResponse(
  kind: OAuthUiErrorKind,
  status: number,
  requestId?: string,
  options?: {
    readonly retryAfterSeconds?: number;
    readonly cookieSource?: Headers;
  },
) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": await errorPageCsp(),
  });
  if (requestId) {
    headers.set("x-request-id", requestId);
  }
  if (options?.retryAfterSeconds !== undefined) {
    headers.set("retry-after", String(options.retryAfterSeconds));
  }
  if (options?.cookieSource) {
    copySetCookieHeaders(options.cookieSource, headers);
  }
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
  cookieSource?: Headers,
) {
  if (prefersHtml(request))
    return htmlErrorResponse(kind, status, requestId, { cookieSource });
  const headers = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (requestId) headers.set("x-request-id", requestId);
  if (cookieSource) copySetCookieHeaders(cookieSource, headers);
  return Response.json(jsonBody, {
    status,
    headers,
  });
}

async function callbackNavigation(
  redirectTo: string,
  redirectUri: string,
  headers: Headers,
  requestId?: string,
) {
  if (!redirectMatchesRegistration(redirectTo, redirectUri)) {
    const errHeaders = new Headers({
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    if (requestId) errHeaders.set("x-request-id", requestId);
    return Response.json(
      { error: "invalid_request" },
      { status: 400, headers: errHeaders },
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
  if (requestId) headers.set("x-request-id", requestId);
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
        constantTimeDigestMatch(
          await digest(extracted.token),
          env.MCP_LEGACY_TOKEN_DIGESTS!,
        )
      ) {
        return bearer.authenticate(request, config, deps, lifecycle, context);
      }
      const token = "token" in extracted ? extracted.token : undefined;
      const resource = issuer(env) + "/mcp";
      const resourceMatches = presentedResourceMatches(request.url, resource);
      let isActive = false;
      let verified: Awaited<
        ReturnType<ReturnType<typeof oauthServer>["validateToken"]>
      > = null;
      if (resourceMatches && token) {
        try {
          isActive = await coordinator(env).active(await digest(token));
          if (isActive) {
            verified = await oauthServer(env).validateToken<{
              principalId: string;
            }>(resource, token, env);
          }
        } catch {
          return {
            ok: false,
            status: 503,
            code: "SERVICE_UNAVAILABLE",
            message: "OAuth verification storage is temporarily unavailable.",
            reasonEvent: "mcp.oauth.storage_unavailable",
            failureKind: "oauth_storage_unavailable",
            oauthCategory: "protected-resource",
            oauthReason: "oauth_storage_unavailable",
          };
        }
      }
      const nowMs = () => (deps.now?.() ?? new Date()).getTime();
      if (
        !verified ||
        verified.audience !== resource ||
        verified.expiresAt * 1000 <= nowMs()
      ) {
        const oauthReason = !token
          ? "error" in extracted && extracted.error === "malformed"
            ? "token_malformed"
            : "token_missing"
          : !resourceMatches
            ? "resource_mismatch"
            : !isActive
              ? "token_inactive_or_revoked"
              : !verified
                ? "token_invalid_or_expired"
                : verified.audience !== resource
                  ? "audience_mismatch"
                  : "token_expired";
        return {
          ok: false,
          status: 401,
          code: "AUTHENTICATION_FAILED",
          message: "OAuth authorization required.",
          reasonEvent: "mcp.oauth.unauthorized",
          oauthCategory: "protected-resource",
          oauthReason,
          wwwAuthenticate: challenge(
            env,
            initialAuthChallengeScope,
            header ? "invalid_token" : undefined,
          ),
        };
      }
      if (!verified.scope.includes(OAUTH_SCOPE_READ))
        return {
          ok: false,
          status: 403,
          code: "AUTHORIZATION_FAILED",
          message: "Read permission required.",
          reasonEvent: "mcp.oauth.insufficient_scope",
          requiredScope: OAUTH_SCOPE_READ,
          missingScope: OAUTH_SCOPE_READ,
          wwwAuthenticate: challenge(
            env,
            readInsufficientScopeChallenge,
            "insufficient_scope",
          ),
        };
      const principalId = (verified.props as { principalId: string })
        .principalId;
      if (context?.resolveGatewayCapabilities === false) {
        return {
          ok: true,
          caller: {
            principalId,
            token: "",
            scopes: verified.scope,
          },
        };
      }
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
          (!verified.scope.includes(OAUTH_SCOPE_SEARCH) ||
            inner.method !== "POST")
        )
          throw new Error("Scope denied");
        let body: string | Uint8Array = "";
        if (!read) {
          if (typeof init?.body === "string") body = init.body;
          else if (init?.body instanceof Uint8Array) body = init.body;
          else if (init?.body instanceof ArrayBuffer)
            body = new Uint8Array(init.body);
          else if (init?.body !== undefined && init?.body !== null)
            body = new Uint8Array(await inner.clone().arrayBuffer());
          else if (input instanceof Request)
            body = new Uint8Array(await inner.clone().arrayBuffer());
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
              scope: read ? OAUTH_SCOPE_READ : OAUTH_SCOPE_SEARCH,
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
              reasonEvent: "mcp.oauth.delegation_rejected",
              oauthCategory: "gateway-delegation",
              oauthReason: "delegation_rejected",
              wwwAuthenticate: challenge(
                env,
                initialAuthChallengeScope,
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
      const callerKey = extractTrustedCallerKey(c.req.raw);
      const routeLabel = classifyRoute(url.pathname);
      const elapsedMs = () =>
        Math.max(
          0,
          (deps.now?.() ?? new Date()).getTime() - c.get("startedAtMs"),
        );
      if (url.pathname === "/authorize" || c.req.method === "POST") {
        const rate = await checkEdgeRateLimit(
          env.RL_MCP_UNAUTHENTICATED,
          "oauth:" + url.pathname + ":" + callerKey,
        );
        if (rate.outcome !== "allowed") {
          const isRateLimited = rate.outcome === "rate-limited";
          const status = isRateLimited ? 429 : 503;
          const retryAfterSeconds = isRateLimited
            ? Math.max(1, Math.ceil(rate.retryAfterMs / 1000))
            : undefined;
          emitMcpLog(
            {
              event: isRateLimited
                ? "mcp.oauth.rate_limited"
                : "mcp.oauth.rate_limit_unavailable",
              requestId: c.get("requestId"),
              transport: c.get("config").gatewayTransport,
              method: c.req.method,
              route: routeLabel,
              status,
              durationMs: elapsedMs(),
              errorCode: "temporarily_unavailable",
            },
            deps.logSink,
          );
          if (url.pathname === "/authorize" && prefersHtml(c.req.raw))
            return htmlErrorResponse(
              isRateLimited ? "rate_limited" : "temporarily_unavailable",
              status,
              c.get("requestId"),
              { retryAfterSeconds },
            );
          const headers = new Headers({
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-request-id": c.get("requestId"),
          });
          if (retryAfterSeconds !== undefined) {
            headers.set("retry-after", String(retryAfterSeconds));
          }
          return Response.json(
            { error: "temporarily_unavailable" },
            { status, headers },
          );
        }
      }
      const server = oauthServer(env, {
        callerKey,
        onOAuthError: (info) => {
          emitMcpLog(
            {
              event: "mcp.oauth.error",
              requestId: c.get("requestId"),
              transport: c.get("config").gatewayTransport,
              method: c.req.method,
              route: routeLabel,
              status: info.status,
              durationMs: elapsedMs(),
              errorCode: info.code,
              ...(info.internal
                ? {
                    oauthCategory: info.internal.category,
                    oauthReason: info.internal.reason,
                  }
                : {}),
            },
            deps.logSink,
          );
        },
      });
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
        const forwardedHeaders = new Headers(req.headers);
        forwardedHeaders.delete("content-length");
        req = new Request(req.url, {
          method: "POST",
          headers: forwardedHeaders,
          body: new Uint8Array(bounded.bytes),
        });
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        if (req.method !== "GET")
          return c.json({ error: "invalid_request" }, 405, { Allow: "GET" });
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
            const callbackPreview = new URLSearchParams();
            if (auth.state) callbackPreview.set("state", auth.state);
            callbackPreview.set("iss", origin);
            // Reserve 512 chars for `?`/`&`, `code=<userId>:<grantId>:<secret>`,
            // and separators so URLSearchParams encoding (which expands
            // `! ' ( ) *` to 3 bytes) can never exceed redirectMatchesRegistration's 4096 cap.
            if (
              auth.redirectUri.length +
                callbackPreview.toString().length +
                512 >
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
              !auth.scope.includes(OAUTH_SCOPE_READ) ||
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
          if (
            req.headers.get("origin") !== origin ||
            !isFormUrlEncoded(req.headers.get("content-type"))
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
                denied.headers,
              );
            return callbackNavigation(
              denied.redirectTo,
              denied.request.redirectUri,
              denied.headers,
              c.get("requestId"),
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
              consent.headers,
            );
          const credential = form.get("credential") ?? "";
          if (!/^[!-~]{8,512}$/.test(credential))
            return authorizeFailure(
              req,
              "access_denied",
              403,
              { error: "access_denied" },
              c.get("requestId"),
              consent.headers,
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
              consent.headers,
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
            c.get("requestId"),
          );
        }
        let result: Response;
        if (url.pathname === "/oauth/token") {
          if (
            req.method !== "POST" ||
            !isFormUrlEncoded(req.headers.get("content-type"))
          ) {
            emitMcpLog(
              {
                event: "mcp.oauth.error",
                requestId: c.get("requestId"),
                transport: c.get("config").gatewayTransport,
                method: c.req.method,
                route: routeLabel,
                status: 400,
                durationMs: elapsedMs(),
                errorCode: "invalid_request",
                oauthCategory: "token-endpoint-request",
                oauthReason:
                  req.method !== "POST"
                    ? "method_not_allowed"
                    : "invalid_content_type",
              },
              deps.logSink,
            );
            return c.json({ error: "invalid_request" }, 400);
          }
          const exchanged = await coordinator(env).exchangeWithTelemetry(req);
          result = exchanged.response;
          emitMcpLog(
            {
              event: exchanged.telemetry.event,
              requestId: c.get("requestId"),
              transport: c.get("config").gatewayTransport,
              method: c.req.method,
              route: routeLabel,
              status: exchanged.telemetry.status,
              durationMs: elapsedMs(),
              ...(exchanged.telemetry.errorCode !== undefined
                ? { errorCode: exchanged.telemetry.errorCode }
                : {}),
              ...(exchanged.telemetry.grantType !== undefined
                ? { oauthGrantType: exchanged.telemetry.grantType }
                : {}),
              ...(exchanged.telemetry.oauthCategory !== undefined
                ? { oauthCategory: exchanged.telemetry.oauthCategory }
                : {}),
              ...(exchanged.telemetry.oauthReason !== undefined
                ? { oauthReason: exchanged.telemetry.oauthReason }
                : {}),
              ...(exchanged.telemetry.refreshTokenIssued !== undefined
                ? { refreshTokenIssued: exchanged.telemetry.refreshTokenIssued }
                : {}),
              ...(exchanged.telemetry.accessTokenExpiresIn !== undefined
                ? {
                    accessTokenExpiresIn:
                      exchanged.telemetry.accessTokenExpiresIn,
                  }
                : {}),
              ...(exchanged.telemetry.offlineAccessGranted !== undefined
                ? {
                    offlineAccessGranted:
                      exchanged.telemetry.offlineAccessGranted,
                  }
                : {}),
            },
            deps.logSink,
          );
        } else {
          result = await server.fetch(
            req,
            env,
            c.executionCtx as ExecutionContext,
          );
        }
        const headers = new Headers(result.headers);
        headers.delete("access-control-allow-origin");
        headers.set("cache-control", "no-store");
        headers.set("x-content-type-options", "nosniff");
        headers.set("x-request-id", c.get("requestId"));
        return new Response(result.body, { status: result.status, headers });
      } catch (error) {
        if (error instanceof AuthorizationError) {
          emitMcpLog(
            {
              event: "mcp.oauth.error",
              requestId: c.get("requestId"),
              transport: c.get("config").gatewayTransport,
              method: c.req.method,
              route: routeLabel,
              status: error.redirectTo ? 303 : 400,
              durationMs: elapsedMs(),
              errorCode: error.code,
              oauthCategory: "authorization-request",
            },
            deps.logSink,
          );
          if (req.method === "POST" && error.redirectTo && error.redirectUri)
            return callbackNavigation(
              error.redirectTo,
              error.redirectUri,
              new Headers({ "cache-control": "no-store" }),
              c.get("requestId"),
            );
          // GET failures are ordinary navigations. form-action does not apply.
          if (error.redirectTo)
            return new Response(null, {
              status: 303,
              headers: {
                location: error.redirectTo,
                "referrer-policy": "no-referrer",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "x-request-id": c.get("requestId"),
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
        emitMcpLog(
          {
            event: "mcp.oauth.unavailable",
            requestId: c.get("requestId"),
            transport: c.get("config").gatewayTransport,
            method: c.req.method,
            route: routeLabel,
            status: 503,
            durationMs: elapsedMs(),
            errorCode: "temporarily_unavailable",
            failureKind: "oauth_storage_unavailable",
            oauthCategory: "oauth-infrastructure",
            oauthReason: "storage_or_state_error",
          },
          deps.logSink,
        );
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
