import { hasControlCharacter } from "./discovery.js";

function isValidRedirectUri(uri: unknown): boolean {
  if (
    typeof uri !== "string" ||
    uri.length > 2048 ||
    hasControlCharacter(uri) ||
    !URL.canParse(uri)
  ) {
    return false;
  }
  const parsed = new URL(uri);
  return (
    parsed.protocol === "https:" &&
    !parsed.username &&
    !parsed.password &&
    !uri.includes("#")
  );
}

export function validateClientRegistrationMetadata(metadata: {
  readonly redirect_uris?: unknown;
  readonly grant_types?: unknown;
}): boolean {
  if (
    !Array.isArray(metadata.redirect_uris) ||
    !metadata.redirect_uris.length ||
    metadata.redirect_uris.length > 8 ||
    !metadata.redirect_uris.every(isValidRedirectUri)
  ) {
    return false;
  }
  if (metadata.grant_types === undefined) return true;
  return (
    Array.isArray(metadata.grant_types) &&
    metadata.grant_types.every(
      (g) => g === "authorization_code" || g === "refresh_token",
    )
  );
}
