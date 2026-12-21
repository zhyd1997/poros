import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLaunchableChrome } from "../apps/mcp-worker/scripts/chrome-path.mjs";

test("resolves a local Chrome binary and launches it headless", async () => {
  const chrome = await resolveLaunchableChrome();
  assert.ok(chrome.path);
  assert.match(chrome.version, /Chrome|Chromium/i);
});
