export type ClientAuthResult =
  | {
      readonly ok: true;
      readonly clientId: string;
      readonly usedBasic: boolean;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 401;
      readonly error: string;
      readonly reason: string;
      readonly usedBasic: boolean;
    };

export class ConcurrentRefreshConflictError extends Error {
  constructor() {
    super("Concurrent refresh token rotation conflict");
    this.name = "ConcurrentRefreshConflictError";
  }
}

export function parseGrantTokenParts(
  token: string,
): { readonly userId: string; readonly grantId: string } | null {
  const parts = token.split(":");
  if (parts.length !== 3 || !parts[0] || !parts[1]) return null;
  return { userId: parts[0], grantId: parts[1] };
}

function parseBasicClientId(header: string): string | null {
  const schemeEnd = header.search(/[ \t]/);
  if (schemeEnd === -1) return null;
  if (header.slice(0, schemeEnd).toLowerCase() !== "basic") return null;
  const encoded = header.slice(schemeEnd).trim();
  if (!encoded || /[ \t]/.test(encoded)) return null;
  try {
    const decoded = atob(encoded);
    const separator = decoded.indexOf(":");
    if (separator === -1) return null;
    const clientId = decodeURIComponent(
      decoded.slice(0, separator).replaceAll("+", " "),
    );
    return clientId || null;
  } catch {
    return null;
  }
}

export function extractTokenClient(
  form: URLSearchParams,
  auth: string | null,
): ClientAuthResult {
  const bodyClient = form.get("client_id");
  if (auth) {
    const schemeEnd = auth.search(/[ \t]/);
    const scheme = (
      schemeEnd === -1 ? auth : auth.slice(0, schemeEnd)
    ).toLowerCase();
    if (scheme !== "basic")
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        reason: "unsupported_auth_scheme",
        usedBasic: false,
      };
    if (bodyClient || form.has("client_secret"))
      return {
        ok: false,
        status: 400,
        error: "invalid_request",
        reason: "multiple_authentication_methods",
        usedBasic: true,
      };
    const clientId = parseBasicClientId(auth);
    if (!clientId)
      return {
        ok: false,
        status: 401,
        error: "invalid_client",
        reason: "malformed_basic_credentials",
        usedBasic: true,
      };
    return { ok: true, clientId, usedBasic: true };
  }
  if (!bodyClient)
    return {
      ok: false,
      status: 401,
      error: "invalid_client",
      reason: "client_id_missing",
      usedBasic: false,
    };
  return { ok: true, clientId: bodyClient, usedBasic: false };
}
