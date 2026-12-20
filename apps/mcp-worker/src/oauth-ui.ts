import {
  completionDocument,
  completionOutcomeFromRedirect,
} from "./ui/completion.js";
import {
  oauthErrorDocument,
  prefersHtml,
  type OAuthUiErrorKind,
} from "./ui/error.js";
import { oauthUiStyleHash } from "./ui/styles.js";
import {
  redirectMatchesRegistration,
  serializeInlineScript,
} from "./oauth-redirect.js";

function callbackNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function consentPageCsp() {
  const styleHash = await oauthUiStyleHash();
  return `default-src 'none'; style-src '${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

export async function completionPageCsp(nonce: string) {
  const styleHash = await oauthUiStyleHash();
  return `default-src 'none'; style-src '${styleHash}'; script-src 'nonce-${nonce}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
}

export async function errorPageCsp() {
  const styleHash = await oauthUiStyleHash();
  return `default-src 'none'; style-src '${styleHash}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
}

export function isFormUrlEncoded(contentType: string | null) {
  return (
    contentType?.split(";", 1)[0]?.trim().toLowerCase() ===
    "application/x-www-form-urlencoded"
  );
}

export function constantTimeDigestMatch(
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

export function copySetCookieHeaders(source: Headers, target: Headers) {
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

export async function htmlErrorResponse(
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

export async function authorizeFailure(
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

export async function callbackNavigation(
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
