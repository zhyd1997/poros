import { hasControlCharacter } from "./oauth-provider.js";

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
