#!/usr/bin/env node
/**
 * Resolve a headless-capable Chrome/Chromium binary for CI.
 *
 * Reuses a compatible runner browser when possible. Does not install Chrome
 * and does not skip browser tests on failure.
 *
 * Usage:
 *   node scripts/resolve-chrome.mjs
 *
 * Writes GitHub Actions outputs when GITHUB_OUTPUT is set:
 *   found=true|false
 *   path=<absolute path>
 *   version=<version string>
 */
import { appendFileSync } from "node:fs";
import { resolveLaunchableChrome } from "../apps/mcp-worker/scripts/chrome-path.mjs";

function writeOutput(values) {
  const dest = process.env.GITHUB_OUTPUT;
  if (!dest) return;
  const lines = Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  appendFileSync(dest, `${lines}\n`);
}

function writeEnv(chromePath) {
  const dest = process.env.GITHUB_ENV;
  if (!dest) return;
  appendFileSync(dest, `CHROME_PATH=${chromePath}\n`);
}

export async function resolveChromeForCi(options = {}) {
  const resolved = await resolveLaunchableChrome(options);
  return resolved;
}

const isDirectRun = process.argv[1]?.endsWith("resolve-chrome.mjs");

if (isDirectRun) {
  try {
    const { path: chromePath, version, timings } = await resolveChromeForCi();
    console.log(`Reusing Chrome at ${chromePath}`);
    console.log(version);
    if (timings) {
      console.log(
        `Chrome timing: discovery=${timings.discoveryMs}ms version=${timings.versionMs}ms launch=${timings.launchMs}ms cleanup=${timings.cleanupMs}ms`,
      );
    }
    writeOutput({ found: "true", path: chromePath, version });
    writeEnv(chromePath);
  } catch (error) {
    console.log(
      `No reusable Chrome binary: ${error instanceof Error ? error.message : error}`,
    );
    writeOutput({ found: "false", path: "", version: "" });
    if (process.env.POROS_CHROME_REQUIRED === "1") {
      console.error("Chrome provisioning failed and no fallback is available.");
      process.exit(1);
    }
  }
}
