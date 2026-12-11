/**
 * Resolve TypeScript sources that import sibling modules with .js extensions.
 * Used with `node --experimental-strip-types --import ./ts-resolve-register.mjs`.
 */
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier.startsWith(".") &&
    specifier.endsWith(".js") &&
    context.parentURL
  ) {
    const candidate = new URL(specifier.replace(/\.js$/u, ".ts"), context.parentURL);
    if (existsSync(fileURLToPath(candidate))) {
      return nextResolve(candidate.href, context);
    }
  }
  if (
    !specifier.startsWith(".") &&
    !specifier.startsWith("file:") &&
    !specifier.startsWith("node:") &&
    context.parentURL?.includes("/apps/mcp-worker/src/")
  ) {
    // Leave package imports alone.
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      specifier.endsWith(".js") &&
      context.parentURL &&
      (error?.code === "ERR_MODULE_NOT_FOUND" ||
        error?.code === "ERR_UNSUPPORTED_DIR_IMPORT")
    ) {
      const candidate = new URL(
        specifier.replace(/\.js$/u, ".ts"),
        context.parentURL,
      );
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(pathToFileURL(fileURLToPath(candidate)).href, context);
      }
    }
    throw error;
  }
}
