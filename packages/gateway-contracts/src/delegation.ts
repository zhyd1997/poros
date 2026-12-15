import { z } from "zod";

const text = new TextEncoder();
const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const signatureAlgorithm = { name: "ECDSA", hash: "SHA-256" };
/** Maximum delegation validity enforced by Gateway verification (ms). */
export const DELEGATION_MAX_TTL_MS = 30_000;
/** Default issuance TTL leaving 5s forward clock-skew headroom below the 30s ceiling. */
export const DELEGATION_ISSUANCE_TTL_MS = 25_000;
const claimsSchema = z.strictObject({
  iss: z.string().min(1).max(256),
  aud: z.string().min(1).max(256),
  sub: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  kid: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
  exp: z.int().positive(),
  method: z.enum(["GET", "POST"]),
  path: z.string().max(160),
  body: z.string().regex(/^[0-9a-f]{64}$/),
  scope: z.enum(["poros:read", "poros:search"]),
});
type Delegation = z.infer<typeof claimsSchema>;

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
function decode(encoded: string) {
  return Uint8Array.from(
    atob(encoded.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
}
export async function delegationBodyHash(body: string | Uint8Array) {
  const bytes = typeof body === "string" ? text.encode(body) : body;
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function signDelegation(
  claims: Delegation,
  privateKey: JsonWebKey,
) {
  const payload = encode(
    text.encode(JSON.stringify(claimsSchema.parse(claims))),
  );
  const key = await crypto.subtle.importKey(
    "jwk",
    privateKey,
    algorithm,
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    signatureAlgorithm,
    key,
    text.encode(payload),
  );
  return (
    "Poros-Delegation " + payload + "." + encode(new Uint8Array(signature))
  );
}

export async function verifyDelegation(
  header: string,
  policy: {
    keys: string | undefined;
    issuer: string | undefined;
    audience: string | undefined;
  },
  method: string,
  path: string,
  now: number,
) {
  if (
    header.length > 2048 ||
    !policy.keys ||
    !policy.issuer ||
    !policy.audience
  )
    return null;
  const match = /^Poros-Delegation ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/.exec(
    header,
  );
  if (!match) return null;
  try {
    const claims = claimsSchema.parse(
      JSON.parse(new TextDecoder().decode(decode(match[1]!))),
    );
    if (
      claims.iss !== policy.issuer ||
      claims.aud !== policy.audience ||
      claims.exp <= now ||
      claims.exp > now + DELEGATION_MAX_TTL_MS ||
      claims.method !== method ||
      claims.path !== path
    )
      return null;
    if (
      !(method === "GET" && path === "/v1/capabilities") &&
      !(
        claims.scope === "poros:search" &&
        method === "POST" &&
        /^\/v1\/providers\/[a-z0-9-]+\/execute$/.test(path)
      )
    )
      return null;
    const keys = JSON.parse(policy.keys);
    if (!Object.hasOwn(keys, claims.kid) || keys[claims.kid].d) return null;
    const key = await crypto.subtle.importKey(
      "jwk",
      keys[claims.kid],
      algorithm,
      false,
      ["verify"],
    );
    return (await crypto.subtle.verify(
      signatureAlgorithm,
      key,
      decode(match[2]!),
      text.encode(match[1]!),
    ))
      ? claims
      : null;
  } catch {
    return null;
  }
}
